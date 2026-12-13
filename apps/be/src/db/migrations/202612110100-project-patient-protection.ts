import type { Migration } from './types';

/**
 * A patient with a member Series remains in the shared physical archive.
 * The membership insert and patient trash/delete paths lock the same patient
 * row. Whichever operation reaches it second sees the committed first result.
 * This also covers direct SQL and legacy maintenance paths.
 */
const upSql = `
CREATE FUNCTION project_series_patient_active() RETURNS trigger AS $$
DECLARE patient_deleted_at timestamptz;
BEGIN
  SELECT p."deletedAt" INTO patient_deleted_at
  FROM series s
  JOIN studies st ON st.id = s."studyId"
  JOIN patients p ON p.id = st."patientId"
  WHERE s.id = NEW."seriesId"
  FOR SHARE OF p;
  IF NOT FOUND OR patient_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Project Series requires an active patient'
      USING ERRCODE = '23514', CONSTRAINT = 'project_series_patient_active';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_series_patient_active_trigger
  BEFORE INSERT ON project_series
  FOR EACH ROW EXECUTE FUNCTION project_series_patient_active();

CREATE FUNCTION patient_project_membership_protect() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR
     (TG_OP = 'UPDATE' AND OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL) THEN
    IF EXISTS (
      SELECT 1 FROM project_series ps
      JOIN series s ON s.id = ps."seriesId"
      JOIN studies st ON st.id = s."studyId"
      WHERE st."patientId" = OLD.id
    ) THEN
      RAISE EXCEPTION 'Patient has a Research Project Series'
        USING ERRCODE = '23514', CONSTRAINT = 'patients_project_membership_protect';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER patients_project_membership_update_trigger
  BEFORE UPDATE OF "deletedAt" ON patients
  FOR EACH ROW EXECUTE FUNCTION patient_project_membership_protect();
CREATE TRIGGER patients_project_membership_delete_trigger
  BEFORE DELETE ON patients
  FOR EACH ROW EXECUTE FUNCTION patient_project_membership_protect();
`;

export const projectPatientProtectionMigration: Migration = {
  name: '202612110100-project-patient-protection',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  // No down: removing this guard would permit shared archive loss.
};
