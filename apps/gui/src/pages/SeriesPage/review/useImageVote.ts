import { useCallback } from 'react';
import { PatientImageReviewVoteTypes } from '@libs/schemas';
import {
  useAddPatientImageReviewVoteMutation,
  useUpdatePatientImageReviewVoteMutation,
} from '../../../store/apis';
import { useAuth } from '../../../auth/useAuth';

/** The request state of a reviewer's vote on one image (RTK fixedCacheKey). */
export const voteKey = (reviewerId: string | undefined, patientImageId: string) =>
  `review-vote:${reviewerId ?? 'anonymous'}:${patientImageId}`;

/**
 * Vote requests running now (checks before them included), by reviewer and
 * image: one at a time, whether the review form or the context menu asked.
 * A shared mutation state (fixedCacheKey) shows a request; it does not stop
 * a second one from starting before it is rendered.
 */
const runningVotes = new Set<string>();

export class VoteBusyError extends Error {
  constructor() {
    super('a vote on this image is already being saved');
    this.name = 'VoteBusyError';
  }
}

export interface VoteRequest {
  vote: PatientImageReviewVoteTypes;
  comment: string | null;
  /** The reviewer's own saved vote on the image, if any (changed, not added). */
  voteId?: string;
}

/**
 * The current reviewer's vote on one image, shared by the review form and
 * the context menu: the same mutations and pending state (fixedCacheKey),
 * and one request at a time (`exclusive`).
 */
export const useImageVote = (patientImageId: string) => {
  const { userId } = useAuth();
  const fixedCacheKey = voteKey(userId, patientImageId);
  const [updateVote, updateState] = useUpdatePatientImageReviewVoteMutation({ fixedCacheKey });
  const [addVote, addState] = useAddPatientImageReviewVoteMutation({ fixedCacheKey });
  const isSaving = updateState.isLoading || addState.isLoading;

  /** Runs `task` as the only vote request of this reviewer on the image. */
  const exclusive = useCallback(
    async <T>(task: () => Promise<T>): Promise<T> => {
      if (runningVotes.has(fixedCacheKey)) throw new VoteBusyError();
      runningVotes.add(fixedCacheKey);
      try {
        return await task();
      } finally {
        runningVotes.delete(fixedCacheKey);
      }
    },
    [fixedCacheKey]
  );

  /** Saves the vote: changes the saved one (`voteId`), else adds it. */
  const save = useCallback(
    async ({ vote, comment, voteId }: VoteRequest) => {
      if (voteId) {
        await updateVote({ id: patientImageId, voteId, vote, comment }).unwrap();
        return 'updated' as const;
      }
      await addVote({ id: patientImageId, vote, comment }).unwrap();
      return 'added' as const;
    },
    [patientImageId, updateVote, addVote]
  );

  const isRunning = useCallback(() => runningVotes.has(fixedCacheKey), [fixedCacheKey]);

  return { isSaving, isRunning, exclusive, save };
};
