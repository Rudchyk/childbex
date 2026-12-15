/**
 * @jest-environment node
 */
import type {
  BaseQueryApi,
  FetchBaseQueryError,
} from '@reduxjs/toolkit/query/react';
import {
  createReauthBaseQuery,
  createTokenRefresher,
  keycloakRefresher,
  SUBJECT_CHANGED,
  tokenSubject,
  type SubjectBoundArgs,
  type TokenSource,
} from './reauth';
import { projectCapabilitySignature, tokenClaims } from './projectCapabilities';
import {
  beginProjectSession,
  endProjectSession,
  isCurrentProjectClinicalWorkspace,
  newProjectClinicalWorkspaceId,
  registerProjectClinicalWorkspace,
  updateProjectClinicalReadiness,
  type ProjectClinicalWorkspaceScope,
} from './projectSession';

/** Minimal stand-in for keycloak-js token handling. */
class FakeKeycloak implements TokenSource {
  token: string | undefined = 'token-1';
  /** Seconds until the current token expires (client's view). */
  expiresIn = 300;
  refreshCalls = 0;
  failRefresh = false;
  clearToken = jest.fn(() => {
    this.token = undefined;
  });
  private generation = 1;

  async updateToken(minValidity: number) {
    if (minValidity !== -1 && this.expiresIn > minValidity) return false;
    this.refreshCalls++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.failRefresh || !this.token) {
      // keycloak-js clears the token when the refresh token is rejected.
      this.token = undefined;
      throw new Error('Server responded with an invalid status.');
    }
    this.token = `token-${++this.generation}`;
    this.expiresIn = 300;
    return true;
  }
}

type Result =
  | { data: unknown; error?: undefined }
  | { error: FetchBaseQueryError; data?: undefined };

/** Fake API: records the token of every request, rejects listed tokens. */
const createApi = (keycloak: FakeKeycloak) => {
  const sentTokens: (string | undefined)[] = [];
  const rejected = new Set<string | undefined>();
  let networkDown = false;
  const baseQuery = jest.fn(async (): Promise<Result> => {
    const token = keycloak.token; // what prepareHeaders would send
    sentTokens.push(token);
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (networkDown) {
      return { error: { status: 'FETCH_ERROR', error: 'TypeError' } };
    }
    if (!token || rejected.has(token)) {
      return { error: { status: 401, data: { code: 'UNAUTHENTICATED' } } };
    }
    return { data: { ok: true, token } };
  });
  return {
    baseQuery,
    sentTokens,
    rejected,
    setNetworkDown: (down: boolean) => (networkDown = down),
  };
};

const api = {} as BaseQueryApi;

let keycloak: FakeKeycloak;
let server: ReturnType<typeof createApi>;
let onSessionExpired: jest.Mock;
let query: ReturnType<typeof createReauthBaseQuery>;
let reload: jest.Mock;

