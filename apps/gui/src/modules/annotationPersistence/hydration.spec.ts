/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: hydration planning and merging (DESIGN §8.2), the
// server-state check of "Use saved version" (gate F7) and "not saved"
// drafts across a Series reopening (gate F8). Ports the approved spike's
// hardening.test.mjs (planHydration, mergeForHydration).
import { randomUUID } from 'node:crypto';
import {
  createHydrationLoad,
  createServerStateCheck,
  hydrateSeries,
  mergeForHydration,
  planHydration,
  type AcceptedRecord,
  type HydrationCandidate,
} from './hydration';
import type { Draft } from './saveQueue';
import { FP, ROOT, SOP_CLASS_CR, ruler } from './testing/fakeAnnotationServer';
import { createRig, deferred, DOCTOR_A, flush } from './testing/rig';

const server = (record: unknown): HydrationCandidate => ({ origin: 'server', record });

/** Every accepted record is drawn (the viewer's dwv step, faked). */
const drawAll = (accepted: readonly AcceptedRecord[]) => ({ restored: accepted.map((a) => a.id), refused: [] });

describe('planHydration: per-record refusal (F4, port)', () => {
  const rig = createRig();
  const img = rig.image;
  const load = createHydrationLoad(rig.loadIndex());
  const record = (over: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    revision: 1,
    deleted: false,
    purged: false,
    patientImageId: img.id,
    imageSha256: img.fileSha256,
    imageFingerprint: FP,
    calibrationBasis: null,
    representation: ruler(img.sopInstanceUid),
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    imageChanged: false,
    ...over,
  });

  it('refuses each bad record alone, with a bounded id, and accepts the valid ones around them', () => {
    const ok = record();
    const cases: [unknown, string][] = [
      [null, 'badRecord'],
      ['text', 'badRecord'],
      [{ ...record(), id: 'x'.repeat(5000) }, 'badId'],
      [{ ...record(), id: 42 }, 'badId'],
      [record({ imageSha256: 'nope' }), 'badRecord'],
      [record({ patientImageId: 'nope' }), 'badRecord'],
      [record({ revision: 0 }), 'badRecord'],
      [record({ deleted: true }), 'badRecord'],
      [record({ purged: true }), 'badRecord'],
      [record({ imageChanged: 'no' }), 'badRecord'],
      [record({ calibrationBasis: 'has spaces' }), 'badRecord'],
      [record({ imageSha256: '9'.repeat(64) }), 'imageVersionMismatch'],
      [record({ imageFingerprint: `v1:${'b'.repeat(64)}` }), 'fingerprintMismatch'],
      [record({ imageChanged: true }), 'imageChanged'],
      [record({ patientImageId: randomUUID() }), 'imageIdMismatch'],
      [record({ representation: { ...ruler(img.sopInstanceUid), extra: 1 } }), 'shape'],
      [record({ representation: ruler(img.sopInstanceUid, '', { geometry: { points: [[1, 1], [999, 1]] } }) }), 'outOfBounds'],
      [record({ representation: ruler(`${ROOT}.9.9`) }), 'imageNotLoaded'],
      [record({ representation: ruler(img.sopInstanceUid, '', { image: { sopInstanceUid: img.sopInstanceUid, sopClassUid: '1.2.3', frame: null } }) }), 'imageIdentityMismatch'],
      [record({ representation: ruler(img.sopInstanceUid, '', { image: { sopInstanceUid: img.sopInstanceUid, sopClassUid: SOP_CLASS_CR, frame: 2 } }) }), 'unsupportedFrame'],
    ];
    const plan = planHydration([...cases.map(([r]) => server(r)), server(ok)], load);
    expect(plan.accepted.map((a) => a.id)).toEqual([ok.id]);
    expect(plan.refused.map((r) => r.code)).toEqual(cases.map(([, code]) => code));
    expect(plan.refused.every((r) => r.id === null || r.id.length === 36)).toBe(true);
    expect(plan.accepted[0]).toMatchObject({ origin: 'server', view: { id: ok.id, revision: 1 } });
  });

  it('a record whose reading throws is refused alone (unreadable)', () => {
    const ok = record();
    const hostile = record();
    Object.defineProperty(hostile, 'representation', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    const plan = planHydration([server(hostile), server(ok)], load);
    expect(plan.refused).toEqual([{ id: hostile.id, code: 'unreadable', origin: 'server' }]);
    expect(plan.accepted.map((a) => a.id)).toEqual([ok.id]);
  });

  it('duplicates and ids already shown in this load are refused, every copy', () => {
    const a = record();
    const shown = record();
    const plan = planHydration([server(a), server({ ...a }), server(shown)], createHydrationLoad(rig.loadIndex(), [shown.id]));
    expect(plan.refused.map((r) => [r.id, r.code])).toEqual([
      [a.id, 'duplicate'],
      [a.id, 'duplicate'],
      [shown.id, 'duplicate'],
    ]);
    expect(plan.accepted).toEqual([]);
  });

  it('a load whose bytes are not the stored file refuses every record bound to it (F1)', () => {
    const r = record();
    const stale = createHydrationLoad(rig.loadIndex({ 0: { sha256: 'c'.repeat(64) } }));
    expect(planHydration([server(r)], stale).refused).toEqual([{ id: r.id, code: 'imageVersionMismatch', origin: 'server' }]);
    const unknownBytes = createHydrationLoad(rig.loadIndex({ 0: { sha256: null } }));
    expect(planHydration([server(r)], unknownBytes).refused[0].code).toBe('imageVersionUnknown');
  });
});

