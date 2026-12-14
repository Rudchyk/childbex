/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: the HTTP transport: the request goes to the
// attempt's own scope with its exact key and body; it is never sent with
// another user's token, including after an asynchronous token refresh.
import { randomUUID } from 'node:crypto';
import type { Attempt } from './apiContract';
import { createAnnotationTransport, type FetchLike } from './transport';
import { deepFreeze } from './util';
import { fakeToken } from './testing/fakeAnnotationServer';
import { createRig, DOCTOR_A, DOCTOR_B } from './testing/rig';

const attemptOf = (rig: ReturnType<typeof createRig>, over: Partial<Attempt> = {}): Attempt => {
  const payload = rig.payload('note');
  return deepFreeze({
    annotationId: randomUUID(),
    mutationId: randomUUID(),
    op: 'put',
    expectedRevision: 0,
    payload,
    body: JSON.stringify(payload),
    scope: rig.server.scope,
    subject: DOCTOR_A,
    ...over,
  });
};

describe('transport: request shape', () => {
  it('PUT: the attempt scope path, Idempotency-Key, If-Match and the exact body bytes', async () => {
    const rig = createRig();
    const attempt = attemptOf(rig);
    const result = await rig.transport.send(attempt);
    expect(result.kind).toBe('committed');
    const [r] = rig.server.log;
    const { projectId, patientId, studyId, seriesId } = rig.server.scope;
    expect(r).toMatchObject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/patients/${patientId}/studies/${studyId}/series/${seriesId}/annotations/${attempt.annotationId}`,
      subject: DOCTOR_A,
      idempotencyKey: attempt.mutationId,
      ifMatch: '"0"',
      body: attempt.body,
    });
  });

  it('DELETE carries no body; GET lists the Series path of the given scope', async () => {
    const rig = createRig();
    await rig.transport.send(attemptOf(rig, { op: 'delete', expectedRevision: 3, payload: null, body: null }));
    await rig.transport.list(rig.server.scope, DOCTOR_A);
    const [del, get] = rig.server.log;
    expect([del.method, del.ifMatch, del.body]).toEqual(['DELETE', '"3"', undefined]);
    expect([get.method, get.url]).toEqual([
      'GET',
      `/api/v1/projects/${rig.server.scope.projectId}/patients/${rig.server.scope.patientId}/series/${rig.server.scope.seriesId}/annotations`,
    ]);
  });

  it('a scope that is not made of UUIDs never reaches any path', async () => {
    const rig = createRig();
    const bad = attemptOf(rig, { scope: { ...rig.server.scope, projectId: '../admin' } });
    expect(await rig.transport.send(bad)).toEqual({ kind: 'unknown', status: null, code: 'INVALID_SCOPE' });
    expect(await rig.transport.list({ ...rig.server.scope, seriesId: 'x?y=1' }, DOCTOR_A)).toEqual({ kind: 'failed', code: 'INVALID_SCOPE' });
    expect(rig.server.log).toEqual([]);
  });
});

describe('transport: subject binding (never another user’s token)', () => {
  it('not sent when the signed-in user is not the attempt subject', async () => {
    const rig = createRig();
    rig.signInAs(DOCTOR_B);
    expect(await rig.transport.send(attemptOf(rig))).toEqual({ kind: 'notSent', code: 'SESSION_CHANGED' });
    expect(await rig.transport.list(rig.server.scope, DOCTOR_A)).toEqual({ kind: 'notSent', code: 'SESSION_CHANGED' });
    rig.signInAs(undefined);
    expect((await rig.transport.send(attemptOf(rig))).kind).toBe('notSent');
    expect(rig.server.log).toEqual([]);
  });

  it('not sent when the session is replaced during the asynchronous proactive refresh', async () => {
    const rig = createRig();
    rig.session.onRefresh = () => {
      rig.signInAs(DOCTOR_B); // another user signed in while the refresh was pending
    };
    expect(await rig.transport.send(attemptOf(rig))).toEqual({ kind: 'notSent', code: 'SESSION_CHANGED' });
    expect(rig.server.log).toEqual([]);
  });

  it('after a 401, the same attempt is resent once with the same user’s refreshed token', async () => {
    const rig = createRig();
    const stale = rig.session.token as string;
    rig.server.revokedTokens.add(stale);
    rig.session.onRefresh = (min) => {
      if (min === -1) rig.signInAs(DOCTOR_A); // forced refresh: a new token, same user
    };
    const attempt = attemptOf(rig);
    expect((await rig.transport.send(attempt)).kind).toBe('committed');
    expect(rig.server.log.map((r) => [r.subject, r.idempotencyKey, r.body, r.outcome])).toEqual([
      [DOCTOR_A, attempt.mutationId, attempt.body, 'refused:401'],
      [DOCTOR_A, attempt.mutationId, attempt.body, 'committed'],
    ]);
  });

  it('after a 401, if the refresh brings another user’s token, nothing is resent: the outcome stays unknown', async () => {
    const rig = createRig();
    rig.server.revokedTokens.add(rig.session.token as string);
    rig.session.onRefresh = (min) => {
      if (min === -1) rig.signInAs(DOCTOR_B);
    };
    expect(await rig.transport.send(attemptOf(rig))).toEqual({ kind: 'unknown', status: 401, code: 'UNAUTHENTICATED' });
    expect(rig.server.log.map((r) => r.subject)).toEqual([DOCTOR_A]);
  });

  it('after a 401 and a failed refresh: unknown, resent never', async () => {
    const rig = createRig();
    rig.server.revokedTokens.add(rig.session.token as string);
    rig.session.onRefresh = (min) => {
      if (min === -1) throw new Error('refresh token rejected');
    };
    expect(await rig.transport.send(attemptOf(rig))).toMatchObject({ kind: 'unknown', status: 401 });
    expect(rig.server.log).toHaveLength(1);
    expect(rig.session.expired).toBe(true);
  });

  it('the token read for the header is the one whose subject was checked (no later read)', async () => {
    const seen: string[] = [];
    let token = fakeToken(DOCTOR_A);
    const fetchFn: FetchLike = async (_url, init) => {
      seen.push(init.headers.authorization);
      token = fakeToken(DOCTOR_B); // the session changes while the request is in flight
      return { status: 500, text: async () => '' };
    };
    const rig = createRig();
    const transport = createAnnotationTransport({
      baseUrl: '/api/v1',
      getAuth: () => ({ token, updateToken: async () => true }),
      refresher: { recover: async () => true },
      fetch: fetchFn,
    });
    await transport.send(attemptOf(rig));
    expect(seen).toEqual([`Bearer ${fakeToken(DOCTOR_A)}`]);
  });
});

describe('transport: unknown outcomes', () => {
  it('a request without an answer within the timeout is unknown (TIMEOUT); a network error is NETWORK', async () => {
    const rig = createRig();
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const transport = createAnnotationTransport({
      baseUrl: '/api/v1',
      getAuth: () => rig.auth,
      refresher: { recover: async () => false },
      fetch: hanging,
      timeoutMs: 5,
    });
    expect(await transport.send(attemptOf(rig))).toEqual({ kind: 'unknown', status: null, code: 'TIMEOUT' });
    rig.fault('failBeforeCommit');
    expect(await rig.transport.send(attemptOf(rig))).toEqual({ kind: 'unknown', status: null, code: 'NETWORK' });
  });

  it('a non-JSON or malformed list is a failure, never an empty list', async () => {
    const rig = createRig();
    for (const text of ['<html>', '{"items":{}}', '[]', '']) {
      const transport = createAnnotationTransport({
        baseUrl: '/api/v1',
        getAuth: () => rig.auth,
        refresher: { recover: async () => false },
        fetch: async () => ({ status: 200, text: async () => text }),
      });
      expect(await transport.list(rig.server.scope, DOCTOR_A)).toEqual({ kind: 'failed', code: 'MALFORMED_RESPONSE' });
    }
  });
});
