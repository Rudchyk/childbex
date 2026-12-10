// Issue #81 Phase 81.1: the proposed API semantics (reference model), as
// executable rules. Run: node --test docs/issue-81/spike/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { world, ruler, doctorA, doctorB, FP, FP2 } from './fixtures.mjs';

test('create: author is the authenticated subject; revision 1; one history entry', () => {
  const w = world();
  const r = w.put(doctorA);
  assert.equal(r.status, 201);
  assert.equal(r.body.revision, 1);
  const row = w.db.annotations.get(r.body.id);
  assert.equal(row.ownerId, doctorA.sub);
  assert.equal(w.db.history.length, 1);
  assert.equal(w.db.history[0].action, 'created');
});

test('authentication and role: 401 without a subject, 403 without doctor/principle, admin excluded by default', () => {
  const w = world();
  assert.equal(w.put(null).status, 401);
  assert.equal(w.put({ sub: '', roles: ['doctor'] }).status, 401);
  assert.equal(w.put({ sub: 'x', roles: ['admin'] }).status, 403);
  assert.equal(w.server.list({ sub: 'x', roles: [] }, w.scope).status, 403);
  assert.equal(w.put({ sub: 'p', roles: ['principle'] }).status, 201);
});

test('idempotent create: the same (id, mutationId) replays the recorded outcome, once in history', () => {
  const w = world();
  const id = randomUUID();
  const mutationId = randomUUID();
  const a = w.put(doctorA, { id, mutationId });
  const b = w.put(doctorA, { id, mutationId });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(b.body.revision, 1);
  assert.equal(b.body.replayed, true); // 81.1.1: replay flag is part of the body (F2)
  assert.equal(w.db.history.length, 1);
});

test('mutation id reused with a different request → 422 MUTATION_ID_REUSED', () => {
  const w = world();
  const id = randomUUID();
  const mutationId = randomUUID();
  w.put(doctorA, { id, mutationId });
  const other = ruler(w.images[0].sopInstanceUid, { label: { expression: 'changed', position: null } });
  assert.deepEqual(w.put(doctorA, { id, mutationId, representation: other }).body, { code: 'MUTATION_ID_REUSED' });
});

test("another user's mutation id is not replayed to them (404)", () => {
  const w = world();
  const id = randomUUID();
  const mutationId = randomUUID();
  w.put(doctorA, { id, mutationId });
  assert.equal(w.put(doctorB, { id, mutationId }).status, 404);
});

test('OCC: a stale expected revision → 409 REVISION_CONFLICT with the current state; nothing written', () => {
  const w = world();
  const { body } = w.put(doctorA);
  const changed = ruler(w.images[0].sopInstanceUid, { label: { expression: 'v2', position: null } });
  assert.equal(w.put(doctorA, { id: body.id, expectedRevision: 1, representation: changed }).status, 200);
  const stale = w.put(doctorA, { id: body.id, expectedRevision: 1, representation: ruler(w.images[0].sopInstanceUid) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'REVISION_CONFLICT');
  assert.equal(stale.body.current.revision, 2);
  assert.equal(w.db.annotations.get(body.id).rep.label.expression, 'v2');
});

test('create of an existing id (expected 0) conflicts; never overwrites', () => {
  const w = world();
  const { body } = w.put(doctorA);
  const again = w.put(doctorA, { id: body.id, expectedRevision: 0 });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'REVISION_CONFLICT');
});

test('unchanged put is a no-op: 200, revision unchanged, no history', () => {
  const w = world();
  const { body } = w.put(doctorA);
  const r = w.put(doctorA, { id: body.id, expectedRevision: 1 });
  assert.equal(r.status, 200);
  assert.equal(r.body.revision, 1);
  assert.equal(w.db.history.length, 1);
});

test('delete → tombstone (revision+1, representation hidden); delete again is a no-op; list hides it', () => {
  const w = world();
  const { body } = w.put(doctorA);
  const d = w.server.remove(doctorA, w.scope, { id: body.id, mutationId: randomUUID(), expectedRevision: 1 });
  assert.equal(d.status, 200);
  assert.equal(d.body.deleted, true);
  assert.equal(d.body.revision, 2);
  assert.equal(d.body.current.representation, null); // 81.1.1: the row's state is under `current` (F2)
  const again = w.server.remove(doctorA, w.scope, { id: body.id, mutationId: randomUUID(), expectedRevision: 2 });
  assert.equal(again.status, 200);
  assert.equal(again.body.revision, 2);
  assert.equal(w.server.list(doctorA, w.scope).body.items.length, 0);
  assert.equal(w.server.get(doctorA, w.scope, body.id).body.deleted, true);
});

