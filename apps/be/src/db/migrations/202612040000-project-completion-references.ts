import type { Migration } from './types';

/**
 * Issue #98, phase 98.1A.1: close the array referential-integrity gap without
 * changing any clinical completion row. Each imageId in a Series completion
 * gets a normalized reference with a composite FK to the physical image.
 * PostgreSQL's FK row locks serialize completion inserts with image deletion
 * and Series reassignment, including transactions that race at commit.
 *
 * Existing completion rows are copied into the reference table in the same
 * transaction. Invalid/empty historical sets fail the migration for manual
 * investigation; no completion or review event is rewritten or fabricated.
 */
const upSql = `
ALTER TABLE project_series
  ADD CONSTRAINT project_series_actor_required
  CHECK (
    ("addedById" IS NULL AND "addedByName" IS NULL
      AND provenance = 'historical_backfill')
    OR ("addedById" IS NOT NULL AND "addedByName" IS NOT NULL
      AND length(btrim("addedById")) > 0
      AND length(btrim("addedByName")) > 0)
  );

ALTER TABLE project_series_review_completions
  ADD CONSTRAINT project_series_review_completions_nonempty
    CHECK (cardinality("imageIds") > 0),
  ADD CONSTRAINT project_series_review_completions_identity_unique
    UNIQUE (id, "projectId", "seriesId");

CREATE TABLE project_series_completion_images (
  "completionId" uuid NOT NULL,
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "patientImageId" uuid NOT NULL,
  CONSTRAINT project_series_completion_images_pkey
    PRIMARY KEY ("completionId", "patientImageId"),
  CONSTRAINT project_series_completion_images_completion_fk
    FOREIGN KEY ("completionId", "projectId", "seriesId")
    REFERENCES project_series_review_completions (id, "projectId", "seriesId")
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_series_completion_images_image_fk
    FOREIGN KEY ("seriesId", "patientImageId")
    REFERENCES patients_images ("seriesId", id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE INDEX project_series_completion_images_image
  ON project_series_completion_images ("seriesId", "patientImageId");

-- Existing project completions, if any, keep their IDs and all clinical
-- fields. These are reference rows, not new clinical review events.
INSERT INTO project_series_completion_images
  ("completionId", "projectId", "seriesId", "patientImageId")
SELECT c.id, c."projectId", c."seriesId", image_id
FROM project_series_review_completions c,
     unnest(c."imageIds") AS image_id;

-- The parent completion is immutable. Require any direct reference insert to
-- name an image already present in its recorded array; the parent's insert
-- trigger below supplies exactly one row per image.
CREATE FUNCTION project_completion_reference_insert_guard() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM project_series_review_completions c
    WHERE c.id = NEW."completionId"
      AND c."projectId" = NEW."projectId"
      AND c."seriesId" = NEW."seriesId"
      AND NEW."patientImageId" = ANY(c."imageIds")
  ) THEN
    RAISE EXCEPTION 'Completion image reference is absent from imageIds'
      USING ERRCODE = '23514',
            CONSTRAINT = 'project_series_completion_images_array_membership';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_completion_reference_insert_guard_trigger
  BEFORE INSERT ON project_series_completion_images
  FOR EACH ROW EXECUTE FUNCTION project_completion_reference_insert_guard();

CREATE TRIGGER project_completion_references_immutable
  BEFORE UPDATE OR DELETE ON project_series_completion_images
  FOR EACH ROW EXECUTE FUNCTION project_review_history_immutable();
CREATE TRIGGER project_completion_references_no_truncate
  BEFORE TRUNCATE ON project_series_completion_images
  FOR EACH STATEMENT EXECUTE FUNCTION project_review_history_immutable();

-- TRUNCATE does not fire row-level DELETE triggers. Close that bypass for all
-- immutable project records, including tables created by the foundation.
CREATE TRIGGER research_projects_no_truncate
  BEFORE TRUNCATE ON research_projects
  FOR EACH STATEMENT EXECUTE FUNCTION research_project_no_delete();
CREATE TRIGGER project_series_no_truncate
  BEFORE TRUNCATE ON project_series
  FOR EACH STATEMENT EXECUTE FUNCTION project_series_no_detach();
CREATE TRIGGER project_vote_events_no_truncate
  BEFORE TRUNCATE ON project_image_review_vote_events
  FOR EACH STATEMENT EXECUTE FUNCTION project_review_history_immutable();
CREATE TRIGGER project_series_completions_no_truncate
  BEFORE TRUNCATE ON project_series_review_completions
  FOR EACH STATEMENT EXECUTE FUNCTION project_review_history_immutable();
CREATE TRIGGER project_image_completions_no_truncate
  BEFORE TRUNCATE ON project_image_review_completions
  FOR EACH STATEMENT EXECUTE FUNCTION project_review_history_immutable();
CREATE TRIGGER project_resolutions_no_truncate
  BEFORE TRUNCATE ON project_image_review_resolutions
  FOR EACH STATEMENT EXECUTE FUNCTION project_review_history_immutable();

CREATE FUNCTION project_completion_create_references() RETURNS trigger AS $$
BEGIN
  INSERT INTO project_series_completion_images
    ("completionId", "projectId", "seriesId", "patientImageId")
  SELECT NEW.id, NEW."projectId", NEW."seriesId", image_id
  FROM unnest(NEW."imageIds") AS image_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_completion_create_references_trigger
  AFTER INSERT ON project_series_review_completions
  FOR EACH ROW EXECUTE FUNCTION project_completion_create_references();
`;

export const projectCompletionReferencesMigration: Migration = {
  name: '202612040000-project-completion-references',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  // No down: dropping references would reopen deletion of images recorded in
  // immutable clinical completion history.
};
