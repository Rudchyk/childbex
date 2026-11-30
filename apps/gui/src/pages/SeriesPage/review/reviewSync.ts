import { createContext, useCallback, useEffect, useMemo, useRef } from 'react';
import type { PatientSeriesResponse } from '@libs/schemas';

/**
 * A read of the Series as RTK Query reports it when the request ends (the
 * lazy query's result, which may be a request that was already running).
 */
export interface SeriesRead {
  isSuccess: boolean;
  isError: boolean;
  /** A request is still running (one the trigger could not join). */
  isLoading?: boolean;
  error?: unknown;
  data?: PatientSeriesResponse;
  /** When the request that produced this state was started (ms). */
  startedTimeStamp?: number;
}

/** Reconciles the review with the Series as the server has it. */
export interface VoteSync {
  /**
   * The Series as read by a request started at or after `since` (one
   * already running from before is joined, then read again). Rejects when
   * it cannot be read.
   */
  read: (since: number) => Promise<{ data: PatientSeriesResponse; startedTimeStamp: number }>;
  /**
   * Resolves once the review shows the Series read by a request started at
   * or after `since` (e.g. when a vote's response arrived): the store has
   * it and the review has rendered it. Never sends a vote. Rejects when the
   * Series cannot be read (then nothing is retried automatically).
   * Resolves with that request's start.
   */
  confirm: (since: number) => Promise<number>;
}

export const ReviewSyncContext = createContext<VoteSync | null>(null);

/** Finished reads at most per call (a running request joined first). */
const MAX_READS = 3;
/** How long a call waits for reads it cannot join (another one running). */
const READ_TIMEOUT_MS = 15000;
const READ_POLL_MS = 50;
/** How long the review may take to render a read Series. */
const RENDER_TIMEOUT_MS = 5000;

export class SyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncError';
  }
}

/**
 * The review's reconciliation with the canonical Series. `read` starts (or
 * joins: RTK Query lets a lazy query join a request already running for the
 * same Series, which may have started before the vote) a read; only a read
 * started at or after `since` counts, and a confirmation only once `data`
 * (what the review renders) is that read's data. Unmounted: nothing left to
 * show, so a pending confirmation ends.
 */
export const useCanonicalSync = (
  read: () => PromiseLike<SeriesRead>,
  data: PatientSeriesResponse
): VoteSync => {
  const renderedRef = useRef(data);
  const mountedRef = useRef(true);
  const waitersRef = useRef(new Set<{ data: PatientSeriesResponse; done: () => void }>());

  // After the commit: the review and its form have these props.
  useEffect(() => {
    renderedRef.current = data;
    waitersRef.current.forEach((waiter) => {
      if (waiter.data === data) waiter.done();
    });
  }, [data]);
  useEffect(() => {
    mountedRef.current = true;
    const waiters = waitersRef.current;
    return () => {
      mountedRef.current = false;
      waiters.forEach((waiter) => waiter.done());
    };
  }, []);

  const rendered = useCallback(
    (target: PatientSeriesResponse) =>
      new Promise<void>((resolve, reject) => {
        if (!mountedRef.current || renderedRef.current === target) {
          resolve();
          return;
        }
        const waiter = {
          data: target,
          done: () => {
            window.clearTimeout(timer);
            waitersRef.current.delete(waiter);
            resolve();
          },
        };
        const timer = window.setTimeout(() => {
          waitersRef.current.delete(waiter);
          reject(new SyncError('the refreshed votes were not shown'));
        }, RENDER_TIMEOUT_MS);
        waitersRef.current.add(waiter);
      }),
    []
  );

  const readSince = useCallback(
    async (since: number) => {
      const deadline = Date.now() + READ_TIMEOUT_MS;
      for (let reads = 0; reads < MAX_READS; ) {
        const state = await read();
        if (state.isError) throw state.error ?? new SyncError('the Series could not be read');
        // Still running and not joined (RTK Query joins only requests it
        // started from the same dispatch): wait for it, then read again.
        if (state.isLoading) {
          if (Date.now() > deadline) throw new SyncError('the Series could not be read in time');
          await new Promise((resolve) => window.setTimeout(resolve, READ_POLL_MS));
          continue;
        }
        reads += 1;
        if (
          state.isSuccess &&
          state.data &&
          state.startedTimeStamp !== undefined &&
          state.startedTimeStamp >= since
        ) {
          return { data: state.data, startedTimeStamp: state.startedTimeStamp };
        }
        // A read from before `since` (joined while running): read again.
      }
      throw new SyncError('the Series could not be read again');
    },
    [read]
  );

  const confirm = useCallback(
    async (since: number) => {
      const fresh = await readSince(since);
      await rendered(fresh.data);
      return fresh.startedTimeStamp;
    },
    [readSince, rendered]
  );

  return useMemo(() => ({ read: readSince, confirm }), [readSince, confirm]);
};
