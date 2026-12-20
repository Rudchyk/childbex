/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: the page-lifetime queue registry: isolation by
// subject, project, patient and Series; explicit discard (gate F9); logout.
import { randomUUID } from 'node:crypto';
import { createQueueRegistry } from './queueRegistry';
import type { Attempt, SendResult } from './apiContract';
import { createRig, deferred, DOCTOR_A, DOCTOR_B, flush } from './testing/rig';

const put = (rig: ReturnType<typeof createRig>, expression?: string) => ({
  deleted: false as const,
  payload: rig.payload(expression),
});

describe('queue registry: isolation (DESIGN §8.1)', () => {
  it('one queue per (subject, project, patient, Series); a new load of the same Series reuses it', () => {
    const rig = createRig();
    const scope = rig.server.scope;
    const q = rig.registry.queueFor(DOCTOR_A, { ...scope });
    expect(q).toBe(rig.queue);
    expect(rig.registry.find(DOCTOR_A, scope)).toBe(q);
    for (const other of [
      rig.registry.queueFor(DOCTOR_B, scope),
      rig.registry.queueFor(DOCTOR_A, { ...scope, projectId: randomUUID() }),
      rig.registry.queueFor(DOCTOR_A, { ...scope, patientId: randomUUID() }),
      rig.registry.queueFor(DOCTOR_A, { ...scope, seriesId: randomUUID() }),
    ]) {
      expect(other).not.toBe(q);
    }
    expect(Object.isFrozen(q.scope)).toBe(true);
    expect(rig.registry.find(DOCTOR_B, { ...scope, seriesId: randomUUID() })).toBeUndefined();
  });

  it('the same Series with another Study is a wrong scope, never another queue', () => {
    const rig = createRig();
    expect(() => rig.registry.queueFor(DOCTOR_A, { ...rig.server.scope, studyId: randomUUID() })).toThrow('scope mismatch');
    expect(rig.registry.find(DOCTOR_A, { ...rig.server.scope, studyId: randomUUID() })).toBeUndefined();
  });

  it('drafts of one scope never appear in another scope or for another user', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('failBeforeCommit');
    await rig.queue.submit(id, put(rig));
    const otherProject = rig.registry.queueFor(DOCTOR_A, { ...rig.server.scope, projectId: randomUUID() });
    const otherUser = rig.registry.queueFor(DOCTOR_B, rig.server.scope);
    expect(otherProject.drafts()).toEqual([]);
    expect(otherUser.drafts()).toEqual([]);
    expect(rig.queue.drafts().map((d) => d.id)).toEqual([id]);
  });

  it('the guard lists every unsaved queue, those with unknown attempts first', async () => {
    const rig = createRig();
    const other = rig.registry.queueFor(DOCTOR_A, { ...rig.server.scope, seriesId: randomUUID() });
    other.markUnpersistable(randomUUID(), 'outOfBounds');
    const id = randomUUID();
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig));
    const unsaved = rig.registry.unsaved();
    expect(unsaved.map((u) => u.unknown)).toEqual([[id], []]);
    expect(unsaved.map((u) => u.scope.seriesId)).toEqual([rig.server.scope.seriesId, other.scope.seriesId]);
    expect(rig.registry.unsaved(DOCTOR_B)).toEqual([]);
  });
});

