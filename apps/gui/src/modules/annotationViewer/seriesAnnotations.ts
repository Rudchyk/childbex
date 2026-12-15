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
  recordRefusal,
  seriesSaveState,
  type AnnotationRepresentation,
  type AnnotationScope,
  type LoadIndex,
  type LoadedImage,
  type QueueEntrySnapshot,
  type SaveQueue,
  type SeriesSaveSummary,
} from '../annotationPersistence';
import { markAnnotation, type MarkerRect } from './annotationMarker';
import { createDwvBridge, isDrawFailure, type DwvBridge } from './dwvBridge';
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
  readonly kind:
    | 'refused'
    | 'notShown'
    | 'savedNotShown'
    | 'notKept'
    | 'notAdopted'
    | 'removed'
    | 'unconfirmed';
  readonly id: string | null;
  readonly code: string;
}

/**
 * F23: where one annotation that is not cleanly saved can be seen in this
 * load, always on exactly its own image.
 */
export type AnnotationPlace =
  /** Drawn on this slice (zero-based, as the slice list counts it). */
  | { readonly at: 'drawn'; readonly kind: string | null; readonly slice: number }
  /** Not drawn (e.g. deleted here): the saved version lies on this slice. */
  | { readonly at: 'saved'; readonly kind: string | null; readonly slice: number }
  /** Cannot be shown on these images. */
  | { readonly at: 'nowhere'; readonly code: string };

export interface SeriesAnnotationsState {
  readonly phase: AnnotationPhase;
  /** Why it is temporary, listFailed or unavailable. */
  readonly code: string | null;
  readonly summary: SeriesSaveSummary;
  readonly entries: readonly QueueEntrySnapshot[];
  readonly reports: readonly AnnotationReport[];
  /** F23: for every entry that is not cleanly saved. */
  readonly places: ReadonlyMap<string, AnnotationPlace>;
  /** F23: the annotation marked on the image now. */
  readonly located: string | null;
  /** Undo or redo was refused: it would cross a "Use saved version" or a discard. */
  readonly undoRefused: boolean;
  /** Annotations of this Series with a request that may already have reached the server. */
  readonly inFlight: number;
  /** Unsaved annotations of the same user in other Series of this tab. */
  readonly elsewhere: number;
  /** Those Series. */
  readonly elsewhereSeries: readonly { scope: AnnotationScope; count: number }[];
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
  /**
   * F23: shows the slice of this annotation and marks it there. False, and
   * the slice on screen stays, when it cannot be shown on exactly its image.
   */
  locate(id: string): boolean;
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
  /** F23: the marked annotation, and how to remove its mark. */
  let marked: { id: string; end: () => void } | null = null;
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

  const unmark = () => {
    marked?.end();
    marked = null;
  };
  const release = () => {
    unmark();
    active?.bridge.dispose();
    active = null;
    load = null;
    reports = [];
    undoRefused = false;
  };

