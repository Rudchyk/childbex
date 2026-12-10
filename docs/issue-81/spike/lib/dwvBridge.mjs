// Issue #81 spike: the bridge between one dwv App load and the persistence
// layer (prototype of DESIGN-81.md §8). Browser only (needs a live dwv App);
// uses public dwv 0.35.1 API only, no patching:
//   App#createAnnotationData, App#addAndRenderAnnotationData,
//   App#getDrawLayersByDataId, App#getCurrentStackIndex,
//   DrawLayer#getDrawController, DrawController#addAnnotation /
//   #removeAnnotation (no command, no undo entry), Annotation#setViewController,
//   App 'undoadd' / 'undo' / 'redo' events and the documented
//   `event.target.getCurrentCommand()` accessor (UndoStack docs).
//
// Persistence boundary = a completed dwv command. Every completed user
// change in dwv 0.35 goes through the undo stack (create, delete, anchor
// edit, shape move, label move, label text, undo, redo). Previews and
// in-progress drags do not. `undoadd` and `undo` fire BEFORE the command
// runs, so the annotation is read in a microtask, after it ran.
//
// Phase 81.1.1:
// - F4: hydration validates (planHydration) and builds every record on its
//   own; one bad record is refused alone, the others are restored.
// - F4 undo/redo after a conflict resolved by "take server": the commands
//   recorded before the resolution describe a state the user discarded. The
//   viewer asks canUndo()/canRedo() before calling dwv's undo/redo; a command
//   for that annotation from before the resolution is refused before it runs
//   (no dwv change, no write). "Keep mine" sets no barrier: the earlier
//   commands are the user's own and every undo is an OCC write.
// - OD-14: a completed state that cannot be stored (outside the image, image
//   version unknown, …) is reported to the queue (markUnpersistable): never
//   silently left "saved".
// - F1: every saved state names the SHA-256 of the file bytes actually loaded.
import { buildAnnotations, encodeAnnotation, trackingUidFor } from './codec.mjs';
import { planHydration } from './hydration.mjs';

const COMMAND = /^(AddAnnotation|RemoveAnnotation|UpdateAnnotation)-(.+)$/;

