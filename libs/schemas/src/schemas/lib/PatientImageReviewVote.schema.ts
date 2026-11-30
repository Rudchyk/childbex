import { Type, type Static } from '@sinclair/typebox';
import { TimestampsSchema } from './Timestamps.schemas.js';
import { IDSchema } from './ID.schema.js';
import { Nullable } from '../../utils/typebox-helpers.js';

export enum PatientImageReviewVoteTypes {
  NORMAL = 'normal',
  ABNORMAL = 'abnormal',
  UNCERTAIN = 'uncertain',
}

/**
 * The version of a vote: 1 when cast, +1 on every change of its value or
 * comment (never reused, so a vote changed and changed back is a newer
 * version). Writers name the version they saw (optimistic concurrency).
 */
export const VoteRevisionSchema = Type.Integer({ minimum: 1 });

export const PatientImageReviewVoteSchema = Type.Object({
  id: IDSchema,
  patientImageId: IDSchema,
  reviewerId: Type.String(),
  reviewerName: Type.String(),
  vote: Type.Enum(PatientImageReviewVoteTypes),
  comment: Nullable(Type.String()),
  revision: VoteRevisionSchema,
  ...TimestampsSchema.properties,
});

export type PatientImageReviewVote = Static<
  typeof PatientImageReviewVoteSchema
>;

/**
 * The reviewer's own vote on an image as the client saw it, required by
 * every vote write: `{ voteId: null, revision: null }` = no own vote yet;
 * otherwise that vote at that revision. Any other state on the server is a
 * conflict (409 VOTE_CONFLICT): nothing is changed.
 */
export const VotePreconditionSchema = Type.Object(
  {
    voteId: Nullable(IDSchema),
    revision: Nullable(VoteRevisionSchema),
  },
  { additionalProperties: false }
);

export type VotePrecondition = Static<typeof VotePreconditionSchema>;
