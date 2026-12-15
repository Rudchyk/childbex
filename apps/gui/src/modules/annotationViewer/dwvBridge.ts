/**
 * Issue #81 Phase 81.3b: the bridge between one dwv load and its save queue
 * (DESIGN-81.md §7.5, §8.1). The production port of the approved spike bridge
 * (`docs/issue-81/spike/lib/dwvBridge.mjs`), on public dwv 0.35.1 API only.
 *
 * - The persistence boundary is a completed dwv command: every completed
 *   change (create, delete, anchor edit, shape move, label move, note, undo,
 *   redo) goes through dwv's undo stack, previews and drags in progress do
 *   not. `undoadd` and `undo` fire BEFORE the command runs, so the state is
 *   read in a microtask, after it.
 * - Stored annotations are drawn without a command: no undo entry, no save.
 * - dwv shows an annotation added on another slice on the slice on screen
 *   until the next slice change. The position is set again after every
 *   programmatic draw, undo and redo, in the same task (before any paint).
 * - After "Use saved version", commands of that annotation from before the
 *   resolution describe a state the user gave up: `canUndo` / `canRedo`
 *   refuse them before dwv runs them.
 */
import type { Annotation, App } from 'dwv';
import { measurementKind } from '../../components/lib/DicomViewer/DicomViewer.measurementPolicy';
import {
  encodeForSave,
  recordRefusal,
  trackingUidFor,
  unsavedBindingRefusal,
  type AcceptedRecord,
  type AnnotationPayload,
  type AnnotationRepresentation,
  type AnnotationView,
  type BuildResult,
  type LoadIndex,
  type SaveQueue,
  type UnsavedLocal,
} from '../annotationPersistence';
import { buildAnnotation, type DwvApi } from './dwvCodec';

const COMMAND = /^(?:AddAnnotation|RemoveAnnotation|UpdateAnnotation)-(.+)$/;
const BOUNDARIES = ['undoadd', 'undo', 'redo'] as const;

type Boundary = {
  type: string;
  target?: { getCurrentCommand?: () => { getName?: () => string } | undefined };
};

export interface DwvBridge {
  /** Draws accepted records; each on its own, no undo entry. */
  build(accepted: readonly AcceptedRecord[]): BuildResult;
  /** F8: draws a "not saved" geometry again on its own image; null or why not. */
  showUnsaved(unsaved: UnsavedLocal): string | null;
  /** Shows what the queue holds for `id` now, and nothing else of it; null or why nothing is shown. */
  showQueueState(id: string): string | null;
  /** The same after the user gave up a local state: also sets the undo barrier. */
  resetToQueueState(id: string): string | null;
  /** F7: whether dwv rebuilds this state exactly on this load (nothing is drawn); null or a code. */
  check(id: string, representation: AnnotationRepresentation): string | null;
  /** "Use saved version": the server's state, without an undo entry; sets the undo barrier. */
  applyServerState(id: string, view: AnnotationView): string | null;
  /** From now on nothing drawn on this load can be stored (OD-14). */
  setTemporary(code: string): void;
  canUndo(): boolean;
  canRedo(): boolean;
  /** Ids with a drawing in this load. */
  shownIds(): string[];
  dispose(): void;
}