export function createDwvBridge({ app, dwv, policy, load, submit, markUnpersistable = () => {}, newId = () => crypto.randomUUID(), log = () => {} }) {
  // load: { generation, isCurrent(), dataId, divId, volume(), headersBySop, imageIdBySop, fingerprintBySop, sha256BySop }
  const idByUid = new Map();
  const uidById = new Map();
  const idByAnnotation = new WeakMap();
  let hydrated = false;
  let hydrating = false;
  let disposed = false;
  const stats = { boundaries: 0, ignoredBeforeHydration: 0, staleIgnored: 0, unpersistable: [], refusedUndo: 0, barrierBypassed: 0 };
  // Mirror of the undo stack's command names from this load on (position → name).
  const base = app.getCurrentStackIndex();
  const mirror = [];
  /** id → stack index at which a "take server" resolution happened. */
  const barrier = new Map();

  const bind = (uid, id, annotation) => {
    idByUid.set(uid, id);
    uidById.set(id, uid);
    if (annotation) idByAnnotation.set(annotation, id);
  };
  /** This load's draw layers (their reference view layer is this load's). */
  const drawLayers = () => app.getDrawLayers().filter((dl) => {
    try { return dl.getReferenceLayerId && app.getViewLayersByDataId(load.dataId).some((vl) => vl.getId() === dl.getReferenceLayerId()); } catch { return false; }
  });
  const findAnnotation = (uid) => {
    for (const dl of drawLayers()) {
      const a = dl.getDrawController().getAnnotation(uid);
      if (a) return { annotation: a, controller: dl.getDrawController() };
    }
    return undefined;
  };
  /** The draw layer of this load (created empty, without undo entries, if none). */
  const ensureDrawLayer = () => {
    const existing = drawLayers()[0];
    if (existing) return existing;
    const data = app.createAnnotationData(load.dataId);
    app.addAndRenderAnnotationData(data, load.divId, load.dataId);
    return drawLayers()[0];
  };
  const imageFacts = (sop) => {
    const h = load.headersBySop.get(sop);
    const one = (t) => (h?.[t]?.length === 1 ? h[t][0] : undefined);
    const rows = Number(one('rows'));
    const columns = Number(one('columns'));
    return h ? { sopInstanceUid: sop, sopClassUid: one('sopClassUid'), rows, columns } : undefined;
  };
  /** Builds and shows one stored annotation (no command, no undo entry); throws if dwv differs. */
  const show = (id, rep, trackingUid) => {
    const [{ annotation }] = buildAnnotations(dwv, [{ id, rep, trackingUid }]);
    annotation.setViewController(app.getViewLayersByDataId(load.dataId)[0].getViewController());
    if (!annotation.canView()) return 'dwvRefusedImage';
    annotation.updateQuantification();
    // Group add: drawn by dwv's layer listener; no command, no undo entry.
    ensureDrawLayer().getDrawController().addAnnotation(annotation);
    bind(trackingUid, id, annotation);
    return null;
  };
  /** A command at stack position p for an annotation with a later barrier. */
  const crossesBarrier = (p) => {
    if (p < base) return false;
    const m = COMMAND.exec(mirror[p - base] ?? '');
    const id = m && idByUid.get(m[2]);
    return !!id && barrier.has(id) && p < barrier.get(id);
  };

  const capture = (verb, uid) => {
    if (disposed || !load.isCurrent()) { stats.staleIgnored += 1; return; }
    const found = findAnnotation(uid);
    if (!found) {
      const id = idByUid.get(uid);
      if (id) submit(id, { deleted: true });
      return;
    }
    const { annotation } = found;
    let id = idByAnnotation.get(annotation) ?? idByUid.get(uid);
    if (!id) {
      id = newId();
      bind(uid, id, annotation);
    }
    const sop = annotation.referencedSopInstanceUID;
    const encoded = encodeAnnotation(annotation, { kindOf: policy.measurementKind, image: imageFacts(sop) });
    const patientImageId = load.imageIdBySop.get(sop);
    const imageFingerprint = load.fingerprintBySop.get(sop);
    const imageSha256 = load.sha256BySop?.get(sop);
    const code = !encoded.ok ? encoded.code : !patientImageId ? 'imageUnknown' : !imageFingerprint || !imageSha256 ? 'imageVersionUnknown' : null;
    if (code) {
      // Never saved, never reported as saved: shown as "not saved" (OD-14).
      stats.unpersistable.push({ id, code });
      markUnpersistable(id, code);
      return;
    }
    submit(id, { deleted: false, payload: { patientImageId, representation: encoded.value, imageFingerprint, imageSha256 } });
  };

  const onBoundary = (event) => {
    stats.boundaries += 1;
    let name;
    try { name = event?.target?.getCurrentCommand?.()?.getName?.(); } catch { name = undefined; }
    // dwv: undoadd and redo fire after the index moved, undo before: the
    // command's position is index - 1 in all three cases.
    const p = app.getCurrentStackIndex() - 1;
    if (event.type === 'undoadd' && p >= base) {
      mirror.length = p - base;
      mirror[p - base] = name ?? '';
      for (const [id, at] of barrier) if (at > p) barrier.set(id, p);
    }
    const match = COMMAND.exec(name ?? '');
    if (!match) return;
    if (!hydrated || hydrating) { stats.ignoredBeforeHydration += 1; return; }
    if (event.type !== 'undoadd' && crossesBarrier(p)) {
      // The viewer's gate was bypassed (dwv undo/redo called directly): never persist it.
      stats.barrierBypassed += 1;
      const id = idByUid.get(match[2]);
      markUnpersistable(id, 'undoAcrossResolution');
      return;
    }
    const uid = match[2];
    // After the command ran (undoadd / undo fire before it).
    queueMicrotask(() => capture(match[1], uid));
  };
  for (const type of ['undoadd', 'undo', 'redo']) app.addEventListener(type, onBoundary);

  return {
    stats,
    idOf: (annotation) => idByAnnotation.get(annotation),
    /** The viewer's undo gate (DicomViewer key handler and toolbar): false = refuse, do not call dwv. */
    canUndo() {
      const ok = !crossesBarrier(app.getCurrentStackIndex() - 1);
      if (!ok) stats.refusedUndo += 1;
      return ok;
    },
    canRedo() {
      const ok = !crossesBarrier(app.getCurrentStackIndex());
      if (!ok) stats.refusedUndo += 1;
      return ok;
    },
    /**
     * Conflict resolved by "take server": shows the server's state of `id`
     * (deleted: removed) without any undo entry, and sets the undo barrier.
     */
    applyServerState(id, view) {
      const uid = uidById.get(id) ?? trackingUidFor(id);
      const found = findAnnotation(uid);
      if (found) found.controller.removeAnnotation(uid);
      let code = null;
      if (view && !view.deleted) {
        try { code = show(id, view.representation, uid); } catch { code = 'dwvMismatch'; }
      }
      barrier.set(id, app.getCurrentStackIndex());
      log({ type: 'serverStateApplied', code });
      return { ok: code === null, code };
    },
    /**
     * Restores stored annotations once per load. Every record is checked
     * against the image actually loaded (SOP UIDs, the image id it was
     * loaded from, the bytes' SHA-256, its fingerprint, bounds) and built on
     * its own; anything else is refused, never guessed.
     * Returns { status, restored: [id], refused: [{ id, code }], records }.
     */
    hydrate(records) {
      if (disposed || !load.isCurrent()) return { status: 'stale', restored: [], refused: [] };
      if (hydrated || hydrating) return { status: 'alreadyHydrated', restored: [], refused: [] };
      const volume = load.volume();
      if (volume.status !== 'verified') return { status: 'volumeNotVerified', code: volume.code, restored: [], refused: [] };
      hydrating = true;
      const restored = [];
      let refused = [];
      try {
        const plan = planHydration(records, {
          imageFacts, sliceUids: volume.sliceUids, imageIdBySop: load.imageIdBySop,
          fingerprintBySop: load.fingerprintBySop, sha256BySop: load.sha256BySop ?? new Map(), boundIds: new Set(uidById.keys()),
        });
        refused = plan.refused;
        for (const a of plan.accepted) {
          let code;
          try { code = show(a.id, a.rep, a.trackingUid); } catch { code = 'dwvMismatch'; }
          if (code) refused.push({ id: a.id, code });
          else restored.push(a);
        }
      } finally {
        hydrating = false;
        hydrated = true;
      }
      log({ type: 'hydrated', restored: restored.length, refused: refused.length });
      return { status: 'hydrated', restored: restored.map((a) => a.id), refused, records: restored.map((a) => a.record) };
    },
    dispose() {
      disposed = true;
      for (const type of ['undoadd', 'undo', 'redo']) app.removeEventListener(type, onBoundary);
    },
  };
}
