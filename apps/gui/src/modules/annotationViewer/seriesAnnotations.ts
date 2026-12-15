/**
 * Issue #81 Phase 81.3b: the annotations of one Series in the project-aware
 * private Viewer. Connects each dwv load (`DicomAnnotationHost`) to the
 * Series' save queue: restore first, then drawing (DESIGN-81.md §8.2), and
 * the user's answers to conflicts, failures and refusals. No React.
 *
 * A load is used only while it is the viewer's current one; every late
 * answer of a replaced load is dropped. The queue itself belongs to the
 * (subject, scope) and outlives the load.
 */
import type {
  DicomAnnotationHost,
  DicomAnnotationLoad,
} from '../../components/lib/DicomViewer/DicomViewer.annotationHost';
import {
  createHydrationLoad,
  createLoadIndex,
  createServerStateCheck,
  hydrateSeries,
  imageFingerprint,
  seriesSaveState,
  type AnnotationScope,
  type LoadIndex,
  type LoadedImage,
  type QueueEntrySnapshot,
  type SaveQueue,
  type SeriesSaveSummary,
} from '../annotationPersistence';
import { createDwvBridge, type DwvBridge } from './dwvBridge';
import type { AnnotationRuntime } from './runtime';

export type AnnotationPhase =
  /** No load yet, or its annotations are being restored: no drawing. */
  | 'loading'
  /** Restored: completed changes are saved. */
  | 'ready'
  /** This load cannot be persisted (OD-14): drawing allowed, nothing is saved. */
  | 'temporary'
  /** The stored annotations could not be listed: no drawing, retry. */
  | 'listFailed'
  /** No images, no valid scope, or the queue was discarded: no drawing. */
  | 'unavailable';

/** Something the user must know about one annotation (codes only, no clinical text). */
export interface AnnotationReport {
  readonly kind: 'refused' | 'notShown' | 'notKept' | 'notAdopted' | 'removed' | 'unconfirmed';
  readonly id: string | null;
  readonly code: string;
}

export interface SeriesAnnotationsState {
  readonly phase: AnnotationPhase;
  /** Why it is temporary, listFailed or unavailable. */
  readonly code: string | null;
  readonly summary: SeriesSaveSummary;
  readonly entries: readonly QueueEntrySnapshot[];
  readonly reports: readonly AnnotationReport[];
  /** Undo or redo was refused: it would cross a "Use saved version" or a discard. */
  readonly undoRefused: boolean;
  /** Annotations of this Series with a request that may already have reached the server. */
  readonly inFlight: number;
  /** Unsaved annotations of the same user in other Series of this tab. */
  readonly elsewhere: number;
}

export interface SeriesAnnotations {
  readonly host: Omit<DicomAnnotationHost, 'drawEnabled' | 'labelHint'>;
  getState(): SeriesAnnotationsState;
  subscribe(listener: () => void): () => void;
  /** Read now: whether this user has anything in this tab that is not saved. */
  hasUnsaved(): boolean;
  retry(id: string): void;
  /** Every retryable or held attempt of this user, in any Series of this tab. */
  retryAll(): void;
  /** Lists the stored annotations again after a failure. */
  retryList(): void;
  keepMine(id: string): void;
  takeServer(id: string): void;
  /** Gives up a local state that was never saved; the saved one is shown again. */
  discardLocal(id: string): void;
}