describe('mergeForHydration: local drafts are never overwritten (F3, port)', () => {
  const rig = createRig();
  const sop = rig.image.sopInstanceUid;
  const item = () => ({ id: randomUUID(), revision: 1, representation: ruler(sop, 'server') });
  const draft = (id: string, over: Partial<Draft>): Draft => ({
    id,
    status: 'error',
    unknown: false,
    desired: null,
    unpersistable: null,
    ...over,
  });

  it('a draft wins, a local delete hides, a local create is drawn, a clean entry keeps the server copy', () => {
    const [a, b, c] = [item(), item(), item()];
    const created = randomUUID();
    const desired = { deleted: false as const, payload: rig.payload('draft') };
    const m = mergeForHydration([a, b, c], [
      draft(a.id, { unknown: true, desired }),
      draft(b.id, { status: 'pending', desired: { deleted: true } }),
      draft(created, { unknown: true, desired }),
    ]);
    expect([...m.local].sort()).toEqual([a.id, created].sort());
    expect(m.hidden).toEqual([b.id]);
    const local = m.candidates.find((x) => x.origin === 'local' && x.record.id === a.id);
    expect(local?.origin === 'local' && local.record.representation.label.expression).toBe('draft');
    expect(m.candidates.find((x) => x.origin === 'server' && x.record === c)).toBeDefined();
    expect(m.candidates).toHaveLength(3);
  });

  it('F8: a "not saved" local state hides the server copy and is returned to be drawn again as not saved', () => {
    const listed = item();
    const local = ruler(sop, 'moved', { geometry: { points: [[1, 1], [900, 10]] } });
    const m = mergeForHydration([listed], [
      draft(listed.id, { status: 'notSaved', unpersistable: { code: 'outOfBounds', local: local as never, binding: null } }),
    ]);
    expect(m.hidden).toEqual([listed.id]);
    expect(m.unsaved).toEqual([{ id: listed.id, code: 'outOfBounds', representation: local, binding: null }]);
    expect(m.candidates).toEqual([]);
  });

  it('F8: a "not saved" state without a readable local representation is reported as not kept, never dropped silently', () => {
    const id = randomUUID();
    const m = mergeForHydration([], [draft(id, { status: 'notSaved', unpersistable: { code: 'unsupportedFrame', local: null, binding: null } })]);
    expect(m.notKept).toEqual([{ id, code: 'unsupportedFrame' }]);
    expect(m.unsaved).toEqual([]);
  });
});

