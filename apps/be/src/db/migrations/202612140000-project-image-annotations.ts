import { QueryTypes } from 'sequelize';
import type { Migration } from './types';

/**
 * Issue #81 Phase 81.2a: persisted DICOM annotations (DESIGN-81.md §5).
 *
 * Migration-owned, like the #98/#99 project tables: Sequelize cannot express
 * the composite FKs, the representation CHECK or the invariant triggers.
 * Additive only: no existing table, row or constraint changes.
 *
 * Invariants (DESIGN-81.md §5.2), enforced here for direct SQL too:
 *  I1  identity fields never change (id, projectId, seriesId, patientImageId,
 *      ownerId, imageSha256, kind, schemaVersion, createdAt): F10 includes kind.
 *  I2  annotation rows are never deleted or truncated (tombstones only).
 *  I3  revision changes only by +1; every content change needs that +1; each
 *      committed revision has exactly one ledger step row (deferred check).
 *  I4  a row is created only with its 'created' ledger row (deferred check).
 *  I5  the ledger is append-only.
 *  I6  a ledger row's owner and scope are its annotation's.
 *  I7  deleted <=> deletedAt; purged => deleted, purgedAt, representation NULL;
 *      not purged => representation present (CHECKs).
 *  I8  only an authorized purge of a tombstone clears the representation
 *      (transaction-local childbex.annotation_purge = 'authorized').
 *  I9  a purged row never changes again (no restore after purge).
 *  I10 the bound file is the image's file at write time: a create, and every
 *      new revision that leaves the row live (update, restore), requires the
 *      image's stored fileSha256 to equal the row's imageSha256 (image row
 *      FOR SHARE). A tombstone (delete) and a purge do not: the file may
 *      legitimately change later, and the list then reports imageChanged.
 *      The API checks the same first (409 IMAGE_VERSION_MISMATCH /
 *      IMAGE_CHANGED); this trigger is the direct-SQL backstop (81.2b).
 *
 * Rollback (Phase 81.2b, owner-approved): `down` succeeds only while both
 * tables are empty (no row at all, tombstones and purged rows included).
 * It locks both tables ACCESS EXCLUSIVE, checks, and drops only this
 * migration's own objects by name (no CASCADE), in one transaction; a
 * refusal changes nothing and keeps the migration recorded.
 *
 * The ledger stores no representation, geometry or note text: only the
 * SHA-256 of the canonical request (OD-10, OD-18). No purge job exists
 * (OD-9: 90 days, separately authorized procedure, DESIGN §10.3).
 */