export const createSeriesAnnotations = ({
  runtime,
  subject,
  scope,
  imageIdOf,
  isCurrent,
}: {
  runtime: AnnotationRuntime;
  subject: string;
  scope: AnnotationScope;
  /** The server's image id of a loaded file (its `list` entry). */
  imageIdOf: (source: string) => string | undefined;
  /** Whether the workspace still owns the route and the session (#100). */
  isCurrent: () => boolean;
}): SeriesAnnotations => {
  let queue: SaveQueue | null = null;
  try {
    queue = runtime.registry.queueFor(subject, scope);
  } catch {
    // Never another scope or a default project: no persistence at all.
  }

  type Active = { load: DicomAnnotationLoad; bridge: DwvBridge; index: LoadIndex | null };
  let load: DicomAnnotationLoad | null = null;
  let active: Active | null = null;
  let phase: AnnotationPhase = queue ? 'loading' : 'unavailable';
  let code: string | null = queue ? null : 'invalidScope';
  let reports: AnnotationReport[] = [];
  let undoRefused = false;
  /** The state as last read; null: to be computed again. */
  let state: SeriesAnnotationsState | null = null;
  const listeners = new Set<() => void>();

  const changed = () => {
    state = null;
    for (const listener of [...listeners]) listener();
  };
  const enter = (next: AnnotationPhase, why: string | null = null) => {
    phase = next;
    code = why;
    changed();
  };
  /** Replaces what was reported about `id`. */
  const report = (id: string, kind: AnnotationReport['kind'] | null, why = '') => {
    reports = reports.filter((r) => r.id !== id);
    if (kind) reports.push({ kind, id, code: why });
  };

  const release = () => {
    active?.bridge.dispose();
    active = null;
    load = null;
    reports = [];
    undoRefused = false;
  };

  const bridgeFor = (
    current: DicomAnnotationLoad,
    own: SaveQueue,
    index: LoadIndex | null,
    temporary: string | null
  ) =>
    createDwvBridge({
      dwv: current.dwv,
      app: current.app,
      dataId: current.dataId,
      divId: current.divId,
      queue: own,
      isCurrent: current.isCurrent,
      index,
      temporary,
    });

  /** Drawing without saving, under the "temporary" notice (OD-14). */
  const goTemporary = (current: DicomAnnotationLoad, why: string) => {
    if (!queue) return;
    if (active) active.bridge.setTemporary(why);
    else active = { load: current, index: null, bridge: bridgeFor(current, queue, null, why) };
    // Drafts of an earlier load are kept, but cannot be verified against this one.
    const shown = new Set(active.bridge.shownIds());
    for (const draft of queue.drafts())
      if (!shown.has(draft.id) && !draft.desired?.deleted)
        report(draft.id, 'notShown', 'loadNotVerified');
    enter('temporary', why);
  };

  const hydrate = async (current: Active, index: LoadIndex) => {
    if (!queue) return;
    const own = () => active === current && current.load.isCurrent() && phase === 'loading';
    const result = await hydrateSeries({
      transport: runtime.transport,
      queue,
      load: createHydrationLoad(index, current.bridge.shownIds()),
      isCurrent: () => own() && isCurrent(),
      build: current.bridge.build,
    });
    if (!own()) return;
    if (result.status === 'stale') {
      // The session is not this workspace's any more, or the queue was discarded.
      enter('unavailable', 'stale');
      return;
    }
    if (result.status === 'listFailed') {
      enter('listFailed', result.code);
      return;
    }
    reports = [
      ...result.refused.map((r) => ({ kind: 'refused' as const, id: r.id, code: r.code })),
      ...result.notShown.map((r) => ({ kind: 'notShown' as const, ...r })),
      ...result.notKept.map((r) => ({ kind: 'notKept' as const, ...r })),
      ...result.removed.map((r) => ({ kind: 'removed' as const, ...r })),
      ...result.unconfirmed.map((id) => ({ kind: 'unconfirmed' as const, id, code: 'notListed' })),
    ];
    // F8, F17: geometry that could not be stored, on exactly its own image.
    for (const unsaved of result.unsaved) {
      const why = current.bridge.showUnsaved(unsaved);
      if (why) report(unsaved.id, 'notShown', why);
    }
    // F18: drawn, but local state appeared meanwhile: that state is shown instead.
    for (const { id, code: refusal } of result.notAdopted)
      report(id, 'notAdopted', current.bridge.showQueueState(id) ?? refusal);
    current.load.refreshTool();
    enter('ready');
  };

  const start = async (current: DicomAnnotationLoad) => {
    if (!queue || queue.isDisposed()) {
      enter('unavailable', queue ? 'discarded' : 'invalidScope');
      return;
    }
    const volume = current.getVolume();
    if (volume.status !== 'verified') {
      goTemporary(current, volume.code);
      return;
    }
    let images: LoadedImage[] | null;
    try {
      images = await Promise.all(
        current.files.map(async (file) => ({
          patientImageId: imageIdOf(file.source) ?? '',
          header: file.header,
          sha256: file.sha256,
          fingerprint: await imageFingerprint(file.header),
        }))
      );
    } catch {
      images = null;
    }
    if (load !== current || !current.isCurrent() || phase !== 'loading') return;
    const now = current.getVolume();
    if (now.status !== 'verified') {
      goTemporary(current, now.code);
      return;
    }
    if (!images || images.some((image) => image.sha256 === null)) {
      // E.g. no Web Crypto: the file version is unknown, so nothing can be bound to it.
      goTemporary(current, 'imageVersionUnknown');
      return;
    }
    const index = createLoadIndex({ images, sliceUids: now.sliceUids });
    active = { load: current, index, bridge: bridgeFor(current, queue, index, null) };
    await hydrate(active, index);
  };

  const gate = (allowed: boolean) => {
    if (undoRefused === allowed) {
      undoRefused = !allowed;
      changed();
    }
    return allowed;
  };

  const host: SeriesAnnotations['host'] = {
    onLoad(next) {
      release();
      if (!queue) return;
      load = next;
      enter('loading');
      void start(next);
    },
    onVolumeChange() {
      if (!load || phase === 'temporary' || phase === 'unavailable') return;
      const volume = load.getVolume();
      if (volume.status !== 'verified') goTemporary(load, volume.code);
    },
    onLoadFailed() {
      if (!queue) return;
      release();
      enter('unavailable', 'loadFailed');
    },
    onRelease() {
      release();
      if (queue) enter('loading');
    },
    canUndo: () => gate(active?.bridge.canUndo() ?? true),
    canRedo: () => gate(active?.bridge.canRedo() ?? true),
  };

  return {
    host,
    getState() {
      if (state) return state;
      const disposed = !!queue?.isDisposed();
      const current = disposed ? 'unavailable' : phase;
      const entries = queue && !disposed ? queue.snapshot() : [];
      const elsewhere = runtime.registry
        .unsaved(subject)
        .filter((q) => q.scope.seriesId !== scope.seriesId || q.scope.projectId !== scope.projectId);
      state = {
        phase: current,
        code: disposed ? 'discarded' : code,
        entries,
        reports,
        undoRefused,
        inFlight: queue && !disposed ? queue.inFlightIds().length : 0,
        elsewhere: elsewhere.reduce((n, q) => n + q.entries.length, 0),
        summary: seriesSaveState({
          hydration:
            current === 'loading' || current === 'ready' ? current : 'unavailable',
          entries,
          notShown: reports.filter((r) => ['refused', 'notShown', 'notKept'].includes(r.kind)).length,
        }),
      };
      return state;
    },
    subscribe(listener) {
      // Queue changes since the last read were not seen without a subscription.
      state = null;
      listeners.add(listener);
      const stop = runtime.subscribe(() => {
        state = null;
        listener();
      });
      return () => {
        listeners.delete(listener);
        stop();
      };
    },
    hasUnsaved: () => runtime.registry.unsaved(subject).length > 0,
    retry: (id) => void queue?.retry(id),
    retryAll() {
      for (const unsaved of runtime.registry.unsaved(subject)) {
        const own = runtime.registry.find(subject, unsaved.scope);
        for (const entry of unsaved.entries)
          if (entry.status === 'error' || entry.status === 'blocked') void own?.retry(entry.id);
      }
    },
    retryList() {
      if (phase !== 'listFailed' || !active?.index || !active.load.isCurrent()) return;
      enter('loading');
      void hydrate(active, active.index);
    },
    keepMine: (id) => void queue?.keepMine(id),
    takeServer(id) {
      if (!queue || !active?.index || phase !== 'ready' || !active.load.isCurrent()) return;
      // F7: verified and rebuilt on this load before the local draft is given up.
      const result = queue.takeServer(
        id,
        createServerStateCheck({ load: active.index, rebuild: active.bridge.check })
      );
      if (!result.ok) return;
      const why = active.bridge.applyServerState(id, result.server);
      report(id, why ? 'notShown' : null, why ?? '');
      active.load.refreshTool();
      changed();
    },
    discardLocal(id) {
      if (!queue?.discardLocal(id)) return;
      report(id, null);
      if (active?.load.isCurrent()) {
        const why = active.bridge.resetToQueueState(id);
        if (why) report(id, 'notShown', why);
        active.load.refreshTool();
      }
      changed();
    },
  };
};
