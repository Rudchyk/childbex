import {
  PatientImageReviewVoteSchema,
  VotePreconditionSchema,
} from './PatientImageReviewVote.schema.js';
import { Type, type Static } from '@sinclair/typebox';

const { comment, vote } = PatientImageReviewVoteSchema.properties;

export const PatientImageReviewVoteRequestBodySchema = Type.Object({
  comment,
  vote,
  /** The own vote the reviewer saw (required: 428 when missing). */
  expected: VotePreconditionSchema,
});

export type PatientImageReviewVoteRequestBody = Static<
  typeof PatientImageReviewVoteRequestBodySchema
>;
