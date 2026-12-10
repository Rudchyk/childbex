// Issue #81 Phase 81.1 spike: page-side API driven over CDP by spike81.mjs.
// Wires one dwv load (index.html) to the bridge, the save queue and the
// in-page reference server model. Synthetic data only; nothing leaves the page
// except what the driver reads for its report.
import { createDwvBridge } from '/lib/dwvBridge.mjs';
import { createSyncQueue } from '/lib/syncQueue.mjs';
import { createServerModel } from '/lib/serverModel.mjs';
import { imageFingerprint, encodeAnnotation, trackingUidFor } from '/lib/codec.mjs';

const dwv = window.dwv;
const policy = window.policy;
const sha256 = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
  .map((b) => b.toString(16).padStart(2, '0')).join('');

const spike = {
  server: createServerModel(),
  subject: 'synthetic-doctor-a',
  roles: ['doctor'],
  scope: null,
  /** Network simulation for the next transport calls (consumed in order). */
  faults: [],
  queueEvents: [],
  bridge: null,
  queue: null,
};
window.spike = spike;

const ctx = () => (spike.subject ? { sub: spike.subject, roles: spike.roles } : null);

/** The transport the queue uses: the reference model behind a simulated network. */
const transport = async (id, attempt) => {
  const fault = spike.faults.shift();
  if (fault === 'failBeforeCommit') throw new Error('network');
  const request = attempt.op === 'put'
    ? { id, mutationId: attempt.mutationId, expectedRevision: attempt.expectedRevision, ...attempt.payload }
    : { id, mutationId: attempt.mutationId, expectedRevision: attempt.expectedRevision };
  // A JSON round trip, as over HTTP.
  const wire = JSON.parse(JSON.stringify(request));
  const result = attempt.op === 'put' ? spike.server.put(ctx(), spike.scope, wire) : spike.server.remove(ctx(), spike.scope, wire);
  if (fault === 'dropResponse') throw new Error('network: committed, response lost');
  return JSON.parse(JSON.stringify(result));
};

/**
 * Starts persistence for the current load (after the volume is verified).
 * imageIdByUrl: the image id each file URL was requested as (the private
 * viewer's itemsMapping); the SOP UID comes from the decoded file.
 */
spike.begin = async ({ scope, imageIdByUrl }) => {
  spike.bridge?.dispose();
  const viewer = window.viewer;
  const gen = viewer.gen;
  spike.scope = scope;
  const headersBySop = new Map();
  const imageIdBySop = new Map();
  const fingerprintBySop = new Map();
  for (const [i, h] of viewer.headers.entries()) {
    const sop = h.sopInstanceUid?.[0];
    if (!sop) continue;
    headersBySop.set(sop, h);
    const url = viewer.sourceBySop.get(sop);
    if (url && imageIdByUrl[url]) imageIdBySop.set(sop, imageIdByUrl[url]);
    fingerprintBySop.set(sop, await imageFingerprint(h));
    // The server's catalog as an import would have stored it (synthetic).
    const imageId = imageIdByUrl[url];
    if (imageId && !spike.server.db.images.has(imageId)) {
      const one = (t) => (h[t]?.length === 1 ? h[t][0] : null);
      spike.server.db.images.set(imageId, {
        seriesId: scope.seriesId, sopInstanceUid: sop, sopClassUid: one('sopClassUid'),
        rows: Number(one('rows')), columns: Number(one('columns')),
        numberOfFrames: one('numberOfFrames') === null ? null : Number(one('numberOfFrames')),
        fileSha256: await sha256(url), broken: false, order: i,
      });
    }
  }
  const { db } = spike.server;
  if (!db.projects.has(scope.projectId)) db.projects.set(scope.projectId, { status: 'ACTIVE', datasetFrozen: false });
  db.patients.set(scope.patientId, db.patients.get(scope.patientId) ?? { trashed: false });
  db.series.set(scope.seriesId, { patientId: scope.patientId });
  db.projectSeries.add(`${scope.projectId}|${scope.seriesId}`);

  const boundSubject = spike.subject;
  spike.queueEvents = [];
  spike.queue = createSyncQueue({
    transport, subject: boundSubject, currentSubject: () => spike.subject,
    onChange: (e) => spike.queueEvents.push({ ...e, t: performance.now() }),
  });
  spike.submits = [];
  spike.bridge = createDwvBridge({
    app: viewer.app, dwv, policy,
    load: {
      generation: gen, isCurrent: () => window.viewer?.gen === gen, dataId: viewer.dataId, divId: 'v',
      volume: () => window.volume(), headersBySop, imageIdBySop, fingerprintBySop,
    },
    submit: (id, desired) => { spike.submits.push({ id, deleted: desired.deleted }); return spike.queue.submit(id, desired); },
  });
  return { gen, images: imageIdBySop.size };
};

/** Lists own annotations and hydrates them (once). `delayMs`: a slow response. */
spike.hydrateFromServer = async ({ delayMs = 0, subject } = {}) => {
  const bridge = spike.bridge;
  const queue = spike.queue;
  const listed = spike.server.list(subject ? { sub: subject, roles: spike.roles } : ctx(), spike.scope);
  if (listed.status !== 200) return { status: `list:${listed.status}`, restored: [], refused: [] };
  const items = JSON.parse(JSON.stringify(listed.body.items));
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  // A response for a load that is no longer current is dropped by the bridge.
  const result = bridge.hydrate(items);
  for (const r of result.records ?? []) {
    queue.adopt(r.id, r.revision, { patientImageId: r.patientImageId, representation: r.representation, imageFingerprint: r.imageFingerprint });
  }
  delete result.records;
  return result;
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
  for (const row of data.annotations) db.annotations.set(row.id, row);
  for (const h of data.history) db.history.push(h);
  for (const [k, v] of data.images) db.images.set(k, v);
  for (const [k, v] of data.mutations) db.mutations.set(k, v);
  return db.annotations.size;
};
spike.trackingUidFor = trackingUidFor;
spike.ready = true;
