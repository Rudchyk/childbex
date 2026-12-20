/**
 * Issue #81 Phase 81.3b: the bridge between one dwv load and its save queue
 * (DESIGN-81.md §7.5, §8.1). The production port of the approved spike bridge
 * (`docs/issue-81/spike/lib/dwvBridge.mjs`, archived at the Git tag
 * `issue-81-evidence`), on public dwv 0.35.1 API only.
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
 * - F21: a drawing is replaced as a whole. When dwv fails on the way, the
 *   previous one is put back and the caller is told.
 * - F22: on a load that cannot be persisted no command reaches the queue as
 *   something to send, deletions included.
 */
import type { Annotation, App } from 'dwv';
import { measurementKind } from '../../components/lib/DicomViewer/DicomViewer.measurementPolicy';
import {
  encodeForSave,
  newUuid,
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
import type { MarkerRect } from './annotationMarker';
import { buildAnnotation, type DwvApi } from './dwvCodec';

const COMMAND = /^(?:AddAnnotation|RemoveAnnotation|UpdateAnnotation)-(.+)$/;
const BOUNDARIES = ['undoadd', 'undo', 'redo'] as const;

type Boundary = {
  type: string;
  target?: { getCurrentCommand?: () => { getName?: () => string } | undefined };
};

const KINDS = { length: 'ruler', area: 'rectangle' } as const;

/** dwv failed while drawing: the annotation as such could be shown on this load. */
const DRAW_FAILED = 'drawFailed';
const NO_LAYER = 'dwvNoLayer';
export const isDrawFailure = (code: string | null) => code === DRAW_FAILED || code === NO_LAYER;

export interface DwvBridge {
  /** Draws accepted records; each on its own, no undo entry. */
  build(accepted: readonly AcceptedRecord[]): BuildResult;
  /** F8: draws a "not saved" geometry again on its own image; null or why not. */
  showUnsaved(unsaved: UnsavedLocal): string | null;
  /** Shows what the queue holds for `id` now, and nothing else of it; null or why nothing is shown. */
  showQueueState(id: string): string | null;
  /**
   * The same after the user gave up a local state: also sets the undo
   * barrier. A draw failure (`isDrawFailure`) changes nothing on the screen.
   */
  resetToQueueState(id: string): string | null;
  /** F7: whether dwv rebuilds this state exactly on this load (nothing is drawn); null or a code. */
  check(id: string, representation: AnnotationRepresentation): string | null;
  /**
   * "Use saved version": the server's state, without an undo entry; sets the
   * undo barrier. With a code, nothing changed (F21).
   */
  applyServerState(id: string, view: AnnotationView): string | null;
  /** From now on nothing drawn on this load can be stored (OD-14). */
  setTemporary(code: string): void;
  canUndo(): boolean;
  canRedo(): boolean;
  /** Ids with a drawing in this load. */
  shownIds(): string[];
  /** F23: what is drawn of `id` in this load, and on which image. */
  drawing(id: string): { sopInstanceUid: string; kind: AnnotationRepresentation['kind'] | null } | null;
  /** F23: where the drawing of `id` is, while it is visible on the slice on screen. */
  drawnAt(id: string): MarkerRect | null;
  /** F23: where this geometry lies on the slice on screen (nothing is drawn). */
  placeOf(representation: AnnotationRepresentation): MarkerRect | null;
  dispose(): void;
}

export const createDwvBridge = ({
  dwv,
  app,
  dataId,
  divId,
  queue,
  isCurrent,
  isOwned = () => true,
  onDisowned = () => undefined,
  index,
  temporary = null,
  newId = newUuid,
}: {
  dwv: DwvApi;
  app: App;
  /** The loaded images' dwv data id, and the layer group they are shown in. */
  dataId: string;
  divId: string;
  queue: SaveQueue;
  /** False once the load was replaced or its viewer removed. */
  isCurrent: () => boolean;
  /** F20: whether the workspace still owns its route and session (#100). */
  isOwned?: () => boolean;
  /** A change was completed that this workspace may not store any more. */
  onDisowned?: () => void;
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
  /** After a failed change of `uid`: the drawing that was there, and no other. */
  const putBack = (uid: string, before: ReturnType<typeof find>) => {
    try {
      const now = find(uid);
      if (now && now.annotation !== before?.annotation) now.controller.removeAnnotation(uid);
    } catch {
      // Reported by the caller.
    }
    try {
      if (before && !find(uid)) before.controller.addAnnotation(before.annotation);
    } catch {
      // The same: `shownIds` tells what is drawn.
    }
  };
  /** Removes the drawing of `id`; null or why it is still there. */
  const remove = (id: string): string | null => {
    const uid = uidById.get(id);
    const before = uid === undefined ? undefined : find(uid);
    if (uid === undefined || !before) return null;
    try {
      before.controller.removeAnnotation(uid);
      return null;
    } catch {
      putBack(uid, before);
      return DRAW_FAILED;
    }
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
  /** Replaces whatever is drawn of `id`; null, or why that stays as it was. */
  const show = (id: string, representation: AnnotationRepresentation): string | null => {
    const uid = uidFor(id);
    const annotation = prepare(representation, uid);
    if (typeof annotation === 'string') return annotation;
    const before = find(uid);
    try {
      // The measurement is computed here from the loaded image, never stored.
      annotation.updateQuantification();
      const layer = ensureDrawLayer();
      if (!layer) return NO_LAYER;
      before?.controller.removeAnnotation(uid);
      layer.getDrawController().addAnnotation(annotation);
      if (!find(uid)) throw new Error('not drawn');
      bind(uid, id);
      return null;
    } catch {
      putBack(uid, before);
      return DRAW_FAILED;
    }
  };

  const capture = (uid: string) => {
    // A replaced load never changes the queue.
    if (disposed || !isCurrent()) return;
    // F20: nor does a workspace whose session was replaced.
    if (!isOwned()) {
      onDisowned();
      return;
    }
    const found = find(uid);
    if (!found) {
      const id = idByUid.get(uid);
      if (!id) return;
      // F22: not from a load that cannot be persisted.
      if (temporaryCode !== null || !index)
        queue.markDeletedUnsaved(id, temporaryCode ?? 'loadNotVerified');
      // A deletion needs no image: it names the annotation only.
      else void queue.submit(id, { deleted: true });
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
        if (!disposed && isCurrent() && isOwned()) queue.markUnpersistable(id, 'undoAcrossResolution');
        return;
      }
      capture(uid);
    });
  };
  for (const type of BOUNDARIES) app.addEventListener(type, onBoundary);

  const showQueueState = (id: string, keepOnDrawFailure = false): string | null => {
    const draft = queue.drafts().find((d) => d.id === id);
    const acknowledged = queue.acknowledged(id);
    let representation: AnnotationRepresentation | null = null;
    let code: string | null = null;
    if (draft?.unpersistable) {
      const { local, binding, code: reason, deleted } = draft.unpersistable;
      representation = local;
      if (deleted) code = null;
      else if (!local) code = reason;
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
    if ((!representation || code) && !(keepOnDrawFailure && isDrawFailure(code)))
      code = remove(id) ?? code;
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
    showQueueState: (id) => showQueueState(id),
    resetToQueueState(id) {
      const code = showQueueState(id, true);
      if (!isDrawFailure(code)) setBarrier(id);
      return code;
    },
    check(id, representation) {
      const annotation = prepare(representation, uidFor(id));
      return typeof annotation === 'string' ? annotation : null;
    },
    applyServerState(id, view) {
      const code =
        view.deleted || !view.representation ? remove(id) : show(id, view.representation);
      if (!code) setBarrier(id);
      restorePosition();
      return code;
    },
    setTemporary(code) {
      temporaryCode = code;
    },
    canUndo: () => !crossesBarrier(app.getCurrentStackIndex() - 1),
    canRedo: () => !crossesBarrier(app.getCurrentStackIndex()),
    drawing(id) {
      const uid = uidById.get(id);
      const annotation = uid === undefined ? undefined : find(uid)?.annotation;
      const sopInstanceUid = annotation?.referencedSopInstanceUID;
      if (!annotation || !sopInstanceUid) return null;
      const kind = measurementKind(annotation.mathShape);
      return { sopInstanceUid, kind: kind ? KINDS[kind] : null };
    },
    drawnAt(id) {
      const uid = uidById.get(id);
      if (uid === undefined) return null;
      for (const layer of drawLayers()) {
        const node = layer.getKonvaStage().findOne(`#${uid}`);
        if (node?.isVisible()) return node.getClientRect();
      }
      return null;
    },
    placeOf({ geometry }) {
      const transform = ensureDrawLayer()?.getKonvaLayer().getAbsoluteTransform();
      if (!transform) return null;
      const [a, b] = geometry.points.map(([x, y]) => transform.point({ x, y }));
      return {
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        width: Math.abs(a.x - b.x),
        height: Math.abs(a.y - b.y),
      };
    },
    shownIds: () => [...uidById].filter(([, uid]) => !!find(uid)).map(([id]) => id),
    dispose() {
      disposed = true;
      for (const type of BOUNDARIES) app.removeEventListener(type, onBoundary);
    },
  };
};