describe('hydrateSeries (§8.2 steps 4–7)', () => {
  it('restores the server records, adopts them as saved, and sends nothing', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.server.writeAs(DOCTOR_A, id, 0, ruler(rig.image.sopInstanceUid, 'stored'));
    const result = await hydrateSeries({
      transport: rig.transport,
      queue: rig.queue,
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build: drawAll,
    });
    expect(result).toMatchObject({ status: 'hydrated', restored: [id], adopted: [id], refused: [] });
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.writes()).toEqual([]);
    // The list request went to the queue's own scope, as its own user.
    expect(rig.server.log.map((r) => [r.method, r.subject, r.url.includes(rig.server.scope.seriesId)])).toEqual([
      ['GET', DOCTOR_A, true],
    ]);
  });

  it('a response for a load that was replaced meanwhile is dropped: nothing drawn, nothing adopted (E3)', async () => {
    const rig = createRig();
    rig.server.writeAs(DOCTOR_A, randomUUID(), 0, ruler(rig.image.sopInstanceUid));
    let current = true;
    const hold = deferred();
    rig.server.beforeRespond = () => hold.promise;
    const build = jest.fn(drawAll);
    const pending = hydrateSeries({ transport: rig.transport, queue: rig.queue, load: createHydrationLoad(rig.loadIndex()), isCurrent: () => current, build });
    await flush();
    current = false; // the user opened another Series
    hold.resolve();
    expect(await pending).toEqual({ status: 'stale' });
    expect(build).not.toHaveBeenCalled();
    expect(rig.queue.snapshot()).toEqual([]);
  });

  it('a failed or malformed list restores nothing (the load stays without persistent drawing)', async () => {
    const rig = createRig();
    const build = jest.fn(drawAll);
    const patient = rig.server.db.patients.get(rig.server.scope.patientId);
    if (!patient) throw new Error('fixture: patient missing');
    patient.trashed = true;
    const notFound = await hydrateSeries({ transport: rig.transport, queue: rig.queue, load: createHydrationLoad(rig.loadIndex()), isCurrent: () => true, build });
    expect(notFound).toEqual({ status: 'listFailed', code: 'HTTP_404' });
    const malformed = await hydrateSeries({
      transport: { list: async () => ({ kind: 'failed', code: 'MALFORMED_RESPONSE' }) },
      queue: rig.queue,
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build,
    });
    expect(malformed).toEqual({ status: 'listFailed', code: 'MALFORMED_RESPONSE' });
    expect(build).not.toHaveBeenCalled();
  });

  it('malformed records are refused one by one; the valid ones are restored', async () => {
    const rig = createRig();
    const good = randomUUID();
    rig.server.writeAs(DOCTOR_A, good, 0, ruler(rig.image.sopInstanceUid));
    const row = { ...rig.server.db.rows.get(good), imageChanged: false };
    const result = await hydrateSeries({
      transport: { list: async () => ({ kind: 'ok', items: [null, { ...row, id: 'bad' }, { ...row, id: randomUUID(), representation: 'x' }, row] }) },
      queue: rig.queue,
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build: drawAll,
    });
    expect(result.status === 'hydrated' && [result.restored, result.refused.map((r) => r.code)]).toEqual([
      [good],
      ['badRecord', 'badId', 'shape'],
    ]);
  });

  it('never adopts what the viewer could not draw, ignores ids it did not plan, survives a throwing draw step', async () => {
    const rig = createRig();
    const [a, b] = [randomUUID(), randomUUID()];
    rig.server.writeAs(DOCTOR_A, a, 0, ruler(rig.image.sopInstanceUid, 'a'));
    rig.server.writeAs(DOCTOR_A, b, 0, ruler(rig.image.sopInstanceUid, 'b'));
    const load = createHydrationLoad(rig.loadIndex());
    const partial = await hydrateSeries({
      transport: rig.transport,
      queue: rig.queue,
      load,
      isCurrent: () => true,
      build: () => ({ restored: [a, randomUUID()], refused: [{ id: b, code: 'dwvMismatch' }] }),
    });
    expect(partial).toMatchObject({ restored: [a], adopted: [a], refused: [{ id: b, code: 'dwvMismatch' }] });
    const other = rig.registry.queueFor(DOCTOR_A, { ...rig.server.scope, projectId: randomUUID() });
    rig.server.db.projects.set(other.scope.projectId, { archived: false });
    rig.server.db.projectSeries.add(`${other.scope.projectId}|${rig.server.scope.seriesId}`);
    const thrown = await hydrateSeries({
      transport: rig.transport,
      queue: other,
      load,
      isCurrent: () => true,
      build: () => {
        throw new Error('dwv');
      },
    });
    expect(thrown).toMatchObject({ status: 'hydrated', restored: [], adopted: [] });
    expect(other.snapshot()).toEqual([]);
  });

  it('a pending draft is drawn instead of the server copy and is not adopted (F3)', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, { deleted: false, payload: rig.payload('v1') });
    rig.fault('failBeforeCommit');
    await rig.queue.submit(id, { deleted: false, payload: rig.payload('draft') });
    const drawn: AcceptedRecord[] = [];
    const result = await hydrateSeries({
      transport: rig.transport,
      queue: rig.queue,
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build: (accepted) => {
        drawn.push(...accepted);
        return drawAll(accepted);
      },
    });
    expect(drawn.map((d) => [d.origin, d.representation.label.expression])).toEqual([['local', 'draft']]);
    expect(result).toMatchObject({ local: [id], adopted: [] });
    expect(rig.queue.status(id)).toBe('error');
  });

  it('a local draft the new load cannot show is reported as a local refusal, and stays unsaved', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('failBeforeCommit');
    await rig.queue.submit(id, { deleted: false, payload: rig.payload('draft') });
    const result = await hydrateSeries({
      transport: rig.transport,
      queue: rig.queue,
      load: createHydrationLoad(rig.loadIndex({ 0: { sha256: 'c'.repeat(64) } })), // the file changed
      isCurrent: () => true,
      build: drawAll,
    });
    expect(result).toMatchObject({ refused: [{ id, code: 'imageVersionMismatch', origin: 'local' }] });
    expect(rig.queue.hasUnsaved()).toBe(true);
  });
});

