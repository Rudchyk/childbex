import type { Migration } from './types';

/**
 * Historical snapshot attribution lives beside, never inside, immutable
 * snapshot rows and artifacts. A snapshot with uncertain membership is
 * explicitly UNATTRIBUTED_LEGACY. The backfill command supplies the evidence
 * fingerprint after it has checked the archived item/exclusion hierarchy and
 * patient-group relationships.
 */
const upSql = `
CREATE TABLE legacy_dataset_snapshot_attributions (
  "snapshotId" uuid NOT NULL,
  "projectId" uuid,
  disposition varchar(32) NOT NULL,
  reason varchar(32) NOT NULL,
  "evidenceSha256" char(64) NOT NULL,
  "assessedAt" timestamptz NOT NULL,
  CONSTRAINT legacy_dataset_snapshot_attributions_pkey PRIMARY KEY ("snapshotId"),
  CONSTRAINT legacy_dataset_snapshot_attributions_snapshot_fk
    FOREIGN KEY ("snapshotId") REFERENCES dataset_snapshots (id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT legacy_dataset_snapshot_attributions_project_fk
    FOREIGN KEY ("projectId") REFERENCES research_projects (id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT legacy_dataset_snapshot_attributions_disposition
    CHECK ((disposition = 'ATTRIBUTED' AND "projectId" IS NOT NULL AND reason = 'PROVEN_SERIES')
      OR (disposition = 'UNATTRIBUTED_LEGACY' AND "projectId" IS NULL
        AND reason IN ('EMPTY_SNAPSHOT', 'UNPROVEN_SERIES', 'INCONSISTENT_SERIES'))),
  CONSTRAINT legacy_dataset_snapshot_attributions_evidence_hash
    CHECK ("evidenceSha256" ~ '^[0-9a-f]{64}$')
);
CREATE INDEX legacy_dataset_snapshot_attributions_project
  ON legacy_dataset_snapshot_attributions ("projectId", disposition);
CREATE TRIGGER legacy_snapshot_attributions_immutable
  BEFORE UPDATE OR DELETE ON legacy_dataset_snapshot_attributions
  FOR EACH ROW EXECUTE FUNCTION project_review_history_immutable();
CREATE TRIGGER legacy_snapshot_attributions_no_truncate
  BEFORE TRUNCATE ON legacy_dataset_snapshot_attributions
  FOR EACH STATEMENT EXECUTE FUNCTION project_review_history_immutable();
`;

export const projectSnapshotAttributionMigration: Migration = {
  name: '202612040100-project-snapshot-attribution',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  // No down: attribution is provenance for immutable historical snapshots.
};
