// Issue #81 spike: page-side API driven over CDP by spike81.mjs. Wires one
// dwv load (index.html) to the bridge, the save queues and the in-page
// reference server model. Synthetic data only; nothing leaves the page
// except what the driver reads for its report.
//
// Phase 81.1.1: the queues live in one registry for the page's lifetime
// (keyed by subject and scope), attempts carry their own scope, the file
// version is the SHA-256 of the bytes actually loaded, hydration merges local
// drafts, and dwv's undo/redo keys pass the bridge's gate.
import { createDwvBridge } from '/lib/dwvBridge.mjs';
import { createQueueRegistry } from '/lib/syncQueue.mjs';
import { createServerModel } from '/lib/serverModel.mjs';
import { mergeForHydration } from '/lib/hydration.mjs';
import { imageFingerprint, encodeAnnotation, trackingUidFor } from '/lib/codec.mjs';

const dwv = window.dwv;
const policy = window.policy;
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256OfUrl = async (url) => hex(await crypto.subtle.digest('SHA-256', await (await fetch(url, { cache: 'no-store' })).arrayBuffer()));

const spike = {
  server: createServerModel(),
  subject: 'synthetic-doctor-a',
  roles: ['doctor'],
  scope: null,
  /** Network simulation for the next transport calls (consumed in order). */
  faults: [],
  queueEvents: [],
  transportLog: [],
  bridge: null,
  queue: null,
};
window.spike = spike;

const ctx = () => (spike.subject ? { sub: spike.subject, roles: spike.roles } : null);

/**
 * The transport the queues use: the reference model behind a simulated
 * network. The request goes to the attempt's OWN scope (never "the current
 * one"), with the session's current token.
 */
const transport = async (id, attempt) => {
  const fault = spike.faults.shift();
  spike.transportLog.push({ id, mutationId: attempt.mutationId, op: attempt.op, projectId: attempt.scope.projectId, fault: fault ?? null });
  if (fault === 'failBeforeCommit') throw new Error('network');
  if (fault === 'http503BeforeCommit') return { status: 503, body: null };
  const request = attempt.op === 'put'
    ? { id, mutationId: attempt.mutationId, expectedRevision: attempt.expectedRevision, ...attempt.payload }
    : { id, mutationId: attempt.mutationId, expectedRevision: attempt.expectedRevision };
  // A JSON round trip, as over HTTP.
  const wire = JSON.parse(JSON.stringify(request));
  const result = attempt.op === 'put' ? spike.server.put(ctx(), attempt.scope, wire) : spike.server.remove(ctx(), attempt.scope, wire);
  if (fault === 'dropResponse') throw new Error('network: committed, response lost');
  if (fault === 'http502AfterCommit') return { status: 502, body: '<html>Bad Gateway</html>' };
  return JSON.parse(JSON.stringify(result));
};
spike.registry = createQueueRegistry({
  transport, currentSubject: () => spike.subject,
  onChange: (e) => spike.queueEvents.push({ ...e, t: performance.now() }),
});

/**
 * Starts persistence for the current load (after the volume is verified).
 * imageIdByUrl: the image id each file URL was requested as (the private
 * viewer's itemsMapping); the SOP UID comes from the decoded file.
 * catalog: 'keep' (the server's stored file hash is kept if it has one) or
 * 'refresh' (the server's file for these image ids is replaced by these bytes).
 */
spike.begin = async ({ scope, imageIdByUrl, catalog = 'keep' }) => {
  spike.bridge?.dispose();
  const viewer = window.viewer;
  const gen = viewer.gen;
  spike.scope = scope;
  const headersBySop = new Map();
  const imageIdBySop = new Map();
  const fingerprintBySop = new Map();
  const sha256BySop = new Map();
  for (const [i, h] of viewer.headers.entries()) {
    const sop = h.sopInstanceUid?.[0];
    if (!sop) continue;
    headersBySop.set(sop, h);
    const url = viewer.sourceBySop.get(sop);
    if (url && imageIdByUrl[url]) imageIdBySop.set(sop, imageIdByUrl[url]);
    fingerprintBySop.set(sop, await imageFingerprint(h));
    // The content version: SHA-256 of the exact bytes this load decoded (the
    // static fixture server returns the same bytes dwv received).
    const sha = url ? await sha256OfUrl(url) : null;
    if (sha) sha256BySop.set(sop, sha);
    // The server's catalog as an import would have stored it (synthetic).
    const imageId = imageIdByUrl[url];
    const one = (t) => (h[t]?.length === 1 ? h[t][0] : null);
    if (imageId && (!spike.server.db.images.has(imageId) || catalog === 'refresh')) {
      spike.server.db.images.set(imageId, {
        seriesId: scope.seriesId, sopInstanceUid: sop, sopClassUid: one('sopClassUid'),
        rows: Number(one('rows')), columns: Number(one('columns')),
        numberOfFrames: one('numberOfFrames') === null ? null : Number(one('numberOfFrames')),
        fileSha256: sha, broken: false, order: i,
      });
    }
  }
  const { db } = spike.server;
  if (!db.projects.has(scope.projectId)) db.projects.set(scope.projectId, { status: 'ACTIVE', datasetFrozen: false });
  db.patients.set(scope.patientId, db.patients.get(scope.patientId) ?? { trashed: false });
  db.series.set(scope.seriesId, { patientId: scope.patientId });
  db.projectSeries.add(`${scope.projectId}|${scope.seriesId}`);

  spike.queueEvents = [];
  const queue = spike.registry.queueFor(spike.subject, scope);
  spike.queue = queue;
  spike.submits = [];
  spike.bridge = createDwvBridge({
    app: viewer.app, dwv, policy,
    load: {
      generation: gen, isCurrent: () => window.viewer?.gen === gen, dataId: viewer.dataId, divId: 'v',
      volume: () => window.volume(), headersBySop, imageIdBySop, fingerprintBySop, sha256BySop,
    },
    submit: (id, desired) => { spike.submits.push({ id, deleted: desired.deleted }); return queue.submit(id, desired); },
    markUnpersistable: (id, code) => queue.markUnpersistable(id, code),
  });
  const bridge = spike.bridge;
  window.keyGate = (event) => {
    if (!event.ctrlKey) return true;
    if (event.key === 'z') return bridge.canUndo();
    if (event.key === 'y') return bridge.canRedo();
    return true;
  };
  return { gen, images: imageIdBySop.size };
};

