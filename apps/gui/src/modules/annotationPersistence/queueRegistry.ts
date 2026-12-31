/**
 * Issue #81: the save queues of the page's lifetime (DESIGN-81.md §8.1, §8.5).
 *
 * One queue per (subject, project, patient, Series). The registry lives above
 * the viewer: a new load of the same Series gets the same queue, so its
 * drafts and unknown attempts survive a Series reload within the page
 * lifetime (not a full browser reload: memory only). A Series, project or
 * user switch never discards another queue; only an explicit discard does,
 * and a discarded queue is disposed (F9): it never starts another request
 * (F16), but a request already dispatched may still commit.
 */
import type { AnnotationScope } from './apiContract';
import {
  createSaveQueue,
  type QueueEntrySnapshot,
  type QueueEvent,
  type SaveQueue,
  type SaveTransport,
} from './saveQueue';

export interface UnsavedQueue {
  readonly subject: string;
  readonly scope: AnnotationScope;
  /** Ids whose attempt's outcome is unknown ("may or may not be saved"). */
  readonly unknown: readonly string[];
  /** Ids with a request in progress: it may already have reached the server (F16). */
  readonly inFlight: readonly string[];
  readonly entries: readonly QueueEntrySnapshot[];
}

export interface DiscardedQueue {
  readonly subject: string;
  readonly scope: AnnotationScope;
  /** Unknown attempts given up (if they were committed, the next load shows them). */
  readonly unknown: readonly string[];
  /**
   * F16: requests in progress when the queue was discarded. They are NOT
   * cancelled: one that already left the client may still be committed by
   * the server (the next load shows it). Nothing more is sent for them.
   */
  readonly inFlight: readonly string[];
  /** Every id that was not cleanly saved. */
  readonly unsaved: readonly string[];
}

export interface QueueRegistry {
  queueFor(subject: string, scope: AnnotationScope): SaveQueue;
  /** The queue of this subject and scope, if one exists (never creates one). */
  find(subject: string, scope: AnnotationScope): SaveQueue | undefined;
  /** Navigation / logout guard: every queue with unsaved or unknown state, unknown first. */
  unsaved(subject?: string): UnsavedQueue[];
  /** Explicit, user-confirmed discard (e.g. "log out anyway"): disposes and reports. */
  discard(subject: string): DiscardedQueue[];
  /**
   * Before logout: retries every unknown attempt of `subject` once and waits,
   * at most `timeoutMs`, for in-flight requests to settle. Reports what is
   * still unsaved; discards nothing.
   */
  settleForLogout(subject: string, options?: { timeoutMs?: number }): Promise<UnsavedQueue[]>;
}

const keyOf = (subject: string, scope: AnnotationScope) =>
  JSON.stringify([subject, scope.projectId, scope.patientId, scope.seriesId]);

export const createQueueRegistry = ({
  transport,
  currentSubject,
  generationOf,
  newId,
  onChange = () => undefined,
  delay,
}: {
  transport: SaveTransport;
  currentSubject: () => string | undefined;
  /** F20: the authorization generation `subject` owns now (see the queue). */
  generationOf?: (subject: string) => string | undefined;
  newId?: () => string;
  onChange?: (event: QueueEvent & { subject: string; scope: AnnotationScope }) => void;
  /** The logout bound (tests); default: a timer that is cleared once everything settled. */
  delay?: (ms: number) => Promise<void>;
}): QueueRegistry => {
  const queues = new Map<string, SaveQueue>();
  const ofSubject = (subject?: string) =>
    [...queues.values()].filter((q) => subject === undefined || q.subject === subject);
  const report = (q: SaveQueue): UnsavedQueue => ({
    subject: q.subject,
    scope: q.scope,
    unknown: q.unknownIds(),
    inFlight: q.inFlightIds(),
    entries: q.snapshot().filter((e) => e.status !== 'saved' || e.unknown),
  });

  const registry: QueueRegistry = {
    queueFor(subject, scope) {
      const key = keyOf(subject, scope);
      const existing = queues.get(key);
      if (existing) {
        // A Series belongs to one Study: a different Study for the same key is a wrong scope.
        if (existing.scope.studyId !== scope.studyId) throw new Error('Annotation scope mismatch');
        return existing;
      }
      const queue = createSaveQueue({
        transport,
        subject,
        scope,
        currentSubject,
        ...(generationOf ? { currentGeneration: () => generationOf(subject) } : {}),
        newId,
        onChange: (event) => onChange({ ...event, subject, scope: queue.scope }),
      });
      queues.set(key, queue);
      return queue;
    },
    find: (subject, scope) => {
      const queue = queues.get(keyOf(subject, scope));
      return queue && queue.scope.studyId === scope.studyId ? queue : undefined;
    },
    unsaved: (subject) =>
      ofSubject(subject)
        .filter((q) => q.hasUnsaved())
        .map(report)
        .sort((a, b) => Number(b.unknown.length > 0) - Number(a.unknown.length > 0)),
    discard(subject) {
      const dropped: DiscardedQueue[] = [];
      for (const [key, q] of [...queues]) {
        if (q.subject !== subject) continue;
        const unsaved = q.snapshot().filter((e) => e.status !== 'saved' || e.unknown);
        dropped.push({
          subject: q.subject,
          scope: q.scope,
          unknown: q.unknownIds(),
          inFlight: q.inFlightIds(),
          unsaved: unsaved.map((e) => e.id),
        });
        q.dispose();
        queues.delete(key);
      }
      return dropped;
    },
    async settleForLogout(subject, { timeoutMs = 5000 } = {}) {
      const own = ofSubject(subject);
      for (const q of own) {
        for (const e of q.snapshot()) if (e.unknown && e.status === 'error') void q.resume(e.id);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = delay
        ? delay(timeoutMs)
        : new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          });
      try {
        await Promise.race([Promise.all(own.map((q) => q.idle())), bound]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      return registry.unsaved(subject);
    },
  };
  return registry;
};
