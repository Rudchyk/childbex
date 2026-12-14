/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: save-state selectors (DESIGN §8.4). Unsaved,
// unknown or refused states are never shown as saved.
import { randomUUID } from 'node:crypto';
import {
  SAVE_STATUS_TEXT,
  annotationSaveState,
  guardSummary,
  seriesSaveState,
} from './selectors';
import type { QueueEntrySnapshot } from './saveQueue';
import { createRig } from './testing/rig';

const entry = (over: Partial<QueueEntrySnapshot>): QueueEntrySnapshot => ({
  id: randomUUID(),
  status: 'saved',
  code: null,
  revision: 1,
  unknown: false,
  retryable: false,
  conflict: null,
  resolutionRefused: null,
  unpersistable: null,
  ...over,
});

describe('annotationSaveState', () => {
  it('maps every queue state; nothing unsaved reads as saved', () => {
    const cases: [Partial<QueueEntrySnapshot>, string][] = [
      [{ status: 'saved' }, 'saved'],
      [{ status: 'saved', unknown: true }, 'unknown'],
      [{ status: 'pending' }, 'saving'],
      [{ status: 'saving' }, 'saving'],
      [{ status: 'error', code: 'NETWORK', unknown: true }, 'unknown'],
      [{ status: 'error', code: 'MUTATION_OUTCOME_UNKNOWN', unknown: true }, 'unknown'],
      [{ status: 'error', code: 'REVIEW_FROZEN', unknown: true }, 'paused'],
      [{ status: 'error', code: 'REVIEW_LOCKED', unknown: true }, 'paused'],
      [{ status: 'error', code: 'IMAGE_VERSION_MISMATCH' }, 'imageChanged'],
      [{ status: 'error', code: 'IMAGE_CHANGED' }, 'imageChanged'],
      [{ status: 'error', code: 'INVALID_ANNOTATION:outOfBounds' }, 'retry'],
      [{ status: 'conflict', code: 'REVISION_CONFLICT' }, 'conflict'],
      [{ status: 'conflict', code: 'CHANGED_SINCE' }, 'changedElsewhere'],
      [{ status: 'blocked', code: 'SESSION_CHANGED' }, 'sessionChanged'],
      [{ status: 'notSaved', code: 'outOfBounds' }, 'temporary'],
    ];
    for (const [over, state] of cases) expect([over, annotationSaveState(entry(over))]).toEqual([over, state]);
  });
});

describe('seriesSaveState', () => {
  it('loading until restore finished; then the most important state; saved only when everything is', () => {
    expect(seriesSaveState({ hydration: 'loading', entries: [entry({ status: 'error', unknown: true })] }).status).toBe('loading');
    expect(seriesSaveState({ hydration: 'ready', entries: [] }).status).toBe('saved');
    expect(seriesSaveState({ hydration: 'ready', entries: [entry({})] })).toMatchObject({ status: 'saved', unsaved: 0 });
    const mixed = [
      entry({ status: 'notSaved', code: 'outOfBounds' }),
      entry({ status: 'saving' }),
      entry({ status: 'conflict', code: 'REVISION_CONFLICT' }),
      entry({ status: 'error', code: 'NETWORK', unknown: true }),
    ];
    const summary = seriesSaveState({ hydration: 'ready', entries: mixed, notShown: 2 });
    expect(summary).toMatchObject({ status: 'unknown', unsaved: 4, notShown: 2 });
    expect(summary.counts).toMatchObject({ temporary: 1, saving: 1, conflict: 1, unknown: 1, saved: 0 });
    expect(seriesSaveState({ hydration: 'ready', entries: mixed.slice(0, 2) }).status).toBe('temporary');
    expect(seriesSaveState({ hydration: 'unavailable', entries: [] }).status).toBe('unavailable');
    expect(seriesSaveState({ hydration: 'unavailable', entries: [entry({ status: 'notSaved' })] }).status).toBe('temporary');
  });

  it('has wording for every status, about saving only (no diagnosis, no measurement)', () => {
    for (const text of Object.values(SAVE_STATUS_TEXT)) {
      expect(text).not.toMatch(/diagnos|normal|abnormal|lesion|mm\b|cm\b|length|area/i);
    }
  });
});

describe('guardSummary', () => {
  it('blocks navigation while anything is unsaved and counts unknown attempts apart', async () => {
    const rig = createRig();
    expect(guardSummary(rig.registry.unsaved())).toEqual({ block: false, unknown: 0, unsaved: 0, queues: 0 });
    rig.fault('dropResponse');
    await rig.queue.submit(randomUUID(), { deleted: false, payload: rig.payload() });
    rig.queue.markUnpersistable(randomUUID(), 'outOfBounds');
    expect(guardSummary(rig.registry.unsaved())).toEqual({ block: true, unknown: 1, unsaved: 2, queues: 1 });
  });
});
