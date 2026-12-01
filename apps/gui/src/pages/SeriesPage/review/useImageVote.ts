import { useCallback, useContext, useSyncExternalStore } from 'react';
import {
  PatientImageReviewVoteTypes,
  type SeriesImage,
  type VotePrecondition,
} from '@libs/schemas';
import {
  useAddPatientImageReviewVoteMutation,
  useUpdatePatientImageReviewVoteMutation,
} from '../../../store/apis';
import { useAuth } from '../../../auth/useAuth';
import {
  ReviewSyncContext,
  SyncError,
  type SyncConfirmation,
  type VoteSync,
} from './reviewSync';

/** The request state of a reviewer's vote on one image (RTK fixedCacheKey). */
export const voteKey = (reviewerId: string | undefined, patientImageId: string) =>
  `review-vote:${reviewerId ?? 'anonymous'}:${patientImageId}`;

/**
 * Vote operations by reviewer and image: one at a time, whether the review
 * form, the context menu or a bulk vote asked. A shared mutation state
 * (fixedCacheKey) shows a request; it does not stop a second one from
 * starting before it is rendered. Other reviewers' keys never collide.
 * - running: its checks, the request and the reconciliation after it;
 * - unsynced: saved, but the review could not be shown the Series as the
 *   server has it since; read again (`resyncVotes`) to go on editing. It
 *   belongs to one reviewer, image, patient and Series: only a read of that
 *   Series showing that image clears it.
 * The review form is read-only in both.
 */
type Unsynced = {
  state: 'unsynced';
  reviewerId: string | undefined;
  imageId: string;
  patientId: string;
  seriesId: string;
  since: number;
  error: unknown;
};
type VoteLock = { state: 'running' } | Unsynced;
const locks = new Map<string, VoteLock>();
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
 * none: throws VoteBusyError when any is running or not synced yet).
 */
export const runExclusive = async <T>(keys: string[], task: () => Promise<T>): Promise<T> => {
  if (keys.some((key) => locks.has(key))) throw new VoteBusyError();
  keys.forEach((key) => locks.set(key, { state: 'running' }));
  changed();
  try {
    return await task();
  } finally {
    // Left unsynced by `reconcile`: kept until read again.
    keys.forEach((key) => {
      if (locks.get(key)?.state === 'running') locks.delete(key);
    });
    changed();
  }
};

/** Whether `confirmed` shows the vote of `lock` as the server has it. */
const covers = (confirmed: SyncConfirmation, lock: Unsynced) =>
  lock.patientId === confirmed.patientId &&
  lock.seriesId === confirmed.seriesId &&
  confirmed.imageIds.has(lock.imageId) &&
  lock.since <= confirmed.startedTimeStamp;

/**
 * The unsynced votes of `reviewerId` that `confirmed` (a read of one Series,
 * shown) now shows as saved: only that reviewer's, in that patient's
 * Series, on images it presents. Any other lock is left as it is.
 */
const syncedBy = (reviewerId: string | undefined, confirmed: SyncConfirmation) => {
  let any = false;
  locks.forEach((lock, key) => {
    if (lock.state === 'unsynced' && lock.reviewerId === reviewerId && covers(confirmed, lock)) {
      locks.delete(key);
      any = true;
    }
  });
  if (any) changed();
};

export type SyncOutcome = { synced: true } | { synced: false; error: unknown };

/**
 * After `reviewerId`'s saved vote on `imageIds` (inside its
 * `runExclusive`): keeps them locked until the review (`sync`) shows the
 * Series read after `since` (the response's arrival). If that fails the
 * vote stays saved: they become unsynced in that review's Series (never
 * retried automatically, never sent again). Without a review to sync
 * (`sync` null) there is nothing to reconcile.
 */
export const reconcile = async (
  reviewerId: string | undefined,
  imageIds: string[],
  since: number,
  sync: VoteSync | null
): Promise<SyncOutcome> => {
  if (!sync) return { synced: true };
  try {
    syncedBy(reviewerId, await sync.confirm(since));
    return { synced: true };
  } catch (error) {
    imageIds.forEach((imageId) =>
      locks.set(voteKey(reviewerId, imageId), {
        state: 'unsynced',
        reviewerId,
        imageId,
        patientId: sync.scope.patientId,
        seriesId: sync.scope.seriesId,
        since,
        error,
      })
    );
    changed();
    return { synced: false, error };
  }
};

/**
 * Reads the Series again for `reviewerId`'s unsynced votes on `imageIds`,
 * with the review shown now (`sync`, never one closed since): only a read,
 * the votes are saved. Only votes of that review's patient and Series are
 * read again. Rejects, and they stay unsynced, when it fails again.
 */
export const resyncVotes = async (
  reviewerId: string | undefined,
  imageIds: string[],
  sync: VoteSync | null
) => {
  const pending = imageIds
    .map((imageId) => [voteKey(reviewerId, imageId), locks.get(voteKey(reviewerId, imageId))] as const)
    .filter(
      (entry): entry is readonly [string, Unsynced] =>
        entry[1]?.state === 'unsynced' &&
        !!sync &&
        entry[1].patientId === sync.scope.patientId &&
        entry[1].seriesId === sync.scope.seriesId
    );
  if (!sync || !pending.length) return;
  pending.forEach(([key]) => locks.set(key, { state: 'running' }));
  changed();
  try {
    const confirmed = await sync.confirm(Math.max(...pending.map(([, lock]) => lock.since)));
    pending.forEach(([key, lock]) => {
      if (covers(confirmed, lock)) locks.delete(key);
      else locks.set(key, { ...lock, error: new SyncError('the image is not in this Series') });
    });
    syncedBy(reviewerId, confirmed);
    changed();
  } catch (error) {
    pending.forEach(([key, lock]) => locks.set(key, { ...lock, error }));
    changed();
    throw error;
  }
};

