// Issue #81 Phase 81.1.1: regression tests for the independent review's
// findings F1–F6 on ebb6c9d. Each "[Fn]" test states the corrected rule; run
// against the Phase 81.1 modules it fails, demonstrating the finding
// (spike/regress.mjs runs both and records the outcome). Tests marked
// "(guard)" pin behaviour that was already right and must stay right.
//
// SPIKE81_LIB: the directory of the modules under test (default ../lib/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fakeApp, fakeDwv, fakeLoad, flush, policy } from './fakeDwv.mjs';

const LIB = process.env.SPIKE81_LIB ? `${pathToFileURL(resolve(process.env.SPIKE81_LIB)).href}/` : new URL('../lib/', import.meta.url).href;
const { createServerModel, checkInvariants } = await import(`${LIB}serverModel.mjs`);
const { createSyncQueue } = await import(`${LIB}syncQueue.mjs`);
const { createDwvBridge } = await import(`${LIB}dwvBridge.mjs`);

const CR = '1.2.840.10008.5.1.4.1.1.1';
const ROOT = '1.2.826.0.1.3680043.10.9999.81.30';
const FP = `v1:${'a'.repeat(64)}`;
const SHA = { one: '1'.repeat(64), two: '2'.repeat(64), newer: 'c'.repeat(64), other: 'f'.repeat(64) };
const A = { sub: 'synthetic-doctor-a', roles: ['doctor'] };
const B = { sub: 'synthetic-doctor-b', roles: ['doctor'] };
const rep = (sop, expression = '{length}', over = {}) => ({
  schemaVersion: 1, kind: 'ruler', image: { sopInstanceUid: sop, sopClassUid: CR, frame: null },
  geometry: { points: [[10.5, 20.25], [100.125, 80]] }, label: { expression, position: null }, style: { colour: '#ffff80' }, ...over,
});

/** A server with one project, patient, Series and two images (synthetic). */
function world() {
  const server = createServerModel();
  const { db } = server;
  const scope = { projectId: randomUUID(), patientId: randomUUID(), seriesId: randomUUID() };
  db.projects.set(scope.projectId, { status: 'ACTIVE', datasetFrozen: false });
  db.patients.set(scope.patientId, { trashed: false });
  db.series.set(scope.seriesId, { patientId: scope.patientId });
  db.projectSeries.add(`${scope.projectId}|${scope.seriesId}`);
  const images = [SHA.one, SHA.two].map((fileSha256, n) => {
    const id = randomUUID();
    const row = { seriesId: scope.seriesId, sopInstanceUid: `${ROOT}.3.${n + 1}`, sopClassUid: CR, rows: 256, columns: 256, numberOfFrames: null, fileSha256, broken: false };
    db.images.set(id, row);
    return { id, ...row };
  });
  const payload = (expression = '{length}', image = images[0], imageSha256 = image.fileSha256) =>
    ({ patientImageId: image.id, representation: rep(image.sopInstanceUid, expression), imageFingerprint: FP, imageSha256 });
  const put = (ctx, { id = randomUUID(), mutationId = randomUUID(), expectedRevision = 0, sc = scope, ...p } = {}) =>
    server.put(ctx, sc, { id, mutationId, expectedRevision, ...payload(), ...p });
  const remove = (ctx, id, expectedRevision, mutationId = randomUUID(), sc = scope) => server.remove(ctx, sc, { id, mutationId, expectedRevision });
  return { server, db, scope, images, payload, put, remove };
}

/** A queue against the model through a scriptable network (faults consumed in order). */
function rig(w, { subject = A.sub, scope = w.scope } = {}) {
  const net = { faults: [], calls: [], current: subject, currentScope: w.scope };
  const transport = async (id, attempt) => {
    net.calls.push({ id, ...attempt });
    const fault = net.faults.shift();
    if (fault === 'failBeforeCommit') throw new Error('network');
    // The Phase 81.1 page sent to "the current scope"; an attempt that carries its own scope goes there.
    const target = attempt.scope ?? net.currentScope;
    const req = JSON.parse(JSON.stringify(attempt.op === 'put'
      ? { id, mutationId: attempt.mutationId, expectedRevision: attempt.expectedRevision, ...attempt.payload }
      : { id, mutationId: attempt.mutationId, expectedRevision: attempt.expectedRevision }));
    const ctx = { sub: net.current, roles: ['doctor'] };
    const res = attempt.op === 'put' ? w.server.put(ctx, target, req) : w.server.remove(ctx, target, req);
    if (fault === 'dropResponse') throw new Error('response lost');
    if (fault === 'http502AfterCommit') return { status: 502, body: null };
    return JSON.parse(JSON.stringify(res));
  };
  const queue = createSyncQueue({ transport, subject, currentSubject: () => net.current, scope });
  return { net, queue };
}
const settle = async (queue) => { await queue.idle(); await flush(); await queue.idle(); };

