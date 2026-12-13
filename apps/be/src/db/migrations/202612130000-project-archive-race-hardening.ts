import type { Migration } from './types';

/**
 * Row locks do not refresh a REPEATABLE READ/SERIALIZABLE snapshot. An insert
 * therefore writes a new MVCC version of each physical parent in lock order.
 * A stale concurrent trash/delete or hierarchy reparent must then serialize
 * away instead of passing an EXISTS check against an old snapshot.
 */
const upSql = `
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM project_series ps
    JOIN series s ON s.id = ps."seriesId"
    JOIN studies st ON st.id = s."studyId"
    JOIN patients p ON p.id = st."patientId"
    WHERE p."deletedAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Existing project membership has a trashed patient'
      USING ERRCODE = '23514', CONSTRAINT = 'project_series_patient_active';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION project_series_patient_active() RETURNS trigger AS $$
DECLARE original_study_id uuid;
DECLARE original_patient_id uuid;
BEGIN
  SELECT st.id, p.id INTO original_study_id, original_patient_id
  FROM series s
  JOIN studies st ON st.id = s."studyId"
  JOIN patients p ON p.id = st."patientId"
  WHERE s.id = NEW."seriesId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project Series has no physical hierarchy'
      USING ERRCODE = '23514', CONSTRAINT = 'project_series_parent_changed';
  END IF;

  -- These assignments preserve every stored value while advancing each row's
  -- MVCC version. UPDATE also waits for a concurrent writer at each level.
  UPDATE patients SET "updatedAt" = "updatedAt"
    WHERE id = original_patient_id AND "deletedAt" IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project Series requires an active patient'
      USING ERRCODE = '23514', CONSTRAINT = 'project_series_patient_active';
  END IF;
  UPDATE studies SET "updatedAt" = "updatedAt"
    WHERE id = original_study_id AND "patientId" = original_patient_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project Series Study moved during membership insertion'
      USING ERRCODE = '23514', CONSTRAINT = 'project_series_parent_changed';
  END IF;
  UPDATE series SET "updatedAt" = "updatedAt"
    WHERE id = NEW."seriesId" AND "studyId" = original_study_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project Series moved during membership insertion'
      USING ERRCODE = '23514', CONSTRAINT = 'project_series_parent_changed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION study_project_membership_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW."patientId" IS DISTINCT FROM OLD."patientId" AND EXISTS (
    SELECT 1 FROM series s JOIN project_series ps ON ps."seriesId" = s.id
    WHERE s."studyId" = OLD.id
  ) THEN
    RAISE EXCEPTION 'A Study containing a project Series cannot move patients'
      USING ERRCODE = '23514', CONSTRAINT = 'study_project_membership_immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER study_project_membership_immutable_trigger
  BEFORE UPDATE OF "patientId" ON studies
  FOR EACH ROW EXECUTE FUNCTION study_project_membership_immutable();

CREATE FUNCTION series_project_membership_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW."studyId" IS DISTINCT FROM OLD."studyId" AND EXISTS (
    SELECT 1 FROM project_series ps WHERE ps."seriesId" = OLD.id
  ) THEN
    RAISE EXCEPTION 'A project Series cannot move Studies'
      USING ERRCODE = '23514', CONSTRAINT = 'series_project_membership_immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER series_project_membership_immutable_trigger
  BEFORE UPDATE OF "studyId" ON series
  FOR EACH ROW EXECUTE FUNCTION series_project_membership_immutable();
`;

export const projectArchiveRaceHardeningMigration: Migration = {
  name: '202612130000-project-archive-race-hardening',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  // No down: removing archive protection would permit clinical provenance loss.
};