beforeEach(() => {
  keycloak = new FakeKeycloak();
  server = createApi(keycloak);
  onSessionExpired = jest.fn();
  reload = jest.fn();
  (globalThis as unknown as { window: unknown }).window = {
    location: { reload },
  };
  query = createReauthBaseQuery(server.baseQuery, {
    getAuth: () => keycloak,
    refresher: createTokenRefresher(() => keycloak, onSessionExpired),
  });
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

const call = () => query('/patients', api, {});

describe('API re-authentication', () => {
  it('refreshes a token that is about to expire once, before sending', async () => {
    keycloak.expiresIn = 10; // below the 30 s minimum validity
    const result = await call();
    expect(keycloak.refreshCalls).toBe(1);
    expect(server.sentTokens).toEqual(['token-2']);
    expect(result).toEqual({ data: { ok: true, token: 'token-2' } });
  });

  it('on 401 refreshes once and retries the original request with the new token', async () => {
    // The client still considers token-1 valid (e.g. clock difference),
    // but the server rejects it.
    server.rejected.add('token-1');
    const result = await call();
    expect(keycloak.refreshCalls).toBe(1);
    expect(server.baseQuery).toHaveBeenCalledTimes(2);
    expect(server.sentTokens).toEqual(['token-1', 'token-2']);
    expect(result).toEqual({ data: { ok: true, token: 'token-2' } });
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('shares one refresh between concurrent requests rejected with the same token', async () => {
    server.rejected.add('token-1');
    const results = await Promise.all([call(), call(), call()]);
    expect(keycloak.refreshCalls).toBe(1);
    results.forEach((result) =>
      expect(result).toEqual({ data: { ok: true, token: 'token-2' } })
    );
  });

  it('does not refresh again for a request rejected with an already replaced token', async () => {
    server.rejected.add('token-1');
    await call(); // refreshes to token-2
    const refresher = createTokenRefresher(() => keycloak, onSessionExpired);
    await expect(refresher.recover('token-1')).resolves.toBe(true);
    expect(keycloak.refreshCalls).toBe(1);
  });

  it('handles a failed refresh explicitly: no retry, session ends once, no reload', async () => {
    server.rejected.add('token-1');
    keycloak.failRefresh = true;
    const results = await Promise.all([call(), call()]);
    results.forEach((result) =>
      expect(result.error).toMatchObject({ status: 401 })
    );
    expect(keycloak.refreshCalls).toBe(1);
    expect(server.baseQuery).toHaveBeenCalledTimes(2); // no retries
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not loop when the retried request is rejected again', async () => {
    server.rejected.add('token-1');
    server.rejected.add('token-2');
    const result = await call();
    expect(result.error).toMatchObject({ status: 401 });
    expect(keycloak.refreshCalls).toBe(1);
    expect(server.baseQuery).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  });

  it('ends the session when there is no token to refresh', async () => {
    keycloak.token = undefined;
    const result = await call();
    expect(server.sentTokens).toEqual([undefined]);
    expect(result.error).toMatchObject({ status: 401 });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('returns network errors as they are, without refresh or reload', async () => {
    server.setNetworkDown(true);
    const result = await call();
    expect(result.error).toMatchObject({ status: 'FETCH_ERROR' });
    expect(keycloak.refreshCalls).toBe(0);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('the application refresher ends the keycloak session so sign-in takes over', async () => {
    keycloak.failRefresh = true;
    (window as unknown as { keycloak: FakeKeycloak }).keycloak = keycloak;
    await expect(keycloakRefresher.recover('token-1')).resolves.toBe(false);
    expect(keycloak.clearToken).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });
});

/** A signed token of `sub` (only the payload is read by the client). */
const jwt = (sub: string, generation: number) =>
  `header.${Buffer.from(JSON.stringify({ sub, generation })).toString(
    'base64url'
  )}.signature`;

/** keycloak-js whose refresh may return a token of another user. */
class Session implements TokenSource {
  generation = 1;
  token: string | undefined = jwt('sub-a', 1);
  expiresIn = 300;
  /** The user a refresh signs in (normally the same one). */
  nextSubject = 'sub-a';
  refreshCalls = 0;

  async updateToken(minValidity: number) {
    if (minValidity !== -1 && this.expiresIn > minValidity) return false;
    this.refreshCalls++;
    await new Promise((resolve) => setTimeout(resolve, 1));
    this.token = jwt(this.nextSubject, ++this.generation);
    this.expiresIn = 300;
    return true;
  }
}

describe('requests bound to the user they were prepared for', () => {
  let session: Session;
  let sent: { args: unknown; subject: string | undefined }[];
  let rejected: Set<string | undefined>;
  let bound: ReturnType<typeof createReauthBaseQuery>;

  beforeEach(() => {
    session = new Session();
    sent = [];
    rejected = new Set();
    const baseQuery = jest.fn(async (args: unknown): Promise<Result> => {
      const token = session.token; // what prepareHeaders would send
      sent.push({ args, subject: tokenSubject(token) });
      return rejected.has(token)
        ? { error: { status: 401, data: { code: 'UNAUTHENTICATED' } } }
        : { data: { ok: true } };
    });
    bound = createReauthBaseQuery(baseQuery, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, jest.fn()),
    });
  });

  const vote = () =>
    bound(
      {
        url: '/votes',
        method: 'POST',
        body: { vote: 'normal' },
        subject: 'sub-a',
      } as SubjectBoundArgs,
      api,
      {}
    );

  it('reads the subject of a token', () => {
    expect(tokenSubject(jwt('sub-a', 1))).toBe('sub-a');
    // base64url characters (- and _) and no padding.
    expect(tokenSubject(jwt('ü?>~ü', 1))).toBe('ü?>~ü');
    expect(tokenSubject(undefined)).toBeUndefined();
    expect(tokenSubject('not-a-jwt')).toBeUndefined();
    expect(tokenSubject('h.!!!.s')).toBeUndefined();
    expect(
      tokenSubject(`h.${Buffer.from('{"sub":7}').toString('base64url')}.s`)
    ).toBeUndefined();
  });

  it('is sent as that user; the subject itself is never sent', async () => {
    await expect(vote()).resolves.toEqual({ data: { ok: true } });
    expect(sent).toEqual([
      {
        args: { url: '/votes', method: 'POST', body: { vote: 'normal' } },
        subject: 'sub-a',
      },
    ]);
  });

  it('a token of the same user refreshed before sending: sent', async () => {
    session.expiresIn = 10;
    await expect(vote()).resolves.toEqual({ data: { ok: true } });
    expect(session.refreshCalls).toBe(1);
    expect(sent.map(({ subject }) => subject)).toEqual(['sub-a']);
  });

  it('401, then a token of the same user: retried once', async () => {
    rejected.add(session.token);
    await expect(vote()).resolves.toEqual({ data: { ok: true } });
    expect(sent.map(({ subject }) => subject)).toEqual(['sub-a', 'sub-a']);
  });

  it('another user signed in before sending: not sent', async () => {
    session.token = jwt('sub-b', 2);
    const result = await vote();
    expect(sent).toEqual([]);
    expect(result.error).toEqual({
      status: 'CUSTOM_ERROR',
      error: 'the signed-in user changed, so it was not sent',
      data: { code: SUBJECT_CHANGED },
    });
  });

  it('the refresh before sending signs in another user: not sent', async () => {
    session.expiresIn = 10;
    session.nextSubject = 'sub-b';
    const result = await vote();
    expect(sent).toEqual([]);
    expect(result.error).toMatchObject({ data: { code: SUBJECT_CHANGED } });
  });

  it('401, then the refresh signs in another user: the retry is not sent', async () => {
    rejected.add(session.token);
    session.nextSubject = 'sub-b';
    const result = await vote();
    expect(sent.map(({ subject }) => subject)).toEqual(['sub-a']);
    expect(result.error).toMatchObject({ data: { code: SUBJECT_CHANGED } });
  });

  it('signed out (no token): not sent', async () => {
    session.token = undefined;
    const result = await vote();
    expect(sent).toEqual([]);
    expect(result.error).toMatchObject({ data: { code: SUBJECT_CHANGED } });
  });

  it('requests not bound to a user are sent as before', async () => {
    session.token = jwt('sub-b', 2);
    await expect(bound('/patients', api, {})).resolves.toEqual({
      data: { ok: true },
    });
    expect(sent).toEqual([{ args: '/patients', subject: 'sub-b' }]);
  });
});

describe('project requests bound to a trusted capability scope', () => {
  const scopedJwt = (roles: string[], sub = 'sub-a') =>
    `h.${Buffer.from(JSON.stringify({ sub, realm_access: { roles } })).toString(
      'base64url'
    )}.s`;
  const scopeOf = (token: string) =>
    beginProjectSession(
      projectCapabilitySignature(tokenClaims(token)) ?? '',
      true,
      token
    );
  const clinicalScope = (
    generation: string,
    imageSetRevision = 'a'.repeat(64)
  ): ProjectClinicalWorkspaceScope => ({
    workspaceId: newProjectClinicalWorkspaceId(),
    entryKey: 'entry-a',
    sessionKey: generation,
    subject: 'sub-a',
    projectId: 'project-a',
    patientId: 'patient-a',
    studyId: 'study-a',
    seriesId: 'series-a',
    imageSetRevision,
  });

  afterEach(() => endProjectSession());

  it('does not retry a clinical mutation after a same-entry image-set remount', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    const generation = scopeOf(session.token);
    const oldScope = clinicalScope(generation);
    const unregister = registerProjectClinicalWorkspace(oldScope);
    let finishRecovery!: (ok: boolean) => void;
    const base = jest.fn(async () => ({ error: { status: 401, data: {} } }));
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: {
        recover: () =>
          new Promise<boolean>((resolve) => {
            finishRecovery = resolve;
          }),
      },
    });
    const pending = query(
      {
        url: '/projects/a/review/votes',
        method: 'POST',
        subject: 'sub-a',
        sessionKey: generation,
        clinicalScope: oldScope,
      } as SubjectBoundArgs,
      api,
      {}
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(base).toHaveBeenCalledTimes(1);
    const newScope = clinicalScope(generation, 'b'.repeat(64));
    const unregisterB = registerProjectClinicalWorkspace(newScope);
    unregister(); // The obsolete cleanup must not unregister its successor.
    expect(isCurrentProjectClinicalWorkspace(newScope)).toBe(true);
    finishRecovery(true);
    expect((await pending).error).toMatchObject({
      data: { code: SUBJECT_CHANGED },
    });
    expect(base).toHaveBeenCalledTimes(1);
    unregisterB();
  });

  it('blocks a remounted workspace before send after deferred proactive refresh', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    session.expiresIn = 0;
    const generation = scopeOf(session.token);
    const oldScope = clinicalScope(generation);
    const disposeOld = registerProjectClinicalWorkspace(oldScope);
    let finishRefresh!: (value: boolean) => void;
    session.updateToken = jest.fn(
      () => new Promise<boolean>((resolve) => (finishRefresh = resolve))
    );
    const base = jest.fn(async () => ({ data: { ok: true } }));
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, jest.fn()),
    });
    const pending = query(
      {
        url: '/projects/project-a/review/votes',
        method: 'POST',
        subject: 'sub-a',
        sessionKey: generation,
        clinicalScope: oldScope,
      } as SubjectBoundArgs,
      api,
      {}
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.updateToken).toHaveBeenCalled();
    const newScope = clinicalScope(generation);
    const disposeNew = registerProjectClinicalWorkspace(newScope);
    disposeOld();
    finishRefresh(false);
    expect((await pending).error).toMatchObject({
      data: { code: SUBJECT_CHANGED },
    });
    expect(base).not.toHaveBeenCalled();
    expect(isCurrentProjectClinicalWorkspace(newScope)).toBe(true);
    disposeNew();
  });

  it('rejects an obsolete response after same-entry same-revision remount', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    const generation = scopeOf(session.token);
    const oldScope = clinicalScope(generation);
    const disposeOld = registerProjectClinicalWorkspace(oldScope);
    let finishResponse!: (value: { data: { ok: boolean } }) => void;
    const base = jest.fn(
      () =>
        new Promise<{ data: { ok: boolean } }>((resolve) => {
          finishResponse = resolve;
        })
    );
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, jest.fn()),
    });
    const pending = query(
      {
        url: '/projects/project-a/review/votes',
        method: 'POST',
        subject: 'sub-a',
        sessionKey: generation,
        clinicalScope: oldScope,
      } as SubjectBoundArgs,
      api,
      {}
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(base).toHaveBeenCalledTimes(1);
    const newScope = clinicalScope(generation);
    const disposeNew = registerProjectClinicalWorkspace(newScope);
    disposeOld();
    finishResponse({ data: { ok: true } });
    expect((await pending).error).toMatchObject({
      data: { code: SUBJECT_CHANGED },
    });
    expect(isCurrentProjectClinicalWorkspace(newScope)).toBe(true);
    disposeNew();
  });

  it('blocks completion retry when Viewer readiness changes during 401 recovery', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    const generation = scopeOf(session.token);
    const scope = clinicalScope(generation);
    const dispose = registerProjectClinicalWorkspace(scope);
    const completionVersion = updateProjectClinicalReadiness(scope, true);
    expect(completionVersion).toBe(1);
    let finishRecovery!: (ok: boolean) => void;
    const base = jest.fn(async () => ({ error: { status: 401, data: {} } }));
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: {
        recover: () =>
          new Promise<boolean>((resolve) => (finishRecovery = resolve)),
      },
    });
    const pending = query(
      {
        url: '/projects/project-a/review/complete',
        method: 'POST',
        subject: 'sub-a',
        sessionKey: generation,
        clinicalScope: { ...scope, completionVersion },
      } as SubjectBoundArgs,
      api,
      {}
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(base).toHaveBeenCalledTimes(1);
    updateProjectClinicalReadiness(scope, false);
    finishRecovery(true);
    expect((await pending).error).toMatchObject({
      data: { code: SUBJECT_CHANGED },
    });
    expect(base).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('blocks completion send when readiness changes during proactive refresh', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    session.expiresIn = 0;
    const generation = scopeOf(session.token);
    const scope = clinicalScope(generation);
    const dispose = registerProjectClinicalWorkspace(scope);
    const completionVersion = updateProjectClinicalReadiness(scope, true);
    let finishRefresh!: (value: boolean) => void;
    session.updateToken = jest.fn(
      () => new Promise<boolean>((resolve) => (finishRefresh = resolve))
    );
    const base = jest.fn(async () => ({ data: { ok: true } }));
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, jest.fn()),
    });
    const pending = query(
      {
        url: '/projects/project-a/review/complete',
        method: 'POST',
        subject: 'sub-a',
        sessionKey: generation,
        clinicalScope: { ...scope, completionVersion },
      } as SubjectBoundArgs,
      api,
      {}
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    updateProjectClinicalReadiness(scope, false);
    finishRefresh(false);
    expect((await pending).error).toMatchObject({
      data: { code: SUBJECT_CHANGED },
    });
    expect(base).not.toHaveBeenCalled();
    dispose();
  });

  it('removes scope metadata before the network request', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    const generation = scopeOf(session.token);
    const scope = clinicalScope(generation);
    const dispose = registerProjectClinicalWorkspace(scope);
    const base = jest.fn(async (_args: unknown) => ({ data: { ok: true } }));
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, jest.fn()),
    });
    const result = await query(
      {
        url: '/projects',
        subject: 'sub-a',
        sessionKey: generation,
        clinicalScope: scope,
      } as SubjectBoundArgs,
      api,
      {}
    );
    expect(result).toEqual({ data: { ok: true } });
    expect(base.mock.calls[0][0]).toEqual({ url: '/projects' });
    dispose();
  });

  it('refuses a request after roles change without changing the subject', async () => {
    const session = new Session();
    const oldToken = scopedJwt(['doctor']);
    session.token = scopedJwt(['user']);
    const base = jest.fn(async () => ({ data: [] }));
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, jest.fn()),
    });
    const result = await query(
      {
        url: '/projects',
        subject: 'sub-a',
        sessionKey: scopeOf(oldToken),
      } as SubjectBoundArgs,
      api,
      {}
    );
    expect(base).not.toHaveBeenCalled();
    expect(result.error).toMatchObject({ data: { code: SUBJECT_CHANGED } });
  });

  it('discards a late response after a role or subject transition', async () => {
    for (const next of [scopedJwt(['user']), scopedJwt(['doctor'], 'sub-b')]) {
      const session = new Session();
      session.token = scopedJwt(['doctor']);
      let finish!: (value: { data: string[] }) => void;
      const base = jest.fn(
        () =>
          new Promise<{ data: string[] }>((resolve) => {
            finish = resolve;
          })
      );
      const query = createReauthBaseQuery(base, {
        getAuth: () => session,
        refresher: createTokenRefresher(() => session, jest.fn()),
      });
      const pending = query(
        {
          url: '/projects',
          subject: 'sub-a',
          sessionKey: scopeOf(session.token),
        } as SubjectBoundArgs,
        api,
        {}
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      session.token = next;
      finish({ data: ['synthetic-private-project'] });
      const result = await pending;
      expect(result.data).toBeUndefined();
      expect(result.error).toMatchObject({ data: { code: SUBJECT_CHANGED } });
    }
  });

  it('rejects a deferred GET after same-account session replacement', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    const first = scopeOf(session.token);
    let finish!: (value: { data: string[] }) => void;
    const base = jest.fn(
      () =>
        new Promise<{ data: string[] }>((resolve) => {
          finish = resolve;
        })
    );
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, jest.fn()),
    });
    const pending = query(
      {
        url: '/projects',
        subject: 'sub-a',
        sessionKey: first,
      } as SubjectBoundArgs,
      api,
      {}
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    endProjectSession();
    const second = scopeOf(session.token);
    expect(second).not.toBe(first);
    finish({ data: ['private project from prior session'] });
    expect((await pending).error).toMatchObject({
      data: { code: SUBJECT_CHANGED },
    });
  });

  it('does not refresh a token for a request from an obsolete generation', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    const oldGeneration = scopeOf(session.token);
    endProjectSession();
    scopeOf(session.token);
    session.expiresIn = 1;
    const base = jest.fn(async () => ({ data: [] }));
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, jest.fn()),
    });
    const result = await query(
      {
        url: '/projects',
        subject: 'sub-a',
        sessionKey: oldGeneration,
      } as SubjectBoundArgs,
      api,
      {}
    );
    expect(result.error).toMatchObject({ data: { code: SUBJECT_CHANGED } });
    expect(session.refreshCalls).toBe(0);
    expect(base).not.toHaveBeenCalled();
  });

  it('does not replay a stale mutation waiting for authentication recovery or expire its successor', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    const first = scopeOf(session.token);
    let rejectRefresh!: (reason: Error) => void;
    session.updateToken = jest.fn((validity: number) =>
      validity === -1
        ? new Promise<boolean>((_resolve, reject) => {
            rejectRefresh = reject;
          })
        : Promise.resolve(false)
    );
    const base = jest.fn(async () => ({ error: { status: 401, data: {} } }));
    const expired = jest.fn();
    const query = createReauthBaseQuery(base, {
      getAuth: () => session,
      refresher: createTokenRefresher(() => session, expired),
    });
    const pending = query(
      {
        url: '/projects',
        method: 'POST',
        subject: 'sub-a',
        sessionKey: first,
      } as SubjectBoundArgs,
      api,
      {}
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rejectRefresh).toBeDefined();
    endProjectSession();
    scopeOf(session.token);
    rejectRefresh(new Error('old refresh failed'));
    expect((await pending).error).toMatchObject({
      data: { code: SUBJECT_CHANGED },
    });
    expect(base).toHaveBeenCalledTimes(1);
    expect(expired).not.toHaveBeenCalled();
  });

  it('does not join an obsolete forced refresh from a newer authorization generation', async () => {
    const session = new Session();
    session.token = scopedJwt(['doctor']);
    let rejectOld!: (error: Error) => void;
    session.updateToken = jest.fn(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          rejectOld = reject;
        })
    );
    const expired = jest.fn();
    const refresher = createTokenRefresher(() => session, expired);
    const oldGeneration = scopeOf(session.token);
    const oldPending = refresher.recover(session.token, oldGeneration);
    endProjectSession();
    const newGeneration = scopeOf(session.token);
    await expect(refresher.recover(session.token, newGeneration)).resolves.toBe(
      false
    );
    expect(session.updateToken).toHaveBeenCalledTimes(1);
    rejectOld(new Error('obsolete refresh failed'));
    await expect(oldPending).resolves.toBe(false);
    expect(expired).not.toHaveBeenCalled();
  });
});