  /** F21: the kept local state is not on the screen either: said so. */
  const reportMissingDraft = (id: string, why: string) => {
    const draft = queue?.drafts().find((d) => d.id === id);
    const visible = draft?.unpersistable
      ? !!draft.unpersistable.local
      : !!draft?.desired && !draft.desired.deleted;
    if (visible && active && !active.bridge.shownIds().includes(id)) report(id, 'notShown', why);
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
      isOwned: isCurrent,
      onDisowned: () => {
        if (phase !== 'unavailable') enter('unavailable', 'stale');
      },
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
      if (
        !shown.has(draft.id) &&
        !(draft.unpersistable ? draft.unpersistable.deleted : draft.desired?.deleted)
      )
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
    if (!isCurrent()) {
      enter('unavailable', 'stale');
      return;
    }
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

  /**
   * F23: where `id` can be seen in this load, the saved version it names when
   * it is not drawn, and the image either lies on.
   */
  const whereIs = (
    id: string
  ): { place: AnnotationPlace; imageUid?: string; saved?: AnnotationRepresentation } => {
    const nowhere = (why: string) => ({ place: { at: 'nowhere' as const, code: why } });
    if (!queue || !active || !active.load.isCurrent()) return nowhere('notLoaded');
    const drawing = active.bridge.drawing(id);
    if (drawing) {
      const slice = active.load.sliceIndexOf(drawing.sopInstanceUid);
      return slice === null
        ? nowhere('imageNotLoaded')
        : { place: { at: 'drawn', kind: drawing.kind, slice }, imageUid: drawing.sopInstanceUid };
    }
    const draft = queue.drafts().find((d) => d.id === id);
    const deletedHere = draft?.unpersistable
      ? !!draft.unpersistable.deleted
      : !!draft?.desired?.deleted;
    const why = reports.find((r) => r.id === id)?.code;
    // A local drawing that this load cannot show is never replaced by another one.
    if (!deletedHere) return nowhere(why ?? 'notDrawn');
    const conflict = queue.snapshot().find((e) => e.id === id)?.conflict;
    const stored = conflict ?? queue.acknowledged(id);
    const payload = !stored || stored.deleted ? null : 'payload' in stored ? stored.payload : stored;
    if (!payload?.representation) return nowhere('deleted');
    if (!active.index) return nowhere('loadNotVerified');
    const refusal = recordRefusal({ ...payload, id }, active.index, { origin: 'local' });
    if (refusal) return nowhere(refusal);
    const saved = payload.representation;
    const slice = active.load.sliceIndexOf(saved.image.sopInstanceUid);
    return slice === null
      ? nowhere('imageNotLoaded')
      : {
          place: { at: 'saved', kind: saved.kind, slice },
          imageUid: saved.image.sopInstanceUid,
          saved,
        };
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
      const held = entries.filter((e) => e.status !== 'saved' || e.unknown);
      const elsewhere = runtime.registry
        .unsaved(subject)
        .filter((q) => q.scope.seriesId !== scope.seriesId || q.scope.projectId !== scope.projectId);
      state = {
        phase: current,
        code: disposed ? 'discarded' : code,
        entries,
        reports,
        places: new Map(held.map((e) => [e.id, whereIs(e.id).place])),
        located: marked?.id ?? null,
        undoRefused,
        inFlight: queue && !disposed ? queue.inFlightIds().length : 0,
        elsewhere: elsewhere.reduce((n, q) => n + q.entries.length, 0),
        elsewhereSeries: elsewhere.map((q) => ({ scope: q.scope, count: q.entries.length })),
        summary: seriesSaveState({
          hydration:
            current === 'loading' || current === 'ready' ? current : 'unavailable',
          entries,
          notShown: reports.filter((r) => ['refused', 'notShown', 'savedNotShown', 'notKept'].includes(r.kind)).length,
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
    retry(id) {
      if (isCurrent()) void queue?.retry(id);
    },
    retryAll() {
      if (!isCurrent()) return;
      for (const unsaved of runtime.registry.unsaved(subject)) {
        const own = runtime.registry.find(subject, unsaved.scope);
        for (const entry of unsaved.entries)
          if (entry.status === 'error' || entry.status === 'blocked') void own?.retry(entry.id);
      }
    },
    retryList() {
      if (phase !== 'listFailed' || !active?.index || !active.load.isCurrent() || !isCurrent()) return;
      enter('loading');
      void hydrate(active, active.index);
    },
    locate(id) {
      unmark();
      const { imageUid, saved } = whereIs(id);
      const current = active;
      const container = current && document.getElementById(current.load.divId);
      if (!current || !container || !imageUid || !current.load.showImage(imageUid)) {
        changed();
        return false;
      }
      const number = (queue?.snapshot().findIndex((e) => e.id === id) ?? -1) + 1;
      const rect = (): MarkerRect | null => {
        // Only on its own image, only as long as it is there, and unsaved.
        if (active !== current || current.load.shownImageUid() !== imageUid) return null;
        if (!queue?.drafts().some((d) => d.id === id)) return null;
        if (!saved) return current.bridge.drawnAt(id);
        return current.bridge.drawing(id) ? null : current.bridge.placeOf(saved);
      };
      if (!rect()) {
        changed();
        return false;
      }
      const end = markAnnotation({
        container,
        text: saved ? `Annotation ${number} (saved version)` : `Annotation ${number}`,
        rect,
        onEnd: () => {
          marked = null;
          changed();
        },
      });
      marked = { id, end };
      changed();
      return true;
    },
    keepMine(id) {
      if (isCurrent()) void queue?.keepMine(id);
    },
    takeServer(id) {
      if (!queue || !active?.index || phase !== 'ready' || !active.load.isCurrent() || !isCurrent())
        return;
      const { bridge, load: current } = active;
      // F7: verified and rebuilt on this load; F21: and shown, before the
      // local draft is given up.
      const result = queue.takeServer(
        id,
        createServerStateCheck({ load: active.index, rebuild: bridge.check }),
        (server) => bridge.applyServerState(id, server)
      );
      if (result.ok) report(id, null);
      else reportMissingDraft(id, result.code);
      current.refreshTool();
      changed();
    },
    discardLocal(id) {
      if (!queue || !isCurrent()) return;
      const current = active?.load.isCurrent() ? active : null;
      let why: string | null = null;
      const discarded = queue.discardLocal(id, () => {
        why = current?.bridge.resetToQueueState(id) ?? null;
        // F21: the local state stays when dwv failed to draw the saved one. A
        // saved one that cannot be shown on these images does not hold it.
        return isDrawFailure(why) ? why : null;
      });
      if (discarded) report(id, why ? 'savedNotShown' : null, why ?? '');
      else if (why) reportMissingDraft(id, why);
      current?.load.refreshTool();
      changed();
    },
  };
};