/** Tests only: forgets every lock (the store outlives a test's components). */
export const resetVoteLocksForTests = () => {
  locks.clear();
  changed();
};

/** Whether any of `keys` is locked: running or unsynced (re-renders on change). */
export const useVotesRunning = (keys: string[]) => {
  const joined = keys.join('\n');
  const snapshot = useCallback(
    () => !!joined && joined.split('\n').some((key) => locks.has(key)),
    [joined]
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
};

/** Whether any of `keys` is saved but not synced (re-renders on change). */
export const useVotesUnsynced = (keys: string[]) => {
  const joined = keys.join('\n');
  const snapshot = useCallback(
    () => !!joined && joined.split('\n').some((key) => locks.get(key)?.state === 'unsynced'),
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
  /**
   * The reviewer's own vote on the image as the reviewer saw it, the base of
   * this change (issue #76): none, or its id and revision. Never replaced by
   * a newer version read since: the server refuses any other version (409
   * VOTE_CONFLICT) and nothing is retried.
   */
  expected: VotePrecondition;
}

/** No own vote on the image yet. */
export const NO_VOTE: VotePrecondition = { voteId: null, revision: null };

/** The precondition naming a saved vote (or none). */
export const seenVote = (
  saved: Pick<SeriesImage['votes'][number], 'id' | 'revision'> | null | undefined
): VotePrecondition => (saved ? { voteId: saved.id, revision: saved.revision } : NO_VOTE);

/** The server refused a vote: the own vote is not the version that was seen. */
export const isVoteConflict = (error: unknown) =>
  !!error &&
  typeof error === 'object' &&
  (error as { status?: unknown }).status === 409 &&
  (error as { data?: { code?: unknown } }).data?.code === 'VOTE_CONFLICT';

/**
 * The current reviewer's vote on one image, shared by the review form and
 * the context menu: the same mutations and pending state (fixedCacheKey),
 * and one operation at a time, a bulk vote included (`exclusive`; `running`
 * while one is or while it is not synced). Requests are sent only as the
 * reviewer they were prepared for (`reviewerId`, the signed-in one by
 * default). After a saved vote, `settle` keeps it locked until the review
 * shows the Series as the server has it (the Series review's
 * ReviewSyncContext; without one, e.g. a form shown on its own, there is
 * nothing to reconcile).
 */
export const useImageVote = (patientImageId: string, reviewerId?: string) => {
  const { userId } = useAuth();
  const sync = useContext(ReviewSyncContext);
  const subject = reviewerId ?? userId;
  const fixedCacheKey = voteKey(subject, patientImageId);
  const [updateVote, updateState] = useUpdatePatientImageReviewVoteMutation({ fixedCacheKey });
  const [addVote, addState] = useAddPatientImageReviewVoteMutation({ fixedCacheKey });
  const isSaving = updateState.isLoading || addState.isLoading;
  const running = useVotesRunning([fixedCacheKey]);
  const unsynced = useVotesUnsynced([fixedCacheKey]);

  /** Runs `task` as the only vote operation of this reviewer on the image. */
  const exclusive = useCallback(
    <T>(task: () => Promise<T>): Promise<T> => runExclusive([fixedCacheKey], task),
    [fixedCacheKey]
  );

  /**
   * Saves the vote: changes the saved one (`voteId`), else adds it.
   * `since`: when the response arrived (any later read shows it).
   */
  const save = useCallback(
    async ({ vote, comment, expected }: VoteRequest) => {
      if (!subject) throw new NoReviewerError();
      if (expected.voteId) {
        await updateVote({
          id: patientImageId,
          voteId: expected.voteId,
          vote,
          comment,
          expected,
          subject,
        }).unwrap();
        return { outcome: 'updated' as const, since: Date.now() };
      }
      await addVote({ id: patientImageId, vote, comment, expected, subject }).unwrap();
      return { outcome: 'added' as const, since: Date.now() };
    },
    [patientImageId, subject, updateVote, addVote]
  );

  /** After `save`, inside `exclusive`: reconciles with the canonical Series. */
  const settle = useCallback(
    (since: number) => reconcile(subject, [patientImageId], since, sync),
    [subject, patientImageId, sync]
  );

  /**
   * After a refused vote (VOTE_CONFLICT), inside `exclusive`: shows the vote
   * as the server has it now (only a read; nothing is sent again). Resolves
   * whether that worked: when not (or without a Series review to read), the
   * vote shown is not known to be current, and a vote based on it is
   * refused again.
   */
  const refreshAfterConflict = useCallback(async (): Promise<boolean> => {
    if (!sync) return false;
    try {
      await sync.confirm(Date.now());
      return true;
    } catch {
      return false;
    }
  }, [sync]);

  /** Reads the Series again after a failed reconciliation (never re-votes). */
  const resync = useCallback(
    () => resyncVotes(subject, [patientImageId], sync),
    [subject, patientImageId, sync]
  );

  return { isSaving, running, unsynced, exclusive, save, settle, resync, refreshAfterConflict };
};
