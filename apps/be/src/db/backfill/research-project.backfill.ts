/**
 * Issue #98 phase 98.2. Historical attribution is an explicit maintenance
 * operation, never application startup work. A manifest binds internal Series
 * IDs to the archive's Study/Series UIDs; the operator must review it against
 * the owner-approved first-project scope before applying. Reports contain
 * counts and hashes, not names, comments, image paths, or DICOM metadata.
 */
import { createHash } from 'node:crypto';
import { QueryTypes, Transaction, type Sequelize } from 'sequelize';
import {
  PatientImageReviewVoteTypes,
  ReviewResolutionLabel,
  ReviewState,
  ReviewStateSource,
} from '@libs/schemas';
import { assertMigratedThrough } from '../migrator';
import {
  deriveReviewCaches,
  diffReviewCaches,
} from '../../services/review-state';

export const PROJECT_BACKFILL_SCHEMA = '202612110000-project-completion-order';
export const PEDIATRIC_BRONCHIECTASIS_ID =
  'b5fe265d-f5c2-5f20-b59d-46ec9cb325fd';
export const PEDIATRIC_BRONCHIECTASIS_SLUG = 'pediatric-bronchiectasis';

export interface ProvenSeries {
  seriesId: string;
  studyInstanceUid: string;
  seriesInstanceUid: string;
}

export interface ProjectBackfillManifest {
  /** Owner-approved historical archive scope; never inferred from diagnoses. */
  projectSlug: typeof PEDIATRIC_BRONCHIECTASIS_SLUG;
  series: ProvenSeries[];
}

export interface Fingerprint {
  count: number;
  sha256: string;
}

export interface ProjectBackfillReport {
  projectId: string;
  projectSlug: string;
  manifestSha256: string;
  mode: 'ready' | 'already_applied' | 'rejected' | 'applied';
  source: Record<string, Fingerprint>;
  target: Record<string, Fingerprint>;
  exceptions: Record<string, number>;
  snapshots: { attributed: number; unattributedLegacy: number };
}

