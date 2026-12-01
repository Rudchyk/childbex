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

/** The Series a review reconciles. */
export interface SyncScope {
  patientId: string;
  seriesId: string;
}

/** A read of the review's Series, started at `startedTimeStamp`, shown. */
export interface SyncConfirmation extends SyncScope {
  startedTimeStamp: number;
  /** The images it presents. */
  imageIds: Set<string>;
}

/** Reconciles one review (one patient's Series) with the server. */
export interface VoteSync {
  scope: SyncScope;
  /**
   * The Series as read by a request started at or after `since` (one
   * already running from before is joined, then read again). Rejects when
   * it cannot be read, also in time.
   */
  read: (since: number) => Promise<{ data: PatientSeriesResponse; startedTimeStamp: number }>;
  /**
   * Resolves once the review shows the Series read by a request started at
   * or after `since` (e.g. when a vote's response arrived): the store has
   * it and the review has rendered it (or the review was closed meanwhile).
   * Never sends a vote. Rejects when the Series cannot be read, in time or
   * at all (then nothing is retried automatically).
   */
  confirm: (since: number) => Promise<SyncConfirmation>;
}

export const ReviewSyncContext = createContext<VoteSync | null>(null);

/** Finished reads at most per call (a running request joined first). */
const MAX_READS = 3;
/**
 * How long a call may take to read the Series: every read it waits for,
 * one that never answers included. A late answer is ignored (the request
 * is never aborted: RTK Query shares it).
 */
export const READ_TIMEOUT_MS = 15000;
const READ_POLL_MS = 50;
/** How long the review may take to render a read Series. */
const RENDER_TIMEOUT_MS = 5000;

export class SyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncError';
  }
}

/** `work`, or a SyncError once `deadline` (ms) has passed. */
const beforeDeadline = <T>(work: PromiseLike<T>, deadline: number) =>
  new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new SyncError('the Series could not be read in time')),
      Math.max(0, deadline - Date.now())
    );
    Promise.resolve(work).then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      }
    );
  });

/**
 * The review's reconciliation with the canonical Series. `read` starts (or
 * joins: RTK Query lets a lazy query join a request already running for the
 * same Series, which may have started before the vote) a read; only a read
 * started at or after `since` counts, and a confirmation only once `data`
 * (what the review renders) is that read's data. Unmounted: nothing left to
 * show, so a confirmation ends with the read.
 */
export const useCanonicalSync = (
  read: () => PromiseLike<SeriesRead>,
  data: PatientSeriesResponse
): VoteSync => {
  const renderedRef = useRef(data);
  const mountedRef = useRef(true);
  const waitersRef = useRef(new Set<{ data: PatientSeriesResponse; done: () => void }>());
  const patientId = data.patient.id;
  const seriesId = data.series.id;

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
        const state = await beforeDeadline(read(), deadline);
        if (state.isError) throw state.error ?? new SyncError('the Series could not be read');
        // Still running and not joined (RTK Query joins only requests it
        // started from the same dispatch): wait for it, then read again.
        if (state.isLoading) {
          if (Date.now() + READ_POLL_MS > deadline) {
            throw new SyncError('the Series could not be read in time');
          }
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
    async (since: number): Promise<SyncConfirmation> => {
      const fresh = await readSince(since);
      if (fresh.data.patient.id !== patientId || fresh.data.series.id !== seriesId) {
        throw new SyncError('another Series was read');
      }
      await rendered(fresh.data);
      return {
        patientId,
        seriesId,
        startedTimeStamp: fresh.startedTimeStamp,
        imageIds: new Set(fresh.data.images.map(({ id }) => id)),
      };
    },
    [readSince, rendered, patientId, seriesId]
  );

  return useMemo(
    () => ({ scope: { patientId, seriesId }, read: readSince, confirm }),
    [patientId, seriesId, readSince, confirm]
  );
};
