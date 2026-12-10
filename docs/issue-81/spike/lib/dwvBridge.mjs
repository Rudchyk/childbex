// Issue #81 Phase 81.1 spike: the bridge between one dwv App load and the
// persistence layer (prototype of DESIGN-81.md §8). Browser only (needs a
// live dwv App); uses public dwv 0.35.1 API only, no patching:
//   App#createAnnotationData, App#addAndRenderAnnotationData,
//   App#getDrawLayersByDataId, DrawLayer#getDrawController,
//   DrawController#addAnnotation, Annotation#setViewController,
//   App 'undoadd' / 'undo' / 'redo' events and the documented
//   `event.target.getCurrentCommand()` accessor (UndoStack docs).
//
// Persistence boundary = a completed dwv command. Every completed user
// change in dwv 0.35 goes through the undo stack (create, delete, anchor
// edit, shape move, label move, label text, undo, redo). Previews and
// in-progress drags do not. `undoadd` and `undo` fire BEFORE the command
// runs, so the annotation is read in a microtask, after it ran.
import { buildAnnotations, encodeAnnotation, trackingUidFor, validateRecord } from './codec.mjs';

const COMMAND = /^(AddAnnotation|RemoveAnnotation|UpdateAnnotation)-(.+)$/;

export function createDwvBridge({ app, dwv, policy, load, submit, newId = () => crypto.randomUUID(), log = () => {} }) {
  // load: { generation, isCurrent(), dataId, divId, volume(), headersBySop: Map, imageIdBySop: Map, fingerprintBySop: Map }
  const idByUid = new Map();
  const idByAnnotation = new WeakMap();
  let hydrated = false;
  let hydrating = false;
  let disposed = false;
  const stats = { boundaries: 0, ignoredBeforeHydration: 0, staleIgnored: 0, unpersistable: [] };

  /** This load's draw layers (their reference view layer is this load's). */
  const drawLayers = () => app.getDrawLayers().filter((dl) => {
    try { return dl.getReferenceLayerId && app.getViewLayersByDataId(load.dataId).some((vl) => vl.getId() === dl.getReferenceLayerId()); } catch { return false; }
  });
  const findAnnotation = (uid) => {
    for (const dl of drawLayers()) {
      const a = dl.getDrawController().getAnnotation(uid);
      if (a) return a;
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

  const capture = (verb, uid) => {
    if (disposed || !load.isCurrent()) { stats.staleIgnored += 1; return; }
    const annotation = findAnnotation(uid);
    if (!annotation) {
      const id = idByUid.get(uid);
      if (id) submit(id, { deleted: true });
      return;
    }
    let id = idByAnnotation.get(annotation) ?? idByUid.get(uid);
    if (!id) {
      id = newId();
      idByAnnotation.set(annotation, id);
      idByUid.set(uid, id);
    }
    const sop = annotation.referencedSopInstanceUID;
    const encoded = encodeAnnotation(annotation, { kindOf: policy.measurementKind, image: imageFacts(sop) });
    const patientImageId = load.imageIdBySop.get(sop);
    const imageFingerprint = load.fingerprintBySop.get(sop);
    if (!encoded.ok || !patientImageId || !imageFingerprint) {
      // Never saved, never reported as saved: the UI shows it as not persistable.
      stats.unpersistable.push({ id, code: encoded.ok ? 'imageUnknown' : encoded.code });
      return;
    }
    submit(id, { deleted: false, payload: { patientImageId, representation: encoded.value, imageFingerprint } });
  };

  const onBoundary = (event) => {
    stats.boundaries += 1;
    let name;
    try { name = event?.target?.getCurrentCommand?.()?.getName?.(); } catch { name = undefined; }
    const match = COMMAND.exec(name ?? '');
    if (!match) return;
    if (!hydrated || hydrating) { stats.ignoredBeforeHydration += 1; return; }
    const uid = match[2];
    // After the command ran (undoadd / undo fire before it).
    queueMicrotask(() => capture(match[1], uid));
  };
  for (const type of ['undoadd', 'undo', 'redo']) app.addEventListener(type, onBoundary);

  return {
    stats,
    idOf: (annotation) => idByAnnotation.get(annotation),
    /**
     * Restores stored annotations once per load. Every record is checked
     * against the image actually loaded (SOP UIDs, the image id it was
     * loaded from, its fingerprint, bounds); anything else is refused, never
     * guessed. Returns { restored: [id], refused: [{ id, code }] }.
     */
    hydrate(records) {
      if (disposed || !load.isCurrent()) return { status: 'stale', restored: [], refused: [] };
      if (hydrated || hydrating) return { status: 'alreadyHydrated', restored: [], refused: [] };
      const volume = load.volume();
      if (volume.status !== 'verified') return { status: 'volumeNotVerified', code: volume.code, restored: [], refused: [] };
      hydrating = true;
      const refused = [];
      const accepted = [];
      try {
        // An id listed twice breaks the server's invariant: which copy is the
        // truth is unknown, so every copy is refused (fail closed).
        const count = new Map();
        for (const r of records) count.set(r.id, (count.get(r.id) ?? 0) + 1);
        const seen = new Set();
        for (const r of records) {
          const rep = r.representation;
          const sop = rep?.image?.sopInstanceUid;
          const facts = typeof sop === 'string' ? imageFacts(sop) : undefined;
          const valid = validateRecord(rep, facts);
          let code = null;
          if (count.get(r.id) > 1 || seen.has(r.id) || idByUid.has(trackingUidFor(r.id))) code = 'duplicate';
          else if (!valid.ok) code = valid.code;
          else if (!volume.sliceUids.has(sop) || !facts) code = 'imageNotLoaded';
          else if (load.imageIdBySop.get(sop) !== r.patientImageId) code = 'imageIdMismatch';
          else if (facts.sopClassUid !== rep.image.sopClassUid) code = 'imageIdentityMismatch';
          else if (load.fingerprintBySop.get(sop) !== r.imageFingerprint) code = 'fingerprintMismatch';
          else if (r.imageChanged) code = 'imageChanged';
          if (code) { refused.push({ id: r.id, code }); continue; }
          seen.add(r.id);
          accepted.push({ id: r.id, rep, trackingUid: trackingUidFor(r.id), record: r });
        }
        if (accepted.length) {
          const built = buildAnnotations(dwv, accepted);
          const drawLayer = ensureDrawLayer();
          const vc = app.getViewLayersByDataId(load.dataId)[0].getViewController();
          for (const { id, annotation } of built) {
            annotation.setViewController(vc);
            if (!annotation.canView()) { refused.push({ id, code: 'dwvRefusedImage' }); continue; }
            annotation.updateQuantification();
            // Group add: drawn by dwv's layer listener; no command, no undo entry.
            drawLayer.getDrawController().addAnnotation(annotation);
            idByUid.set(annotation.trackingUid, id);
            idByAnnotation.set(annotation, id);
          }
        }
      } finally {
        hydrating = false;
        hydrated = true;
      }
      const restored = accepted.map((a) => a.id).filter((id) => !refused.some((x) => x.id === id));
      log({ type: 'hydrated', restored: restored.length, refused: refused.length });
      return { status: 'hydrated', restored, refused, records: accepted.filter((a) => restored.includes(a.id)).map((a) => a.record) };
    },
    dispose() {
      disposed = true;
      for (const type of ['undoadd', 'undo', 'redo']) app.removeEventListener(type, onBoundary);
    },
  };
}
