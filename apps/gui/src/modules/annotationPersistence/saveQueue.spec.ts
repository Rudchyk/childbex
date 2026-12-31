/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: the save queue against the fake implemented API,
// through the real transport. The first block ports the approved spike's
// syncQueue.test.mjs (12 tests); assertions that the 81.2d contract changes
// are marked "81.2d". The rest is new production coverage.
import { randomUUID } from 'node:crypto';
import { createRig, deferred, DOCTOR_A, DOCTOR_B, flush } from './testing/rig';
import { ruler } from './testing/fakeAnnotationServer';
import { createSaveQueue } from './saveQueue';
import type { AnnotationView } from './apiContract';

const put = (rig: ReturnType<typeof createRig>, expression?: string) => ({
  deleted: false as const,
  payload: rig.payload(expression),
});
const writesOf = (rig: ReturnType<typeof createRig>) =>
  rig.server.writes().map((w) => [w.method, w.ifMatch]);

describe('save queue: ported spike tests (syncQueue.test.mjs)', () => {
  it('create then update: serialized, expected revisions 0 then 1, saved', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'a'));
    await rig.queue.submit(id, put(rig, 'b'));
    expect(writesOf(rig)).toEqual([['PUT', '"0"'], ['PUT', '"1"']]);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.db.rows.get(id)?.representation).toEqual(ruler(rig.image.sopInstanceUid, 'b'));
  });

  it('commands during an in-flight request coalesce: one in flight, the latest state wins, in order', async () => {
    const rig = createRig();
    const id = randomUUID();
    const gate = deferred();
    rig.server.beforeHandle = () => gate.promise;
    const first = rig.queue.submit(id, put(rig, '1'));
    await rig.queue.submit(id, put(rig, '2'));
    await rig.queue.submit(id, put(rig, '3'));
    await flush();
    expect(rig.server.log).toHaveLength(1);
    rig.server.beforeHandle = null;
    gate.resolve();
    await first;
    await rig.settle();
    expect(rig.server.writes().map((w) => [w.ifMatch, JSON.parse(w.body ?? '{}').representation.label.expression])).toEqual([
      ['"0"', '1'],
      ['"1"', '3'],
    ]);
    expect(rig.server.db.rows.get(id)?.revision).toBe(2);
    expect(rig.queue.status(id)).toBe('saved');
  });

  it('created and deleted before the server saw it: nothing is ever sent', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.signInAs(undefined); // session gone: the create is held locally ("blocked")
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.status(id)).toBe('blocked');
    await rig.queue.submit(id, { deleted: true });
    rig.signInAs(DOCTOR_A);
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.log).toHaveLength(0);
    expect(rig.server.db.rows.size).toBe(0);
  });

  it('network failure before commit: "error", retry sends the SAME attempt, then saved', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('failBeforeCommit');
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.status(id)).toBe('error');
    expect(rig.queue.hasUnsaved()).toBe(true);
    await rig.queue.retry(id);
    const [a, b] = rig.server.writes();
    expect([b.idempotencyKey, b.body]).toEqual([a.idempotencyKey, a.body]);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.db.rows.get(id)?.revision).toBe(1);
  });

  it('unknown commit (response lost): never "saved" until reconciled; retry replays; committed once', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.status(id)).toBe('error');
    expect(rig.server.commits()).toHaveLength(1);
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.commits()).toHaveLength(1);
    expect(rig.server.log.map((r) => r.outcome)).toEqual(['committed', 'replayed']);
  });

  it('a change made while in "error" is kept and sent after the failed attempt is reconciled', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig, 'a'));
    await rig.queue.submit(id, put(rig, 'b'));
    expect(rig.queue.status(id)).toBe('error');
    expect(rig.server.log).toHaveLength(1);
    await rig.queue.retry(id);
    await rig.settle();
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.db.rows.get(id)?.representation).toEqual(ruler(rig.image.sopInstanceUid, 'b'));
    expect(rig.server.db.rows.get(id)?.revision).toBe(2);
  });

  it('conflict: stops and keeps the draft; keepMine writes over the current revision; takeServer drops the draft', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'mine-1'));
    rig.server.writeAs(DOCTOR_A, id, 1, ruler(rig.image.sopInstanceUid, 'theirs')); // another tab
    await rig.queue.submit(id, put(rig, 'mine-2'));
    expect(rig.queue.status(id)).toBe('conflict');
    expect(rig.server.db.rows.get(id)?.representation).toEqual(ruler(rig.image.sopInstanceUid, 'theirs'));
    expect(rig.queue.hasUnsaved()).toBe(true);
    await rig.queue.keepMine(id);
    await rig.settle();
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.db.rows.get(id)?.representation).toEqual(ruler(rig.image.sopInstanceUid, 'mine-2'));
    expect(rig.server.db.rows.get(id)?.revision).toBe(3);

    rig.server.writeAs(DOCTOR_A, id, 3, ruler(rig.image.sopInstanceUid, 'theirs-2'));
    await rig.queue.submit(id, put(rig, 'mine-3'));
    const taken = rig.queue.takeServer(id, () => null);
    expect(taken.ok && taken.server.representation?.label.expression).toBe('theirs-2');
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.queue.hasUnsaved()).toBe(false);
  });

  it('81.2d maintenance freeze: the SAME attempt is kept and retried, then the newer state follows', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.server.db.frozen = true;
    await rig.queue.submit(id, put(rig, 'first'));
    expect(rig.queue.status(id)).toBe('error');
    expect(rig.queue.snapshot()[0]).toMatchObject({ code: 'REVIEW_FROZEN', retryable: true, unknown: true });
    await rig.queue.submit(id, put(rig, 'newer'));
    expect(rig.server.log).toHaveLength(1);
    rig.server.db.frozen = false;
    await rig.queue.retry(id);
    await rig.settle();
    const [refused, again, next] = rig.server.writes();
    // 81.2d (was: a fresh attempt with the current state): the original key and body bytes.
    expect([again.idempotencyKey, again.body, again.ifMatch]).toEqual([refused.idempotencyKey, refused.body, refused.ifMatch]);
    expect(JSON.parse(next.body ?? '{}').representation.label.expression).toBe('newer');
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.db.rows.get(id)?.revision).toBe(2);
  });

  it('a non-retryable refusal (stale file version): "error" with the code; nothing durable claimed', async () => {
    // The spike used PROJECT_ARCHIVED; an archived project is now the uniform 404 (OD-4 adjusted).
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, { deleted: false, payload: rig.payload('x', rig.image, 'c'.repeat(64)) });
    expect(rig.queue.status(id)).toBe('error');
    expect(rig.queue.snapshot()[0]).toMatchObject({ code: 'IMAGE_VERSION_MISMATCH', retryable: false, unknown: false });
    expect(rig.queue.hasUnsaved()).toBe(true);
  });

  it('user switch: a change is never sent with another session ("blocked", SESSION_CHANGED)', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.signInAs(DOCTOR_B);
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.status(id)).toBe('blocked');
    expect(rig.server.log).toHaveLength(0);
    rig.signInAs(DOCTOR_A);
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.log.map((r) => r.subject)).toEqual([DOCTOR_A]);
  });

  it('adopt: restored records are "saved" at their revision; the next edit uses it', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.server.writeAs(DOCTOR_A, id, 0, ruler(rig.image.sopInstanceUid, 'stored'));
    const row = rig.server.db.rows.get(id);
    expect(rig.queue.adopt({ ...row, representation: row?.representation } as never)).toBe(true);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.queue.hasUnsaved()).toBe(false);
    await rig.queue.submit(id, put(rig, 'stored'));
    expect(rig.server.log).toHaveLength(0);
    await rig.queue.submit(id, { deleted: true });
    expect(writesOf(rig)).toEqual([['DELETE', '"1"']]);
    expect(rig.server.db.rows.get(id)?.deleted).toBe(true);
  });

  it('submitted states are deep-frozen copies (a later dwv mutation cannot alter a queued state)', async () => {
    const rig = createRig();
    const id = randomUUID();
    const desired = put(rig, 'x');
    rig.signInAs(undefined);
    await rig.queue.submit(id, desired);
    (desired.payload.representation.label as { expression: string }).expression = 'mutated';
    rig.signInAs(DOCTOR_A);
    await rig.queue.retry(id);
    expect(JSON.parse(rig.server.log[0].body ?? '{}').representation.label.expression).toBe('x');
  });
});

