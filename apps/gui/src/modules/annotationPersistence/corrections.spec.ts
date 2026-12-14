/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a.1: regressions for the independent review of
// 6f0fe8b (F16–F19). Each describe names its finding. Synthetic data only.
import { randomUUID } from 'node:crypto';
import { parseWriteResponse, type AnnotationPayload, type Attempt, type SendResult } from './apiContract';
import { createHydrationLoad, hydrateSeries, type AcceptedRecord, type HydrationResult } from './hydration';
import { encodeForSave } from './imageIdentity';
import { createSaveQueue } from './saveQueue';
import { FP, ruler } from './testing/fakeAnnotationServer';
import { createRig, deferred, DOCTOR_A, flush } from './testing/rig';

type Rig = ReturnType<typeof createRig>;

const put = (rig: Rig, expression?: string) => ({ deleted: false as const, payload: rig.payload(expression) });
const drawAll = (accepted: readonly AcceptedRecord[]) => ({ restored: accepted.map((a) => a.id), refused: [] });
const hydrated = (result: HydrationResult) => {
  if (result.status !== 'hydrated') throw new Error(`hydration ${result.status}`);
  return result;
};

/** A dwv-like ruler whose end point lies outside the 256 × 256 image (OD-12). */
const outOfBounds = (rig: Rig) => {
  const pt = (x: number, y: number) => ({ getX: () => x, getY: () => y });
  return {
    referencedSopInstanceUID: rig.image.sopInstanceUid,
    referencedSopClassUID: rig.image.sopClassUid,
    mathShape: { getBegin: () => pt(10, 20), getEnd: () => pt(900, 20) },
    textExpr: '{length}',
    colour: '#ffff80',
  };
};

/** A listed record as the server would return it for a row of the fake. */
const listed = (rig: Rig, id: string, over: Record<string, unknown> = {}) => {
  const row = rig.server.db.rows.get(id);
  if (!row) throw new Error('fixture: row missing');
  return {
    id,
    revision: row.revision,
    deleted: false,
    purged: false,
    patientImageId: row.patientImageId,
    imageSha256: row.imageSha256,
    imageFingerprint: row.imageFingerprint,
    calibrationBasis: row.calibrationBasis,
    representation: row.representation,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    imageChanged: false,
    ...over,
  };
};

describe('F16: a discarded queue never starts another HTTP request', () => {
  it('discard during the proactive token refresh: nothing is fetched, though the same user is still signed in', async () => {
    const rig = createRig();
    const id = randomUUID();
    const gate = deferred();
    let refreshing = false;
    rig.session.onRefresh = async () => {
      refreshing = true;
      await gate.promise;
    };
    const pending = rig.queue.submit(id, put(rig, 'a'));
    await flush();
    expect(refreshing).toBe(true);
    expect(rig.server.log).toEqual([]);
    const [report] = rig.registry.discard(DOCTOR_A);
    expect(report.inFlight).toEqual([id]);
    gate.resolve();
    await pending;
    await flush();
    expect(rig.currentSubject()).toBe(DOCTOR_A);
    expect(rig.server.log).toEqual([]);
    expect(rig.server.db.rows.has(id)).toBe(false);
  });

  it('discard during 401 recovery: the refreshed token of the same user is never used for a resend', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.server.revokedTokens.add(rig.session.token as string);
    const gate = deferred();
    rig.session.onRefresh = async (min) => {
      if (min !== -1) return;
      await gate.promise;
      rig.signInAs(DOCTOR_A); // a valid new token of the same user
    };
    const pending = rig.queue.submit(id, put(rig, 'a'));
    await flush();
    expect(rig.server.log.map((r) => r.outcome)).toEqual(['refused:401']);
    rig.registry.discard(DOCTOR_A);
    gate.resolve();
    await pending;
    await flush();
    expect(rig.currentSubject()).toBe(DOCTOR_A);
    expect(rig.server.log).toHaveLength(1);
    expect(rig.server.db.rows.has(id)).toBe(false);
  });

  it('a request already dispatched may still commit: reported as in flight (not cancelled); nothing follows it', async () => {
    const rig = createRig();
    const id = randomUUID();
    const gate = deferred();
    rig.server.beforeHandle = () => gate.promise;
    const pending = rig.queue.submit(id, put(rig, 'a'));
    await flush();
    expect(rig.server.log).toHaveLength(1); // on the wire
    await rig.queue.submit(id, put(rig, 'b')); // coalesced behind it
    const [report] = rig.registry.discard(DOCTOR_A);
    expect(report).toMatchObject({ inFlight: [id], unsaved: [id] });
    const atDiscard = rig.queue.snapshot();
    gate.resolve();
    await pending;
    await flush();
    expect(rig.server.db.rows.get(id)?.revision).toBe(1); // it did commit
    expect(rig.server.log).toHaveLength(1); // 'b' was never sent
    expect(rig.queue.snapshot()).toEqual(atDiscard); // frozen as discarded (F9)
  });

  it('discard while hydration waits for the proactive refresh: the list request is never sent', async () => {
    const rig = createRig();
    const gate = deferred();
    rig.session.onRefresh = () => gate.promise;
    const build = jest.fn(drawAll);
    const hydrating = hydrateSeries({
      transport: rig.transport,
      queue: rig.queue,
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build,
    });
    await flush();
    rig.registry.discard(DOCTOR_A);
    gate.resolve();
    expect(await hydrating).toEqual({ status: 'stale' });
    expect(rig.server.log).toEqual([]);
    expect(build).not.toHaveBeenCalled();
  });

  it('the transport refuses to start a request for a caller that is no longer live', async () => {
    const rig = createRig();
    const payload = rig.payload();
    const attempt: Attempt = {
      annotationId: randomUUID(),
      mutationId: randomUUID(),
      op: 'put',
      expectedRevision: 0,
      payload,
      body: JSON.stringify(payload),
      scope: rig.server.scope,
      subject: DOCTOR_A,
    };
    expect(await rig.transport.send(attempt, () => false)).toEqual({ kind: 'notSent', code: 'QUEUE_DISCARDED' });
    expect(await rig.transport.list(rig.server.scope, DOCTOR_A, () => false)).toEqual({
      kind: 'notSent',
      code: 'QUEUE_DISCARDED',
    });
    expect(rig.server.log).toEqual([]);
  });
});