/* ------------------------------- F1 ------------------------------------ */

test('[F1] create naming a file version other than the stored one is refused (IMAGE_VERSION_MISMATCH)', () => {
  const w = world();
  const r = w.put(A, { imageSha256: SHA.other });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'IMAGE_VERSION_MISMATCH');
  assert.equal(w.db.annotations.size, 0);
});

test('[F1] file replaced under the same SOP Instance UID: update and restore of an annotation bound to the old file are refused', () => {
  const w = world();
  const id = randomUUID();
  assert.equal(w.put(A, { id }).status, 201);
  w.db.images.get(w.images[0].id).fileSha256 = SHA.newer; // re-import: same SOP UID, other bytes
  const update = w.put(A, { id, expectedRevision: 1, ...w.payload('edited', w.images[0], SHA.newer) });
  assert.equal(update.body.code, 'IMAGE_CHANGED', 'an edit made on the new file is not applied to an annotation of the old file');
  assert.equal(w.remove(A, id, 1).status, 200, 'deleting it stays possible');
  const restore = w.put(A, { id, expectedRevision: 2, ...w.payload('{length}', w.images[0], SHA.newer) });
  assert.equal(restore.body.code, 'IMAGE_CHANGED');
  assert.equal(w.db.annotations.get(id).deleted, true);
});

test('[F1] stale client still naming the old file after the store changed is refused (IMAGE_VERSION_MISMATCH)', () => {
  const w = world();
  const id = randomUUID();
  w.put(A, { id });
  w.db.images.get(w.images[0].id).fileSha256 = SHA.newer;
  const r = w.put(A, { id, expectedRevision: 1, ...w.payload('edited') }); // still names SHA.one
  assert.equal(r.body.code, 'IMAGE_VERSION_MISMATCH');
  assert.equal(w.db.annotations.get(id).revision, 1);
});

test('[F1] the content binding is immutable: the stored file hash of a row cannot be rewritten', () => {
  const w = world();
  const id = randomUUID();
  w.put(A, { id });
  const row = w.db.annotations.get(id);
  assert.equal(row.imageSha256, SHA.one);
  assert.throws(() => { row.imageSha256 = SHA.other; }, TypeError);
  assert.throws(() => { row.patientImageId = randomUUID(); }, TypeError);
});

/* ------------------------------- F2 ------------------------------------ */

test('[F2] a replay states the revision it applied and, separately, the current one', () => {
  const w = world();
  const id = randomUUID();
  const m1 = randomUUID();
  w.put(A, { id, mutationId: m1 });
  w.put(A, { id, expectedRevision: 1, ...w.payload('later') });
  const replay = w.put(A, { id, mutationId: m1 });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.revision, 1, 'applied revision');
  assert.equal(replay.body.current?.revision, 2, 'current revision, reported apart');
  assert.equal(replay.body.current?.representation?.label.expression, 'later');
});

test('[F2] queue: a lost response for an edit later changed elsewhere is not acknowledged as saved', async () => {
  const w = world();
  const { net, queue } = rig(w);
  const id = randomUUID();
  await queue.submit(id, { deleted: false, payload: w.payload('v1') });
  net.faults.push('dropResponse');
  await queue.submit(id, { deleted: false, payload: w.payload('mine') }); // committed as revision 2, response lost
  w.put(A, { id, expectedRevision: 2, ...w.payload('other tab') }); // revision 3
  await queue.retry(id);
  await settle(queue);
  assert.notEqual(queue.status(id), 'saved', 'the screen shows "mine", the server has "other tab"');
  assert.equal(queue.status(id), 'conflict');
  assert.equal(queue.summary()[id].revision, 2, 'acknowledged at the revision it applied, not 3');
  assert.equal(w.db.annotations.get(id).rep.label.expression, 'other tab', 'nothing overwritten');
});

