import type { Migration } from './types';

/** Columns that carry physical DICOM identity, ownership, metadata or bytes. */
export const protectedImageColumns = [
  'id',
  'source',
  'seriesId',
  'isBrocken',
  'createdAt',
  'studyInstanceUid',
  'seriesInstanceUid',
  'sopInstanceUid',
  'sopClassUid',
  'modality',
  'imageType',
  'seriesNumber',
  'instanceNumber',
  'frameOfReferenceUid',
  'seriesDescription',
  'convolutionKernel',
  'imagePositionPatient',
  'imageOrientationPatient',
  'slicePosition',
  'rows',
  'columns',
  'pixelSpacing',
  'sliceThickness',
  'rescaleSlope',
  'rescaleIntercept',
  'photometricInterpretation',
  'bitsStored',
  'pixelRepresentation',
  'numberOfFrames',
  'transferSyntaxUid',
  'fileSha256',
  'fileSize',
] as const;
export const protectedSeriesColumns = [
  'id',
  'studyId',
  'seriesInstanceUid',
  'seriesNumber',
  'seriesDescription',
  'modality',
  'imageType',
  'frameOfReferenceUid',
  'convolutionKernel',
  'sliceThickness',
  'createdAt',
] as const;
export const protectedStudyColumns = [
  'id',
  'patientId',
  'studyInstanceUid',
  'studyDate',
  'studyTime',
  'createdAt',
] as const;

const quoted = (fields: readonly string[]) =>
  fields.map((field) => `"${field}"`).join(', ');
const array = (fields: readonly string[]) =>
  `ARRAY[${fields.map((field) => `'${field}'`).join(', ')}]::text[]`;

/**
 * The statement trigger runs before UPDATE/DELETE takes its target row lock.
 * A waiting advisory lock there could invert Image -> Series against publication.
 * A failed try-lock aborts promptly; a holder keeps the existing import key to
 * transaction end. E.3B and legacy ingestion already acquire this key first.
 */
