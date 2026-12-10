// Issue #81 Phase 81.1.1: unit tests of the pure pieces added by the
// architecture hardening (hydration plan and merge, outcome classes,
// queue registry). The finding-level regressions are in regressions.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { planHydration, mergeForHydration } from '../lib/hydration.mjs';
import { classifyOutcome, createQueueRegistry } from '../lib/syncQueue.mjs';
import { NOT_COMMITTED_CODES } from '../lib/apiContract.mjs';
import { ruler, SOP_CLASS_CR, ROOT, FP } from './fixtures.mjs';

const SOP = `${ROOT}.3.1`;
const IMG = randomUUID();
const SHA = '1'.repeat(64);
const load = (over = {}) => ({
  imageFacts: (sop) => (sop === SOP ? { sopInstanceUid: SOP, sopClassUid: SOP_CLASS_CR, rows: 256, columns: 256 } : undefined),
  sliceUids: new Set([SOP]), imageIdBySop: new Map([[SOP, IMG]]), fingerprintBySop: new Map([[SOP, FP]]),
  sha256BySop: new Map([[SOP, SHA]]), boundIds: new Set(), ...over,
});
const record = (over = {}) => ({ id: randomUUID(), revision: 1, patientImageId: IMG, imageFingerprint: FP, imageSha256: SHA, representation: ruler(SOP), imageChanged: false, ...over });

test('planHydration: every refusal is per record, with a bounded id; valid records are accepted around them', () => {
  const ok = record();
  const cases = [
    [null, 'badRecord'], ['text', 'badRecord'], [{ ...record(), id: 'x'.repeat(5000) }, 'badId'], [{ ...record(), id: 42 }, 'badId'],
    [record({ imageSha256: 'nope' }), 'badRecord'], [record({ patientImageId: 'nope' }), 'badRecord'],
    [record({ imageSha256: '2'.repeat(64) }), 'imageVersionMismatch'], [record({ imageFingerprint: `v1:${'b'.repeat(64)}` }), 'fingerprintMismatch'],
    [record({ imageChanged: true }), 'imageChanged'], [record({ patientImageId: randomUUID() }), 'imageIdMismatch'],
    [record({ representation: { ...ruler(SOP), extra: 1 } }), 'shape'],
  ];
  const plan = planHydration([...cases.map(([r]) => r), ok], load());
  assert.deepEqual(plan.accepted.map((a) => a.id), [ok.id]);
  assert.deepEqual(plan.refused.map((r) => r.code), cases.map(([, code]) => code));
  assert.ok(plan.refused.every((r) => r.id === null || r.id.length === 36), 'never echoes a malformed id');
});

test('planHydration: a record whose reading throws is refused alone (unreadable)', () => {
  const ok = record();
  const hostile = record();
  Object.defineProperty(hostile, 'representation', { get() { throw new Error('boom'); }, enumerable: true });
  const plan = planHydration([hostile, ok], load());
  assert.deepEqual(plan.refused, [{ id: hostile.id, code: 'unreadable' }]);
  assert.deepEqual(plan.accepted.map((a) => a.id), [ok.id]);
});

test('planHydration: duplicates and ids already shown in this load are refused', () => {
  const a = record();
  const shown = record();
  const plan = planHydration([a, { ...a }, shown], load({ boundIds: new Set([shown.id]) }));
  assert.deepEqual(plan.refused.map((r) => [r.id, r.code]), [[a.id, 'duplicate'], [a.id, 'duplicate'], [shown.id, 'duplicate']]);
  assert.equal(plan.accepted.length, 0);
});

test('mergeForHydration: a local draft wins, a local delete hides, a local create is drawn, a clean entry keeps the server copy', () => {
  const serverA = record();
  const serverB = record();
  const serverC = record();
  const createdId = randomUUID();
  const draftPayload = { patientImageId: IMG, imageFingerprint: FP, imageSha256: SHA, representation: ruler(SOP, { label: { expression: 'draft', position: null } }) };
  const m = mergeForHydration([serverA, serverB, serverC], [
    { id: serverA.id, status: 'error', unknown: true, desired: { deleted: false, payload: draftPayload } },
    { id: serverB.id, status: 'pending', unknown: false, desired: { deleted: true, payload: null } },
    { id: createdId, status: 'error', unknown: true, desired: { deleted: false, payload: draftPayload } },
  ]);
  assert.deepEqual(m.local.sort(), [serverA.id, createdId].sort());
  assert.deepEqual(m.hidden, [serverB.id]);
  assert.equal(m.records.find((r) => r.id === serverA.id).representation.label.expression, 'draft');
  assert.equal(m.records.find((r) => r.id === serverC.id), serverC);
  assert.equal(m.records.length, 3);
});

