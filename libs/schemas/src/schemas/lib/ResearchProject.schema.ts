import { Type, type Static } from '@sinclair/typebox';
import { IDSchema } from './ID.schema.js';
import {
  PatientImageReviewVoteTypes,
  VoteRevisionSchema,
} from './PatientImageReviewVote.schema.js';
import {
  ReviewResolutionLabel,
  ReviewState,
  ReviewStateSource,
} from './PatientImage.schema.js';
import { Nullable } from '../../utils/typebox-helpers.js';

/** Stored project domain shapes; scoped read contracts are in ProjectRead.schema. */
export enum ResearchProjectStatus {
  ACTIVE = 'ACTIVE',
  ARCHIVED = 'ARCHIVED',
}

export const ResearchProjectSchema = Type.Object({
  id: IDSchema,
  slug: Type.String({ pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 120 }),
  name: Type.String({ minLength: 1, maxLength: 200 }),
  description: Nullable(Type.String()),
  status: Type.Enum(ResearchProjectStatus),
  createdAt: Type.String({ format: 'date-time' }),
  updatedAt: Type.String({ format: 'date-time' }),
});
export type ResearchProjectRecord = Static<typeof ResearchProjectSchema>;

export enum ProjectSeriesProvenance {
  INITIAL = 'initial',
  ARCHIVE_ADD = 'archive_add',
  HISTORICAL_BACKFILL = 'historical_backfill',
}

const ProjectSeriesCommon = {
  projectId: IDSchema,
  seriesId: IDSchema,
  addedAt: Type.String({ format: 'date-time' }),
};
/** Actor may be unknown only for a justified historical backfill. */
export const ProjectSeriesSchema = Type.Union([
  Type.Object({
    ...ProjectSeriesCommon,
    addedById: Type.String({ minLength: 1 }),
    addedByName: Type.String({ minLength: 1 }),
    provenance: Type.Union([
      Type.Literal(ProjectSeriesProvenance.INITIAL),
      Type.Literal(ProjectSeriesProvenance.ARCHIVE_ADD),
    ]),
  }),
  Type.Object({
    ...ProjectSeriesCommon,
    addedById: Type.String({ minLength: 1 }),
    addedByName: Type.String({ minLength: 1 }),
    provenance: Type.Literal(ProjectSeriesProvenance.HISTORICAL_BACKFILL),
  }),
  Type.Object({
    ...ProjectSeriesCommon,
    addedById: Type.Null(),
    addedByName: Type.Null(),
    provenance: Type.Literal(ProjectSeriesProvenance.HISTORICAL_BACKFILL),
  }),
]);
export type ProjectSeriesRecord = Static<typeof ProjectSeriesSchema>;

const ProjectImageKey = {
  projectId: IDSchema,
  seriesId: IDSchema,
  patientImageId: IDSchema,
};

export const ProjectImageReviewVoteSchema = Type.Object({
  id: IDSchema,
  ...ProjectImageKey,
  reviewerId: Type.String(),
  reviewerName: Type.String(),
  vote: Type.Enum(PatientImageReviewVoteTypes),
  comment: Nullable(Type.String()),
  revision: VoteRevisionSchema,
  createdAt: Type.String({ format: 'date-time' }),
  updatedAt: Type.String({ format: 'date-time' }),
});
export type ProjectImageReviewVoteRecord = Static<
  typeof ProjectImageReviewVoteSchema
>;

export const ProjectImageReviewVoteEventSchema = Type.Object({
  id: IDSchema,
  ...ProjectImageKey,
  reviewerId: Type.String(),
  reviewerName: Type.String(),
  action: Type.Union([Type.Literal('cast'), Type.Literal('changed')]),
  previousVote: Nullable(Type.Enum(PatientImageReviewVoteTypes)),
  newVote: Type.Enum(PatientImageReviewVoteTypes),
  previousComment: Nullable(Type.String()),
  newComment: Nullable(Type.String()),
  createdAt: Type.String({ format: 'date-time' }),
});
export type ProjectImageReviewVoteEventRecord = Static<
  typeof ProjectImageReviewVoteEventSchema
>;

