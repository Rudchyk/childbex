/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: the approved spike's queue-level review regressions
// ([F2], [F3] in spike/test/regressions.test.mjs) ported to the production
// core, plus scope and session scenarios across navigation. Every request
// goes through the real transport to the fake implemented API.
import { randomUUID } from 'node:crypto';
import { createHydrationLoad, hydrateSeries } from './hydration';
import { createQueueRegistry } from './queueRegistry';
import { createAnnotationTransport } from './transport';
import { ruler } from './testing/fakeAnnotationServer';
import { createRig, DOCTOR_A, DOCTOR_B, flush } from './testing/rig';

const put = (rig: ReturnType<typeof createRig>, expression?: string) => ({
  deleted: false as const,
  payload: rig.payload(expression),
});

/** A second project that shares the fake Series (the same physical Series in two projects). */
const addProject = (rig: ReturnType<typeof createRig>) => {
  const projectId = randomUUID();
  rig.server.db.projects.set(projectId, { archived: false });
  rig.server.db.projectSeries.add(`${projectId}|${rig.server.scope.seriesId}`);
  return { ...rig.server.scope, projectId };
};

describe('[F2] replay semantics', () => {
  it('(guard) concurrent edits from two sessions of the same author: no lost update, a linear history', async () => {
    const one = createRig();
    const id = randomUUID();
    await one.queue.submit(id, put(one, 'v1'));
    // A second tab of the same author: its own page registry, the same server.
    const tabTwo = createQueueRegistry({
      transport: createAnnotationTransport({
        baseUrl: '/api/v1',
        getAuth: () => one.auth,
        refresher: { recover: async () => false },
        fetch: one.server.fetch,
      }),
      currentSubject: one.currentSubject,
    }).queueFor(DOCTOR_A, one.server.scope);
    expect(tabTwo.adopt({ ...one.server.db.rows.get(id) } as never)).toBe(true);
    await one.queue.submit(id, put(one, 'tab one'));
    await tabTwo.submit(id, put(one, 'tab two'));
    expect(tabTwo.status(id)).toBe('conflict');
    await tabTwo.keepMine(id);
    await tabTwo.idle();
    expect(one.server.db.rows.get(id)?.representation).toEqual(ruler(one.image.sopInstanceUid, 'tab two'));
    await one.queue.submit(id, put(one, 'tab one again'));
    expect(one.queue.status(id)).toBe('conflict');
    const committed = one.server.commits().filter((r) => r.url.endsWith(id)).map((r) => r.ifMatch);
    expect(committed).toEqual(['"0"', '"1"', '"2"']);
    expect(one.server.db.rows.get(id)?.revision).toBe(3);
  });
});

describe('[F3] unknown attempts across sessions, projects and loads', () => {
  it("the reviewer's ghost: unknown create, account switch, local delete: never 'saved'; reconciled, then tombstoned", async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig)); // committed, response lost
    rig.signInAs(DOCTOR_B); // account switch
    await rig.queue.submit(id, { deleted: true }); // local delete
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('blocked');
    expect(rig.queue.hasUnsaved()).toBe(true);
    expect(rig.server.log.map((r) => r.subject)).toEqual([DOCTOR_A]); // nothing sent as B
    rig.signInAs(DOCTOR_A);
    await rig.queue.retry(id);
    await rig.settle();
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.db.rows.get(id)?.deleted).toBe(true);
    expect(rig.server.writes().map((w) => [w.method, w.outcome])).toEqual([
      ['PUT', 'committed'],
      ['PUT', 'replayed'],
      ['DELETE', 'committed'],
    ]);
  });

  it('an ambiguous HTTP failure (502 after the commit) keeps the same attempt; the retry is answered by replay', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('http502AfterCommit');
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.status(id)).not.toBe('saved');
    await rig.queue.retry(id);
    const [a, b] = rig.server.writes();
    expect(b.idempotencyKey).toBe(a.idempotencyKey);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.commits()).toHaveLength(1);
  });

  it('a retry after a project switch goes to the project of the original attempt, never the current one', async () => {
    const rig = createRig();
    const other = addProject(rig);
    const id = randomUUID();
    rig.fault('failBeforeCommit');
    await rig.queue.submit(id, put(rig));
    // The user switches project and works there.
    const there = rig.registry.queueFor(DOCTOR_A, other);
    await there.submit(randomUUID(), put(rig, 'in the other project'));
    await rig.queue.retry(id);
    await rig.settle();
    expect(rig.server.db.rows.get(id)?.projectId).toBe(rig.server.scope.projectId);
    const urls = rig.server.writes().map((w) => w.url.split('/')[4]);
    expect(urls).toEqual([rig.server.scope.projectId, other.projectId, rig.server.scope.projectId]);
  });

  it('hydration never overwrites a pending draft: adopt is refused while an attempt is unknown', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'v1'));
    rig.fault('failBeforeCommit');
    await rig.queue.submit(id, put(rig, 'draft'));
    const stored = rig.server.db.rows.get(id);
    expect(rig.queue.adopt({ ...stored } as never)).toBe(false);
    expect(rig.queue.status(id)).not.toBe('saved');
    await rig.queue.retry(id);
    await rig.settle();
    expect(rig.server.db.rows.get(id)?.representation).toEqual(ruler(rig.image.sopInstanceUid, 'draft'));
  });

  it('a 404 is not proof of non-commit: the committed attempt is kept and reconciled later', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig));
    const patient = rig.server.db.patients.get(rig.server.scope.patientId) as { trashed: boolean };
    patient.trashed = true;
    await rig.queue.retry(id); // 404: the patient is in the trash
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'error', code: 'NOT_FOUND', unknown: true });
    patient.trashed = false;
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.commits()).toHaveLength(1);
  });

  it('an archived project (uniform 404) keeps the attempt; restoring the project reconciles it', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig));
    (rig.server.db.projects.get(rig.server.scope.projectId) as { archived: boolean }).archived = true;
    await rig.queue.retry(id);
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'error', unknown: true });
    (rig.server.db.projects.get(rig.server.scope.projectId) as { archived: boolean }).archived = false;
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('saved');
  });
});