export class ProjectBackfillPreconditionError extends Error {
  constructor(readonly report: ProjectBackfillReport) {
    super('Historical Research Project attribution has unresolved exceptions.');
    this.name = 'ProjectBackfillPreconditionError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const canonical = (value: unknown) => JSON.stringify(value);
/** Matches the legacy review service's sorted, newline-delimited digest. */
const imageSetRevision = (imageIds: readonly string[]) =>
  sha256([...imageIds].sort().join('\n'));

const validateManifest = (manifest: ProjectBackfillManifest) => {
  if (
    manifest.projectSlug !== PEDIATRIC_BRONCHIECTASIS_SLUG ||
    !Array.isArray(manifest.series) ||
    manifest.series.length === 0
  ) {
    throw new Error(
      'A nonempty approved Pediatric Bronchiectasis Series manifest is required.'
    );
  }
  const ids = new Set<string>();
  for (const row of manifest.series) {
    if (
      !UUID.test(row.seriesId) ||
      !row.studyInstanceUid ||
      !row.seriesInstanceUid ||
      ids.has(row.seriesId.toLowerCase())
    ) {
      throw new Error(
        'Series manifest contains an invalid or duplicate entry.'
      );
    }
    ids.add(row.seriesId.toLowerCase());
  }
  const sorted = manifest.series
    .map((row) => ({
      ...row,
      seriesId: row.seriesId.toLowerCase(),
    }))
    .sort((a, b) => a.seriesId.localeCompare(b.seriesId));
  return {
    ids: sorted.map(({ seriesId }) => seriesId),
    sha256: sha256(canonical(sorted)),
  };
};

/** Every projection has the same columns on both sides, excluding projectId.
 * A byte-for-byte JSONB fingerprint therefore verifies all preserved fields. */
const clinicalProjections = [
  {
    name: 'votes',
    target: 'project_image_review_votes',
    columns: [
      'id',
      'seriesId',
      'patientImageId',
      'reviewerId',
      'reviewerName',
      'vote',
      'comment',
      'revision',
      'createdAt',
      'updatedAt',
    ],
    source: `SELECT v.id, i."seriesId", v."patientImageId", v."reviewerId",
      v."reviewerName", v.vote::text AS vote, v.comment, v.revision,
      v."createdAt", v."updatedAt"
      FROM patient_image_review_votes v
      JOIN patients_images i ON i.id = v."patientImageId"
      WHERE i."seriesId" = ANY($seriesIds::uuid[])`,
  },
  {
    name: 'vote_events',
    target: 'project_image_review_vote_events',
    columns: [
      'id',
      'seriesId',
      'patientImageId',
      'reviewerId',
      'reviewerName',
      'action',
      'previousVote',
      'newVote',
      'previousComment',
      'newComment',
      'createdAt',
    ],
    source: `SELECT e.id, i."seriesId", e."patientImageId", e."reviewerId",
      e."reviewerName", e.action, e."previousVote", e."newVote",
      e."previousComment", e."newComment", e."createdAt"
      FROM patient_image_review_vote_events e
      JOIN patients_images i ON i.id = e."patientImageId"
      WHERE i."seriesId" = ANY($seriesIds::uuid[])`,
  },
  {
    name: 'series_completions',
    target: 'project_series_review_completions',
    columns: [
      'id',
      'seriesId',
      'reviewerId',
      'reviewerName',
      'imageIds',
      'imageCount',
      'imageSetHash',
      'completedAt',
    ],
    source: `SELECT c.id, c."seriesId", c."reviewerId", c."reviewerName",
      c."imageIds", c."imageCount", c."imageSetHash", c."completedAt"
      FROM series_review_completions c
      WHERE c."seriesId" = ANY($seriesIds::uuid[])`,
  },
  {
    name: 'image_completions',
    target: 'project_image_review_completions',
    columns: [
      'id',
      'seriesId',
      'patientImageId',
      'runId',
      'legacyScopeClusterId',
      'scopeSeriesId',
      'completedById',
      'completedByName',
      'createdAt',
    ],
    source: `SELECT c.id, i."seriesId", c."patientImageId", c."runId",
      c."legacyScopeClusterId", c."scopeSeriesId", c."completedById",
      c."completedByName", c."createdAt"
      FROM patient_image_review_completions c
      JOIN patients_images i ON i.id = c."patientImageId"
      WHERE i."seriesId" = ANY($seriesIds::uuid[])`,
  },
  {
    name: 'resolutions',
    target: 'project_image_review_resolutions',
    columns: [
      'id',
      'seriesId',
      'patientImageId',
      'label',
      'origin',
      'resolverId',
      'resolverName',
      'comment',
      'legacyResolvedAt',
      'confirmedByName',
      'createdAt',
      'supersededAt',
      'supersededById',
      'supersededByName',
    ],
    source: `SELECT r.id, i."seriesId", r."patientImageId", r.label,
      r.origin, r."resolverId", r."resolverName", r.comment,
      r."legacyResolvedAt", r."confirmedByName", r."createdAt",
      r."supersededAt", r."supersededById", r."supersededByName"
      FROM patient_image_review_resolutions r
      JOIN patients_images i ON i.id = r."patientImageId"
      WHERE i."seriesId" = ANY($seriesIds::uuid[])`,
  },
] as const;

const quoted = (name: string) => `"${name}"`;
const targetProjection = (p: (typeof clinicalProjections)[number]) =>
  `SELECT ${p.columns.map(quoted).join(', ')} FROM ${p.target}
   WHERE "projectId" = $projectId::uuid`;

const fingerprintQuery = async (
  sequelize: Sequelize,
  sql: string,
  bind: Record<string, unknown>,
  transaction: Transaction
): Promise<Fingerprint> => {
  const hash = createHash('sha256');
  let count = 0;
  let after: string | null = null;
  for (;;) {
    const rows: Array<{ id: string; body: string }> = await sequelize.query<{
      id: string;
      body: string;
    }>(
      `SELECT x.id::text AS id, to_jsonb(x)::text AS body
       FROM (${sql}) x
       WHERE ($after::uuid IS NULL OR x.id > $after::uuid)
       ORDER BY x.id LIMIT 500`,
      { bind: { ...bind, after }, type: QueryTypes.SELECT, transaction }
    );
    if (!rows.length) break;
    for (const row of rows) {
      hash.update(row.body).update('\n');
      count++;
    }
    after = rows[rows.length - 1].id;
  }
  return { count, sha256: hash.digest('hex') };
};

const sameFingerprint = (a: Fingerprint, b: Fingerprint) =>
  a.count === b.count && a.sha256 === b.sha256;

interface LegacyImage {
  id: string;
  seriesId: string;
  isBrocken: boolean;
  status: string;
  isAbnormal: boolean;
  reviewState: ReviewState;
  reviewStateSource: ReviewStateSource;
  votesCount: number;
  normalVotes: number;
  abnormalVotes: number;
  uncertainVotes: number;
  adminResolutionId: string | null;
  adminResolutionName: string | null;
  resolutionComment: string | null;
  resolvedAt: Date | null;
  updatedAt: Date;
}

interface StateRow {
  projectId: string;
  seriesId: string;
  patientImageId: string;
  reviewState: ReviewState;
  reviewStateSource: ReviewStateSource;
  votesCount: number;
  normalVotes: number;
  abnormalVotes: number;
  uncertainVotes: number;
  implicitNormals: number;
  updatedAt: Date;
}

interface SnapshotAttributionRow {
  snapshotId: string;
  projectId: string | null;
  disposition: 'ATTRIBUTED' | 'UNATTRIBUTED_LEGACY';
  reason:
    | 'PROVEN_SERIES'
    | 'EMPTY_SNAPSHOT'
    | 'UNPROVEN_SERIES'
    | 'INCONSISTENT_SERIES';
  evidenceSha256: string;
}

const countQuery = async (
  sequelize: Sequelize,
  sql: string,
  bind: Record<string, unknown>,
  transaction: Transaction
) => {
  const [row] = await sequelize.query<{ count: number }>(sql, {
    bind,
    transaction,
    type: QueryTypes.SELECT,
  });
  return row.count;
};

const fingerprintValues = (values: readonly unknown[]): Fingerprint => {
  const hash = createHash('sha256');
  for (const value of values) hash.update(canonical(value)).update('\n');
  return { count: values.length, sha256: hash.digest('hex') };
};

const stateValue = (row: StateRow) => ({
  projectId: row.projectId,
  seriesId: row.seriesId,
  patientImageId: row.patientImageId,
  reviewState: row.reviewState,
  reviewStateSource: row.reviewStateSource,
  votesCount: row.votesCount,
  normalVotes: row.normalVotes,
  abnormalVotes: row.abnormalVotes,
  uncertainVotes: row.uncertainVotes,
  implicitNormals: row.implicitNormals,
  updatedAt: new Date(row.updatedAt).toISOString(),
});

const deriveStates = async (
  sequelize: Sequelize,
  seriesIds: string[],
  transaction: Transaction
) => {
  const bind = { seriesIds };
  const images = await sequelize.query<LegacyImage>(
    `SELECT id, "seriesId", "isBrocken", status::text AS status,
      "isAbnormal", "reviewState", "reviewStateSource", "votesCount",
      "normalVotes", "abnormalVotes", "uncertainVotes",
      "adminResolutionId", "adminResolutionName", "resolutionComment",
      "resolvedAt", "updatedAt"
      FROM patients_images WHERE "seriesId" = ANY($seriesIds::uuid[])
      ORDER BY id`,
    { bind, type: QueryTypes.SELECT, transaction }
  );
  const votes = await sequelize.query<{
    patientImageId: string;
    reviewerId: string;
    vote: PatientImageReviewVoteTypes;
  }>(
    `SELECT v."patientImageId", v."reviewerId", v.vote::text AS vote
     FROM patient_image_review_votes v
     JOIN patients_images i ON i.id = v."patientImageId"
     WHERE i."seriesId" = ANY($seriesIds::uuid[])`,
    { bind, type: QueryTypes.SELECT, transaction }
  );
  const resolutions = await sequelize.query<{
    patientImageId: string;
    label: ReviewResolutionLabel | null;
    resolverId: string | null;
    resolverName: string | null;
    comment: string | null;
    legacyResolvedAt: Date | null;
    createdAt: Date;
  }>(
    `SELECT r."patientImageId", r.label, r."resolverId", r."resolverName",
      r.comment, r."legacyResolvedAt", r."createdAt"
     FROM patient_image_review_resolutions r
     JOIN patients_images i ON i.id = r."patientImageId"
     WHERE i."seriesId" = ANY($seriesIds::uuid[]) AND r."supersededAt" IS NULL`,
    { bind, type: QueryTypes.SELECT, transaction }
  );
  const completions = await sequelize.query<{ patientImageId: string }>(
    `SELECT c."patientImageId" FROM patient_image_review_completions c
     JOIN patients_images i ON i.id = c."patientImageId"
     WHERE i."seriesId" = ANY($seriesIds::uuid[])`,
    { bind, type: QueryTypes.SELECT, transaction }
  );
  const latest = await sequelize.query<{
    seriesId: string;
    reviewerId: string;
    imageIds: string[];
  }>(
    `SELECT DISTINCT ON ("seriesId", "reviewerId")
      "seriesId", "reviewerId", "imageIds"
     FROM series_review_completions
     WHERE "seriesId" = ANY($seriesIds::uuid[])
     ORDER BY "seriesId", "reviewerId", "completedAt" DESC, id DESC`,
    { bind, type: QueryTypes.SELECT, transaction }
  );

  const byImage = new Map<string, typeof votes>();
  for (const vote of votes) {
    byImage.set(vote.patientImageId, [
      ...(byImage.get(vote.patientImageId) ?? []),
      vote,
    ]);
  }
  const resolutionByImage = new Map(
    resolutions.map((r) => [r.patientImageId, r])
  );
  const completed = new Set(completions.map((c) => c.patientImageId));
  const implicitByImage = new Map<string, number>();
  const imageById = new Map(images.map((image) => [image.id, image]));
  for (const completion of latest) {
    for (const imageId of completion.imageIds) {
      if (imageById.get(imageId)?.seriesId !== completion.seriesId) continue;
      if (
        byImage
          .get(imageId)
          ?.some((vote) => vote.reviewerId === completion.reviewerId)
      )
        continue;
      implicitByImage.set(imageId, (implicitByImage.get(imageId) ?? 0) + 1);
    }
  }

  let cacheMismatches = 0;
  const states: StateRow[] = images.map((image) => {
    const imageVotes = byImage.get(image.id)?.map(({ vote }) => vote) ?? [];
    const implicitNormals = implicitByImage.get(image.id) ?? 0;
    const expected = deriveReviewCaches(
      {
        votes: imageVotes,
        implicitNormals,
        resolution: resolutionByImage.get(image.id) ?? null,
        completed: completed.has(image.id),
      },
      image.isBrocken
    );
    if (Object.keys(diffReviewCaches(image, expected)).length)
      cacheMismatches++;
    return {
      projectId: PEDIATRIC_BRONCHIECTASIS_ID,
      seriesId: image.seriesId,
      patientImageId: image.id,
      reviewState: expected.reviewState,
      reviewStateSource: expected.reviewStateSource,
      votesCount: expected.votesCount,
      normalVotes: expected.normalVotes,
      abnormalVotes: expected.abnormalVotes,
      uncertainVotes: expected.uncertainVotes,
      implicitNormals,
      updatedAt: image.updatedAt,
    };
  });
  return { states, cacheMismatches };
};

const snapshotAttributions = async (
  sequelize: Sequelize,
  seriesIds: string[],
  transaction: Transaction
): Promise<SnapshotAttributionRow[]> => {
  interface SnapshotChild {
    snapshotId: string;
    patientImageId: string;
    seriesId: string;
    patientGroupKey: string;
    actualSeriesId: string | null;
    actualStudyId: string | null;
    actualPatientId: string | null;
    actualPatientExists: string | null;
    snapshotPatientId: string | null;
    body: string;
  }
  interface SnapshotItem extends SnapshotChild {
    studyId: string;
    patientId: string;
    split: string;
    snapshotSplit: string | null;
    label: string;
  }
  interface SnapshotPatient {
    snapshotId: string;
    patientGroupKey: string;
    patientId: string;
    actualPatientExists: string | null;
    imageCount: number;
    normalImages: number;
    abnormalImages: number;
    body: string;
  }
  const grouped = <T extends { snapshotId: string }>(rows: T[]) => {
    const bySnapshot = new Map<string, T[]>();
    for (const row of rows) {
      const group = bySnapshot.get(row.snapshotId) ?? [];
      group.push(row);
      bySnapshot.set(row.snapshotId, group);
    }
    return bySnapshot;
  };
  const snapshots = await sequelize.query<{ id: string; body: string }>(
    `SELECT id, to_jsonb(s)::text AS body FROM dataset_snapshots s
     WHERE status IN ('FINALIZED', 'ARCHIVED') ORDER BY id`,
    { type: QueryTypes.SELECT, transaction }
  );
  const items = await sequelize.query<SnapshotItem>(
    `SELECT i."snapshotId", i."patientImageId", i."seriesId", i."studyId",
       i."patientId", i."patientGroupKey", i.split, i.label,
       image."seriesId" AS "actualSeriesId",
       se."studyId" AS "actualStudyId",
       st."patientId" AS "actualPatientId",
       patient.id AS "actualPatientExists",
       sp."patientId" AS "snapshotPatientId", sp.split AS "snapshotSplit",
       to_jsonb(i)::text AS body
     FROM dataset_snapshot_items i
     LEFT JOIN patients_images image ON image.id = i."patientImageId"
     LEFT JOIN series se ON se.id = image."seriesId"
     LEFT JOIN studies st ON st.id = se."studyId"
     LEFT JOIN patients patient ON patient.id = st."patientId"
     LEFT JOIN dataset_snapshot_patients sp ON sp."snapshotId" = i."snapshotId"
       AND sp."patientGroupKey" = i."patientGroupKey"
     ORDER BY i."snapshotId", i.id`,
    { type: QueryTypes.SELECT, transaction }
  );
  const exclusions = await sequelize.query<SnapshotChild>(
    `SELECT e."snapshotId", e."patientImageId", e."seriesId",
       e."patientGroupKey", image."seriesId" AS "actualSeriesId",
       se."studyId" AS "actualStudyId",
       st."patientId" AS "actualPatientId",
       patient.id AS "actualPatientExists",
       sp."patientId" AS "snapshotPatientId", to_jsonb(e)::text AS body
     FROM dataset_snapshot_exclusions e
     LEFT JOIN patients_images image ON image.id = e."patientImageId"
     LEFT JOIN series se ON se.id = image."seriesId"
     LEFT JOIN studies st ON st.id = se."studyId"
     LEFT JOIN patients patient ON patient.id = st."patientId"
     LEFT JOIN dataset_snapshot_patients sp ON sp."snapshotId" = e."snapshotId"
       AND sp."patientGroupKey" = e."patientGroupKey"
     ORDER BY e."snapshotId", e.id`,
    { type: QueryTypes.SELECT, transaction }
  );
  const patients = await sequelize.query<SnapshotPatient>(
    `SELECT p."snapshotId", p."patientGroupKey", p."patientId",
       patient.id AS "actualPatientExists", p."imageCount",
       p."normalImages", p."abnormalImages", to_jsonb(p)::text AS body
     FROM dataset_snapshot_patients p
     LEFT JOIN patients patient ON patient.id = p."patientId"
     ORDER BY p."snapshotId", p."patientGroupKey"`,
    { type: QueryTypes.SELECT, transaction }
  );
  const itemsBySnapshot = grouped(items);
  const exclusionsBySnapshot = grouped(exclusions);
  const patientsBySnapshot = grouped(patients);
  const manifestIds = new Set(seriesIds);
  return snapshots.map((snapshot) => {
    const snapshotItems = itemsBySnapshot.get(snapshot.id) ?? [];
    const snapshotExclusions = exclusionsBySnapshot.get(snapshot.id) ?? [];
    const snapshotPatients = patientsBySnapshot.get(snapshot.id) ?? [];
    const children = [...snapshotItems, ...snapshotExclusions];
    const hash = createHash('sha256').update(snapshot.body).update('\n');
    for (const row of snapshotPatients) {
      hash.update(row.body).update('\n');
    }
    for (const row of children) hash.update(row.body).update('\n');
    const itemCounts = new Map<
      string,
      { images: number; normal: number; abnormal: number }
    >();
    for (const item of snapshotItems) {
      const counts = itemCounts.get(item.patientGroupKey) ?? {
        images: 0,
        normal: 0,
        abnormal: 0,
      };
      counts.images++;
      if (item.label === 'NORMAL') counts.normal++;
      if (item.label === 'ABNORMAL') counts.abnormal++;
      itemCounts.set(item.patientGroupKey, counts);
    }
    const inconsistentPatient = snapshotPatients.some((row) => {
      const counts = itemCounts.get(row.patientGroupKey);
      return (
        row.actualPatientExists !== row.patientId ||
        row.patientGroupKey !== row.patientId ||
        !counts ||
        row.imageCount !== counts.images ||
        row.normalImages !== counts.normal ||
        row.abnormalImages !== counts.abnormal
      );
    });
    const inconsistentChild = children.some(
      (row) =>
        row.actualSeriesId !== row.seriesId ||
        row.actualStudyId === null ||
        row.actualPatientId === null ||
        row.actualPatientExists !== row.actualPatientId ||
        row.patientGroupKey !== row.actualPatientId ||
        (row.snapshotPatientId !== null &&
          row.snapshotPatientId !== row.actualPatientId)
    );
    const inconsistentItem = snapshotItems.some(
      (row) =>
        row.studyId !== row.actualStudyId ||
        row.patientId !== row.actualPatientId ||
        row.snapshotPatientId !== row.patientId ||
        row.snapshotSplit !== row.split
    );
    const duplicateImage =
      new Set(children.map((row) => row.patientImageId)).size !==
      children.length;
    const inconsistent =
      inconsistentPatient ||
      inconsistentChild ||
      inconsistentItem ||
      duplicateImage;
    const unproven = children.some(
      ({ seriesId }) => !manifestIds.has(seriesId)
    );
    const reason = inconsistent
      ? 'INCONSISTENT_SERIES'
      : !children.length
      ? 'EMPTY_SNAPSHOT'
      : unproven
      ? 'UNPROVEN_SERIES'
      : 'PROVEN_SERIES';
    return {
      snapshotId: snapshot.id,
      projectId:
        reason === 'PROVEN_SERIES' ? PEDIATRIC_BRONCHIECTASIS_ID : null,
      disposition:
        reason === 'PROVEN_SERIES' ? 'ATTRIBUTED' : 'UNATTRIBUTED_LEGACY',
      reason,
      evidenceSha256: hash.digest('hex'),
    };
  });
};

interface Inspection {
  report: ProjectBackfillReport;
  states: StateRow[];
  attributions: SnapshotAttributionRow[];
  seriesIds: string[];
  projectExists: boolean;
}

const archiveQueries = {
  patients: 'SELECT * FROM patients',
  studies: 'SELECT * FROM studies',
  series: 'SELECT * FROM series',
  images: 'SELECT * FROM patients_images',
  snapshots: 'SELECT * FROM dataset_snapshots',
  snapshot_items: 'SELECT * FROM dataset_snapshot_items',
  snapshot_exclusions: 'SELECT * FROM dataset_snapshot_exclusions',
} as const;

const fingerprintSnapshotPatients = async (
  sequelize: Sequelize,
  transaction: Transaction
): Promise<Fingerprint> => {
  const rows = await sequelize.query<{ body: string }>(
    `SELECT to_jsonb(p)::text AS body FROM dataset_snapshot_patients p
     ORDER BY p."snapshotId", p."patientGroupKey"`,
    { type: QueryTypes.SELECT, transaction }
  );
  const hash = createHash('sha256');
  for (const row of rows) hash.update(row.body).update('\n');
  return { count: rows.length, sha256: hash.digest('hex') };
};

const inspect = async (
  sequelize: Sequelize,
  manifest: ProjectBackfillManifest,
  transaction: Transaction
): Promise<Inspection> => {
  const { ids: seriesIds, sha256: manifestSha256 } = validateManifest(manifest);
  const bind = { seriesIds, projectId: PEDIATRIC_BRONCHIECTASIS_ID };
  const exceptions: Record<string, number> = {};
  const source: Record<string, Fingerprint> = {};
  const target: Record<string, Fingerprint> = {};

  const manifestRows = await sequelize.query<{
    id: string;
    studyInstanceUid: string;
    seriesInstanceUid: string;
    deletedAt: Date | null;
  }>(
    `SELECT s.id, st."studyInstanceUid", s."seriesInstanceUid", p."deletedAt"
     FROM series s JOIN studies st ON st.id = s."studyId"
     JOIN patients p ON p.id = st."patientId"
     WHERE s.id = ANY($seriesIds::uuid[])`,
    { bind, type: QueryTypes.SELECT, transaction }
  );
  const bySeries = new Map(manifestRows.map((row) => [row.id, row]));
  exceptions.manifest_missing_series = seriesIds.length - manifestRows.length;
  exceptions.manifest_uid_mismatch = manifest.series.filter((entry) => {
    const actual = bySeries.get(entry.seriesId.toLowerCase());
    return (
      actual &&
      (actual.studyInstanceUid !== entry.studyInstanceUid ||
        actual.seriesInstanceUid !== entry.seriesInstanceUid)
    );
  }).length;
  exceptions.manifest_trashed_patients = manifestRows.filter(
    ({ deletedAt }) => deletedAt !== null
  ).length;

  const exceptionQueries: Record<string, string> = {
    images_without_series:
      'SELECT count(*)::int AS count FROM patients_images WHERE "seriesId" IS NULL',
    votes_without_image: `SELECT count(*)::int AS count FROM patient_image_review_votes v
      LEFT JOIN patients_images i ON i.id = v."patientImageId" WHERE i.id IS NULL`,
    vote_events_without_image: `SELECT count(*)::int AS count FROM patient_image_review_vote_events e
      LEFT JOIN patients_images i ON i.id = e."patientImageId" WHERE i.id IS NULL`,
    image_completions_without_image: `SELECT count(*)::int AS count FROM patient_image_review_completions c
      LEFT JOIN patients_images i ON i.id = c."patientImageId" WHERE i.id IS NULL`,
    resolutions_without_image: `SELECT count(*)::int AS count FROM patient_image_review_resolutions r
      LEFT JOIN patients_images i ON i.id = r."patientImageId" WHERE i.id IS NULL`,
    image_completion_scope_mismatch: `SELECT count(*)::int AS count
      FROM patient_image_review_completions c
      JOIN patients_images i ON i.id = c."patientImageId"
      WHERE i."seriesId" = ANY($seriesIds::uuid[])
        AND c."scopeSeriesId" IS NOT NULL AND c."scopeSeriesId" <> i."seriesId"`,
    unscoped_votes: `SELECT count(*)::int AS count FROM patient_image_review_votes v
      JOIN patients_images i ON i.id = v."patientImageId"
      WHERE i."seriesId" <> ALL($seriesIds::uuid[])`,
    unscoped_vote_events: `SELECT count(*)::int AS count FROM patient_image_review_vote_events e
      JOIN patients_images i ON i.id = e."patientImageId"
      WHERE i."seriesId" <> ALL($seriesIds::uuid[])`,
    unscoped_image_completions: `SELECT count(*)::int AS count FROM patient_image_review_completions c
      JOIN patients_images i ON i.id = c."patientImageId"
      WHERE i."seriesId" <> ALL($seriesIds::uuid[])`,
    unscoped_resolutions: `SELECT count(*)::int AS count FROM patient_image_review_resolutions r
      JOIN patients_images i ON i.id = r."patientImageId"
      WHERE i."seriesId" <> ALL($seriesIds::uuid[])`,
    unscoped_series_completions: `SELECT count(*)::int AS count FROM series_review_completions c
      WHERE c."seriesId" <> ALL($seriesIds::uuid[])`,
    series_completion_foreign_or_duplicate_images: `SELECT count(*)::int AS count
      FROM series_review_completions c
      WHERE c."seriesId" = ANY($seriesIds::uuid[])
        AND (cardinality(c."imageIds") = 0 OR
          cardinality(c."imageIds") <> (SELECT count(DISTINCT x) FROM unnest(c."imageIds") x)
          OR EXISTS (SELECT 1 FROM unnest(c."imageIds") x
            LEFT JOIN patients_images i ON i.id = x AND i."seriesId" = c."seriesId"
            WHERE i.id IS NULL))`,
    resolution_fields_without_record: `SELECT count(*)::int AS count
      FROM patients_images i WHERE i."seriesId" = ANY($seriesIds::uuid[])
        AND (i.status::text = 'admin_resolved' OR i."adminResolutionId" IS NOT NULL
          OR i."adminResolutionName" IS NOT NULL OR i."resolutionComment" IS NOT NULL
          OR i."resolvedAt" IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM patient_image_review_resolutions r
          WHERE r."patientImageId" = i.id)`,
  };
  for (const [name, sql] of Object.entries(exceptionQueries)) {
    exceptions[name] = await countQuery(sequelize, sql, bind, transaction);
  }
  const legacyCompletions = await sequelize.query<{
    imageIds: string[];
    imageSetHash: string;
  }>(
    `SELECT "imageIds", "imageSetHash" FROM series_review_completions
     WHERE "seriesId" = ANY($seriesIds::uuid[])`,
    { bind, type: QueryTypes.SELECT, transaction }
  );
  exceptions.series_completion_hash_mismatch = legacyCompletions.filter(
    ({ imageIds, imageSetHash }) =>
      imageSetRevision(imageIds) !== imageSetHash.trim()
  ).length;

  const { states, cacheMismatches } = await deriveStates(
    sequelize,
    seriesIds,
    transaction
  );
  exceptions.legacy_review_cache_mismatch = cacheMismatches;
  source.review_states = fingerprintValues(states.map(stateValue));
  const targetStates = await sequelize.query<StateRow>(
    `SELECT "projectId", "seriesId", "patientImageId", "reviewState",
      "reviewStateSource", "votesCount", "normalVotes", "abnormalVotes",
      "uncertainVotes", "implicitNormals", "updatedAt"
     FROM project_image_review_states WHERE "projectId" = $projectId::uuid
     ORDER BY "patientImageId"`,
    { bind, type: QueryTypes.SELECT, transaction }
  );
  target.review_states = fingerprintValues(targetStates.map(stateValue));

  const attributions = await snapshotAttributions(
    sequelize,
    seriesIds,
    transaction
  );
  const attributionValue = (row: SnapshotAttributionRow) => ({
    snapshotId: row.snapshotId,
    projectId: row.projectId,
    disposition: row.disposition,
    reason: row.reason,
    evidenceSha256: row.evidenceSha256,
  });
  source.snapshot_attributions = fingerprintValues(
    attributions.map(attributionValue)
  );
  const savedAttributions = await sequelize.query<SnapshotAttributionRow>(
    `SELECT "snapshotId", "projectId", disposition, reason, "evidenceSha256"
     FROM legacy_dataset_snapshot_attributions ORDER BY "snapshotId"`,
    { type: QueryTypes.SELECT, transaction }
  );
  target.snapshot_attributions = fingerprintValues(
    savedAttributions.map(attributionValue)
  );

  for (const projection of clinicalProjections) {
    source[projection.name] = await fingerprintQuery(
      sequelize,
      projection.source,
      bind,
      transaction
    );
    target[projection.name] = await fingerprintQuery(
      sequelize,
      targetProjection(projection),
      bind,
      transaction
    );
  }
  for (const [name, sql] of Object.entries(archiveQueries)) {
    source[`unchanged_${name}`] = await fingerprintQuery(
      sequelize,
      sql,
      {},
      transaction
    );
  }
  source.unchanged_snapshot_patients = await fingerprintSnapshotPatients(
    sequelize,
    transaction
  );

  const projectRows = await sequelize.query<{
    id: string;
    slug: string;
    name: string;
    status: string;
  }>(
    `SELECT id, slug, name, status FROM research_projects
     WHERE id = $projectId::uuid OR slug = $slug`,
    {
      bind: {
        projectId: PEDIATRIC_BRONCHIECTASIS_ID,
        slug: PEDIATRIC_BRONCHIECTASIS_SLUG,
      },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  const projectExists =
    projectRows.length === 1 &&
    projectRows[0].id === PEDIATRIC_BRONCHIECTASIS_ID &&
    projectRows[0].slug === PEDIATRIC_BRONCHIECTASIS_SLUG &&
    projectRows[0].name === 'Pediatric Bronchiectasis' &&
    projectRows[0].status === 'ACTIVE';
  exceptions.project_identity_conflict =
    projectRows.length > 0 && !projectExists ? 1 : 0;
  const memberships = await sequelize.query<{
    seriesId: string;
    addedById: string | null;
    addedByName: string | null;
    provenance: string;
  }>(
    `SELECT "seriesId", "addedById", "addedByName", provenance
     FROM project_series WHERE "projectId" = $projectId::uuid ORDER BY "seriesId"`,
    { bind, type: QueryTypes.SELECT, transaction }
  );
  source.memberships = fingerprintValues(seriesIds);
  target.memberships = fingerprintValues(
    memberships.map(({ seriesId }) => seriesId)
  );
  exceptions.membership_provenance_conflict = memberships.filter(
    (row) =>
      row.provenance !== 'historical_backfill' ||
      row.addedById !== null ||
      row.addedByName !== null
  ).length;

  const targetHasRows = Object.values(target).some(({ count }) => count > 0);
  const targetMatches = Object.keys(target).every((name) =>
    sameFingerprint(source[name], target[name])
  );
  if (projectExists && !targetMatches) exceptions.project_target_mismatch = 1;
  if (!projectExists && targetHasRows)
    exceptions.project_target_without_project = 1;

  const rejected = Object.values(exceptions).some((count) => count > 0);
  const mode = rejected
    ? 'rejected'
    : projectExists
    ? 'already_applied'
    : 'ready';
  return {
    report: {
      projectId: PEDIATRIC_BRONCHIECTASIS_ID,
      projectSlug: PEDIATRIC_BRONCHIECTASIS_SLUG,
      manifestSha256,
      mode,
      source,
      target,
      exceptions,
      snapshots: {
        attributed: attributions.filter(
          (row) => row.disposition === 'ATTRIBUTED'
        ).length,
        unattributedLegacy: attributions.filter(
          (row) => row.disposition === 'UNATTRIBUTED_LEGACY'
        ).length,
      },
    },
    states,
    attributions,
    seriesIds,
    projectExists,
  };
};

/** Read-only, repeatable-view preflight. It never logs source row values. */
export const readProjectBackfillPreflight = async (
  sequelize: Sequelize,
  manifest: ProjectBackfillManifest,
  options: { transaction?: Transaction } = {}
): Promise<ProjectBackfillReport> => {
  validateManifest(manifest);
  await assertMigratedThrough(sequelize, PROJECT_BACKFILL_SCHEMA);
  // An outer transaction is used only by synthetic rollback rehearsals. The
  // production path below enforces READ ONLY at the PostgreSQL boundary.
  if (options.transaction) {
    return (await inspect(sequelize, manifest, options.transaction)).report;
  }
  return sequelize.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
    async (transaction) => {
      await sequelize.query('SET TRANSACTION READ ONLY', { transaction });
      return (await inspect(sequelize, manifest, transaction)).report;
    }
  );
};

export interface ProjectBackfillOutcome {
  before: ProjectBackfillReport;
  after: ProjectBackfillReport;
  inserted: boolean;
}

/**
 * One SERIALIZABLE transaction: source tables are locked against writes,
 * every clinical source field is copied by SQL, and before/after fingerprints
 * are checked before commit. No fabricated vote event or snapshot rewrite.
 * `transaction` is only for an isolated synthetic rehearsal that rolls back
 * its enclosing transaction; production callers must let this own the top
 * level transaction.
 */
export const applyProjectBackfill = async (
  sequelize: Sequelize,
  manifest: ProjectBackfillManifest,
  options: { transaction?: Transaction } = {}
): Promise<ProjectBackfillOutcome> => {
  validateManifest(manifest);
  await assertMigratedThrough(sequelize, PROJECT_BACKFILL_SCHEMA);
  const work = async (
    transaction: Transaction
  ): Promise<ProjectBackfillOutcome> => {
    await sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction });
    await sequelize.query(
      `LOCK TABLE patients, studies, series, patients_images,
        patient_image_review_votes, patient_image_review_vote_events,
        series_review_completions, patient_image_review_completions,
        patient_image_review_resolutions, dataset_snapshots,
        dataset_snapshot_patients, dataset_snapshot_items,
        dataset_snapshot_exclusions IN SHARE MODE`,
      { transaction }
    );
    const before = await inspect(sequelize, manifest, transaction);
    if (before.report.mode === 'rejected') {
      throw new ProjectBackfillPreconditionError(before.report);
    }
    if (before.report.mode === 'already_applied') {
      return { before: before.report, after: before.report, inserted: false };
    }
    const bind = {
      projectId: PEDIATRIC_BRONCHIECTASIS_ID,
      seriesIds: before.seriesIds,
    };
    await sequelize.query(
      `INSERT INTO research_projects
         (id, slug, name, status, "createdAt", "updatedAt")
       VALUES ($projectId::uuid, '${PEDIATRIC_BRONCHIECTASIS_SLUG}',
         'Pediatric Bronchiectasis', 'ACTIVE', now(), now())`,
      { bind, transaction }
    );
    await sequelize.query(
      `INSERT INTO project_series
         ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
       SELECT $projectId::uuid, s.id, NULL, NULL, now(), 'historical_backfill'
       FROM series s WHERE s.id = ANY($seriesIds::uuid[])
       ORDER BY s.id`,
      { bind, transaction }
    );
    for (const projection of clinicalProjections) {
      const columns = projection.columns.map(quoted).join(', ');
      // Historical completions keep their original completedAt/id chronology.
      // A clinicalOrder is reserved for new application attestations.
      const completionOrderColumn =
        projection.target === 'project_series_review_completions'
          ? ', "clinicalOrder"'
          : '';
      const completionOrderValue = completionOrderColumn ? ', NULL' : '';
      await sequelize.query(
        `INSERT INTO ${projection.target} ("projectId", ${columns}${completionOrderColumn})
         SELECT $projectId::uuid, src.*${completionOrderValue}
         FROM (${projection.source}) src
         ORDER BY src.id`,
        { bind, transaction }
      );
    }
    for (let offset = 0; offset < before.states.length; offset += 500) {
      const rows = before.states.slice(offset, offset + 500).map(stateValue);
      await sequelize.query(
        `INSERT INTO project_image_review_states
           ("projectId", "seriesId", "patientImageId", "reviewState",
            "reviewStateSource", "votesCount", "normalVotes", "abnormalVotes",
            "uncertainVotes", "implicitNormals", "updatedAt")
         SELECT $projectId::uuid, (r->>'seriesId')::uuid,
           (r->>'patientImageId')::uuid, r->>'reviewState',
           r->>'reviewStateSource', (r->>'votesCount')::int,
           (r->>'normalVotes')::int, (r->>'abnormalVotes')::int,
           (r->>'uncertainVotes')::int, (r->>'implicitNormals')::int,
           i."updatedAt"
         FROM jsonb_array_elements($rows::jsonb) r
         JOIN patients_images i ON i.id = (r->>'patientImageId')::uuid`,
        { bind: { ...bind, rows: JSON.stringify(rows) }, transaction }
      );
    }
    for (const attribution of before.attributions) {
      await sequelize.query(
        `INSERT INTO legacy_dataset_snapshot_attributions
           ("snapshotId", "projectId", disposition, reason,
            "evidenceSha256", "assessedAt")
         VALUES ($snapshotId::uuid, $attributedProjectId::uuid,
           $disposition, $reason, $evidenceSha256, now())`,
        {
          bind: {
            snapshotId: attribution.snapshotId,
            attributedProjectId: attribution.projectId,
            disposition: attribution.disposition,
            reason: attribution.reason,
            evidenceSha256: attribution.evidenceSha256,
          },
          transaction,
        }
      );
    }
    const after = await inspect(sequelize, manifest, transaction);
    if (after.report.mode !== 'already_applied') {
      throw new ProjectBackfillPreconditionError(after.report);
    }
    for (const [name, fingerprint] of Object.entries(before.report.source)) {
      if (!sameFingerprint(fingerprint, after.report.source[name])) {
        throw new Error(`Historical source changed during backfill: ${name}.`);
      }
    }
    return {
      before: before.report,
      after: { ...after.report, mode: 'applied' },
      inserted: true,
    };
  };
  if (options.transaction) return work(options.transaction);
  return sequelize.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.SERIALIZABLE },
    work
  );
};
