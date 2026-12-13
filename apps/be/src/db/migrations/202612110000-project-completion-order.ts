import type { Migration } from './types';

/**
 * Clinical completions need an insertion order that survives tied timestamps
 * and a regressed application clock. Existing immutable history stays exactly
 * as recorded: NULL means historical ordering by completedAt, then id. New
 * clinical inserts receive a database sequence value. Historical backfill
 * explicitly inserts NULL, so its original chronology remains authoritative.
 */
const upSql = `
CREATE SEQUENCE project_series_review_completion_order_seq AS bigint;
ALTER TABLE project_series_review_completions
  ADD COLUMN "clinicalOrder" bigint;
ALTER TABLE project_series_review_completions
  ALTER COLUMN "clinicalOrder"
    SET DEFAULT nextval('project_series_review_completion_order_seq');
ALTER SEQUENCE project_series_review_completion_order_seq
  OWNED BY project_series_review_completions."clinicalOrder";
ALTER TABLE project_series_review_completions
  ADD CONSTRAINT project_series_review_completions_clinical_order_positive
    CHECK ("clinicalOrder" IS NULL OR "clinicalOrder" > 0);
CREATE UNIQUE INDEX project_series_review_completions_clinical_order_unique
  ON project_series_review_completions ("clinicalOrder")
  WHERE "clinicalOrder" IS NOT NULL;
CREATE INDEX project_series_review_completions_authoritative_latest
  ON project_series_review_completions
    ("projectId", "seriesId", "reviewerId",
     "clinicalOrder" DESC NULLS LAST, "completedAt" DESC, id DESC);
`;

export const projectCompletionOrderMigration: Migration = {
  name: '202612110000-project-completion-order',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
      await sequelize.query(upSql, { transaction });
    });
  },
  // No down: immutable historical completions may depend on this ordering.
};