describe('queue registry: explicit discard disposes the queue (gate F9)', () => {
  it('discard during an in-flight request: the late response changes nothing and nothing more is sent', async () => {
    const rig = createRig();
    const id = randomUUID();
    const hold = deferred();
    rig.server.beforeRespond = () => hold.promise;
    const inflight = rig.queue.submit(id, put(rig, 'v1'));
    await flush();
    void rig.queue.submit(id, put(rig, 'v2')); // would follow the response
    const dropped = rig.registry.discard(DOCTOR_A);
    expect(dropped).toEqual([
      { subject: DOCTOR_A, scope: rig.server.scope, unknown: [], inFlight: [id], unsaved: [id] },
    ]);
    const eventsBefore = rig.events.length;
    const statusBefore = rig.queue.snapshot();
    rig.server.beforeRespond = null;
    hold.resolve(); // the late response (committed on the server)
    await inflight;
    await flush();
    expect(rig.queue.isDisposed()).toBe(true);
    expect(rig.queue.snapshot()).toEqual(statusBefore);
    expect(rig.events.length).toBe(eventsBefore);
    expect(rig.server.log).toHaveLength(1);
    expect(rig.registry.unsaved()).toEqual([]);
  });

  it('discard with an unknown attempt, then the same user returns: no retry, no request, no revival', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.unknownIds()).toEqual([id]);
    rig.signInAs(undefined); // logout anyway
    expect(rig.registry.discard(DOCTOR_A).map((d) => d.unknown)).toEqual([[id]]);
    rig.signInAs(DOCTOR_A); // the same user signs back in
    await rig.queue.retry(id);
    await rig.queue.submit(id, put(rig, 'after'));
    await rig.queue.keepMine(id);
    rig.queue.markUnpersistable(id, 'outOfBounds');
    expect(rig.queue.adopt({} as never)).toBe(false);
    expect(rig.queue.takeServer(id, () => null)).toEqual({ ok: false, code: 'noConflict' });
    await flush();
    expect(rig.server.log).toHaveLength(1);
    // A new queue for the same scope starts clean; the discarded one is not revived.
    const fresh = rig.registry.queueFor(DOCTOR_A, rig.server.scope);
    expect(fresh).not.toBe(rig.queue);
    expect(fresh.drafts()).toEqual([]);
  });

  it('no transport call after discard, and a late response for the old queue never touches the new one', async () => {
    const calls: Attempt[] = [];
    let release: (r: SendResult) => void = () => undefined;
    const registry = createQueueRegistry({
      currentSubject: () => DOCTOR_A,
      transport: {
        send: (attempt) => {
          calls.push(attempt);
          return new Promise<SendResult>((resolve) => {
            release = resolve;
          });
        },
      },
    });
    const rig = createRig();
    const scope = rig.server.scope;
    const old = registry.queueFor(DOCTOR_A, scope);
    const id = randomUUID();
    const pending = old.submit(id, put(rig));
    registry.discard(DOCTOR_A);
    const fresh = registry.queueFor(DOCTOR_A, scope);
    release({ kind: 'unknown', status: null, code: 'NETWORK' });
    await pending;
    await flush();
    expect(calls).toHaveLength(1);
    expect(fresh.snapshot()).toEqual([]);
    expect(old.snapshot()[0].status).toBe('saving'); // frozen as it was when discarded
  });

  it('discarding one user never touches another user’s queues', async () => {
    const rig = createRig();
    const b = rig.registry.queueFor(DOCTOR_B, rig.server.scope);
    b.markUnpersistable(randomUUID(), 'outOfBounds');
    rig.registry.discard(DOCTOR_A);
    expect(b.isDisposed()).toBe(false);
    expect(rig.registry.unsaved().map((u) => u.subject)).toEqual([DOCTOR_B]);
  });
});

describe('queue registry: logout (DESIGN §8.5)', () => {
  it('retries each unknown attempt once, waits for in-flight requests, and reports what is still unsaved', async () => {
    const rig = createRig();
    const [stuck, saved] = [randomUUID(), randomUUID()];
    rig.fault('dropResponse', 'dropResponse');
    await rig.queue.submit(stuck, put(rig));
    await rig.queue.submit(saved, put(rig));
    // Retries start in queue order: the retry of `stuck` fails again, that of `saved` replays.
    rig.fault('failBeforeCommit');
    const report = await rig.registry.settleForLogout(DOCTOR_A);
    expect(rig.queue.status(saved)).toBe('saved');
    expect(report.map((r) => r.unknown)).toEqual([[stuck]]);
    expect(rig.queue.isDisposed()).toBe(false); // nothing discarded without confirmation
  });

  it('is bounded: a request that never settles does not hold the logout beyond the timeout', async () => {
    const waits: number[] = [];
    const rig = createRig();
    const registry = createQueueRegistry({
      currentSubject: () => DOCTOR_A,
      transport: { send: () => new Promise<SendResult>(() => undefined) },
      delay: async (ms) => {
        waits.push(ms);
      },
    });
    const q = registry.queueFor(DOCTOR_A, rig.server.scope);
    void q.submit(randomUUID(), put(rig));
    const report = await registry.settleForLogout(DOCTOR_A, { timeoutMs: 5000 });
    expect(waits).toEqual([5000]);
    expect(report[0].entries[0].status).toBe('saving');
  });
});