describe('save queue: 81.2d same-attempt codes and unknown outcomes', () => {
  it.each(['REVIEW_FROZEN', 'REVIEW_LOCKED', 'MUTATION_OUTCOME_UNKNOWN'] as const)(
    '%s keeps the exact original key and request body until a definite answer',
    async (code) => {
      const rig = createRig();
      const id = randomUUID();
      if (code === 'REVIEW_FROZEN') rig.server.db.frozen = true;
      if (code === 'REVIEW_LOCKED') rig.server.db.locked = true;
      if (code === 'MUTATION_OUTCOME_UNKNOWN') rig.fault('outcomeUnknown', 'outcomeUnknown');
      await rig.queue.submit(id, put(rig, 'v1'));
      await rig.queue.submit(id, put(rig, 'v2')); // a later change waits behind it
      await rig.queue.retry(id); // still refused
      expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'error', code, unknown: true, retryable: true });
      rig.server.db.frozen = false;
      rig.server.db.locked = false;
      await rig.queue.retry(id);
      await rig.settle();
      const writes = rig.server.writes();
      expect(new Set(writes.slice(0, 3).map((w) => `${w.idempotencyKey}|${w.ifMatch}|${w.body}`)).size).toBe(1);
      expect(writes.map((w) => w.outcome)).toEqual([
        code === 'MUTATION_OUTCOME_UNKNOWN' ? 'outcomeUnknown' : 'refused:409',
        code === 'MUTATION_OUTCOME_UNKNOWN' ? 'outcomeUnknown' : 'refused:409',
        'committed',
        'committed',
      ]);
      expect(rig.queue.status(id)).toBe('saved');
      expect(rig.server.db.rows.get(id)?.representation).toEqual(ruler(rig.image.sopInstanceUid, 'v2'));
    }
  );

  it('an unknown attempt is reconciled before a later delete is sent for the same annotation', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('http502AfterCommit');
    await rig.queue.submit(id, put(rig));
    await rig.queue.submit(id, { deleted: true });
    expect(rig.server.writes().map((w) => w.method)).toEqual(['PUT']);
    await rig.queue.retry(id);
    await rig.settle();
    expect(rig.server.writes().map((w) => [w.method, w.ifMatch, w.outcome])).toEqual([
      ['PUT', '"0"', 'committed'],
      ['PUT', '"0"', 'replayed'],
      ['DELETE', '"1"', 'committed'],
    ]);
    expect(rig.queue.status(id)).toBe('saved');
  });

  it('a malformed 2xx is never "saved": the attempt stays unknown and the retry replays it', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('malformedAfterCommit');
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'error', code: 'MALFORMED_RESPONSE', unknown: true });
    expect(rig.queue.hasUnsaved()).toBe(true);
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.commits()).toHaveLength(1);
  });

  it('a 500 is unknown, not a refusal: the same attempt is retried', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('http500');
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'error', code: 'HTTP_500', unknown: true });
    await rig.queue.retry(id);
    const [a, b] = rig.server.writes();
    expect(b.idempotencyKey).toBe(a.idempotencyKey);
    expect(rig.queue.status(id)).toBe('saved');
  });

  it('REVISION_CONFLICT whose server state is unreadable: a retryable error, rebuilt as a fresh attempt', async () => {
    const rig = createRig();
    const id = randomUUID();
    const sent: string[] = [];
    const queue = createSaveQueue({
      subject: DOCTOR_A,
      scope: rig.server.scope,
      currentSubject: () => DOCTOR_A,
      transport: {
        send: async (attempt) => {
          sent.push(attempt.mutationId);
          return { kind: 'notCommitted', status: 409, code: 'REVISION_CONFLICT', current: null };
        },
      },
    });
    await queue.submit(id, put(rig));
    expect(queue.snapshot()[0]).toMatchObject({ status: 'error', code: 'REVISION_CONFLICT', retryable: true, unknown: false });
    await queue.retry(id);
    expect(new Set(sent).size).toBe(2);
  });
});