test('undo of a delete restores the SAME id from its tombstone (expected = tombstone revision)', () => {
  const w = world();
  const { body } = w.put(doctorA);
  w.server.remove(doctorA, w.scope, { id: body.id, mutationId: randomUUID(), expectedRevision: 1 });
  const r = w.put(doctorA, { id: body.id, expectedRevision: 2 });
  assert.equal(r.status, 200);
  assert.equal(r.body.revision, 3);
  assert.equal(r.body.deleted, false);
  assert.deepEqual(w.db.history.map((h) => h.action), ['created', 'deleted', 'restored']);
});

test('no resurrection by "create": expected 0 on a tombstone conflicts', () => {
  const w = world();
  const { body } = w.put(doctorA);
  w.server.remove(doctorA, w.scope, { id: body.id, mutationId: randomUUID(), expectedRevision: 1 });
  assert.equal(w.put(doctorA, { id: body.id, expectedRevision: 0 }).body.code, 'REVISION_CONFLICT');
});

test('ABA: revisions are monotonic, so a restore based on a stale tombstone conflicts', () => {
  const w = world();
  const { body } = w.put(doctorA);
  const del = () => w.server.remove(doctorA, w.scope, { id: body.id, mutationId: randomUUID(), expectedRevision: w.db.annotations.get(body.id).revision });
  del(); // rev 2
  w.put(doctorA, { id: body.id, expectedRevision: 2 }); // rev 3
  del(); // rev 4: deleted again, same visible state as rev 2
  assert.equal(w.put(doctorA, { id: body.id, expectedRevision: 2 }).body.code, 'REVISION_CONFLICT');
});

test('own-only: another user cannot list, read, update, delete or take over an id', () => {
  const w = world();
  const { body } = w.put(doctorA);
  assert.equal(w.server.list(doctorB, w.scope).body.items.length, 0);
  assert.equal(w.server.get(doctorB, w.scope, body.id).status, 404);
  assert.equal(w.put(doctorB, { id: body.id, expectedRevision: 1 }).body.code, 'NOT_FOUND'); // 81.1.1 F6: uniform 404 (was ID_UNAVAILABLE)
  assert.equal(w.server.remove(doctorB, w.scope, { id: body.id, mutationId: randomUUID(), expectedRevision: 1 }).status, 404);
});

test('project isolation: the same Series in another project does not see or accept the annotation', () => {
  const w = world();
  const { body } = w.put(doctorA);
  const other = { ...w.scope, projectId: randomUUID() };
  w.db.projects.set(other.projectId, { status: 'ACTIVE', datasetFrozen: false });
  w.db.projectSeries.add(`${other.projectId}|${w.scope.seriesId}`);
  assert.equal(w.server.list(doctorA, other).body.items.length, 0);
  assert.equal(w.server.get(doctorA, other, body.id).status, 404);
  const moved = w.server.put(doctorA, other, { id: body.id, mutationId: randomUUID(), expectedRevision: 1, patientImageId: w.images[0].id, representation: ruler(w.images[0].sopInstanceUid), imageFingerprint: FP, imageSha256: w.images[0].fileSha256 });
  assert.equal(moved.status, 404); // 81.1.1 F6: uniform 404 (was 409 SCOPE_MISMATCH)
});

test('scope must be consistent: Series not in the project, wrong patient, trashed patient → 404', () => {
  const w = world();
  assert.equal(w.server.list(doctorA, { ...w.scope, projectId: randomUUID() }).status, 404);
  assert.equal(w.server.list(doctorA, { ...w.scope, patientId: randomUUID() }).status, 404);
  w.db.patients.get(w.scope.patientId).trashed = true;
  assert.equal(w.server.list(doctorA, w.scope).status, 404);
  assert.equal(w.put(doctorA).status, 404);
});

test('an annotation never moves to another image', () => {
  const w = world();
  const { body } = w.put(doctorA);
  const r = w.put(doctorA, { id: body.id, expectedRevision: 1, patientImageId: w.images[1].id, representation: ruler(w.images[1].sopInstanceUid) });
  assert.equal(r.body.code, 'IMAGE_BINDING_IMMUTABLE'); // 81.1.1: own row, same scope: a named refusal (was SCOPE_MISMATCH)
});

test('image identity: an image of another Series → 404; SOP UID/Class mismatch → 422', () => {
  const w = world();
  const foreign = randomUUID();
  w.db.images.set(foreign, { ...w.images[0], seriesId: randomUUID() });
  assert.equal(w.put(doctorA, { patientImageId: foreign }).status, 404);
  assert.equal(w.put(doctorA, { representation: ruler(w.images[1].sopInstanceUid) }).body.code, 'IMAGE_IDENTITY_MISMATCH');
  const cls = ruler(w.images[0].sopInstanceUid);
  cls.image.sopClassUid = '1.2.840.10008.5.1.4.1.1.4';
  assert.equal(w.put(doctorA, { representation: cls }).body.code, 'IMAGE_IDENTITY_MISMATCH');
});