describe('gate F8: unpersistable local geometry survives reopening the Series within the page lifetime', () => {
  it('drawn out of bounds, Series closed and reopened: the geometry comes back as "not saved", the server copy hidden', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, { deleted: false, payload: rig.payload('saved') });
    const moved = ruler(rig.image.sopInstanceUid, 'saved', { geometry: { points: [[1, 1], [900, 10]] } });
    // 81.3a.1 (F17): with the binding of the image it was drawn on, as encodeForSave returns it.
    rig.queue.markUnpersistable(id, 'outOfBounds', moved as never, {
      patientImageId: rig.image.id,
      imageSha256: rig.image.fileSha256 as string,
      imageFingerprint: FP,
      sopInstanceUid: rig.image.sopInstanceUid,
      sopClassUid: rig.image.sopClassUid,
    });
    // Close the Series; reopen it: the same queue (page lifetime), a new load.
    const reopened = rig.registry.queueFor(DOCTOR_A, { ...rig.server.scope });
    expect(reopened).toBe(rig.queue);
    const drawn: AcceptedRecord[] = [];
    const result = await hydrateSeries({
      transport: rig.transport,
      queue: reopened,
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build: (accepted) => {
        drawn.push(...accepted);
        return drawAll(accepted);
      },
    });
    expect(result).toMatchObject({ status: 'hydrated', hidden: [id], unsaved: [{ id, code: 'outOfBounds', representation: moved }], adopted: [] });
    expect(drawn).toEqual([]); // the older server copy is not drawn over it
    expect(reopened.status(id)).toBe('notSaved');
    expect(rig.registry.unsaved()[0].entries.map((e) => e.id)).toEqual([id]);
    expect(rig.server.writes()).toHaveLength(1); // the unpersistable state was never sent
  });

  it('a "not saved" state with no readable geometry is reported as not kept on reopening', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.queue.markUnpersistable(id, 'unsupportedFrame');
    const result = await hydrateSeries({
      transport: rig.transport,
      queue: rig.registry.queueFor(DOCTOR_A, rig.server.scope),
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build: drawAll,
    });
    expect(result).toMatchObject({ notKept: [{ id, code: 'unsupportedFrame' }] });
  });
});

