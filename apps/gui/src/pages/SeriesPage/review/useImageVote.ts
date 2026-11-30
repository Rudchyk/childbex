import { useCallback, useSyncExternalStore } from 'react';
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
 * Vote operations running now (their checks and the refresh after them
 * included), by reviewer and image: one at a time, whether the review form,
 * the context menu or a bulk vote asked. A shared mutation state
 * (fixedCacheKey) shows a request; it does not stop a second one from
 * starting before it is rendered. Other reviewers' keys never collide.
 */
const runningVotes = new Set<string>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export class VoteBusyError extends Error {
  constructor(message = 'a vote on this image is already being saved') {
    super(message);
    this.name = 'VoteBusyError';
  }
}

/**
 * Runs `task` as the only vote operation on every one of `keys` (all or
 * none: throws VoteBusyError when any is running).
 */
export const runExclusive = async <T>(keys: string[], task: () => Promise<T>): Promise<T> => {
  if (keys.some((key) => runningVotes.has(key))) throw new VoteBusyError();
  keys.forEach((key) => runningVotes.add(key));
  changed();
  try {
    return await task();
  } finally {
    keys.forEach((key) => runningVotes.delete(key));
    changed();
  }
};

/** Whether a vote operation runs on any of `keys` (re-renders on change). */
export const useVotesRunning = (keys: string[]) => {
  const joined = keys.join('\n');
  const snapshot = useCallback(
    () => !!joined && joined.split('\n').some((key) => runningVotes.has(key)),
    [joined]
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
};

/** Thrown when there is no signed-in reviewer to send a vote as. */
export class NoReviewerError extends Error {
  constructor() {
    super('you are not signed in as a reviewer');
    this.name = 'NoReviewerError';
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
 * and one operation at a time, a bulk vote included (`exclusive`; `running`
 * while one is). Requests are sent only as the reviewer they were prepared
 * for (`reviewerId`, the signed-in one by default).
 */
export const useImageVote = (patientImageId: string, reviewerId?: string) => {
  const { userId } = useAuth();
  const subject = reviewerId ?? userId;
  const fixedCacheKey = voteKey(subject, patientImageId);
  const [updateVote, updateState] = useUpdatePatientImageReviewVoteMutation({ fixedCacheKey });
  const [addVote, addState] = useAddPatientImageReviewVoteMutation({ fixedCacheKey });
  const isSaving = updateState.isLoading || addState.isLoading;
  const running = useVotesRunning([fixedCacheKey]);

  /** Runs `task` as the only vote operation of this reviewer on the image. */
  const exclusive = useCallback(
    <T>(task: () => Promise<T>): Promise<T> => runExclusive([fixedCacheKey], task),
    [fixedCacheKey]
  );

  /** Saves the vote: changes the saved one (`voteId`), else adds it. */
  const save = useCallback(
    async ({ vote, comment, voteId }: VoteRequest) => {
      if (!subject) throw new NoReviewerError();
      if (voteId) {
        await updateVote({ id: patientImageId, voteId, vote, comment, subject }).unwrap();
        return 'updated' as const;
      }
      await addVote({ id: patientImageId, vote, comment, subject }).unwrap();
      return 'added' as const;
    },
    [patientImageId, subject, updateVote, addVote]
  );

  return { isSaving, running, exclusive, save };
};