test('[F2] (guard) concurrent edits from two sessions of the same author: no lost update, a linear history', async () => {
  const w = world();
  const id = randomUUID();
  const one = rig(w);
  const two = rig(w);
  await one.queue.submit(id, { deleted: false, payload: w.payload('v1') });
  two.queue.adopt(id, 1, w.payload('v1'));
  await one.queue.submit(id, { deleted: false, payload: w.payload('tab one') });
  await two.queue.submit(id, { deleted: false, payload: w.payload('tab two') });
  assert.equal(two.queue.status(id), 'conflict');
  await two.queue.keepMine(id);
  await settle(two.queue);
  assert.equal(w.db.annotations.get(id).rep.label.expression, 'tab two');
  await one.queue.submit(id, { deleted: false, payload: w.payload('tab one again') });
  assert.equal(one.queue.status(id), 'conflict', 'tab one learns of tab two before overwriting it');
  assert.deepEqual(w.db.history.filter((h) => h.annotationId === id).map((h) => [h.revisionBefore, h.revisionAfter]), [[0, 1], [1, 2], [2, 3]]);
});

/* ------------------------------- F3 ------------------------------------ */

test("[F3] the reviewer's ghost: unknown create → account switch → local delete is never 'saved'; it is reconciled, then tombstoned", async () => {
  const w = world();
  const { net, queue } = rig(w);
  const id = randomUUID();
  net.faults.push('dropResponse');
  await queue.submit(id, { deleted: false, payload: w.payload() }); // committed, response lost
  net.current = B.sub; // account switch
  await queue.submit(id, { deleted: true, payload: null }); // local delete
  await queue.retry(id);
  assert.notEqual(queue.status(id), 'saved');
  assert.ok(queue.hasUnsaved());
  net.current = A.sub;
  await queue.retry(id);
  await settle(queue);
  assert.equal(queue.status(id), 'saved');
  assert.equal(w.db.annotations.get(id)?.deleted, true, 'no live ghost row on the server');
  assert.deepEqual(w.db.history.filter((h) => h.annotationId === id).map((h) => h.action), ['created', 'deleted']);
});

test('[F3] an ambiguous HTTP failure (502 after the commit) keeps the same attempt; the retry is answered by replay', async () => {
  const w = world();
  const { net, queue } = rig(w);
  const id = randomUUID();
  net.faults.push('http502AfterCommit');
  await queue.submit(id, { deleted: false, payload: w.payload() });
  assert.notEqual(queue.status(id), 'saved');
  await queue.retry(id);
  await settle(queue);
  assert.equal(net.calls[1].mutationId, net.calls[0].mutationId, 'same mutation id');
  assert.equal(queue.status(id), 'saved');
  assert.equal(w.db.history.length, 1);
});

test('[F3] a retry after a project switch goes to the project of the original attempt, never the current one', async () => {
  const w = world();
  const other = { ...w.scope, projectId: randomUUID() };
  w.db.projects.set(other.projectId, { status: 'ACTIVE', datasetFrozen: false });
  w.db.projectSeries.add(`${other.projectId}|${w.scope.seriesId}`);
  const { net, queue } = rig(w);
  const id = randomUUID();
  net.faults.push('failBeforeCommit');
  await queue.submit(id, { deleted: false, payload: w.payload() });
  net.currentScope = other; // the user switched project before retrying
  await queue.retry(id);
  await settle(queue);
  assert.equal(w.db.annotations.get(id)?.projectId, w.scope.projectId);
});

test('[F3] hydration never overwrites a pending draft: adopt is refused while an attempt is unknown', async () => {
  const w = world();
  const { net, queue } = rig(w);
  const id = randomUUID();
  await queue.submit(id, { deleted: false, payload: w.payload('v1') });
  net.faults.push('failBeforeCommit');
  await queue.submit(id, { deleted: false, payload: w.payload('draft') });
  const adopted = queue.adopt(id, 1, w.payload('v1')); // a new load restores the server copy
  assert.notEqual(adopted, true);
  assert.notEqual(queue.status(id), 'saved');
  await queue.retry(id);
  await settle(queue);
  assert.equal(w.db.annotations.get(id).rep.label.expression, 'draft');
});

test('[F3] a 404 is not proof of non-commit: the committed attempt is kept and reconciled later', async () => {
  const w = world();
  const { net, queue } = rig(w);
  const id = randomUUID();
  net.faults.push('dropResponse');
  await queue.submit(id, { deleted: false, payload: w.payload() });
  w.db.patients.get(w.scope.patientId).trashed = true;
  await queue.retry(id); // 404: the patient is in the trash
  assert.notEqual(queue.status(id), 'saved');
  w.db.patients.get(w.scope.patientId).trashed = false;
  await queue.retry(id);
  await settle(queue);
  assert.equal(queue.status(id), 'saved', 'the same attempt is answered by replay, no false conflict');
  assert.equal(w.db.history.length, 1);
});