const upSql = `
CREATE FUNCTION project_physical_write_serial() RETURNS trigger AS $serial$
BEGIN
  IF NOT pg_try_advisory_xact_lock(4352001::bigint) THEN
    RAISE EXCEPTION 'Physical DICOM write is temporarily locked'
      USING ERRCODE = '55P03', CONSTRAINT = 'project_physical_write_serial';
  END IF;
  RETURN NULL;
END;
$serial$ LANGUAGE plpgsql;

CREATE FUNCTION project_linked_physical_immutable() RETURNS trigger AS $guard$
DECLARE
  fields text[];
  changed boolean;
  linked boolean;
BEGIN
  IF TG_TABLE_NAME = 'patients_images' THEN
    IF TG_OP = 'UPDATE' THEN
      fields := ${array(protectedImageColumns)};
      SELECT coalesce(bool_or(to_jsonb(NEW)->field IS DISTINCT FROM to_jsonb(OLD)->field), false)
        INTO changed FROM unnest(fields) AS field;
      IF NOT changed THEN RETURN NEW; END IF;
    END IF;
    -- FOR SHARE conflicts with membership's no-op Series UPDATE. NOWAIT
    -- prevents an Image-row -> Series wait cycle with E.3B's Series -> Image.
    IF TG_OP = 'INSERT' THEN
      PERFORM id FROM series WHERE id = NEW."seriesId" FOR SHARE NOWAIT;
      SELECT EXISTS(SELECT 1 FROM project_series WHERE "seriesId" = NEW."seriesId") INTO linked;
    ELSIF TG_OP = 'DELETE' THEN
      PERFORM id FROM series WHERE id = OLD."seriesId" FOR SHARE NOWAIT;
      SELECT EXISTS(SELECT 1 FROM project_series WHERE "seriesId" = OLD."seriesId") INTO linked;
    ELSE
      PERFORM id FROM series WHERE id IN (OLD."seriesId", NEW."seriesId") ORDER BY id FOR SHARE NOWAIT;
      SELECT EXISTS(SELECT 1 FROM project_series WHERE "seriesId" IN (OLD."seriesId", NEW."seriesId")) INTO linked;
    END IF;
  ELSIF TG_TABLE_NAME = 'series' THEN
    fields := ${array(protectedSeriesColumns)};
    SELECT coalesce(bool_or(to_jsonb(NEW)->field IS DISTINCT FROM to_jsonb(OLD)->field), false)
      INTO changed FROM unnest(fields) AS field;
    IF NOT changed THEN RETURN NEW; END IF;
    SELECT EXISTS(SELECT 1 FROM project_series WHERE "seriesId" IN (OLD.id, NEW.id)) INTO linked;
  ELSIF TG_TABLE_NAME = 'studies' THEN
    fields := ${array(protectedStudyColumns)};
    SELECT coalesce(bool_or(to_jsonb(NEW)->field IS DISTINCT FROM to_jsonb(OLD)->field), false)
      INTO changed FROM unnest(fields) AS field;
    IF NOT changed THEN RETURN NEW; END IF;
    SELECT EXISTS(SELECT 1 FROM series s JOIN project_series ps ON ps."seriesId" = s.id
      WHERE s."studyId" IN (OLD.id, NEW.id)) INTO linked;
  ELSIF TG_TABLE_NAME = 'patients' THEN
    IF NEW.id IS NOT DISTINCT FROM OLD.id THEN RETURN NEW; END IF;
    SELECT EXISTS(SELECT 1 FROM studies st JOIN series s ON s."studyId" = st.id
      JOIN project_series ps ON ps."seriesId" = s.id WHERE st."patientId" IN (OLD.id, NEW.id)) INTO linked;
  ELSE
    RAISE EXCEPTION 'Unexpected physical guard table';
  END IF;
  IF linked THEN
    RAISE EXCEPTION 'Project-linked physical DICOM is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'project_linked_physical_immutable';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$guard$ LANGUAGE plpgsql;

CREATE FUNCTION project_physical_no_truncate() RETURNS trigger AS $truncate$
BEGIN
  IF NOT pg_try_advisory_xact_lock(4352001::bigint) THEN
    RAISE EXCEPTION 'Physical DICOM write is temporarily locked'
      USING ERRCODE = '55P03', CONSTRAINT = 'project_physical_write_serial';
  END IF;
  -- TRUNCATE has no row trigger. An old REPEATABLE READ snapshot could miss
  -- a membership committed while the table lock was awaited.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Physical DICOM truncate requires a current snapshot'
      USING ERRCODE = '40001', CONSTRAINT = 'project_physical_no_truncate';
  END IF;
  IF EXISTS(SELECT 1 FROM project_series) THEN
    RAISE EXCEPTION 'Project-linked physical DICOM cannot be truncated'
      USING ERRCODE = '23514', CONSTRAINT = 'project_physical_no_truncate';
  END IF;
  RETURN NULL;
END;
$truncate$ LANGUAGE plpgsql;

CREATE TRIGGER project_series_insert_serial BEFORE INSERT ON project_series
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_write_serial();
CREATE TRIGGER images_insert_serial BEFORE INSERT ON patients_images
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_write_serial();
CREATE TRIGGER images_update_serial BEFORE UPDATE OF ${quoted(
  protectedImageColumns
)} ON patients_images
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_write_serial();
CREATE TRIGGER images_delete_serial BEFORE DELETE ON patients_images
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_write_serial();
CREATE TRIGGER series_update_serial BEFORE UPDATE OF ${quoted(
  protectedSeriesColumns
)} ON series
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_write_serial();
CREATE TRIGGER studies_update_serial BEFORE UPDATE OF ${quoted(
  protectedStudyColumns
)} ON studies
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_write_serial();
CREATE TRIGGER patients_id_update_serial BEFORE UPDATE OF id ON patients
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_write_serial();

CREATE TRIGGER images_insert_immutable BEFORE INSERT ON patients_images
  FOR EACH ROW EXECUTE FUNCTION project_linked_physical_immutable();
CREATE TRIGGER images_update_immutable BEFORE UPDATE OF ${quoted(
  protectedImageColumns
)} ON patients_images
  FOR EACH ROW EXECUTE FUNCTION project_linked_physical_immutable();
CREATE TRIGGER images_delete_immutable BEFORE DELETE ON patients_images
  FOR EACH ROW EXECUTE FUNCTION project_linked_physical_immutable();
CREATE TRIGGER series_update_immutable BEFORE UPDATE OF ${quoted(
  protectedSeriesColumns
)} ON series
  FOR EACH ROW EXECUTE FUNCTION project_linked_physical_immutable();
CREATE TRIGGER studies_update_immutable BEFORE UPDATE OF ${quoted(
  protectedStudyColumns
)} ON studies
  FOR EACH ROW EXECUTE FUNCTION project_linked_physical_immutable();
CREATE TRIGGER patients_id_update_immutable BEFORE UPDATE OF id ON patients
  FOR EACH ROW EXECUTE FUNCTION project_linked_physical_immutable();

CREATE TRIGGER project_series_truncate_immutable BEFORE TRUNCATE ON project_series
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_no_truncate();
CREATE TRIGGER images_truncate_immutable BEFORE TRUNCATE ON patients_images
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_no_truncate();
CREATE TRIGGER series_truncate_immutable BEFORE TRUNCATE ON series
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_no_truncate();
CREATE TRIGGER studies_truncate_immutable BEFORE TRUNCATE ON studies
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_no_truncate();
CREATE TRIGGER patients_truncate_immutable BEFORE TRUNCATE ON patients
  FOR EACH STATEMENT EXECUTE FUNCTION project_physical_no_truncate();

DO $pin$
DECLARE physical_schema text := current_schema();
BEGIN
  IF physical_schema IS NULL THEN RAISE EXCEPTION 'Physical guard migration requires a schema'; END IF;
  EXECUTE format('ALTER FUNCTION %I.project_physical_write_serial() SET search_path = pg_catalog, %I, pg_temp', physical_schema, physical_schema);
  EXECUTE format('ALTER FUNCTION %I.project_linked_physical_immutable() SET search_path = pg_catalog, %I, pg_temp', physical_schema, physical_schema);
  EXECUTE format('ALTER FUNCTION %I.project_physical_no_truncate() SET search_path = pg_catalog, %I, pg_temp', physical_schema, physical_schema);
END;
$pin$;
`;

export const projectLinkedPhysicalImmutabilityMigration: Migration = {
  name: '202612190000-project-linked-physical-immutability',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  // No down: removing the guard would reopen mutation of published clinical evidence.
};