const upSql = `
CREATE FUNCTION project_annotation_representation_valid(r jsonb, k text, v smallint)
RETURNS boolean AS $$
DECLARE
  img jsonb; geo jsonb; lab jsonb; sty jsonb; pts jsonb; pos jsonb; p jsonb;
  uid text := '^(0|[1-9][0-9]*)([.](0|[1-9][0-9]*))*$';
BEGIN
  IF jsonb_typeof(r) IS DISTINCT FROM 'object' OR octet_length(r::text) > 8192 THEN RETURN false; END IF;
  IF NOT (r ?& ARRAY['schemaVersion','kind','image','geometry','label','style'])
     OR (SELECT count(*) FROM jsonb_object_keys(r)) <> 6 THEN RETURN false; END IF;
  IF jsonb_typeof(r->'schemaVersion') <> 'number' OR (r->>'schemaVersion') <> v::text THEN RETURN false; END IF;
  IF jsonb_typeof(r->'kind') <> 'string' OR (r->>'kind') <> k THEN RETURN false; END IF;
  img := r->'image'; geo := r->'geometry'; lab := r->'label'; sty := r->'style';
  IF jsonb_typeof(img) <> 'object' OR NOT (img ?& ARRAY['sopInstanceUid','sopClassUid','frame'])
     OR (SELECT count(*) FROM jsonb_object_keys(img)) <> 3
     OR jsonb_typeof(img->'sopInstanceUid') <> 'string' OR jsonb_typeof(img->'sopClassUid') <> 'string'
     OR jsonb_typeof(img->'frame') <> 'null'
     OR char_length(img->>'sopInstanceUid') > 64 OR char_length(img->>'sopClassUid') > 64
     OR (img->>'sopInstanceUid') !~ uid OR (img->>'sopClassUid') !~ uid THEN RETURN false; END IF;
  IF jsonb_typeof(geo) <> 'object' OR NOT (geo ? 'points') OR (SELECT count(*) FROM jsonb_object_keys(geo)) <> 1 THEN RETURN false; END IF;
  pts := geo->'points';
  IF jsonb_typeof(pts) <> 'array' OR jsonb_array_length(pts) <> 2 THEN RETURN false; END IF;
  FOR p IN SELECT value FROM jsonb_array_elements(pts) LOOP
    IF jsonb_typeof(p) <> 'array' OR jsonb_array_length(p) <> 2
       OR jsonb_typeof(p->0) <> 'number' OR jsonb_typeof(p->1) <> 'number' THEN RETURN false; END IF;
  END LOOP;
  IF k = 'rectangle' AND ((pts->0->>0)::numeric > (pts->1->>0)::numeric OR (pts->0->>1)::numeric > (pts->1->>1)::numeric) THEN
    RETURN false;
  END IF;
  IF jsonb_typeof(lab) <> 'object' OR NOT (lab ?& ARRAY['expression','position'])
     OR (SELECT count(*) FROM jsonb_object_keys(lab)) <> 2
     OR jsonb_typeof(lab->'expression') <> 'string' OR char_length(lab->>'expression') > 1000
     OR (lab->>'expression') ~ '[\\x01-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]' THEN RETURN false; END IF;
  pos := lab->'position';
  IF jsonb_typeof(pos) <> 'null' AND (jsonb_typeof(pos) <> 'array' OR jsonb_array_length(pos) <> 2
     OR jsonb_typeof(pos->0) <> 'number' OR jsonb_typeof(pos->1) <> 'number') THEN RETURN false; END IF;
  IF jsonb_typeof(sty) <> 'object' OR NOT (sty ? 'colour') OR (SELECT count(*) FROM jsonb_object_keys(sty)) <> 1
     OR jsonb_typeof(sty->'colour') <> 'string' OR (sty->>'colour') !~ '^#[0-9a-f]{6}$' THEN RETURN false; END IF;
  RETURN true;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

CREATE TABLE project_image_annotations (
  id uuid NOT NULL,
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "patientImageId" uuid NOT NULL,
  "ownerId" varchar(255) NOT NULL,
  "imageSha256" char(64) NOT NULL,
  revision integer NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  purged boolean NOT NULL DEFAULT false,
  "schemaVersion" smallint NOT NULL,
  kind varchar(16) NOT NULL,
  representation jsonb,
  "imageFingerprint" varchar(67) NOT NULL,
  "calibrationBasis" varchar(32),
  "createdAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL,
  "deletedAt" timestamptz,
  "purgedAt" timestamptz,
  CONSTRAINT project_image_annotations_pkey PRIMARY KEY (id),
  CONSTRAINT pia_project_series_fk FOREIGN KEY ("projectId", "seriesId")
    REFERENCES project_series ("projectId", "seriesId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT pia_series_image_fk FOREIGN KEY ("seriesId", "patientImageId")
    REFERENCES patients_images ("seriesId", id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT pia_owner CHECK (char_length("ownerId") > 0),
  CONSTRAINT pia_image_sha256 CHECK ("imageSha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT pia_revision CHECK (revision >= 1),
  CONSTRAINT pia_schema_version CHECK ("schemaVersion" = 1),
  CONSTRAINT pia_kind CHECK (kind IN ('ruler', 'rectangle')),
  CONSTRAINT pia_fingerprint CHECK ("imageFingerprint" ~ '^v1:[0-9a-f]{64}$'),
  CONSTRAINT pia_calibration_basis CHECK ("calibrationBasis" IS NULL OR "calibrationBasis" ~ '^[A-Za-z0-9_.:-]{1,32}$'),
  CONSTRAINT pia_representation CHECK (
    representation IS NULL OR project_annotation_representation_valid(representation, kind, "schemaVersion")),
  CONSTRAINT pia_deleted_at CHECK (deleted = ("deletedAt" IS NOT NULL)),
  CONSTRAINT pia_purge CHECK (
    (NOT purged AND "purgedAt" IS NULL AND representation IS NOT NULL)
    OR (purged AND deleted AND "purgedAt" IS NOT NULL AND representation IS NULL))
);
CREATE INDEX pia_owner_series_live ON project_image_annotations ("projectId", "seriesId", "ownerId") WHERE NOT deleted;
CREATE INDEX pia_image ON project_image_annotations ("patientImageId");
CREATE INDEX pia_purge_due ON project_image_annotations ("deletedAt") WHERE deleted AND NOT purged;

CREATE TABLE project_image_annotation_mutations (
  id bigint GENERATED ALWAYS AS IDENTITY,
  "annotationId" uuid NOT NULL,
  "mutationId" uuid,
  "ownerId" varchar(255) NOT NULL,
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "actorId" varchar(255) NOT NULL,
  action varchar(16) NOT NULL,
  "revisionBefore" integer NOT NULL,
  "revisionAfter" integer NOT NULL,
  "resultDeleted" boolean NOT NULL,
  "requestHash" char(64),
  "responseStatus" smallint NOT NULL,
  "createdAt" timestamptz NOT NULL,
  CONSTRAINT project_image_annotation_mutations_pkey PRIMARY KEY (id),
  CONSTRAINT piam_annotation_fk FOREIGN KEY ("annotationId")
    REFERENCES project_image_annotations (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT piam_key UNIQUE ("annotationId", "mutationId"),
  CONSTRAINT piam_action CHECK (action IN ('created', 'updated', 'deleted', 'restored', 'unchanged', 'purged')),
  CONSTRAINT piam_revisions CHECK ("revisionBefore" >= 0 AND "revisionAfter" >= 1),
  CONSTRAINT piam_step CHECK (
    (action IN ('created', 'updated', 'deleted', 'restored') AND "revisionAfter" = "revisionBefore" + 1)
    OR (action IN ('unchanged', 'purged') AND "revisionAfter" = "revisionBefore")),
  CONSTRAINT piam_created CHECK ((action = 'created') = ("revisionBefore" = 0)),
  CONSTRAINT piam_result CHECK (
    (action IN ('created', 'updated', 'restored') AND NOT "resultDeleted")
    OR (action IN ('deleted', 'purged') AND "resultDeleted")
    OR action = 'unchanged'),
  CONSTRAINT piam_status CHECK (("responseStatus" = 201) = (action = 'created') AND "responseStatus" IN (200, 201)),
  CONSTRAINT piam_mutation CHECK (
    (action = 'purged') = ("mutationId" IS NULL) AND (action = 'purged') = ("requestHash" IS NULL)),
  CONSTRAINT piam_request_hash CHECK ("requestHash" IS NULL OR "requestHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT piam_actor CHECK (action = 'purged' OR "actorId" = "ownerId")
);
CREATE UNIQUE INDEX piam_revision ON project_image_annotation_mutations ("annotationId", "revisionAfter")
  WHERE action IN ('created', 'updated', 'deleted', 'restored');

-- I1, I3 (step), I8, I9 on every row update.
CREATE FUNCTION project_annotation_update_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.purged THEN
    RAISE EXCEPTION 'A purged annotation never changes'
      USING ERRCODE = '23514', CONSTRAINT = 'pia_purged_final';
  END IF;
  IF NEW.id <> OLD.id OR NEW."projectId" <> OLD."projectId" OR NEW."seriesId" <> OLD."seriesId"
     OR NEW."patientImageId" <> OLD."patientImageId" OR NEW."ownerId" <> OLD."ownerId"
     OR NEW."imageSha256" <> OLD."imageSha256" OR NEW.kind <> OLD.kind
     OR NEW."schemaVersion" <> OLD."schemaVersion" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Annotation identity is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'pia_identity_immutable';
  END IF;
  IF NEW.purged THEN
    IF current_setting('childbex.annotation_purge', true) IS DISTINCT FROM 'authorized' OR NOT OLD.deleted
       OR NEW.revision <> OLD.revision OR NOT NEW.deleted
       OR NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt"
       OR NEW."imageFingerprint" <> OLD."imageFingerprint"
       OR NEW."calibrationBasis" IS DISTINCT FROM OLD."calibrationBasis" THEN
      RAISE EXCEPTION 'Only an authorized retention purge of a tombstone may clear an annotation'
        USING ERRCODE = '23514', CONSTRAINT = 'pia_purge_authorized';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.revision <> OLD.revision AND NEW.revision <> OLD.revision + 1 THEN
    RAISE EXCEPTION 'Annotation revision changes only by one'
      USING ERRCODE = '23514', CONSTRAINT = 'pia_revision_step';
  END IF;
  IF NEW.revision = OLD.revision AND (
       NEW.representation IS DISTINCT FROM OLD.representation OR NEW.deleted <> OLD.deleted
       OR NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt"
       OR NEW."imageFingerprint" <> OLD."imageFingerprint"
       OR NEW."calibrationBasis" IS DISTINCT FROM OLD."calibrationBasis") THEN
    RAISE EXCEPTION 'An annotation change requires a new revision'
      USING ERRCODE = '23514', CONSTRAINT = 'pia_revision_required';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_image_annotations_update_guard
  BEFORE UPDATE ON project_image_annotations
  FOR EACH ROW EXECUTE FUNCTION project_annotation_update_guard();

-- I10: a live write is bound to the image's current file.
CREATE FUNCTION project_annotation_image_version() RETURNS trigger AS $$
BEGIN
  IF NOT NEW.deleted AND (TG_OP = 'INSERT' OR NEW.revision <> OLD.revision) THEN
    PERFORM 1 FROM patients_images
      WHERE id = NEW."patientImageId" AND "seriesId" = NEW."seriesId"
        AND "fileSha256" = NEW."imageSha256"
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'An annotation is written only on the image file it is bound to'
        USING ERRCODE = '23514', CONSTRAINT = 'pia_image_version';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_image_annotations_image_version
  BEFORE INSERT OR UPDATE ON project_image_annotations
  FOR EACH ROW EXECUTE FUNCTION project_annotation_image_version();

-- I2 / I5: no deletion of annotations, no change of the ledger.
CREATE FUNCTION project_annotation_no_delete() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Annotations are tombstoned, never deleted'
    USING ERRCODE = '23514', CONSTRAINT = 'pia_no_delete';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_image_annotations_no_delete
  BEFORE DELETE ON project_image_annotations
  FOR EACH ROW EXECUTE FUNCTION project_annotation_no_delete();
CREATE TRIGGER project_image_annotations_no_truncate
  BEFORE TRUNCATE ON project_image_annotations
  FOR EACH STATEMENT EXECUTE FUNCTION project_annotation_no_delete();

CREATE FUNCTION project_annotation_ledger_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'The annotation mutation ledger is append-only'
    USING ERRCODE = '23514', CONSTRAINT = 'piam_append_only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_image_annotation_mutations_immutable
  BEFORE UPDATE OR DELETE ON project_image_annotation_mutations
  FOR EACH ROW EXECUTE FUNCTION project_annotation_ledger_immutable();
CREATE TRIGGER project_image_annotation_mutations_no_truncate
  BEFORE TRUNCATE ON project_image_annotation_mutations
  FOR EACH STATEMENT EXECUTE FUNCTION project_annotation_ledger_immutable();

-- I6: a ledger row's owner and scope are its annotation's.
CREATE FUNCTION project_annotation_ledger_scope() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM project_image_annotations a
    WHERE a.id = NEW."annotationId" AND a."ownerId" = NEW."ownerId"
      AND a."projectId" = NEW."projectId" AND a."seriesId" = NEW."seriesId"
  ) THEN
    RAISE EXCEPTION 'Ledger owner and scope must be the annotation''s'
      USING ERRCODE = '23514', CONSTRAINT = 'piam_scope';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_image_annotation_mutations_scope
  BEFORE INSERT ON project_image_annotation_mutations
  FOR EACH ROW EXECUTE FUNCTION project_annotation_ledger_scope();

-- I3 / I4 at commit: the row's revisions are exactly the ledger steps 1..revision,
-- the first is 'created', the last matches the row's deleted state, and a purged
-- row has its 'purged' ledger row. Checked against the committed-to-be state.
CREATE FUNCTION project_annotation_ledger_consistent(annotation uuid) RETURNS void AS $$
DECLARE
  a project_image_annotations%ROWTYPE;
  steps integer; top integer;
BEGIN
  SELECT * INTO a FROM project_image_annotations WHERE id = annotation;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ledger row without annotation'
      USING ERRCODE = '23514', CONSTRAINT = 'piam_consistent';
  END IF;
  SELECT count(*), max("revisionAfter") INTO steps, top
  FROM project_image_annotation_mutations
  WHERE "annotationId" = annotation AND action IN ('created', 'updated', 'deleted', 'restored');
  IF steps <> a.revision OR top IS DISTINCT FROM a.revision
     OR NOT EXISTS (SELECT 1 FROM project_image_annotation_mutations
                    WHERE "annotationId" = annotation AND action = 'created' AND "revisionAfter" = 1)
     OR NOT EXISTS (SELECT 1 FROM project_image_annotation_mutations
                    WHERE "annotationId" = annotation AND "revisionAfter" = a.revision
                      AND action IN ('created', 'updated', 'deleted', 'restored')
                      AND "resultDeleted" = a.deleted)
     OR EXISTS (SELECT 1 FROM project_image_annotation_mutations
                WHERE "annotationId" = annotation AND action IN ('unchanged', 'purged')
                  AND "revisionAfter" > a.revision)
     OR (a.purged <> EXISTS (SELECT 1 FROM project_image_annotation_mutations
                             WHERE "annotationId" = annotation AND action = 'purged')) THEN
    RAISE EXCEPTION 'Annotation revision and mutation ledger are inconsistent'
      USING ERRCODE = '23514', CONSTRAINT = 'piam_consistent';
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION project_annotation_row_consistent() RETURNS trigger AS $$
BEGIN
  PERFORM project_annotation_ledger_consistent(NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER project_image_annotations_ledger_consistent
  AFTER INSERT OR UPDATE ON project_image_annotations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION project_annotation_row_consistent();

CREATE FUNCTION project_annotation_mutation_consistent() RETURNS trigger AS $$
BEGIN
  PERFORM project_annotation_ledger_consistent(NEW."annotationId");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER project_image_annotation_mutations_consistent
  AFTER INSERT ON project_image_annotation_mutations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION project_annotation_mutation_consistent();
`;