describe('F17: unpersistable drafts keep their original image binding', () => {
  const reopen = (rig: Rig, over: Parameters<Rig['loadIndex']>[0] = {}) => {
    const drawn: AcceptedRecord[] = [];
    return hydrateSeries({
      transport: rig.transport,
      queue: rig.registry.queueFor(DOCTOR_A, rig.server.scope),
      load: createHydrationLoad(rig.loadIndex(over)),
      isCurrent: () => true,
      build: (accepted) => {
        drawn.push(...accepted);
        return drawAll(accepted);
      },
    }).then((r) => ({ result: hydrated(r), drawn }));
  };
  /** Saved once, then moved out of bounds on the original load: "not saved" with its binding. */
  const notSavedOnOriginalLoad = async (rig: Rig, load = rig.loadIndex()) => {
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, '{length}'));
    const candidate = encodeForSave(outOfBounds(rig), load, () => 'length');
    if (candidate.ok) throw new Error('fixture: expected an unstorable state');
    rig.queue.markUnpersistable(id, candidate.code, candidate.local, candidate.binding);
    return { id, candidate };
  };

  it('the encoder keeps the image id, SOP identity, fingerprint and SHA-256 with the local geometry', () => {
    const rig = createRig();
    const candidate = encodeForSave(outOfBounds(rig), rig.loadIndex(), () => 'length');
    expect(candidate).toMatchObject({
      ok: false,
      code: 'outOfBounds',
      binding: {
        patientImageId: rig.image.id,
        imageSha256: rig.image.fileSha256,
        imageFingerprint: FP,
        sopInstanceUid: rig.image.sopInstanceUid,
        sopClassUid: rig.image.sopClassUid,
      },
    });
  });

  it('unchanged image reopened: the geometry comes back exactly (not clamped), never sent', async () => {
    const rig = createRig();
    const { id, candidate } = await notSavedOnOriginalLoad(rig);
    const { result, drawn } = await reopen(rig);
    expect(result.unsaved).toEqual([expect.objectContaining({ id, code: 'outOfBounds', representation: candidate.local })]);
    expect(result.notShown).toEqual([]);
    expect(result.hidden).toEqual([id]);
    expect(drawn).toEqual([]);
    expect(rig.server.writes()).toHaveLength(1); // only the original create
  });

  it('changed file bytes under the same SOP UID: not shown on this load, kept in memory, never rebound', async () => {
    const rig = createRig();
    const { id, candidate } = await notSavedOnOriginalLoad(rig);
    const { result, drawn } = await reopen(rig, { 0: { sha256: '3'.repeat(64) } });
    expect(result.unsaved).toEqual([]);
    expect(result.notShown).toEqual([{ id, code: 'imageVersionMismatch' }]);
    expect(drawn.map((a) => a.id)).not.toContain(id);
    expect(rig.queue.status(id)).toBe('notSaved');
    expect(rig.queue.drafts().find((d) => d.id === id)?.unpersistable?.local).toEqual(candidate.local);
    expect(rig.server.writes()).toHaveLength(1);
  });

  it('the reopened load has no SHA-256 for the image: not shown, kept', async () => {
    const rig = createRig();
    const { id } = await notSavedOnOriginalLoad(rig);
    const { result } = await reopen(rig, { 0: { sha256: null } });
    expect(result.unsaved).toEqual([]);
    expect(result.notShown).toEqual([{ id, code: 'imageVersionUnknown' }]);
    expect(rig.queue.status(id)).toBe('notSaved');
  });

  it('another image id or another fingerprint under the same SOP UID: not shown', async () => {
    const rig = createRig();
    const { id } = await notSavedOnOriginalLoad(rig);
    expect((await reopen(rig, { 0: { patientImageId: randomUUID() } })).result.notShown).toEqual([
      { id, code: 'imageIdMismatch' },
    ]);
    expect((await reopen(rig, { 0: { fingerprint: `v1:${'c'.repeat(64)}` } })).result.notShown).toEqual([
      { id, code: 'fingerprintMismatch' },
    ]);
  });

  it('no binding when it was drawn (SHA-256 missing then): never rebound to the bytes of a later load', async () => {
    const rig = createRig();
    const { id, candidate } = await notSavedOnOriginalLoad(rig, rig.loadIndex({ 0: { sha256: null } }));
    expect(candidate).toMatchObject({ code: 'outOfBounds', binding: null });
    const { result } = await reopen(rig);
    expect(result.unsaved).toEqual([]);
    expect(result.notShown).toEqual([{ id, code: 'bindingMissing' }]);
    expect(rig.queue.status(id)).toBe('notSaved');
  });
});