describe('save queue: ordering and concurrency', () => {
  it('responses for different annotations may arrive in any order; each acknowledges its own revision', async () => {
    const rig = createRig();
    const [a, b] = [randomUUID(), randomUUID()];
    const holdA = deferred();
    rig.server.beforeRespond = (r) => (r.url.endsWith(a) ? holdA.promise : undefined);
    const doneA = rig.queue.submit(a, put(rig, 'a'));
    await rig.queue.submit(b, put(rig, 'b'));
    expect(rig.queue.status(b)).toBe('saved');
    expect(rig.queue.status(a)).toBe('saving');
    holdA.resolve();
    await doneA;
    expect([rig.queue.status(a), rig.queue.status(b)]).toEqual(['saved', 'saved']);
    expect(rig.queue.snapshot().map((e) => e.revision)).toEqual([1, 1]);
  });

  it('a response that arrives after later local edits acknowledges only its own payload; the edits follow', async () => {
    const rig = createRig();
    const id = randomUUID();
    const hold = deferred();
    rig.server.beforeRespond = () => hold.promise;
    const first = rig.queue.submit(id, put(rig, '1'));
    await flush();
    void rig.queue.submit(id, put(rig, '2'));
    void rig.queue.submit(id, { deleted: true });
    rig.server.beforeRespond = null;
    hold.resolve();
    await first;
    await rig.settle();
    expect(rig.server.writes().map((w) => [w.method, w.ifMatch])).toEqual([
      ['PUT', '"0"'],
      ['DELETE', '"1"'],
    ]);
    expect(rig.server.db.rows.get(id)?.deleted).toBe(true);
    expect(rig.queue.status(id)).toBe('saved');
  });

  it('the server changed after a lost response: CHANGED_SINCE, acknowledged at the applied revision (F2)', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'v1'));
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig, 'mine')); // committed as revision 2, response lost
    rig.server.writeAs(DOCTOR_A, id, 2, ruler(rig.image.sopInstanceUid, 'other tab')); // revision 3
    await rig.queue.retry(id);
    await rig.settle();
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'conflict', code: 'CHANGED_SINCE', revision: 2 });
    expect(rig.server.db.rows.get(id)?.representation).toEqual(ruler(rig.image.sopInstanceUid, 'other tab'));
  });

  it('a replay whose current state already equals the desired state is acknowledged at current', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'v1'));
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig, 'v2')); // revision 2, response lost
    rig.server.deleteAs(DOCTOR_A, id, 2); // another tab deletes (revision 3)
    await rig.queue.submit(id, { deleted: true }); // and so does this tab, locally
    await rig.queue.retry(id);
    await rig.settle();
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'saved', revision: 3 });
    expect(rig.server.writes()).toHaveLength(3);
  });
});

