import type { Migration } from './types';

/**
 * Optimistic concurrency for review votes (issue #76): a monotonic version
 * of each vote.
 *
 * `patient_image_review_votes.revision`: 1 when a vote is cast, +1 on every
 * change of its value or comment (written only by review.service.ts, under
 * the image row lock). Every vote write names the version the reviewer saw;
 * any other version is refused (409 VOTE_CONFLICT), so a stale request never
 * overwrites a newer vote or comment, also when a vote was changed and
 * changed back (ABA: the revision has moved on).
 *
 * Existing rows get revision 1 (ADD COLUMN with a constant default: no table
 * rewrite, no row trigger; vote values, comments, timestamps, the vote
 * history and dataset snapshots are untouched). Clients read the revision
 * from the Series endpoint before they vote.
 *
 * Reverting drops the column (no vote, comment or history is lost; only the
 * version counter). Roll back the application first: the previous version
 * neither reads nor writes it.
 */
const upSql = `
ALTER TABLE patient_image_review_votes
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT patient_image_review_votes_revision_positive CHECK (revision >= 1);
`;

const downSql = `
ALTER TABLE patient_image_review_votes
  DROP CONSTRAINT patient_image_review_votes_revision_positive,
  DROP COLUMN revision;
`;

export const reviewVoteRevisionMigration: Migration = {
  name: '202611300000-review-vote-revision',
  async up({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query(upSql, { transaction });
    });
  },
  async down({ sequelize }) {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query(downSql, { transaction });
    });
  },
};
