// Issue #81 Phase 81.1: the client save queue against the reference server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createSyncQueue } from '../lib/syncQueue.mjs';
import { world, ruler, doctorA, FP } from './fixtures.mjs';

/** A queue wired to the reference server through a scriptable network. */
function rig({ subject = doctorA.sub } = {}) {
  const w = world();
  const net = { faults: [], calls: [], gate: null, current: subject };
  const transport = async (id, attempt) => {
    net.calls.push({ id, ...attempt });
    if (net.gate) await net.gate;
    const fault = net.faults.shift();
    if (fault === 'failBeforeCommit') throw new Error('network');
    const req = JSON.parse(JSON.stringify(attempt.op === 'put'
      ? { id, mutationId: attempt.mutationId, expectedRevision: attempt.expectedRevision, ...attempt.payload }
      : { id, mutationId: attempt.mutationId, expectedRevision: attempt.expectedRevision }));
    const ctx = { sub: net.current, roles: ['doctor'] };
    const res = attempt.op === 'put' ? w.server.put(ctx, w.scope, req) : w.server.remove(ctx, w.scope, req);
    if (fault === 'dropResponse') throw new Error('response lost');
    return JSON.parse(JSON.stringify(res));
  };
  const events = [];
  const queue = createSyncQueue({ transport, subject, currentSubject: () => net.current, onChange: (e) => events.push(e) });
  const payload = (expression = '{length}') => ({
    patientImageId: w.images[0].id, imageFingerprint: FP, imageSha256: w.images[0].fileSha256,
    representation: ruler(w.images[0].sopInstanceUid, { label: { expression, position: null } }),
  });
  return { w, net, queue, events, payload };
}

test('create then update: serialized, expected revisions 0 then 1, saved', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  await queue.submit(id, { deleted: false, payload: payload('a') });
  await queue.submit(id, { deleted: false, payload: payload('b') });
  assert.deepEqual(net.calls.map((c) => [c.op, c.expectedRevision]), [['put', 0], ['put', 1]]);
  assert.equal(queue.status(id), 'saved');
  assert.equal(w.db.annotations.get(id).rep.label.expression, 'b');
});

test('commands during an in-flight request coalesce: at most one request in flight, latest state wins, in order', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  let release;
  net.gate = new Promise((r) => { release = r; });
  const first = queue.submit(id, { deleted: false, payload: payload('1') });
  await queue.submit(id, { deleted: false, payload: payload('2') });
  await queue.submit(id, { deleted: false, payload: payload('3') });
  assert.equal(net.calls.length, 1, 'one in flight');
  net.gate = null;
  release();
  await first;
  await queue.idle();
  assert.deepEqual(net.calls.map((c) => [c.expectedRevision, c.payload.representation.label.expression]), [[0, '1'], [1, '3']]);
  assert.equal(w.db.annotations.get(id).revision, 2);
  assert.equal(queue.status(id), 'saved');
});

test('created and deleted before the server saw it: nothing is ever sent', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  net.current = 'nobody'; // session changed: the create is held locally ("blocked")
  await queue.submit(id, { deleted: false, payload: payload() });
  assert.equal(queue.status(id), 'blocked');
  await queue.submit(id, { deleted: true, payload: null }); // then deleted (or undone)
  net.current = doctorA.sub;
  await queue.retry(id);
  assert.equal(queue.status(id), 'saved');
  assert.equal(net.calls.length, 0, 'no stale create, no delete of an unknown id');
  assert.equal(w.db.annotations.size, 0);
});

test('network failure before commit: "error", retry sends the SAME attempt, then saved', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  net.faults.push('failBeforeCommit');
  await queue.submit(id, { deleted: false, payload: payload() });
  assert.equal(queue.status(id), 'error');
  assert.ok(queue.hasUnsaved());
  await queue.retry(id);
  assert.equal(net.calls[0].mutationId, net.calls[1].mutationId);
  assert.equal(queue.status(id), 'saved');
  assert.equal(w.db.annotations.get(id).revision, 1);
});

test('unknown commit (response lost): never "saved" until reconciled; retry replays; one history entry', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  net.faults.push('dropResponse');
  await queue.submit(id, { deleted: false, payload: payload() });
  assert.equal(queue.status(id), 'error');
  assert.equal(w.db.history.length, 1, 'it was committed');
  await queue.retry(id);
  assert.equal(queue.status(id), 'saved');
  assert.equal(w.db.history.length, 1, 'not committed twice');
  assert.equal(net.calls[1].mutationId, net.calls[0].mutationId);
});