/* ------------------------------- F4 ------------------------------------ */

function bridgeRig({ queue } = {}) {
  const w = world();
  const img = w.images[0];
  const app = fakeApp();
  const submitted = [];
  const bridge = createDwvBridge({
    app, dwv: fakeDwv, policy, newId: randomUUID,
    load: fakeLoad({ sop: img.sopInstanceUid, sopClassUid: CR, imageId: img.id, fingerprint: FP, sha256: img.fileSha256 }),
    submit: (id, desired) => { submitted.push({ id, desired }); return queue?.submit(id, desired); },
    markUnpersistable: (id, code) => queue?.markUnpersistable(id, code),
  });
  const record = (expression = '{length}', over = {}) => ({ id: randomUUID(), revision: 1, ...w.payload(expression), imageChanged: false, ...over });
  return { w, app, bridge, record, submitted };
}
const tryHydrate = (bridge, records) => { try { return bridge.hydrate(records); } catch (e) { return { threw: String(e.message).slice(0, 80) }; } };

test('[F4] a malformed id does not abort restoring the other records', () => {
  const { bridge, record } = bridgeRig();
  const good = [record('a'), record('b')];
  const r = tryHydrate(bridge, [{ ...record('bad'), id: 'not-a-uuid' }, ...good]);
  assert.equal(r.threw, undefined, `hydrate threw: ${r.threw}`);
  assert.deepEqual(r.restored.sort(), good.map((g) => g.id).sort());
  assert.deepEqual(r.refused, [{ id: null, code: 'badId' }]);
});

test('[F4] one record dwv cannot rebuild exactly is refused alone; the others are restored', () => {
  const { bridge, record, app } = bridgeRig();
  const good = record('ok');
  const odd = record('odd');
  odd.representation.label.position = [-0, 10]; // dwv reads "-0" back as 0: not exactly the record
  const r = tryHydrate(bridge, [odd, good]);
  assert.equal(r.threw, undefined, `hydrate threw: ${r.threw}`);
  assert.deepEqual(r.restored, [good.id]);
  assert.deepEqual(r.refused, [{ id: odd.id, code: 'dwvMismatch' }]);
  assert.equal(app.annotations.size, 1);
});

test('[F4] after "take server", undo/redo of a command from before the resolution is refused before it runs; later commands are not', async () => {
  const { bridge, record, app } = bridgeRig();
  const rec = record('v1');
  bridge.hydrate([rec]);
  const uid = [...app.annotations.keys()][0];
  app.index = 1;
  app.fire('undoadd', `UpdateAnnotation-${uid}`); // an edit before the conflict
  await flush();
  const applied = bridge.applyServerState?.(rec.id, { ...rec, representation: rep(rec.representation.image.sopInstanceUid, 'server'), deleted: false });
  assert.equal(applied?.ok, true);
  assert.equal(bridge.canUndo?.(), false, 'the pre-resolution edit cannot be undone');
  app.index = 2;
  app.fire('undoadd', `UpdateAnnotation-${uid}`); // an edit after the resolution
  await flush();
  assert.equal(bridge.canUndo(), true, 'the post-resolution edit can be undone');
  app.index = 1; // it was undone
  assert.equal(bridge.canUndo(), false);
  assert.equal(bridge.canRedo(), true);
});

test('[F4] (OD-14) a completed edit that cannot be stored marks the annotation "not saved", never leaves it "saved"', async () => {
  const w0 = world();
  const { queue } = rig(w0);
  const { bridge, record, app } = bridgeRig({ queue });
  const rec = record('v1');
  bridge.hydrate([rec]);
  queue.adopt(rec.id, 1, { patientImageId: rec.patientImageId, representation: rec.representation, imageFingerprint: rec.imageFingerprint, imageSha256: rec.imageSha256 });
  const [uid, a] = [...app.annotations.entries()][0];
  a.mathShape.end = new fakeDwv.Point2D(900, 10); // dragged far outside the image
  app.index = 1;
  app.fire('undoadd', `UpdateAnnotation-${uid}`);
  await flush();
  assert.equal(queue.status(rec.id), 'notSaved');
  assert.ok(queue.hasUnsaved());
});

/* ------------------------------- F5 ------------------------------------ */