describe('gate F7: "Use saved version" validates the server state before applying it', () => {
  const conflictRig = async (server: (rig: ReturnType<typeof createRig>, id: string) => void) => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, { deleted: false, payload: rig.payload('mine-1') });
    server(rig, id);
    await rig.queue.submit(id, { deleted: false, payload: rig.payload('mine-2') });
    expect(rig.queue.status(id)).toBe('conflict');
    return { rig, id };
  };
  const otherTab = (expression = 'theirs') => (rig: ReturnType<typeof createRig>, id: string) => {
    rig.server.writeAs(DOCTOR_A, id, 1, ruler(rig.image.sopInstanceUid, expression));
  };
  const rebuildOk = () => null;

  it('applies a valid server state (the draft is dropped only then)', async () => {
    const { rig, id } = await conflictRig(otherTab());
    const verify = createServerStateCheck({ load: rig.loadIndex(), rebuild: rebuildOk });
    const r = rig.queue.takeServer(id, verify);
    expect(r.ok && r.server.representation?.label.expression).toBe('theirs');
    expect(rig.queue.status(id)).toBe('saved');
  });

  it('a server tombstone is applied without drawing anything', async () => {
    const { rig, id } = await conflictRig((r, i) => r.server.deleteAs(DOCTOR_A, i, 1));
    const rebuild = jest.fn(rebuildOk);
    expect(rig.queue.takeServer(id, createServerStateCheck({ load: rig.loadIndex(), rebuild })).ok).toBe(true);
    expect(rebuild).not.toHaveBeenCalled();
  });

  it.each([
    ['another file version is loaded (image SHA-256)', { 0: { sha256: 'c'.repeat(64) } }, 'imageVersionMismatch'],
    ['the image is loaded under another image id', { 0: { patientImageId: 'b3f1c3a2-1111-4111-8111-111111111111' } }, 'imageIdMismatch'],
    ['the SOP Class of the loaded image differs (identity)', { 0: { header: { sopInstanceUid: [`${ROOT}.3.1`], sopClassUid: ['1.2.3'], rows: ['256'], columns: ['256'] } } }, 'imageIdentityMismatch'],
    ['the loaded image is smaller: the geometry falls outside it (OD-12)', { 0: { header: { sopInstanceUid: [`${ROOT}.3.1`], sopClassUid: [SOP_CLASS_CR], rows: ['64'], columns: ['64'] } } }, 'outOfBounds'],
    ['the header fingerprint differs', { 0: { fingerprint: `v1:${'b'.repeat(64)}` } }, 'fingerprintMismatch'],
    ['the file bytes of this load are unknown', { 0: { sha256: null } }, 'imageVersionUnknown'],
  ] as const)('refuses when %s: not applied, the conflict and the draft stay', async (_label, over, code) => {
    const { rig, id } = await conflictRig(otherTab());
    const r = rig.queue.takeServer(id, createServerStateCheck({ load: rig.loadIndex(over as never), rebuild: rebuildOk }));
    expect(r).toEqual({ ok: false, code });
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'conflict', resolutionRefused: code });
    expect(rig.queue.drafts()[0].desired).toMatchObject({ payload: { representation: { label: { expression: 'mine-2' } } } });
    // "Keep mine" stays possible.
    await rig.queue.keepMine(id);
    await rig.settle();
    expect(rig.server.db.rows.get(id)?.representation).toEqual(ruler(rig.image.sopInstanceUid, 'mine-2'));
  });

  it('refuses when the image of the server state is not in this load', async () => {
    const { rig, id } = await conflictRig((r, i) => r.server.writeAs(DOCTOR_A, i, 1, ruler(r.image.sopInstanceUid, 'x')));
    const load = rig.loadIndex();
    const partial = { ...load, sliceUids: new Set<string>() };
    expect(rig.queue.takeServer(id, createServerStateCheck({ load: partial, rebuild: rebuildOk }))).toEqual({ ok: false, code: 'imageNotLoaded' });
  });

  it('refuses when the exact dwv rebuild differs, or the check throws', async () => {
    const { rig, id } = await conflictRig(otherTab());
    expect(rig.queue.takeServer(id, createServerStateCheck({ load: rig.loadIndex(), rebuild: () => 'dwvMismatch' }))).toEqual({ ok: false, code: 'dwvMismatch' });
    expect(
      rig.queue.takeServer(id, () => {
        throw new Error('x');
      })
    ).toEqual({ ok: false, code: 'verifyFailed' });
    expect(rig.queue.status(id)).toBe('conflict');
  });
});