export const createDwvBridge = ({
  dwv,
  app,
  dataId,
  divId,
  queue,
  isCurrent,
  index,
  temporary = null,
  newId = () => globalThis.crypto.randomUUID(),
}: {
  dwv: DwvApi;
  app: App;
  /** The loaded images' dwv data id, and the layer group they are shown in. */
  dataId: string;
  divId: string;
  queue: SaveQueue;
  /** False once the load was replaced or its viewer removed. */
  isCurrent: () => boolean;
  /** The verified load (null: not verified). */
  index: LoadIndex | null;
  /** Why nothing drawn on this load can be stored (null: it can). */
  temporary?: string | null;
  newId?: () => string;
}): DwvBridge => {
  const idByUid = new Map<string, string>();
  const uidById = new Map<string, string>();
  let disposed = false;
  let temporaryCode = temporary;
  /** The undo stack's command names since this bridge was created. */
  const base = app.getCurrentStackIndex();
  const commands: string[] = [];
  /** Annotation id → length of the stack when the server's state was taken. */
  const barriers = new Map<string, number>();

  /** Every command of now, also those undone already: redo could run them again. */
  const setBarrier = (id: string) =>
    barriers.set(id, Math.max(app.getCurrentStackIndex(), base + commands.length));

  const bind = (uid: string, id: string) => {
    idByUid.set(uid, id);
    uidById.set(id, uid);
  };
  const viewController = () => app.getViewLayersByDataId(dataId)[0]?.getViewController();
  /** The draw layers over this load's images. */
  const drawLayers = () => {
    const viewIds = new Set(app.getViewLayersByDataId(dataId).map((layer) => layer.getId()));
    return app.getDrawLayers().filter((layer) => viewIds.has(layer.getReferenceLayerId() as string));
  };
  const ensureDrawLayer = () => {
    const existing = drawLayers()[0];
    if (existing) return existing;
    // Added empty: existing content would create undo entries.
    app.addAndRenderAnnotationData(app.createAnnotationData(dataId), divId, dataId);
    return drawLayers()[0];
  };
  const find = (uid: string) => {
    for (const layer of drawLayers()) {
      const controller = layer.getDrawController();
      const annotation = controller.getAnnotation(uid) as Annotation | undefined;
      if (annotation) return { annotation, controller };
    }
    return undefined;
  };
  /** Only the slice on screen shows its drawings (see the header). */
  const restorePosition = () => {
    const vc = viewController();
    if (!vc) return;
    for (const layer of drawLayers())
      layer.setCurrentPosition(vc.getCurrentPosition(), vc.getCurrentIndex());
  };
  const remove = (id: string) => {
    const uid = uidById.get(id);
    if (uid === undefined) return;
    find(uid)?.controller.removeAnnotation(uid);
  };
  /** A live annotation for this load, not drawn yet; or why dwv cannot show it. */
  const prepare = (representation: AnnotationRepresentation, uid: string): Annotation | string => {
    try {
      const annotation = buildAnnotation(dwv, representation, uid);
      const vc = viewController();
      if (!vc) return 'imageNotLoaded';
      annotation.setViewController(vc);
      return annotation.canView() ? annotation : 'dwvRefusedImage';
    } catch {
      return 'dwvMismatch';
    }
  };
  const uidFor = (id: string) => uidById.get(id) ?? trackingUidFor(id);
  /** Replaces whatever is drawn of `id`; null or why nothing is drawn. */
  const show = (id: string, representation: AnnotationRepresentation): string | null => {
    const uid = uidFor(id);
    const annotation = prepare(representation, uid);
    if (typeof annotation === 'string') return annotation;
    remove(id);
    try {
      // The measurement is computed here from the loaded image, never stored.
      annotation.updateQuantification();
      const layer = ensureDrawLayer();
      if (!layer) return 'dwvNoLayer';
      bind(uid, id);
      layer.getDrawController().addAnnotation(annotation);
      return null;
    } catch {
      remove(id);
      return 'dwvMismatch';
    }
  };

  const capture = (uid: string) => {
    // A replaced load never changes the queue.
    if (disposed || !isCurrent()) return;
    const found = find(uid);
    if (!found) {
      const id = idByUid.get(uid);
      // A deletion needs no image: it names the annotation only.
      if (id) void queue.submit(id, { deleted: true });
      return;
    }
    let id = idByUid.get(uid);
    if (!id) {
      id = newId();
      bind(uid, id);
    }
    const candidate = index ? encodeForSave(found.annotation, index, measurementKind) : null;
    if (temporaryCode !== null || !candidate) {
      const code = temporaryCode ?? 'loadNotVerified';
      if (!candidate) {
        queue.markUnpersistable(id, code);
      } else if (candidate.ok) {
        const { representation, ...image } = candidate.payload;
        const { sopInstanceUid, sopClassUid } = representation.image;
        queue.markUnpersistable(id, code, representation, { ...image, sopInstanceUid, sopClassUid });
      } else {
        queue.markUnpersistable(id, code, candidate.local, candidate.binding);
      }
      return;
    }
    if (candidate.ok) void queue.submit(id, { deleted: false, payload: candidate.payload });
    // F17: the image it was drawn on goes with it, or it is never shown again.
    else queue.markUnpersistable(id, candidate.code, candidate.local, candidate.binding);
  };

  /** Whether the command at `position` precedes a "Use saved version" of its annotation. */
  const crossesBarrier = (position: number) => {
    if (position < base) return false;
    const uid = COMMAND.exec(commands[position - base] ?? '')?.[1];
    const id = uid === undefined ? undefined : idByUid.get(uid);
    const barrier = id === undefined ? undefined : barriers.get(id);
    return barrier !== undefined && position < barrier;
  };

  const onBoundary = (event: Boundary) => {
    if (disposed) return;
    let name = '';
    try {
      name = event.target?.getCurrentCommand?.()?.getName?.() ?? '';
    } catch {
      // Not a command this bridge knows.
    }
    // dwv moves the index before `undoadd` and `redo`, and after `undo`.
    const position = app.getCurrentStackIndex() - 1;
    if (event.type === 'undoadd' && position >= base) {
      commands.length = position - base;
      commands[position - base] = name;
      for (const [id, at] of barriers) if (at > position) barriers.set(id, position);
    }
    const uid = COMMAND.exec(name)?.[1];
    if (uid === undefined) return;
    const bypassed = event.type !== 'undoadd' && crossesBarrier(position);
    queueMicrotask(() => {
      if (event.type !== 'undoadd' && !disposed && isCurrent()) restorePosition();
      const id = idByUid.get(uid);
      if (bypassed && id) {
        // dwv's undo was called around the gate: never stored.
        if (!disposed && isCurrent()) queue.markUnpersistable(id, 'undoAcrossResolution');
        return;
      }
      capture(uid);
    });
  };
  for (const type of BOUNDARIES) app.addEventListener(type, onBoundary);

  const showQueueState = (id: string): string | null => {
    const draft = queue.drafts().find((d) => d.id === id);
    const acknowledged = queue.acknowledged(id);
    let representation: AnnotationRepresentation | null = null;
    let code: string | null = null;
    if (draft?.unpersistable) {
      const { local, binding, code: reason } = draft.unpersistable;
      representation = local;
      if (!local) code = reason;
      else if (!index) code = 'loadNotVerified';
      else code = unsavedBindingRefusal({ id, code: reason, representation: local, binding }, index);
    } else {
      let payload: AnnotationPayload | null = null;
      if (draft?.desired) payload = draft.desired.deleted ? null : draft.desired.payload;
      else if (acknowledged && !acknowledged.deleted) payload = acknowledged.payload;
      if (payload) {
        representation = payload.representation;
        // Only on the image and the file version it was drawn on.
        code = index ? recordRefusal({ id, ...payload }, index, { origin: 'local' }) : 'loadNotVerified';
      }
    }
    if (representation && !code) code = show(id, representation);
    // Nothing to show, or it cannot be shown: nothing older stays on screen.
    if (!representation || code) remove(id);
    restorePosition();
    return code;
  };

  return {
    build(accepted) {
      const restored: string[] = [];
      const refused: { id: string; code: string }[] = [];
      for (const { id, representation } of accepted) {
        const code = show(id, representation);
        if (code) refused.push({ id, code });
        else restored.push(id);
      }
      restorePosition();
      return { restored, refused };
    },
    showUnsaved({ id, representation }) {
      const code = show(id, representation);
      restorePosition();
      return code;
    },
    showQueueState,
    resetToQueueState(id) {
      const code = showQueueState(id);
      setBarrier(id);
      return code;
    },
    check(id, representation) {
      const annotation = prepare(representation, uidFor(id));
      return typeof annotation === 'string' ? annotation : null;
    },
    applyServerState(id, view) {
      let code: string | null = null;
      if (view.deleted || !view.representation) remove(id);
      else code = show(id, view.representation);
      if (code) remove(id);
      setBarrier(id);
      restorePosition();
      return code;
    },
    setTemporary(code) {
      temporaryCode = code;
    },
    canUndo: () => !crossesBarrier(app.getCurrentStackIndex() - 1),
    canRedo: () => !crossesBarrier(app.getCurrentStackIndex()),
    shownIds: () => [...uidById].filter(([, uid]) => !!find(uid)).map(([id]) => id),
    dispose() {
      disposed = true;
      for (const type of BOUNDARIES) app.removeEventListener(type, onBoundary);
    },
  };
};