describe('F18: a delayed list never draws over a newer acknowledged state', () => {
  /** Holds the GET response (the list was read before the local write completed). */
  const holdList = (rig: Rig) => {
    const gate = deferred();
    rig.server.beforeRespond = (entry) => (entry.method === 'GET' ? gate.promise : undefined);
    return gate;
  };
  const hydrate = (rig: Rig, build: (a: readonly AcceptedRecord[]) => ReturnType<typeof drawAll> = drawAll) => {
    const drawn: AcceptedRecord[] = [];
    const promise = hydrateSeries({
      transport: rig.transport,
      queue: rig.queue,
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build: (accepted) => {
        drawn.push(...accepted);
        return build(accepted);
      },
    }).then(hydrated);
    return { promise, drawn };
  };

  it('a save acknowledged while the GET was delayed: the older listed revision is not drawn', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'one'));
    const gate = holdList(rig);
    const { promise, drawn } = hydrate(rig);
    await flush();
    await rig.queue.submit(id, put(rig, 'two'));
    expect(rig.queue.snapshot().find((e) => e.id === id)).toMatchObject({ status: 'saved', revision: 2 });
    gate.resolve();
    const result = await promise;
    expect(drawn.filter((a) => a.id === id).map((a) => a.representation)).toEqual([ruler(rig.image.sopInstanceUid, 'two')]);
    expect(result.superseded).toEqual([id]);
    expect(result.adopted).toEqual([]);
    expect(rig.queue.snapshot().find((e) => e.id === id)).toMatchObject({ status: 'saved', revision: 2 });
  });

  it('a deletion acknowledged while the GET was delayed: the stale listed record is not resurrected', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'one'));
    const gate = holdList(rig);
    const { promise, drawn } = hydrate(rig);
    await flush();
    await rig.queue.submit(id, { deleted: true });
    expect(rig.server.db.rows.get(id)).toMatchObject({ revision: 2, deleted: true });
    gate.resolve();
    const result = await promise;
    expect(drawn.map((a) => a.id)).not.toContain(id);
    expect(result.restored).not.toContain(id);
    expect(result.adopted).not.toContain(id);
    expect(result.hidden).toEqual([id]);
    expect(result.superseded).toEqual([id]);
  });

  it('equal revisions with contradictory content fail closed: neither drawn nor adopted', async () => {
    for (const over of [
      { representation: ruler(createRig().image.sopInstanceUid, 'other') },
      { imageFingerprint: `v1:${'b'.repeat(64)}` },
      { calibrationBasis: 'basis-x' },
    ]) {
      const rig = createRig();
      const id = randomUUID();
      await rig.queue.submit(id, put(rig, 'one'));
      const item = listed(rig, id, over);
      const drawn: AcceptedRecord[] = [];
      const result = hydrated(
        await hydrateSeries({
          transport: { list: async () => ({ kind: 'ok', items: [item] }) },
          queue: rig.queue,
          load: createHydrationLoad(rig.loadIndex()),
          isCurrent: () => true,
          build: (accepted) => {
            drawn.push(...accepted);
            return drawAll(accepted);
          },
        })
      );
      expect([Object.keys(over)[0], result.refused]).toEqual([
        Object.keys(over)[0],
        [{ id, code: 'revisionContradiction', origin: 'server' }],
      ]);
      expect(drawn).toEqual([]);
      expect(result.adopted).toEqual([]);
      expect(rig.queue.adopt(item as never)).toBe(false);
    }
  });

  it('a live record at the revision of an acknowledged deletion fails closed', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'one'));
    await rig.queue.submit(id, { deleted: true });
    const item = listed(rig, id, { deleted: false, representation: ruler(rig.image.sopInstanceUid, 'one') });
    const result = hydrated(
      await hydrateSeries({
        transport: { list: async () => ({ kind: 'ok', items: [item] }) },
        queue: rig.queue,
        load: createHydrationLoad(rig.loadIndex()),
        isCurrent: () => true,
        build: drawAll,
      })
    );
    expect(result.refused).toEqual([{ id, code: 'revisionContradiction', origin: 'server' }]);
    expect(result.restored).toEqual([]);
  });

  it('a record the queue refuses to adopt after drawing is never reported as restored', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.server.writeAs(DOCTOR_A, id, 0, ruler(rig.image.sopInstanceUid, 'other tab'));
    const { promise } = hydrate(rig, (accepted) => {
      // A dwv command completes during the draw step: local state appears.
      void rig.queue.submit(id, put(rig, 'edited'));
      return drawAll(accepted);
    });
    const result = await promise;
    expect(result.restored).not.toContain(id);
    expect(result.adopted).toEqual([]);
    expect(result.notAdopted).toEqual([{ id, code: 'adoptRefused' }]);
    await rig.settle();
  });
});