/** Lists own annotations, merges this scope's local drafts, hydrates (once). `delayMs`: a slow response. */
spike.hydrateFromServer = async ({ delayMs = 0, subject } = {}) => {
  const bridge = spike.bridge;
  const queue = spike.queue;
  const listed = spike.server.list(subject ? { sub: subject, roles: spike.roles } : ctx(), spike.scope);
  if (listed.status !== 200) return { status: `list:${listed.status}`, restored: [], refused: [] };
  const items = JSON.parse(JSON.stringify(listed.body.items));
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  // Local drafts (pending, unknown, conflict, not saved) win over the server's copy.
  const merged = mergeForHydration(items, subject ? [] : queue.drafts());
  // A response for a load that is no longer current is dropped by the bridge.
  const result = bridge.hydrate(merged.records);
  const adopted = [];
  for (const r of result.records ?? []) {
    if (r.local) continue;
    if (queue.adopt(r.id, r.revision, { patientImageId: r.patientImageId, representation: r.representation, imageFingerprint: r.imageFingerprint, imageSha256: r.imageSha256 })) adopted.push(r.id);
  }
  delete result.records;
  return { ...result, local: merged.local, hidden: merged.hidden, adopted };
};

/** Conflict resolution "take server": the queue drops the draft, dwv shows the server's state (no undo entry). */
spike.takeServer = (id) => {
  const server = spike.queue.takeServer(id);
  if (!server) return { ok: false, code: 'noConflict' };
  return spike.bridge.applyServerState(id, server);
};

/** Everything the checks need about the live annotations, read from dwv. */
spike.snapshot = () => {
  const app = window.viewer.app;
  const volume = window.volume();
  const out = [];
  for (const dl of app.getDrawLayers()) {
    const layer = dl.getKonvaLayer();
    for (const a of dl.getDrawController().getAnnotationGroup().getList()) {
      const sop = a.referencedSopInstanceUID;
      const h = window.viewer.headers.find((x) => x.sopInstanceUid?.[0] === sop);
      const one = (t) => (h?.[t]?.length === 1 ? h[t][0] : undefined);
      const enc = encodeAnnotation(a, { kindOf: policy.measurementKind,
        image: h && { sopInstanceUid: sop, sopClassUid: one('sopClassUid'), rows: Number(one('rows')), columns: Number(one('columns')) } });
      const readout = policy.readMeasurement(a, volume);
      const group = layer.findOne('#' + a.trackingUid);
      const shape = group?.findOne('.shape');
      out.push({
        id: spike.bridge?.idOf(a) ?? null,
        trackingUid: a.trackingUid,
        sop,
        rep: enc.ok ? enc.value : null,
        encodeError: enc.ok ? null : enc.code,
        quantification: a.quantification ?? null,
        readout: readout.available ? { text: readout.text, value: readout.value, unit: readout.unit }
          : { unavailable: readout.code },
        label: policy.canvasLabelText(readout, policy.parseLabelExpression(a.textExpr, readout.kind)),
        konva: shape ? {
          name: group.name(), visible: group.isVisible(),
          points: shape.points ? shape.points() : [shape.x(), shape.y(), shape.x() + shape.width(), shape.y() + shape.height()],
          groupPos: [group.x(), group.y()], shapePos: [shape.x(), shape.y()],
        } : null,
      });
    }
  }
  return out;
};

spike.undoState = () => ({ size: window.viewer.app.getStackSize(), index: window.viewer.app.getCurrentStackIndex() });
spike.exportServer = () => {
  const { db } = spike.server;
  return JSON.stringify({
    annotations: [...db.annotations.values()], history: db.history, images: [...db.images.entries()],
    mutations: [...db.mutations.entries()],
  });
};
spike.importServer = (json) => {
  const data = JSON.parse(json);
  const { db } = spike.server;
  for (const row of data.annotations) spike.server.importRow(row);
  for (const h of data.history) db.history.push(Object.freeze(h));
  for (const [k, v] of data.images) db.images.set(k, v);
  for (const [k, v] of data.mutations) db.mutations.set(k, Object.freeze(v));
  return db.annotations.size;
};
spike.trackingUidFor = trackingUidFor;
spike.ready = true;