/** This migration's own objects, dropped by name only (never CASCADE). */
const downSql = `
DROP TABLE project_image_annotation_mutations;
DROP TABLE project_image_annotations;
DROP FUNCTION project_annotation_mutation_consistent();
DROP FUNCTION project_annotation_row_consistent();
DROP FUNCTION project_annotation_ledger_consistent(uuid);
DROP FUNCTION project_annotation_ledger_scope();
DROP FUNCTION project_annotation_ledger_immutable();
DROP FUNCTION project_annotation_no_delete();
DROP FUNCTION project_annotation_image_version();
DROP FUNCTION project_annotation_update_guard();
DROP FUNCTION project_annotation_representation_valid(jsonb, text, smallint);
`;

/** Refused rollback: annotation data (live, tombstoned or purged) or history exists. */
export class AnnotationRollbackRefusedError extends Error {
  constructor() {
    super(
      'Migration "202612140000-project-image-annotations" cannot be reverted: ' +
        'annotation rows or mutation history exist (it would lose clinical working data).'
    );
    this.name = 'AnnotationRollbackRefusedError';
  }
}

export const projectImageAnnotationsMigration: Migration = {
  name: '202612140000-project-image-annotations',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  /**
   * Only while both tables are empty (DESIGN-81.md §13, Phase 81.2b). The
   * ACCESS EXCLUSIVE locks are taken before the emptiness check, so no write
   * can commit between the check and the drop; a writer that already holds
   * a lock makes this fail on lock_timeout instead (nothing changed).
   */
  async down({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(
        'LOCK TABLE project_image_annotations, project_image_annotation_mutations IN ACCESS EXCLUSIVE MODE',
        { transaction }
      );
      const [{ data }] = await sequelize.query<{ data: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM project_image_annotations)
             OR EXISTS (SELECT 1 FROM project_image_annotation_mutations) AS data`,
        { type: QueryTypes.SELECT, transaction }
      );
      if (data) throw new AnnotationRollbackRefusedError();
      await sequelize.query(downSql, { transaction });
    });
  },
};
