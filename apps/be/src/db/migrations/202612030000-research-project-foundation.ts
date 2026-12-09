import type { Migration } from './types';

/**
 * Issue #98, phase 98.1: additive project and review schema only. No legacy
 * rows are attributed, copied, changed or deleted here. Existing migration
 * names and the migrations_meta ledger remain untouched.
 *
 * The composite key on patients_images is redundant with its primary key,
 * but is required for an FK that proves an image belongs to the named Series.
 * New review rows also reference project_series(projectId, seriesId), so an
 * image can be reviewed only in a project that contains its physical Series.
 * No project/Series detach is supported. A future controlled migration must
 * validate and backfill historical reviews before using these tables.
 */
const upSql = `
ALTER TABLE patients_images
  ADD CONSTRAINT patients_images_series_id_id_unique UNIQUE ("seriesId", id);

CREATE TABLE research_projects (
  id uuid NOT NULL,
  slug varchar(120) NOT NULL,
  name varchar(200) NOT NULL,
  description text,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE',
  "createdAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL,
  CONSTRAINT research_projects_pkey PRIMARY KEY (id),
  CONSTRAINT research_projects_slug_unique UNIQUE (slug),
  CONSTRAINT research_projects_slug_format
    CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT research_projects_name_nonempty
    CHECK (name = btrim(name) AND length(name) > 0),
  CONSTRAINT research_projects_status_valid
    CHECK (status IN ('ACTIVE', 'ARCHIVED'))
);
CREATE UNIQUE INDEX research_projects_name_normalized_unique
  ON research_projects (lower(name));

CREATE FUNCTION research_project_slug_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.slug IS DISTINCT FROM OLD.slug THEN
    RAISE EXCEPTION 'Research Project slug is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER research_project_slug_immutable_trigger
  BEFORE UPDATE ON research_projects
  FOR EACH ROW EXECUTE FUNCTION research_project_slug_immutable();

CREATE TABLE project_series (
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "addedById" varchar(255),
  "addedByName" varchar(255),
  "addedAt" timestamptz NOT NULL,
  provenance varchar(32) NOT NULL,
  CONSTRAINT project_series_pkey PRIMARY KEY ("projectId", "seriesId"),
  CONSTRAINT project_series_project_fk FOREIGN KEY ("projectId")
    REFERENCES research_projects (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_series_series_fk FOREIGN KEY ("seriesId")
    REFERENCES series (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_series_actor_pair
    CHECK (("addedById" IS NULL) = ("addedByName" IS NULL)),
  CONSTRAINT project_series_provenance_valid
    CHECK (provenance IN ('initial', 'archive_add', 'historical_backfill'))
);
CREATE INDEX project_series_series_id ON project_series ("seriesId");

CREATE FUNCTION project_series_no_detach() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Project Series membership is permanent';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_series_no_detach_trigger
  BEFORE UPDATE OR DELETE ON project_series
  FOR EACH ROW EXECUTE FUNCTION project_series_no_detach();

CREATE TABLE project_image_review_votes (
  id uuid NOT NULL,
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "patientImageId" uuid NOT NULL,
  "reviewerId" varchar(255) NOT NULL,
  "reviewerName" varchar(255) NOT NULL,
  vote varchar(16) NOT NULL,
  comment text,
  revision integer NOT NULL DEFAULT 1,
  "createdAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL,
  CONSTRAINT project_image_review_votes_pkey PRIMARY KEY (id),
  CONSTRAINT project_image_review_votes_unique_reviewer
    UNIQUE ("projectId", "patientImageId", "reviewerId"),
  CONSTRAINT project_image_review_votes_membership_fk
    FOREIGN KEY ("projectId", "seriesId")
    REFERENCES project_series ("projectId", "seriesId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_votes_image_fk
    FOREIGN KEY ("seriesId", "patientImageId")
    REFERENCES patients_images ("seriesId", id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_votes_value
    CHECK (vote IN ('normal', 'abnormal', 'uncertain')),
  CONSTRAINT project_image_review_votes_revision CHECK (revision >= 1)
);
CREATE INDEX project_image_review_votes_image
  ON project_image_review_votes ("projectId", "patientImageId");
CREATE INDEX project_image_review_votes_series
  ON project_image_review_votes ("projectId", "seriesId", "patientImageId");

CREATE TABLE project_image_review_vote_events (
  id uuid NOT NULL,
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "patientImageId" uuid NOT NULL,
  "reviewerId" varchar(255) NOT NULL,
  "reviewerName" varchar(255) NOT NULL,
  action varchar(16) NOT NULL,
  "previousVote" varchar(16),
  "newVote" varchar(16) NOT NULL,
  "previousComment" text,
  "newComment" text,
  "createdAt" timestamptz NOT NULL,
  CONSTRAINT project_image_review_vote_events_pkey PRIMARY KEY (id),
  CONSTRAINT project_image_review_vote_events_membership_fk
    FOREIGN KEY ("projectId", "seriesId")
    REFERENCES project_series ("projectId", "seriesId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_vote_events_image_fk
    FOREIGN KEY ("seriesId", "patientImageId")
    REFERENCES patients_images ("seriesId", id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_vote_events_action
    CHECK (action IN ('cast', 'changed')),
  CONSTRAINT project_image_review_vote_events_values
    CHECK ("newVote" IN ('normal', 'abnormal', 'uncertain') AND
      ("previousVote" IS NULL OR "previousVote" IN ('normal', 'abnormal', 'uncertain')))
);
CREATE INDEX project_image_review_vote_events_image_time
  ON project_image_review_vote_events ("projectId", "patientImageId", "createdAt", id);

CREATE TABLE project_series_review_completions (
  id uuid NOT NULL,
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "reviewerId" varchar(255) NOT NULL,
  "reviewerName" varchar(255) NOT NULL,
  "imageIds" uuid[] NOT NULL,
  "imageCount" integer NOT NULL,
  "imageSetHash" char(64) NOT NULL,
  "completedAt" timestamptz NOT NULL,
  CONSTRAINT project_series_review_completions_pkey PRIMARY KEY (id),
  CONSTRAINT project_series_review_completions_membership_fk
    FOREIGN KEY ("projectId", "seriesId")
    REFERENCES project_series ("projectId", "seriesId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_series_review_completions_count
    CHECK ("imageCount" = cardinality("imageIds")),
  CONSTRAINT project_series_review_completions_hash
    CHECK ("imageSetHash" ~ '^[0-9a-f]{64}$')
);
CREATE INDEX project_series_review_completions_latest
  ON project_series_review_completions
    ("projectId", "seriesId", "reviewerId", "completedAt" DESC, id DESC);

-- An array cannot carry an ordinary FK. Reject null, duplicate and foreign
-- image IDs at the database boundary. The application must additionally
-- recompute the hash from sorted IDs and check the current reviewable set.
CREATE FUNCTION project_completion_image_membership() RETURNS trigger AS $$
BEGIN
  IF array_position(NEW."imageIds", NULL) IS NOT NULL OR
     (SELECT count(DISTINCT image_id) FROM unnest(NEW."imageIds") AS image_id)
       <> cardinality(NEW."imageIds") OR
     EXISTS (
       SELECT 1 FROM unnest(NEW."imageIds") AS image_id
       LEFT JOIN patients_images image
         ON image.id = image_id AND image."seriesId" = NEW."seriesId"
       WHERE image.id IS NULL
     ) THEN
    RAISE EXCEPTION 'Completion imageIds must be distinct images of the Series';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_completion_image_membership_trigger
  BEFORE INSERT OR UPDATE ON project_series_review_completions
  FOR EACH ROW EXECUTE FUNCTION project_completion_image_membership();

CREATE TABLE project_image_review_completions (
  id uuid NOT NULL,
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "patientImageId" uuid NOT NULL,
  "runId" uuid NOT NULL,
  "legacyScopeClusterId" uuid,
  "scopeSeriesId" uuid,
  "completedById" varchar(255) NOT NULL,
  "completedByName" varchar(255) NOT NULL,
  "createdAt" timestamptz NOT NULL,
  CONSTRAINT project_image_review_completions_pkey PRIMARY KEY (id),
  CONSTRAINT project_image_review_completions_one_per_image
    UNIQUE ("projectId", "patientImageId"),
  CONSTRAINT project_image_review_completions_membership_fk
    FOREIGN KEY ("projectId", "seriesId")
    REFERENCES project_series ("projectId", "seriesId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_completions_image_fk
    FOREIGN KEY ("seriesId", "patientImageId")
    REFERENCES patients_images ("seriesId", id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_completions_scope
    CHECK (num_nonnulls("legacyScopeClusterId", "scopeSeriesId") = 1),
  CONSTRAINT project_image_review_completions_series_scope
    CHECK ("scopeSeriesId" IS NULL OR "scopeSeriesId" = "seriesId")
);
CREATE INDEX project_image_review_completions_series
  ON project_image_review_completions ("projectId", "seriesId");

CREATE TABLE project_image_review_resolutions (
  id uuid NOT NULL,
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "patientImageId" uuid NOT NULL,
  label varchar(16),
  origin varchar(32) NOT NULL DEFAULT 'admin',
  "resolverId" varchar(255),
  "resolverName" varchar(255),
  comment text,
  "legacyResolvedAt" timestamptz,
  "confirmedByName" varchar(255),
  "createdAt" timestamptz NOT NULL,
  "supersededAt" timestamptz,
  "supersededById" varchar(255),
  "supersededByName" varchar(255),
  CONSTRAINT project_image_review_resolutions_pkey PRIMARY KEY (id),
  CONSTRAINT project_image_review_resolutions_membership_fk
    FOREIGN KEY ("projectId", "seriesId")
    REFERENCES project_series ("projectId", "seriesId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_resolutions_image_fk
    FOREIGN KEY ("seriesId", "patientImageId")
    REFERENCES patients_images ("seriesId", id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_resolutions_label
    CHECK (label IS NULL OR label IN ('NORMAL', 'ABNORMAL', 'UNCERTAIN')),
  CONSTRAINT project_image_review_resolutions_origin
    CHECK (origin IN ('admin', 'legacy_confirmed', 'legacy_unlabeled')),
  CONSTRAINT project_image_review_resolutions_labelled
    CHECK (label IS NOT NULL OR origin = 'legacy_unlabeled'),
  CONSTRAINT project_image_review_resolutions_unlabeled_inactive
    CHECK (origin <> 'legacy_unlabeled' OR "supersededAt" IS NOT NULL),
  CONSTRAINT project_image_review_resolutions_admin_resolver
    CHECK (origin <> 'admin' OR ("resolverId" IS NOT NULL AND "resolverName" IS NOT NULL)),
  CONSTRAINT project_image_review_resolutions_confirmed
    CHECK (origin = 'admin' OR "confirmedByName" IS NOT NULL),
  CONSTRAINT project_image_review_resolutions_legacy_time
    CHECK (origin <> 'admin' OR "legacyResolvedAt" IS NULL)
);
CREATE UNIQUE INDEX project_image_review_resolutions_one_active
  ON project_image_review_resolutions ("projectId", "patientImageId")
  WHERE ("supersededAt" IS NULL);
CREATE INDEX project_image_review_resolutions_image_time
  ON project_image_review_resolutions ("projectId", "patientImageId", "createdAt", id);
CREATE INDEX project_image_review_resolutions_series
  ON project_image_review_resolutions ("projectId", "seriesId", "patientImageId");

CREATE TABLE project_image_review_states (
  "projectId" uuid NOT NULL,
  "seriesId" uuid NOT NULL,
  "patientImageId" uuid NOT NULL,
  "reviewState" varchar(16) NOT NULL DEFAULT 'NOT_REVIEWED',
  "reviewStateSource" varchar(16) NOT NULL DEFAULT 'NONE',
  "votesCount" integer NOT NULL DEFAULT 0,
  "normalVotes" integer NOT NULL DEFAULT 0,
  "abnormalVotes" integer NOT NULL DEFAULT 0,
  "uncertainVotes" integer NOT NULL DEFAULT 0,
  "implicitNormals" integer NOT NULL DEFAULT 0,
  "updatedAt" timestamptz NOT NULL,
  CONSTRAINT project_image_review_states_pkey PRIMARY KEY ("projectId", "patientImageId"),
  CONSTRAINT project_image_review_states_membership_fk
    FOREIGN KEY ("projectId", "seriesId")
    REFERENCES project_series ("projectId", "seriesId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_states_image_fk
    FOREIGN KEY ("seriesId", "patientImageId")
    REFERENCES patients_images ("seriesId", id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT project_image_review_states_state
    CHECK ("reviewState" IN ('NOT_REVIEWED', 'NORMAL', 'ABNORMAL', 'UNCERTAIN', 'CONFLICTED')),
  CONSTRAINT project_image_review_states_source
    CHECK ("reviewStateSource" IN ('NONE', 'VOTES', 'RESOLUTION', 'FINISH_REVIEW')),
  CONSTRAINT project_image_review_states_counts
    CHECK ("votesCount" >= 0 AND "normalVotes" >= 0 AND "abnormalVotes" >= 0
      AND "uncertainVotes" >= 0 AND "implicitNormals" >= 0
      AND "votesCount" = "normalVotes" + "abnormalVotes" + "uncertainVotes")
);
CREATE INDEX project_image_review_states_series
  ON project_image_review_states ("projectId", "seriesId", "reviewState");

-- History rows are records of events, not mutable projections. Resolutions
-- are the exception: supersession updates the old row's superseded fields.
CREATE FUNCTION project_review_history_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Project review history is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_vote_events_immutable
  BEFORE UPDATE OR DELETE ON project_image_review_vote_events
  FOR EACH ROW EXECUTE FUNCTION project_review_history_immutable();
CREATE TRIGGER project_series_completions_immutable
  BEFORE UPDATE OR DELETE ON project_series_review_completions
  FOR EACH ROW EXECUTE FUNCTION project_review_history_immutable();
CREATE TRIGGER project_image_completions_immutable
  BEFORE UPDATE OR DELETE ON project_image_review_completions
  FOR EACH ROW EXECUTE FUNCTION project_review_history_immutable();
CREATE TRIGGER project_resolutions_no_delete
  BEFORE DELETE ON project_image_review_resolutions
  FOR EACH ROW EXECUTE FUNCTION project_review_history_immutable();
CREATE FUNCTION project_resolution_only_supersede() RETURNS trigger AS $$
BEGIN
  IF OLD."supersededAt" IS NOT NULL OR NEW."supersededAt" IS NULL OR
     (to_jsonb(NEW) - 'supersededAt' - 'supersededById' - 'supersededByName')
       IS DISTINCT FROM
     (to_jsonb(OLD) - 'supersededAt' - 'supersededById' - 'supersededByName') THEN
    RAISE EXCEPTION 'Resolution history may only be superseded once';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER project_resolution_only_supersede_trigger
  BEFORE UPDATE ON project_image_review_resolutions
  FOR EACH ROW EXECUTE FUNCTION project_resolution_only_supersede();
CREATE FUNCTION research_project_no_delete() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Research Projects are archived, not deleted';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER research_projects_no_delete
  BEFORE DELETE ON research_projects
  FOR EACH ROW EXECUTE FUNCTION research_project_no_delete();
`;

export const researchProjectFoundationMigration: Migration = {
  name: '202612030000-research-project-foundation',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      // Fail promptly rather than wait behind clinical archive writes.
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  // No down: once project reviews exist, dropping these tables would erase
  // clinical decisions. Rollback keeps the additive schema and old readers.
};