test('[F5] invariants hold over a full lifecycle (identity immutable; revision, history and ledger in step)', () => {
  assert.equal(typeof checkInvariants, 'function', 'an invariant checker for the 81.2 constraints');
  const w = world();
  const id = randomUUID();
  w.put(A, { id });
  w.put(A, { id, expectedRevision: 1, ...w.payload('v2') });
  w.remove(A, id, 2);
  w.put(A, { id, expectedRevision: 3, ...w.payload('restored') });
  w.put(A, { id, expectedRevision: 1, ...w.payload('stale') }); // refused: no trace
  assert.deepEqual(checkInvariants(w.db), []);
});

test('[F5] the idempotency ledger never stores the representation or note text', () => {
  const w = world();
  w.put(A, { ...w.payload('a note about something') });
  for (const entry of w.db.mutations.values()) {
    assert.ok(!JSON.stringify(entry).includes('a note about something'), 'note text in the ledger');
    assert.ok(!JSON.stringify(entry).includes('"geometry"'), 'geometry in the ledger');
  }
});

test('[F5] retention purge: only with an authorization record; keeps the tombstone, history and ledger; a restore is then refused (410)', () => {
  const w = world();
  const id = randomUUID();
  const m1 = randomUUID();
  w.put(A, { id, mutationId: m1 });
  w.remove(A, id, 1);
  assert.equal(typeof w.server.purge, 'function', 'a separately authorized purge');
  assert.equal(w.server.purge({ before: '9999' }).code, 'PURGE_NOT_AUTHORIZED');
  assert.equal(w.server.purge({ before: '9999', authorization: { approvedBy: 'synthetic-owner', reference: 'TEST-1' } }).purged, 1);
  const row = w.db.annotations.get(id);
  assert.equal(row.rep, null);
  assert.equal(row.deleted, true);
  assert.equal(w.put(A, { id, expectedRevision: 2 }).status, 410);
  const replay = w.put(A, { id, mutationId: m1 });
  assert.equal(replay.body.revision, 1, 'a replay still answers what it applied');
  assert.equal(replay.body.current.representation, null);
  assert.deepEqual(checkInvariants(w.db), []);
});

/* ------------------------------- F6 ------------------------------------ */

test("[F6] another user's id answers exactly the 404 of an unknown id (put, get, delete)", () => {
  const w = world();
  const id = randomUUID();
  w.put(A, { id });
  const unknown = w.put(B, { id: randomUUID(), expectedRevision: 1 });
  const foreign = w.put(B, { id, expectedRevision: 1 });
  const foreignCreate = w.put(B, { id, expectedRevision: 0 });
  assert.deepEqual(foreign, unknown);
  assert.deepEqual(foreignCreate, unknown);
  assert.deepEqual(w.server.get(B, w.scope, id), unknown);
  assert.deepEqual(w.remove(B, id, 1), unknown);
});

test("[F6] the author's own id in another project's route answers the same 404", () => {
  const w = world();
  const id = randomUUID();
  w.put(A, { id });
  const other = { ...w.scope, projectId: randomUUID() };
  w.db.projects.set(other.projectId, { status: 'ACTIVE', datasetFrozen: false });
  w.db.projectSeries.add(`${other.projectId}|${w.scope.seriesId}`);
  const unknown = w.put(A, { id: randomUUID(), expectedRevision: 1, sc: other });
  assert.deepEqual(w.put(A, { id, expectedRevision: 1, sc: other }), unknown);
  assert.deepEqual(w.remove(A, id, 1, randomUUID(), other), unknown);
});

test('[F6] a mutation key replayed through another scope answers 404, not MUTATION_ID_REUSED', () => {
  const w = world();
  const id = randomUUID();
  const m1 = randomUUID();
  w.put(A, { id, mutationId: m1 });
  const other = { ...w.scope, projectId: randomUUID() };
  w.db.projects.set(other.projectId, { status: 'ACTIVE', datasetFrozen: false });
  w.db.projectSeries.add(`${other.projectId}|${w.scope.seriesId}`);
  const r = w.put(A, { id, mutationId: m1, sc: other });
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, { code: 'NOT_FOUND' });
});

test("[F6] (guard) another user's replay of a key, with any body, answers 404", () => {
  const w = world();
  const id = randomUUID();
  const m1 = randomUUID();
  w.put(A, { id, mutationId: m1 });
  assert.deepEqual(w.put(B, { id, mutationId: m1 }).body, { code: 'NOT_FOUND' });
  assert.deepEqual(w.put(B, { id, mutationId: m1, ...w.payload('different') }).body, { code: 'NOT_FOUND' });
});
