import { Type, type Static } from '@sinclair/typebox';
import { IDSchema } from './ID.schema.js';
import {
  PatientImageReviewVoteTypes,
  VotePreconditionSchema,
  VoteRevisionSchema,
} from './PatientImageReviewVote.schema.js';
import {
  BulkReviewVoteResponseSchema,
  CompleteSeriesReviewResponseSchema,
  MAX_BULK_REVIEW_VOTE_IMAGES,
} from './PatientImage.schema.js';

export const ProjectSeriesWriteParamsSchema = Type.Object({
  projectId: IDSchema,
  patientId: IDSchema,
  studyId: IDSchema,
  seriesId: IDSchema,
});
export const ProjectImageWriteParamsSchema = Type.Object({
  ...ProjectSeriesWriteParamsSchema.properties,
  imageId: IDSchema,
});
export const ProjectVoteWriteParamsSchema = Type.Object({
  ...ProjectImageWriteParamsSchema.properties,
  voteId: IDSchema,
});

export const ProjectVoteCreateBodySchema = Type.Object(
  {
    vote: Type.Enum(PatientImageReviewVoteTypes),
    comment: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    expected: VotePreconditionSchema,
  },
  { additionalProperties: false }
);
export const ProjectVotePatchBodySchema = Type.Object(
  {
    vote: Type.Optional(Type.Enum(PatientImageReviewVoteTypes)),
    comment: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    expected: VotePreconditionSchema,
  },
  { additionalProperties: false, minProperties: 2 }
);
/** Issue #85: closed; only the caller's own vote (see ProjectRead.schema). */
export const ProjectVoteResponseSchema = Type.Object(
  {
    id: IDSchema,
    vote: Type.Enum(PatientImageReviewVoteTypes),
    comment: Type.Union([Type.String(), Type.Null()]),
    revision: VoteRevisionSchema,
  },
  { additionalProperties: false }
);
/**
 * Issue #85: closed project copies of the shared bulk and completion response
 * shapes. Every count is about the caller's own votes; the legacy schemas are
 * left unchanged.
 */
export const ProjectBulkVoteResponseSchema = Type.Object(
  BulkReviewVoteResponseSchema.properties,
  { additionalProperties: false }
);
export const ProjectCompleteResponseSchema = Type.Object(
  CompleteSeriesReviewResponseSchema.properties,
  { additionalProperties: false }
);

export const ProjectBulkVoteBodySchema = Type.Object(
  {
    imageIds: Type.Array(IDSchema, {
      minItems: 1,
      maxItems: MAX_BULK_REVIEW_VOTE_IMAGES,
      uniqueItems: true,
    }),
    vote: Type.Enum(PatientImageReviewVoteTypes),
    expected: Type.Array(
      Type.Object(
        { imageId: IDSchema, ...VotePreconditionSchema.properties },
        { additionalProperties: false }
      ),
      { minItems: 1, maxItems: MAX_BULK_REVIEW_VOTE_IMAGES }
    ),
  },
  { additionalProperties: false }
);

export const ProjectCompleteBodySchema = Type.Object(
  {
    presentedImageIds: Type.Array(IDSchema, {
      minItems: 1,
      maxItems: 100000,
      uniqueItems: true,
    }),
    expectedImageSetRevision: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  },
  { additionalProperties: false }
);

export type ProjectVoteCreateBody = Static<typeof ProjectVoteCreateBodySchema>;
export type ProjectVotePatchBody = Static<typeof ProjectVotePatchBodySchema>;
export type ProjectBulkVoteBody = Static<typeof ProjectBulkVoteBodySchema>;
export type ProjectCompleteBody = Static<typeof ProjectCompleteBodySchema>;