test('a change made while in "error" is kept and sent after the failed attempt is reconciled', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  net.faults.push('dropResponse');
  await queue.submit(id, { deleted: false, payload: payload('a') });
  await queue.submit(id, { deleted: false, payload: payload('b') });
  assert.equal(queue.status(id), 'error', 'not sent behind an unresolved attempt');
  await queue.retry(id);
  await queue.idle();
  assert.equal(queue.status(id), 'saved');
  assert.equal(w.db.annotations.get(id).rep.label.expression, 'b');
  assert.equal(w.db.annotations.get(id).revision, 2);
});

test('conflict: stops, keeps the draft; keepMine writes over the current revision; takeServer drops the draft', async () => {
  const { w, queue, payload } = rig();
  const id = randomUUID();
  await queue.submit(id, { deleted: false, payload: payload('mine-1') });
  // Another tab:
  w.server.put(doctorA, w.scope, { id, mutationId: randomUUID(), expectedRevision: 1, ...payload('theirs') });
  await queue.submit(id, { deleted: false, payload: payload('mine-2') });
  assert.equal(queue.status(id), 'conflict');
  assert.equal(w.db.annotations.get(id).rep.label.expression, 'theirs');
  assert.ok(queue.hasUnsaved());
  await queue.keepMine(id);
  assert.equal(queue.status(id), 'saved');
  assert.equal(w.db.annotations.get(id).rep.label.expression, 'mine-2');
  assert.equal(w.db.annotations.get(id).revision, 3);

  w.server.put(doctorA, w.scope, { id, mutationId: randomUUID(), expectedRevision: 3, ...payload('theirs-2') });
  await queue.submit(id, { deleted: false, payload: payload('mine-3') });
  const server = queue.takeServer(id);
  assert.equal(server.representation.label.expression, 'theirs-2');
  assert.equal(queue.status(id), 'saved');
  assert.equal(queue.hasUnsaved(), false);
});

test('maintenance freeze: refused (not committed), "error" marked retryable; retry after unfreeze sends the current state', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  w.db.maintenanceFrozen = true;
  await queue.submit(id, { deleted: false, payload: payload() });
  assert.equal(queue.status(id), 'error');
  assert.equal(queue.summary()[id].code, 'MAINTENANCE_FROZEN');
  assert.equal(queue.summary()[id].retryable, true);
  await queue.submit(id, { deleted: false, payload: payload('newer') });
  assert.equal(net.calls.length, 1, 'held while in error');
  w.db.maintenanceFrozen = false;
  await queue.retry(id);
  assert.equal(queue.status(id), 'saved');
  assert.equal(net.calls.length, 2);
  assert.equal(net.calls[1].payload.representation.label.expression, 'newer', 'the current state, not the refused one');
  assert.equal(w.db.history.length, 1);
});

test('non-retryable refusal (archived): "error" with the code; nothing durable claimed', async () => {
  const { w, queue, payload } = rig();
  const id = randomUUID();
  w.db.projects.get(w.scope.projectId).status = 'ARCHIVED';
  await queue.submit(id, { deleted: false, payload: payload() });
  assert.equal(queue.status(id), 'error');
  assert.equal(queue.summary()[id].code, 'PROJECT_ARCHIVED');
  assert.equal(queue.summary()[id].retryable, false);
  assert.ok(queue.hasUnsaved());
});

test('user switch: a change is never sent with another session ("blocked", SESSION_CHANGED)', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  net.current = 'synthetic-doctor-b';
  await queue.submit(id, { deleted: false, payload: payload() });
  assert.equal(queue.status(id), 'blocked');
  assert.equal(net.calls.length, 0);
  assert.equal(w.db.annotations.size, 0);
  net.current = doctorA.sub;
  await queue.retry(id);
  assert.equal(queue.status(id), 'saved');
});

test('adopt: restored records are "saved" at their revision; the next edit uses it', async () => {
  const { w, queue, net, payload } = rig();
  const id = randomUUID();
  w.server.put(doctorA, w.scope, { id, mutationId: randomUUID(), expectedRevision: 0, ...payload('stored') });
  queue.adopt(id, 1, payload('stored'));
  assert.equal(queue.status(id), 'saved');
  assert.equal(queue.hasUnsaved(), false);
  await queue.submit(id, { deleted: false, payload: payload('stored') });
  assert.equal(net.calls.length, 0, 'unchanged: nothing sent');
  await queue.submit(id, { deleted: true, payload: null });
  assert.deepEqual(net.calls.map((c) => [c.op, c.expectedRevision]), [['delete', 1]]);
  assert.equal(w.db.annotations.get(id).deleted, true);
});

test('submitted states are deep-frozen copies (later dwv mutation cannot alter a queued state)', async () => {
  const { queue, net, payload } = rig();
  const id = randomUUID();
  const p = payload('x');
  net.current = 'nobody';
  await queue.submit(id, { deleted: false, payload: p });
  p.representation.label.expression = 'mutated';
  net.current = doctorA.sub;
  await queue.retry(id);
  assert.equal(net.calls[0].payload.representation.label.expression, 'x');
});