describe('scope and session across navigation (81.3 safety rules)', () => {
  it('Series change, user switch and return: each queue sends only to its own scope, only as its own user', async () => {
    const rig = createRig();
    const seriesB = { ...rig.server.scope, seriesId: randomUUID() };
    rig.server.db.series.set(seriesB.seriesId, { patientId: seriesB.patientId, studyId: seriesB.studyId });
    rig.server.db.projectSeries.add(`${seriesB.projectId}|${seriesB.seriesId}`);
    const imageB = randomUUID();
    const imageA = rig.server.db.images.get(rig.image.id);
    if (!imageA) throw new Error('fixture: image missing');
    rig.server.db.images.set(imageB, { ...imageA, seriesId: seriesB.seriesId });
    const [inA, inB] = [randomUUID(), randomUUID()];
    rig.fault('dropResponse');
    await rig.queue.submit(inA, put(rig, 'series A')); // unknown in Series A
    const qB = rig.registry.queueFor(DOCTOR_A, seriesB); // the user opens Series B
    await qB.submit(inB, { deleted: false, payload: { ...rig.payload('series B'), patientImageId: imageB } });
    rig.signInAs(DOCTOR_B); // another user signs in in the same tab
    const asB = rig.registry.queueFor(DOCTOR_B, rig.server.scope);
    expect(asB.drafts()).toEqual([]); // B never sees A's drafts
    await rig.queue.retry(inA);
    expect(rig.queue.status(inA)).toBe('blocked');
    rig.signInAs(DOCTOR_A); // A returns
    await rig.queue.retry(inA);
    await rig.settle();
    const writes = rig.server.writes().map((w) => [w.subject, w.url.split('/')[10], w.outcome]);
    expect(writes).toEqual([
      [DOCTOR_A, rig.server.scope.seriesId, 'committed'],
      [DOCTOR_A, seriesB.seriesId, 'committed'],
      [DOCTOR_A, rig.server.scope.seriesId, 'replayed'],
    ]);
    expect(rig.queue.status(inA)).toBe('saved');
  });

  it('a session replaced during an asynchronous refresh: the queue holds the change ("blocked"), nothing is sent', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.session.onRefresh = () => {
      rig.session.onRefresh = null;
      rig.signInAs(DOCTOR_B);
    };
    await rig.queue.submit(id, put(rig));
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'blocked', code: 'SESSION_CHANGED', unknown: false });
    expect(rig.server.log).toEqual([]);
    rig.signInAs(DOCTOR_A);
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.log.map((r) => r.subject)).toEqual([DOCTOR_A]);
  });

  it('a session replaced while an unknown attempt is retried: the attempt stays unknown, then replays as its user', async () => {
    const rig = createRig();
    const id = randomUUID();
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig));
    rig.session.onRefresh = () => {
      rig.session.onRefresh = null;
      rig.signInAs(DOCTOR_B);
    };
    await rig.queue.retry(id);
    expect(rig.queue.snapshot()[0]).toMatchObject({ status: 'blocked', unknown: true });
    rig.signInAs(DOCTOR_A);
    await rig.queue.retry(id);
    expect(rig.queue.status(id)).toBe('saved');
    expect(rig.server.log.map((r) => [r.subject, r.outcome])).toEqual([
      [DOCTOR_A, 'committed'],
      [DOCTOR_A, 'replayed'],
    ]);
  });

  it('a Series reopened within the page lifetime: an unknown attempt and its draft are still there and win over the server copy', async () => {
    const rig = createRig();
    const id = randomUUID();
    await rig.queue.submit(id, put(rig, 'v1'));
    rig.fault('dropResponse');
    await rig.queue.submit(id, put(rig, 'v2'));
    const reopened = rig.registry.queueFor(DOCTOR_A, rig.server.scope);
    const result = await hydrateSeries({
      transport: rig.transport,
      queue: reopened,
      load: createHydrationLoad(rig.loadIndex()),
      isCurrent: () => true,
      build: (accepted) => ({ restored: accepted.map((a) => a.id), refused: [] }),
    });
    expect(result).toMatchObject({ local: [id], adopted: [] });
    expect(reopened.unknownIds()).toEqual([id]);
    await flush();
  });
});