test('classifyOutcome: only a 2xx with an applied revision is committed; only post-lookup refusals are not committed; the rest is unknown', () => {
  const current = { revision: 1, deleted: false };
  assert.equal(classifyOutcome({ status: 201, body: { revision: 1, deleted: false, current } }), 'committed');
  assert.equal(classifyOutcome({ status: 200, body: { revision: 1 } }), 'unknown', 'a 2xx without the contract body');
  for (const code of NOT_COMMITTED_CODES) assert.equal(classifyOutcome({ status: 409, body: { code } }), 'notCommitted', code);
  assert.equal(classifyOutcome({ status: 422, body: { code: 'INVALID_ANNOTATION:outOfBounds' } }), 'notCommitted');
  assert.equal(classifyOutcome({ status: 400, body: { code: 'INVALID_REQUEST' } }), 'notCommitted');
  for (const r of [{ status: 404, body: { code: 'NOT_FOUND' } }, { status: 401, body: { code: 'UNAUTHENTICATED' } }, { status: 403, body: { code: 'FORBIDDEN' } },
    { status: 500, body: { code: 'REVISION_CONFLICT' } }, { status: 502, body: null }, { status: 503, body: '<html>' }, { status: 408, body: null },
    { status: 409, body: { code: 'SOMETHING_NEW' } }, undefined]) {
    assert.equal(classifyOutcome(r), 'unknown', JSON.stringify(r));
  }
});

test('queue registry: one queue per (subject, scope), kept across loads; the guard lists unknown attempts; discard is explicit', async () => {
  let current = 'synthetic-doctor-a';
  const transport = async () => { throw new Error('network'); };
  const reg = createQueueRegistry({ transport, currentSubject: () => current, newId: randomUUID });
  const scope = { projectId: randomUUID(), patientId: randomUUID(), seriesId: randomUUID() };
  const q1 = reg.queueFor('synthetic-doctor-a', scope);
  assert.equal(reg.queueFor('synthetic-doctor-a', { ...scope }), q1, 'a new load of the same Series gets the same queue');
  assert.notEqual(reg.queueFor('synthetic-doctor-b', scope), q1);
  assert.notEqual(reg.queueFor('synthetic-doctor-a', { ...scope, projectId: randomUUID() }), q1);
  const id = randomUUID();
  await q1.submit(id, { deleted: false, payload: { patientImageId: IMG, imageFingerprint: FP, imageSha256: SHA, representation: ruler(SOP) } });
  assert.deepEqual(reg.unsaved().map((u) => u.unknown), [[id]]);
  assert.ok(Object.isFrozen(q1.scope));
  current = 'synthetic-doctor-b';
  // A user-confirmed "log out anyway" for doctor A reports exactly what is given up.
  assert.deepEqual(reg.discard('synthetic-doctor-a').map((d) => d.unknown), [[id], []]);
  assert.deepEqual(reg.unsaved(), []);
});

test('server model: identity fields of a row are immutable (the 81.2 trigger, modelled)', async () => {
  const { world, doctorA } = await import('./fixtures.mjs');
  const { checkInvariants } = await import('../lib/serverModel.mjs');
  const w = world();
  const { body } = w.put(doctorA);
  const row = w.db.annotations.get(body.id);
  for (const k of ['id', 'ownerId', 'projectId', 'seriesId', 'patientImageId', 'imageSha256', 'createdAt']) {
    assert.throws(() => { row[k] = 'x'; }, TypeError, k);
  }
  assert.throws(() => { row.extra = 1; }, TypeError, 'no new columns');
  assert.deepEqual(checkInvariants(w.db), []);
});