describe('save queue: adopt never overwrites local state', () => {
  const serverView = (rig: ReturnType<typeof createRig>, id: string, expected: number, expression: string) => {
    const r = rig.server.writeAs(DOCTOR_A, id, expected, ruler(rig.image.sopInstanceUid, expression)) as {
      status: number;
      body: { current: AnnotationView };
    };
    expect(r.status).toBeLessThan(300);
    return r.body.current;
  };

  it('a saved entry adopts a newer server revision, never an older one', async () => {
    const rig = createRig();
    const id = randomUUID();
    const v1 = serverView(rig, id, 0, 'one');
    expect(rig.queue.adopt(v1)).toBe(true);
    const v2 = serverView(rig, id, 1, 'two');
    expect(rig.queue.adopt(v2)).toBe(true);
    expect(rig.queue.snapshot().find((e) => e.id === id)).toMatchObject({ status: 'saved', revision: 2 });
    expect(rig.queue.adopt(v1)).toBe(false);
    expect(rig.queue.snapshot().find((e) => e.id === id)).toMatchObject({ status: 'saved', revision: 2 });
    expect(rig.server.writes()).toHaveLength(0);
  });

  it('refuses while a draft is held, unknown, in flight or not saved: the local state stays', async () => {
    const rig = createRig();
    const held = randomUUID();
    const unknown = randomUUID();
    const inflight = randomUUID();
    const notSaved = randomUUID();
    const views = Object.fromEntries([held, unknown, inflight, notSaved].map((id) => [id, serverView(rig, id, 0, 'server')]));
    for (const id of [held, unknown, inflight]) expect(rig.queue.adopt(views[id])).toBe(true);

    rig.signInAs(undefined);
    await rig.queue.submit(held, put(rig, 'mine'));
    expect(rig.queue.status(held)).toBe('blocked');
    rig.signInAs(DOCTOR_A);

    rig.fault('dropResponse');
    await rig.queue.submit(unknown, put(rig, 'mine'));
    await rig.settle();
    expect(rig.queue.snapshot().find((e) => e.id === unknown)?.unknown).toBe(true);

    const gate = deferred();
    rig.server.beforeHandle = () => gate.promise;
    const sending = rig.queue.submit(inflight, put(rig, 'mine'));
    await flush();
    expect(rig.queue.status(inflight)).toBe('saving');

    rig.queue.markUnpersistable(notSaved, 'outOfBounds');

    for (const id of [held, unknown, inflight, notSaved]) expect([id, rig.queue.adopt(views[id])]).toEqual([id, false]);
    expect(rig.queue.drafts().map((d) => d.id)).toEqual(expect.arrayContaining([held, notSaved]));
    expect(rig.queue.status(held)).toBe('blocked');
    expect(rig.queue.status(notSaved)).toBe('notSaved');

    rig.server.beforeHandle = null;
    gate.resolve();
    await sending;
  });
});

