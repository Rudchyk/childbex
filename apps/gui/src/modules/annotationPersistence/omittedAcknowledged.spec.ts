/**
 * @jest-environment node
 *
 * Issue #81 Phase 81.3b: a listed answer that entirely omits an annotation
 * the queue knows as saved, and giving up a local state explicitly.
 */
import { randomUUID } from 'node:crypto';
import {
  createHydrationLoad,
  hydrateSeries,
  mergeForHydration,
  MAX_LIST_REQUESTS,
  type AcceptedRecord,
  type ListTransport,
} from './hydration';
import { createRig } from './testing/rig';

type Rig = ReturnType<typeof createRig>;
const save = (rig: Rig, id: string, expression?: string) =>
  rig.queue.submit(id, { deleted: false, payload: rig.payload(expression) });
const build = (accepted: readonly AcceptedRecord[]) => ({
  restored: accepted.map((a) => a.id),
  refused: [],
});
const hydrate = (rig: Rig, transport: ListTransport = rig.transport) =>
  hydrateSeries({
    transport,
    queue: rig.queue,
    load: createHydrationLoad(rig.loadIndex()),
    isCurrent: () => true,
    build,
  });

describe('a saved annotation missing from the list', () => {
  it('acknowledged during the request: the list is requested again', async () => {
    const rig = createRig();
    const id = randomUUID();
    let requests = 0;
    const result = await hydrate(rig, {
      async list(...args) {
        requests += 1;
        const answer = await rig.transport.list(...args);
        // Committed and acknowledged after this answer was made.
        if (requests === 1) await save(rig, id);
        return answer;
      },
    });
    expect(requests).toBe(2);
    expect(result).toMatchObject({ status: 'hydrated', restored: [id], removed: [], unconfirmed: [] });
  });

  it('never confirmed: drawn from the acknowledged state and reported, after a bounded number of requests', async () => {
    const rig = createRig();
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    let requests = 0;
    const result = await hydrate(rig, {
      async list() {
        await save(rig, ids[requests]);
        requests += 1;
        return { kind: 'ok', items: [] };
      },
    });
    expect(requests).toBe(MAX_LIST_REQUESTS);
    if (result.status !== 'hydrated') throw new Error(result.status);
    // Those acknowledged before the last request are gone; the last one is not known to be.
    expect(result.removed.map((r) => r.id)).toEqual(ids.slice(0, 2));
    expect(result.unconfirmed).toEqual([ids[2]]);
    expect(result.restored).toEqual([ids[2]]);
  });

  it('acknowledged before the request: deleted elsewhere, not resurrected, one request', async () => {
    const rig = createRig();
    const id = randomUUID();
    await save(rig, id);
    rig.server.deleteAs(rig.queue.subject, id, 1);
    const requests = rig.server.log.length;
    const result = await hydrate(rig);
    expect(rig.server.log).toHaveLength(requests + 1);
    expect(result).toMatchObject({
      status: 'hydrated',
      restored: [],
      removed: [{ id, code: 'notListed' }],
    });
  });

  it('a draft or an unknown attempt is never taken for a deletion', async () => {
    const rig = createRig();
    const id = randomUUID();
    await save(rig, id);
    rig.fault('dropResponse');
    await save(rig, id, 'changed');
    const merged = mergeForHydration([], rig.queue.drafts(), (i) => rig.queue.acknowledged(i), {
      live: rig.queue.liveAcknowledged(),
      requestedAt: rig.queue.ackMark(),
    });
    expect(merged.removed).toEqual([]);
    expect(merged.local).toEqual([id]);
  });

  it('a queue discarded between two requests stops', async () => {
    const rig = createRig();
    let requests = 0;
    const result = await hydrate(rig, {
      async list() {
        requests += 1;
        await save(rig, randomUUID());
        rig.registry.discard(rig.queue.subject);
        return { kind: 'ok', items: [] };
      },
    });
    expect(result).toEqual({ status: 'stale' });
    expect(requests).toBe(1);
  });
});

describe('discardLocal', () => {
  it('gives up a state that was not stored: the acknowledged one stands, nothing is sent', async () => {
    const rig = createRig();
    const id = randomUUID();
    await save(rig, id);
    const acknowledged = rig.queue.acknowledged(id);
    rig.queue.markUnpersistable(id, 'outOfBounds');
    const sent = rig.server.log.length;
    expect(rig.queue.discardLocal(id)).toBe(true);
    await rig.settle();
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.queue.acknowledged(id)).toEqual(acknowledged);
    expect(rig.server.log).toHaveLength(sent);
    // The next change is written over the same revision.
    await save(rig, id, 'later');
    expect(rig.server.db.rows.get(id)?.revision).toBe(2);
  });

  it('is refused while the outcome is unknown, in flight, or in conflict', async () => {
    const rig = createRig();
    const [unknown, conflict, flying] = [randomUUID(), randomUUID(), randomUUID()];
    rig.fault('dropResponse');
    await save(rig, unknown);
    expect(rig.queue.discardLocal(unknown)).toBe(false);
    expect(rig.queue.unknownIds()).toEqual([unknown]);

    await save(rig, conflict);
    rig.server.deleteAs(rig.queue.subject, conflict, 1);
    await save(rig, conflict, 'mine');
    expect(rig.queue.status(conflict)).toBe('conflict');
    expect(rig.queue.discardLocal(conflict)).toBe(false);

    const pending = save(rig, flying);
    expect(rig.queue.discardLocal(flying)).toBe(false);
    await pending;
    expect(rig.queue.discardLocal(flying)).toBe(false);
    expect(rig.queue.discardLocal(randomUUID())).toBe(false);
  });
});
