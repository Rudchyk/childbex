import type { Migration } from './types';

/** Durable project import intent. No Patient/Series FK is added: NEW reserves a
 * Patient ID, and an uncommitted intent must not change legacy deletion rules. */
const upSql = `
CREATE TABLE project_imports (
  "uploadId" uuid PRIMARY KEY,
  "sessionVersion" smallint NOT NULL DEFAULT 3 CHECK ("sessionVersion" = 3),
  "storageId" uuid NOT NULL,
  "projectId" uuid NOT NULL REFERENCES research_projects(id) ON DELETE RESTRICT,
  "actorId" varchar(255) NOT NULL CHECK (length(btrim("actorId")) > 0),
  "actorName" varchar(255) NOT NULL CHECK (length(btrim("actorName")) > 0),
  "targetKind" varchar(8) NOT NULL CHECK ("targetKind" IN ('NEW', 'EXISTING')),
  "patientId" uuid NOT NULL,
  "newPatientName" varchar(255),
  "newPatientSlug" varchar(255),
  "newPatientNotes" text,
  "declaredSize" bigint NOT NULL CHECK ("declaredSize" > 0),
  "archiveExtension" varchar(8) NOT NULL
    CHECK ("archiveExtension" IN ('.zip', '.tar', '.tar.gz', '.tar.bz2', '.tar.xz')),
  "archiveSha256" char(64) CHECK ("archiveSha256" ~ '^[0-9a-f]{64}$'),
  state varchar(16) NOT NULL CHECK (state IN
    ('PENDING', 'HASH_BOUND', 'COMMITTED', 'CANCELLED', 'EXPIRED', 'REJECTED')),
  "receiptImportedImages" integer CHECK ("receiptImportedImages" >= 0),
  "receiptReusedImages" integer CHECK ("receiptReusedImages" >= 0),
  "receiptSeriesCount" integer CHECK ("receiptSeriesCount" > 0),
  "receiptBrokenImages" integer CHECK ("receiptBrokenImages" >= 0),
  "receiptSkippedFiles" integer CHECK ("receiptSkippedFiles" >= 0),
  "archiveStorageKey" text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "expiresAt" timestamptz NOT NULL,
  "hashBoundAt" timestamptz,
  "committedAt" timestamptz,
  "closedAt" timestamptz,
  CONSTRAINT project_import_target_shape CHECK
    ("targetKind" <> 'EXISTING' OR
      ("newPatientName" IS NULL AND "newPatientSlug" IS NULL AND "newPatientNotes" IS NULL))
);
CREATE INDEX project_imports_owner_scope ON project_imports ("projectId", "actorId", state);
CREATE INDEX project_imports_orphan_scan ON project_imports ("expiresAt", "uploadId")
  WHERE state IN ('PENDING', 'HASH_BOUND');

CREATE TABLE project_import_series (
  "uploadId" uuid NOT NULL REFERENCES project_imports("uploadId") ON DELETE RESTRICT,
  "seriesId" uuid NOT NULL,
  disposition varchar(32) NOT NULL CHECK (disposition IN
    ('CREATED', 'REUSED_ALREADY_MEMBER', 'REUSED_MEMBERSHIP_ADDED')),
  provenance varchar(32) CHECK (provenance IN ('initial', 'archive_add')),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("uploadId", "seriesId"),
  CONSTRAINT project_import_series_provenance CHECK
    ((disposition = 'CREATED' AND provenance IS NOT DISTINCT FROM 'initial') OR
     (disposition = 'REUSED_MEMBERSHIP_ADDED' AND provenance IS NOT DISTINCT FROM 'archive_add') OR
     (disposition = 'REUSED_ALREADY_MEMBER' AND provenance IS NULL))
);

CREATE FUNCTION project_import_protect() RETURNS trigger AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'Project import intent is immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'PENDING' OR NEW."archiveSha256" IS NOT NULL OR
       NEW."hashBoundAt" IS NOT NULL OR NEW."committedAt" IS NOT NULL OR
       NEW."closedAt" IS NOT NULL OR NEW."receiptImportedImages" IS NOT NULL OR
       NEW."receiptReusedImages" IS NOT NULL OR NEW."receiptSeriesCount" IS NOT NULL OR
       NEW."receiptBrokenImages" IS NOT NULL OR NEW."receiptSkippedFiles" IS NOT NULL OR
       NEW."archiveStorageKey" IS NOT NULL THEN
      RAISE EXCEPTION 'Project import must begin pending';
    END IF;
    IF NEW."targetKind" = 'NEW' AND
       (NEW."newPatientName" IS NULL OR length(btrim(NEW."newPatientName")) = 0) THEN
      RAISE EXCEPTION 'New patient intent requires a name';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW."uploadId", NEW."sessionVersion", NEW."storageId", NEW."projectId", NEW."actorId",
      NEW."actorName", NEW."targetKind", NEW."patientId", NEW."declaredSize",
      NEW."archiveExtension", NEW."createdAt") IS DISTINCT FROM
     ROW(OLD."uploadId", OLD."sessionVersion", OLD."storageId", OLD."projectId", OLD."actorId",
      OLD."actorName", OLD."targetKind", OLD."patientId", OLD."declaredSize",
      OLD."archiveExtension", OLD."createdAt") THEN
    RAISE EXCEPTION 'Project import binding is immutable';
  END IF;
  IF NEW."expiresAt" < OLD."expiresAt" THEN
    RAISE EXCEPTION 'Project import expiry cannot move backwards';
  END IF;
  IF OLD."archiveSha256" IS NOT NULL AND
     NEW."archiveSha256" IS DISTINCT FROM OLD."archiveSha256" THEN
    RAISE EXCEPTION 'Project import hash is immutable';
  END IF;
  IF OLD.state IN ('COMMITTED', 'CANCELLED', 'EXPIRED', 'REJECTED') THEN
    RAISE EXCEPTION 'Project import is terminal';
  END IF;
  IF NEW.state <> OLD.state AND NOT (
    (OLD.state = 'PENDING' AND NEW.state IN ('HASH_BOUND', 'CANCELLED', 'EXPIRED')) OR
    (OLD.state = 'HASH_BOUND' AND NEW.state IN
      ('COMMITTED', 'REJECTED', 'CANCELLED', 'EXPIRED'))
  ) THEN
    RAISE EXCEPTION 'Invalid project import transition';
  END IF;
  IF NEW.state = 'PENDING' AND (NEW."archiveSha256" IS NOT NULL OR
      NEW."hashBoundAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Pending project import cannot have a hash';
  END IF;
  IF OLD.state = 'PENDING' AND NEW.state IN ('CANCELLED', 'EXPIRED') AND
      (NEW."archiveSha256" IS NOT NULL OR NEW."hashBoundAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Unverified project import cannot acquire a hash';
  END IF;
  IF NEW.state IN ('HASH_BOUND', 'COMMITTED', 'REJECTED') AND
      (NEW."archiveSha256" IS NULL OR NEW."hashBoundAt" IS NULL) THEN
    RAISE EXCEPTION 'Project import hash is required';
  END IF;
  IF (NEW."archiveSha256" IS NULL) <> (NEW."hashBoundAt" IS NULL) THEN
    RAISE EXCEPTION 'Project import hash and timestamp must agree';
  END IF;
  IF OLD."hashBoundAt" IS NOT NULL AND
     NEW."hashBoundAt" IS DISTINCT FROM OLD."hashBoundAt" THEN
    RAISE EXCEPTION 'Project import hash time is immutable';
  END IF;
  IF NEW.state = 'COMMITTED' THEN
    IF NEW."receiptImportedImages" IS NULL OR NEW."receiptReusedImages" IS NULL OR
       NEW."receiptSeriesCount" IS NULL OR NEW."receiptBrokenImages" IS NULL OR
       NEW."receiptSkippedFiles" IS NULL OR NEW."archiveStorageKey" IS NULL OR
       length(btrim(NEW."archiveStorageKey")) = 0 OR NEW."committedAt" IS NULL THEN
      RAISE EXCEPTION 'Committed project import requires a complete receipt';
    END IF;
  ELSIF NEW."receiptImportedImages" IS NOT NULL OR NEW."receiptReusedImages" IS NOT NULL OR
        NEW."receiptSeriesCount" IS NOT NULL OR NEW."receiptBrokenImages" IS NOT NULL OR
        NEW."receiptSkippedFiles" IS NOT NULL OR NEW."archiveStorageKey" IS NOT NULL OR
        NEW."committedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'Uncommitted project import cannot have a receipt';
  END IF;
  IF NEW.state IN ('COMMITTED', 'CANCELLED', 'EXPIRED', 'REJECTED') THEN
    NEW."newPatientName" := NULL;
    NEW."newPatientSlug" := NULL;
    NEW."newPatientNotes" := NULL;
    IF NEW."closedAt" IS NULL THEN NEW."closedAt" := now(); END IF;
  ELSIF NEW."closedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'Open project import cannot have a close time';
  ELSIF ROW(NEW."newPatientName", NEW."newPatientSlug", NEW."newPatientNotes")
    IS DISTINCT FROM ROW(OLD."newPatientName", OLD."newPatientSlug", OLD."newPatientNotes") THEN
    RAISE EXCEPTION 'Project patient target is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_import_protect_trigger
  BEFORE INSERT OR UPDATE OR DELETE ON project_imports
  FOR EACH ROW EXECUTE FUNCTION project_import_protect();
CREATE TRIGGER project_import_no_truncate
  BEFORE TRUNCATE ON project_imports
  FOR EACH STATEMENT EXECUTE FUNCTION project_import_protect();

CREATE FUNCTION project_import_series_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Project import Series receipt is immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_import_series_immutable_trigger
  BEFORE UPDATE OR DELETE ON project_import_series
  FOR EACH ROW EXECUTE FUNCTION project_import_series_immutable();
CREATE TRIGGER project_import_series_no_truncate
  BEFORE TRUNCATE ON project_import_series
  FOR EACH STATEMENT EXECUTE FUNCTION project_import_series_immutable();

CREATE FUNCTION project_import_receipt_integrity() RETURNS trigger AS $$
DECLARE parent project_imports%ROWTYPE;
DECLARE count_entries integer;
DECLARE count_members integer;
BEGIN
  SELECT * INTO parent FROM project_imports WHERE "uploadId" = NEW."uploadId";
  IF parent.state = 'COMMITTED' THEN
    SELECT count(*)::integer INTO count_entries FROM project_import_series
      WHERE "uploadId" = parent."uploadId";
    IF count_entries <> parent."receiptSeriesCount" THEN
      RAISE EXCEPTION 'Project import receipt Series count mismatch';
    END IF;
    SELECT count(*)::integer INTO count_members
    FROM project_import_series r
    JOIN project_series ps ON ps."projectId" = parent."projectId"
      AND ps."seriesId" = r."seriesId"
    JOIN series se ON se.id = r."seriesId"
    JOIN studies st ON st.id = se."studyId" AND st."patientId" = parent."patientId"
    WHERE r."uploadId" = parent."uploadId";
    IF count_members <> count_entries THEN
      RAISE EXCEPTION 'Project import receipt has unlinked or wrong-patient Series';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM project_import_series
      WHERE "uploadId" = parent."uploadId") THEN
    RAISE EXCEPTION 'Project import Series receipt requires commit';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER project_import_receipt_integrity_parent
  AFTER INSERT OR UPDATE ON project_imports DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION project_import_receipt_integrity();
CREATE CONSTRAINT TRIGGER project_import_receipt_integrity_series
  AFTER INSERT ON project_import_series DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION project_import_receipt_integrity();

-- Functions must resolve only their own schema's tables, never caller TEMP or
-- alternate-schema objects. pg_temp is explicit and last in the path.
DO $set_path$
DECLARE import_schema text := current_schema();
BEGIN
  IF import_schema IS NULL THEN
    RAISE EXCEPTION 'Project import migration requires a current schema';
  END IF;
  EXECUTE format('ALTER FUNCTION %I.project_import_protect() SET search_path = pg_catalog, %I, pg_temp', import_schema, import_schema);
  EXECUTE format('ALTER FUNCTION %I.project_import_series_immutable() SET search_path = pg_catalog, %I, pg_temp', import_schema, import_schema);
  EXECUTE format('ALTER FUNCTION %I.project_import_receipt_integrity() SET search_path = pg_catalog, %I, pg_temp', import_schema, import_schema);
END;
$set_path$;
`;

export const projectImportIntentMigration: Migration = {
  name: '202612180000-project-import-intent',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  // Deliberately no down: a committed receipt must survive ordinary rollback.
};