describe('save queue: OD-14 "not saved" and fail-closed input', () => {
  it('an unstorable state is "notSaved", never sent, counts as unsaved; the next storable state clears it', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'v1'));
    const local = ruler(rig.image.sopInstanceUid, 'v1', { geometry: { points: [[1, 1], [900, 10]] } });
    rig.queue.markUnpersistable(id, 'outOfBounds', local as never);
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'notSaved', code: 'outOfBounds' });
    expect(rig.queue.snapshot()[0].unpersistable?.local?.geometry.points[1]).toEqual([900, 10]);
    expect(rig.queue.hasUnsaved()).toBe(true);
    await rig.queue.submit(id, put(rig, 'v2'));
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.writes()).toHaveLength(2);
  });

  it('a delete clears "not saved"', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.queue.markUnpersistable(id, 'outOfBounds');
    expect(rig.queue.status(id)).toBe('notSaved');
    await rig.queue.submit(id, { deleted: true });
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.log).toHaveLength(0);
  });

  it('a state the server could never accept is not sent and not "saved" (invalidState)', async () => {
    const rig = createRig();
    const id = randomUUID();
    const bad = { deleted: false as const, payload: { ...rig.payload(), imageSha256: 'nope' } };
    await rig.queue.submit(id, bad);
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'notSaved', code: 'invalidState' });
    await rig.queue.submit(id, { deleted: false, payload: { ...rig.payload(), extra: 1 } as never });
    await rig.queue.submit(id, { deleted: false, payload: { ...rig.payload(), representation: { kind: 'x' } } as never });
    expect(rig.queue.status(id)).toBe('notSaved');
    expect(rig.server.log).toHaveLength(0);
  });

  it('refuses a queue without a subject or a complete scope; ids that are not UUIDs are ignored', async () => {
    const rig = createRig();
    const transport = { send: async () => ({ kind: 'notSent' as const, code: 'SESSION_CHANGED' as const }) };
    expect(() => createSaveQueue({ transport, subject: '', scope: rig.server.scope, currentSubject: () => '' })).toThrow();
    expect(() =>
      createSaveQueue({ transport, subject: DOCTOR_A, scope: { ...rig.server.scope, studyId: 'x' }, currentSubject: () => DOCTOR_A })
    ).toThrow();
    await rig.queue.submit('not-a-uuid', put(rig));
    expect(rig.queue.snapshot()).toEqual([]);
  });

  it('every attempt carries the queue scope and subject, frozen', async () => {
    const rig = createRig();
    const seen: unknown[] = [];
    const queue = createSaveQueue({
      subject: DOCTOR_A,
      scope: { ...rig.server.scope },
      currentSubject: () => DOCTOR_A,
      transport: {
        send: async (attempt) => {
          seen.push(attempt);
          return { kind: 'unknown', status: null, code: 'NETWORK' };
        },
      },
    });
    await queue.submit(randomUUID(), put(rig));
    expect(seen[0]).toMatchObject({ scope: rig.server.scope, subject: DOCTOR_A, op: 'put', expectedRevision: 0 });
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(Object.isFrozen((seen[0] as { scope: object }).scope)).toBe(true);
  });
});