test('image not annotatable (fail closed): missing identity, broken, multi-frame, no file hash', () => {
  for (const change of [{ sopInstanceUid: null }, { sopClassUid: null }, { rows: null }, { broken: true }, { numberOfFrames: 3 }, { fileSha256: null }]) {
    const w = world();
    Object.assign(w.db.images.get(w.images[0].id), change);
    assert.equal(w.put(doctorA).body.code, 'IMAGE_NOT_ANNOTATABLE', JSON.stringify(change));
  }
  const w = world();
  w.db.images.get(w.images[0].id).numberOfFrames = 1;
  assert.equal(w.put(doctorA).status, 201, 'NumberOfFrames 1 is single-frame');
});

test('representation validated server-side: measured values, unknown keys, out of bounds, frames refused', () => {
  const w = world();
  const sop = w.images[0].sopInstanceUid;
  const withValue = { ...ruler(sop), quantification: { length: { value: 1, unit: 'unit.mm' } } };
  assert.equal(w.put(doctorA, { representation: withValue }).body.code, 'INVALID_ANNOTATION:shape');
  assert.equal(w.put(doctorA, { representation: ruler(sop, { geometry: { points: [[0, 0], [9000, 0]] } }) }).body.code, 'INVALID_ANNOTATION:outOfBounds');
  assert.equal(w.put(doctorA, { representation: ruler(sop, { image: { sopInstanceUid: sop, sopClassUid: '1.2.840.10008.5.1.4.1.1.1', frame: 1 } }) }).body.code, 'INVALID_ANNOTATION:unsupportedFrame');
  assert.equal(w.put(doctorA, { imageFingerprint: 'sha:xyz' }).status, 400);
  assert.equal(w.put(doctorA, { id: 'not-a-uuid' }).status, 400);
});

test('archived project: read-only (list works, writes 409 PROJECT_ARCHIVED)', () => {
  const w = world();
  const { body } = w.put(doctorA);
  w.db.projects.get(w.scope.projectId).status = 'ARCHIVED';
  assert.equal(w.server.list(doctorA, w.scope).body.items.length, 1);
  assert.equal(w.put(doctorA).body.code, 'PROJECT_ARCHIVED');
  assert.equal(w.server.remove(doctorA, w.scope, { id: body.id, mutationId: randomUUID(), expectedRevision: 1 }).body.code, 'PROJECT_ARCHIVED');
});

test('global maintenance freeze blocks writes, but a committed request is still replayed', () => {
  const w = world();
  const id = randomUUID();
  const mutationId = randomUUID();
  w.put(doctorA, { id, mutationId });
  w.db.maintenanceFrozen = true;
  assert.equal(w.put(doctorA).body.code, 'MAINTENANCE_FROZEN');
  assert.equal(w.put(doctorA, { id, mutationId }).status, 201, 'unknown-commit reconciliation still answers');
  assert.equal(w.server.list(doctorA, w.scope).status, 200);
});

test('project dataset freeze: writes allowed by default (D7), blocked when the option is chosen', () => {
  const open = world();
  open.db.projects.get(open.scope.projectId).datasetFrozen = true;
  assert.equal(open.put(doctorA).status, 201);
  const closed = world({ projectFreezeBlocksAnnotations: true });
  closed.db.projects.get(closed.scope.projectId).datasetFrozen = true;
  assert.equal(closed.put(doctorA).body.code, 'PROJECT_FROZEN');
});

test('image changed in storage since annotated: listed with imageChanged, never silently treated as same', () => {
  const w = world();
  w.put(doctorA);
  w.db.images.get(w.images[0].id).fileSha256 = 'f'.repeat(64);
  assert.equal(w.server.list(doctorA, w.scope).body.items[0].imageChanged, true);
});

test('fingerprint is stored as given and returned (the client compares it at restore)', () => {
  const w = world();
  const { body } = w.put(doctorA, { imageFingerprint: FP2 });
  assert.equal(w.server.list(doctorA, w.scope).body.items[0].imageFingerprint, FP2);
  assert.equal(body.current.imageFingerprint, FP2); // 81.1.1: under `current` (F2)
});

test('history is append-only (frozen entries) with actor and revisions', () => {
  const w = world();
  w.put(doctorA);
  assert.throws(() => { w.db.history[0].action = 'x'; });
  assert.deepEqual(Object.keys(w.db.history[0]).sort(), ['action', 'actorId', 'annotationId', 'at', 'mutationId', 'revisionAfter', 'revisionBefore']);
});