export const ProjectSeriesReviewCompletionSchema = Type.Object({
  id: IDSchema,
  projectId: IDSchema,
  seriesId: IDSchema,
  reviewerId: Type.String(),
  reviewerName: Type.String(),
  imageIds: Type.Array(IDSchema, { minItems: 1, uniqueItems: true }),
  imageCount: Type.Integer({ minimum: 1 }),
  imageSetHash: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  completedAt: Type.String({ format: 'date-time' }),
});
export type ProjectSeriesReviewCompletionRecord = Static<
  typeof ProjectSeriesReviewCompletionSchema
>;

/** Database-maintained reference, not a clinical review event. */
export const ProjectSeriesCompletionImageSchema = Type.Object({
  completionId: IDSchema,
  projectId: IDSchema,
  seriesId: IDSchema,
  patientImageId: IDSchema,
});
export type ProjectSeriesCompletionImageRecord = Static<
  typeof ProjectSeriesCompletionImageSchema
>;

export const ProjectImageReviewCompletionSchema = Type.Object({
  id: IDSchema,
  ...ProjectImageKey,
  runId: IDSchema,
  legacyScopeClusterId: Nullable(IDSchema),
  scopeSeriesId: Nullable(IDSchema),
  completedById: Type.String(),
  completedByName: Type.String(),
  createdAt: Type.String({ format: 'date-time' }),
});
export type ProjectImageReviewCompletionRecord = Static<
  typeof ProjectImageReviewCompletionSchema
>;

export const ProjectImageReviewResolutionSchema = Type.Object({
  id: IDSchema,
  ...ProjectImageKey,
  label: Nullable(Type.Enum(ReviewResolutionLabel)),
  origin: Type.Union([
    Type.Literal('admin'),
    Type.Literal('legacy_confirmed'),
    Type.Literal('legacy_unlabeled'),
  ]),
  resolverId: Nullable(Type.String()),
  resolverName: Nullable(Type.String()),
  comment: Nullable(Type.String()),
  legacyResolvedAt: Nullable(Type.String({ format: 'date-time' })),
  confirmedByName: Nullable(Type.String()),
  createdAt: Type.String({ format: 'date-time' }),
  supersededAt: Nullable(Type.String({ format: 'date-time' })),
  supersededById: Nullable(Type.String()),
  supersededByName: Nullable(Type.String()),
});
export type ProjectImageReviewResolutionRecord = Static<
  typeof ProjectImageReviewResolutionSchema
>;

export const ProjectImageReviewStateSchema = Type.Object({
  ...ProjectImageKey,
  reviewState: Type.Enum(ReviewState),
  reviewStateSource: Type.Enum(ReviewStateSource),
  votesCount: Type.Integer({ minimum: 0 }),
  normalVotes: Type.Integer({ minimum: 0 }),
  abnormalVotes: Type.Integer({ minimum: 0 }),
  uncertainVotes: Type.Integer({ minimum: 0 }),
  implicitNormals: Type.Integer({ minimum: 0 }),
  updatedAt: Type.String({ format: 'date-time' }),
});
export type ProjectImageReviewStateRecord = Static<
  typeof ProjectImageReviewStateSchema
>;

/** Provenance sidecar; finalized snapshot rows and artifacts stay unchanged. */
const SnapshotAttributionCommon = {
  snapshotId: IDSchema,
  evidenceSha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  assessedAt: Type.String({ format: 'date-time' }),
};
export const LegacyDatasetSnapshotAttributionSchema = Type.Union([
  Type.Object({
    ...SnapshotAttributionCommon,
    projectId: IDSchema,
    disposition: Type.Literal('ATTRIBUTED'),
    reason: Type.Literal('PROVEN_SERIES'),
  }),
  Type.Object({
    ...SnapshotAttributionCommon,
    projectId: Type.Null(),
    disposition: Type.Literal('UNATTRIBUTED_LEGACY'),
    reason: Type.Union([
      Type.Literal('EMPTY_SNAPSHOT'),
      Type.Literal('UNPROVEN_SERIES'),
      Type.Literal('INCONSISTENT_SERIES'),
    ]),
  }),
]);
export type LegacyDatasetSnapshotAttributionRecord = Static<
  typeof LegacyDatasetSnapshotAttributionSchema
>;