describe('F19: payload equality covers the image fingerprint and the calibration basis', () => {
  const scope = { projectId: randomUUID(), patientId: randomUUID(), studyId: randomUUID(), seriesId: randomUUID() };
  const imageId = randomUUID();
  const payload = (over: Partial<AnnotationPayload> = {}): AnnotationPayload => ({
    patientImageId: imageId,
    imageSha256: '1'.repeat(64),
    imageFingerprint: FP,
    calibrationBasis: 'basis-1',
    representation: ruler(`${'1.2.3'}.4`, '{length}') as never,
    ...over,
  });
  const attemptFor = (p: AnnotationPayload, expectedRevision = 0): Attempt => ({
    annotationId: 'a0000000-0000-4000-8000-000000000001',
    mutationId: randomUUID(),
    op: 'put',
    expectedRevision,
    payload: p,
    body: JSON.stringify(p),
    scope,
    subject: DOCTOR_A,
  });
  const viewOf = (id: string, p: AnnotationPayload, revision: number, over: Record<string, unknown> = {}) => ({
    id,
    revision,
    deleted: false,
    purged: false,
    patientImageId: p.patientImageId,
    imageSha256: p.imageSha256,
    imageFingerprint: p.imageFingerprint,
    calibrationBasis: p.calibrationBasis ?? null,
    representation: p.representation,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  });
  const created = (a: Attempt, current: unknown, replayed = false) => ({
    id: a.annotationId,
    revision: 1,
    deleted: false,
    action: 'created',
    replayed,
    current,
  });

  it('a 2xx whose current row at the applied revision differs in any one field is malformed', () => {
    const a = attemptFor(payload());
    expect(parseWriteResponse(a, 201, created(a, viewOf(a.annotationId, payload(), 1)))).not.toBeNull();
    for (const over of [
      { patientImageId: randomUUID() },
      { imageSha256: '2'.repeat(64) },
      { imageFingerprint: `v1:${'b'.repeat(64)}` },
      { calibrationBasis: null },
      { calibrationBasis: 'basis-2' },
      { representation: ruler('1.2.3.4', 'other') },
    ]) {
      expect([over, parseWriteResponse(a, 201, created(a, viewOf(a.annotationId, payload(), 1, over)))]).toEqual([
        over,
        null,
      ]);
    }
  });

  it('an absent calibration basis equals the stored null (normalized), in both directions', () => {
    const none = payload({ calibrationBasis: undefined });
    const a = attemptFor(none);
    expect(parseWriteResponse(a, 201, created(a, viewOf(a.annotationId, none, 1, { calibrationBasis: null })))).not.toBeNull();
    const nulled = attemptFor(payload({ calibrationBasis: null }));
    expect(
      parseWriteResponse(nulled, 201, created(nulled, viewOf(nulled.annotationId, none, 1, { calibrationBasis: null })))
    ).not.toBeNull();
  });

  /** A queue whose first send is lost and whose retry is answered by `replay`. */
  const lostThenReplayed = async (replay: (a: Attempt) => unknown) => {
    const sent: Attempt[] = [];
    const queue = createSaveQueue({
      transport: {
        async send(attempt): Promise<SendResult> {
          sent.push(attempt);
          if (sent.length === 1) return { kind: 'unknown', status: null, code: 'NETWORK' };
          const response = parseWriteResponse(attempt, 201, replay(attempt));
          return response
            ? { kind: 'committed', status: 201, response }
            : { kind: 'unknown', status: 201, code: 'MALFORMED_RESPONSE' };
        },
      },
      subject: DOCTOR_A,
      scope,
      currentSubject: () => DOCTOR_A,
    });
    const id = 'a0000000-0000-4000-8000-000000000001';
    await queue.submit(id, { deleted: false, payload: payload() });
    await queue.retry(id);
    await queue.idle();
    return { queue, id, sent };
  };

  it('a replay whose later current row differs only in the fingerprint or the calibration basis is a conflict', async () => {
    for (const over of [{ imageFingerprint: `v1:${'b'.repeat(64)}` }, { calibrationBasis: 'basis-2' }, { calibrationBasis: null }]) {
      const { queue, id, sent } = await lostThenReplayed((a) =>
        created(a, viewOf(a.annotationId, payload(), 2, over), true)
      );
      expect([over, queue.snapshot()[0]]).toEqual([
        over,
        expect.objectContaining({ id, status: 'conflict', code: 'CHANGED_SINCE', revision: 1 }),
      ]);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toBe(sent[0]); // the same attempt
    }
  });

  it('a replay whose later current row equals the desired state in every field is acknowledged at current', async () => {
    const { queue } = await lostThenReplayed((a) => created(a, viewOf(a.annotationId, payload(), 2), true));
    expect(queue.snapshot()[0]).toMatchObject({ status: 'saved', revision: 2 });
  });

  it('the acknowledged state rebuilt from a server view keeps its calibration basis: an equal state sends nothing', async () => {
    const sent: Attempt[] = [];
    const queue = createSaveQueue({
      transport: {
        async send(attempt): Promise<SendResult> {
          sent.push(attempt);
          return { kind: 'unknown', status: null, code: 'NETWORK' };
        },
      },
      subject: DOCTOR_A,
      scope,
      currentSubject: () => DOCTOR_A,
    });
    const id = 'a0000000-0000-4000-8000-000000000002';
    expect(queue.adopt(viewOf(id, payload(), 3) as never)).toBe(true);
    await queue.submit(id, { deleted: false, payload: payload() });
    expect(sent).toEqual([]);
    expect(queue.status(id)).toBe('saved');
    // Only the calibration basis differs: that is a change, and it is sent.
    await queue.submit(id, { deleted: false, payload: payload({ calibrationBasis: 'basis-2' }) });
    expect(sent).toHaveLength(1);
  });

  it('end to end: changing only the calibration basis is stored as an update, as the backend does', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, { deleted: false, payload: { ...rig.payload(), calibrationBasis: 'basis-1' } });
    await rig.queue.submit(id, { deleted: false, payload: { ...rig.payload(), calibrationBasis: 'basis-2' } });
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'saved', revision: 2 });
    expect(rig.server.db.rows.get(id)).toMatchObject({ revision: 2, calibrationBasis: 'basis-2' });
  });
});
