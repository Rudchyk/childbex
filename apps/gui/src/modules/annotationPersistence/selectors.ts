/**
 * Issue #81: save-state selectors for the Viewer (DESIGN-81.md §8.4).
 * Pure functions over queue snapshots. Unsaved, unknown or refused states are
 * never shown as saved. The wording describes saving only: it implies no
 * diagnosis, and no measurement text comes from here (#80 owns that).
 */
import { IMAGE_VERSION_CODES, PAUSED_CODES } from './apiContract';
import type { QueueEntrySnapshot } from './saveQueue';
import type { UnsavedQueue } from './queueRegistry';

/** One annotation's save state, as the user sees it. */
export type AnnotationSaveState =
  | 'saved'
  | 'saving'
  /** An attempt whose outcome is unknown: "may or may not be saved". */
  | 'unknown'
  /** Maintenance freeze or snapshot lock: the same attempt is retried later. */
  | 'paused'
  /** The image file is not the annotation's: reload. */
  | 'imageChanged'
  | 'conflict'
  | 'changedElsewhere'
  /** The signed-in user changed: held, never sent with another session. */
  | 'sessionChanged'
  /** Refused, not committed: an explicit retry. */
  | 'retry'
  /** OD-14: cannot be stored ("not saved: temporary"). */
  | 'temporary';

export const annotationSaveState = (entry: QueueEntrySnapshot): AnnotationSaveState => {
  switch (entry.status) {
    case 'saved':
      return entry.unknown ? 'unknown' : 'saved';
    case 'pending':
    case 'saving':
      return 'saving';
    case 'conflict':
      return entry.code === 'CHANGED_SINCE' ? 'changedElsewhere' : 'conflict';
    case 'blocked':
      return 'sessionChanged';
    case 'notSaved':
      return 'temporary';
    case 'error':
      if ((PAUSED_CODES as readonly string[]).includes(entry.code ?? '')) return 'paused';
      if ((IMAGE_VERSION_CODES as readonly string[]).includes(entry.code ?? '')) return 'imageChanged';
      return entry.unknown ? 'unknown' : 'retry';
  }
};

/** The Series-level status: the most important state wins. */
export type SeriesSaveStatus =
  | 'loading'
  | 'unavailable'
  | 'saved'
  | Exclude<AnnotationSaveState, 'saved'>;

/** Most important first. */
export const SERIES_STATUS_PRIORITY: readonly Exclude<AnnotationSaveState, 'saved'>[] = [
  'unknown',
  'conflict',
  'changedElsewhere',
  'imageChanged',
  'sessionChanged',
  'paused',
  'retry',
  'temporary',
  'saving',
];

export interface SeriesSaveSummary {
  readonly status: SeriesSaveStatus;
  readonly counts: Readonly<Record<AnnotationSaveState, number>>;
  /** Annotations that could not be shown in this load (codes only, no clinical text). */
  readonly notShown: number;
  /** Anything not durably saved (the page guards). */
  readonly unsaved: number;
}

export const seriesSaveState = ({
  hydration,
  entries,
  notShown = 0,
}: {
  /** 'loading' until restore finished; 'unavailable' when this load cannot be persisted. */
  hydration: 'loading' | 'ready' | 'unavailable';
  entries: readonly QueueEntrySnapshot[];
  notShown?: number;
}): SeriesSaveSummary => {
  const counts: Record<AnnotationSaveState, number> = {
    saved: 0,
    saving: 0,
    unknown: 0,
    paused: 0,
    imageChanged: 0,
    conflict: 0,
    changedElsewhere: 0,
    sessionChanged: 0,
    retry: 0,
    temporary: 0,
  };
  for (const e of entries) counts[annotationSaveState(e)] += 1;
  const unsaved = entries.filter((e) => e.status !== 'saved' || e.unknown).length;
  const worst = SERIES_STATUS_PRIORITY.find((state) => counts[state] > 0);
  const status: SeriesSaveStatus =
    hydration === 'loading' ? 'loading' : worst ?? (hydration === 'unavailable' ? 'unavailable' : 'saved');
  return { status, counts, notShown, unsaved };
};

/** DESIGN §8.4 wording. No diagnosis, no measurement. */
export const SAVE_STATUS_TEXT: Readonly<Record<SeriesSaveStatus, string>> = {
  loading: 'Loading annotations…',
  unavailable: 'Annotations unavailable for this load',
  saved: 'All changes saved',
  saving: 'Saving…',
  unknown: 'Save status unknown: retry',
  paused: 'Saving paused (maintenance)',
  imageChanged: 'The image file has changed: reload',
  conflict: 'Conflict: choose',
  changedElsewhere: 'Changed elsewhere: choose',
  sessionChanged: 'Not confirmed as saved: the session changed',
  retry: 'Not saved: retry',
  temporary: 'Not saved: temporary',
};

/** The navigation / logout guard: unknown attempts first ("may or may not be saved"). */
export const guardSummary = (unsaved: readonly UnsavedQueue[]) => ({
  block: unsaved.length > 0,
  unknown: unsaved.reduce((n, q) => n + q.unknown.length, 0),
  unsaved: unsaved.reduce((n, q) => n + q.entries.length, 0),
  queues: unsaved.length,
});
