import { useCallback, useContext, useSyncExternalStore } from 'react';
import { PatientImageReviewVoteTypes } from '@libs/schemas';
import {
  useAddPatientImageReviewVoteMutation,
  useUpdatePatientImageReviewVoteMutation,
} from '../../../store/apis';
import { useAuth } from '../../../auth/useAuth';
import { ReviewSyncContext, type VoteSync } from './reviewSync';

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
 *   server has it since; read again (`resyncVotes`) to go on editing.
 * The review form is read-only in both.
 */
type VoteLock =
  | { state: 'running' }
  | { state: 'unsynced'; since: number; sync: VoteSync; error: unknown };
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

/** Votes saved before `readStart` are shown as the server has them now. */
const syncedUpTo = (readStart: number) => {
  let any = false;
  locks.forEach((lock, key) => {
    if (lock.state === 'unsynced' && lock.since <= readStart) {
      locks.delete(key);
      any = true;
    }
  });
  if (any) changed();
};

export type SyncOutcome = { synced: true } | { synced: false; error: unknown };

/**
 * After a saved vote (inside its `runExclusive`): keeps `keys` locked until
 * the review shows the Series read after `since` (the response's arrival).
 * If that fails the vote stays saved: `keys` become unsynced (never retried
 * automatically, never sent again). Without a review to sync (`sync` null)
 * there is nothing to reconcile.
 */
export const reconcile = async (
  keys: string[],
  since: number,
  sync: VoteSync | null
): Promise<SyncOutcome> => {
  if (!sync) return { synced: true };
  try {
    syncedUpTo(await sync.confirm(since));
    return { synced: true };
  } catch (error) {
    keys.forEach((key) => locks.set(key, { state: 'unsynced', since, sync, error }));
    changed();
    return { synced: false, error };
  }
};

/**
 * Reads the Series again for unsynced `keys` (only a read: the votes are
 * saved). Rejects, and they stay unsynced, when it fails again.
 */
export const resyncVotes = async (keys: string[]) => {
  const pending = keys
    .map((key) => [key, locks.get(key)] as const)
    .filter((entry): entry is readonly [string, Extract<VoteLock, { state: 'unsynced' }>] =>
      entry[1]?.state === 'unsynced'
    );
  if (!pending.length) return;
  pending.forEach(([key]) => locks.set(key, { state: 'running' }));
  changed();
  try {
    const since = Math.max(...pending.map(([, lock]) => lock.since));
    const readStart = await pending[0][1].sync.confirm(since);
    pending.forEach(([key]) => locks.delete(key));
    syncedUpTo(readStart);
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
  /** The reviewer's own saved vote on the image, if any (changed, not added). */
  voteId?: string;
}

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
    async ({ vote, comment, voteId }: VoteRequest) => {
      if (!subject) throw new NoReviewerError();
      if (voteId) {
        await updateVote({ id: patientImageId, voteId, vote, comment, subject }).unwrap();
        return { outcome: 'updated' as const, since: Date.now() };
      }
      await addVote({ id: patientImageId, vote, comment, subject }).unwrap();
      return { outcome: 'added' as const, since: Date.now() };
    },
    [patientImageId, subject, updateVote, addVote]
  );

  /** After `save`, inside `exclusive`: reconciles with the canonical Series. */
  const settle = useCallback(
    (since: number) => reconcile([fixedCacheKey], since, sync),
    [fixedCacheKey, sync]
  );

  /** Reads the Series again after a failed reconciliation (never re-votes). */
  const resync = useCallback(() => resyncVotes([fixedCacheKey]), [fixedCacheKey]);

  return { isSaving, running, unsynced, exclusive, save, settle, resync };
};
