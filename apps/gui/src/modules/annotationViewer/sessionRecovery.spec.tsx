/**
 * Issue #81 Phase 81.4b: unsaved annotations when the session ends. The real
 * sign-in code of #114 (provider, protected route, header) around the real
 * annotation runtime; Keycloak's adapter and the annotation API are fakes.
 */
import './testing/browserParts';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../../auth/AuthProvider';
import { ProtectedRoute } from '../../auth/ProtectedRoute';
import { endProjectSession } from '../../auth/projectSession';
import { announceSignIn } from '../../auth/signInWindow';
import { unsavedWorkSubjects } from '../../auth/unsavedWork';
import { HeaderAuth } from '../../components/lib/Header/HeaderAuth';
import type { AnnotationPayload } from '../annotationPersistence';
import {
  FP,
  createFakeAnnotationServer,
  ruler,
} from '../annotationPersistence/testing/fakeAnnotationServer';
import { deferred } from '../annotationPersistence/testing/rig';
import { annotationRuntime, createAnnotationRuntime, setAnnotationRuntimeForTests } from './runtime';

const OWNER = 'synthetic-doctor-a';
const OTHER = 'synthetic-doctor-b';
const NOTE = 'synthetic note';

let variant = 0;
const tokenOf = (sub: string) =>
  `h.${Buffer.from(
    JSON.stringify({ sub, v: ++variant, name: `Name of ${sub}`, realm_access: { roles: ['doctor'] } })
  ).toString('base64url')}.s`;

const makeAdapter = (sub?: string) => {
  const adapter = {
    token: sub && tokenOf(sub),
    authenticated: !!sub,
    clientId: 'dashboard',
    onAuthLogout: undefined as undefined | (() => void),
    onAuthRefreshSuccess: undefined as undefined | (() => void),
    onTokenExpired: undefined as undefined | (() => void),
    updateToken: jest.fn(async () => false),
    clearToken: jest.fn(() => {
      if (!adapter.token) return;
      adapter.token = undefined;
      adapter.authenticated = false;
      adapter.onAuthLogout?.();
    }),
    login: jest.fn(),
    logout: jest.fn(),
  };
  return adapter;
};
type Adapter = ReturnType<typeof makeAdapter>;

const mockInit = jest.fn<Promise<unknown>, []>();
const mockRenew = jest.fn<Promise<unknown>, []>();
jest.mock('../../auth/keycloak', () => ({
  initKeycloak: () => mockInit(),
  renewKeycloak: () => mockRenew(),
}));
jest.mock('../../store/apis', () => ({
  apiStore: { util: { resetApiState: () => ({ type: 'reset-api' }) } },
}));
const mockDispatch = jest.fn();
jest.mock('../../store/useAppStore', () => ({ useAppDispatch: () => mockDispatch }));

/** jsdom has no BroadcastChannel. */
class Channel {
  static all = new Set<Channel>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor() {
    Channel.all.add(this);
  }
  postMessage(data: unknown) {
    for (const other of Channel.all) if (other !== this) other.onmessage?.({ data });
  }
  close() {
    Channel.all.delete(this);
  }
}

const open = jest.fn();
const leave = jest.fn();
let server: ReturnType<typeof createFakeAnnotationServer>;
let id: string;
beforeEach(() => {
  jest.resetAllMocks();
  endProjectSession();
  Object.assign(window, { BroadcastChannel: Channel, open });
  open.mockReturnValue({});
  server = createFakeAnnotationServer();
  id = crypto.randomUUID();
  setAnnotationRuntimeForTests(createAnnotationRuntime({ fetch: server.fetch }));
});
afterEach(() => {
  cleanup();
  annotationRuntime().discardAll();
  setAnnotationRuntimeForTests(undefined);
  window.keycloak = undefined as never;
  jest.useRealTimers();
});

const settled = () =>
  act(async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  });
const start = async (sub = OWNER) => {
  const adapter = makeAdapter(sub);
  window.keycloak = adapter as never;
  mockInit.mockResolvedValue(adapter);
  render(
    <AuthProvider leave={leave}>
      <MemoryRouter>
        <HeaderAuth />
        <ProtectedRoute>
          <p>protected content</p>
        </ProtectedRoute>
      </MemoryRouter>
    </AuthProvider>
  );
  await settled();
  expect(content()).toBeTruthy();
  return adapter;
};
const content = () => screen.queryByText('protected content');
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const endSession = async (adapter: Adapter) => {
  act(() => adapter.clearToken());
  await settled();
};
/** Somebody signs in in the separate window. */
const signIn = async (sub: string) => {
  const adapter = makeAdapter(sub);
  mockRenew.mockResolvedValue(adapter);
  act(() => announceSignIn());
  await settled();
  return adapter;
};

const queue = () => annotationRuntime().registry.queueFor(OWNER, server.scope);
const entry = () => queue().snapshot().find((e) => e.id === id);
const payload = (note = NOTE): AnnotationPayload => ({
  patientImageId: server.images[0].id,
  imageSha256: server.images[0].fileSha256 as string,
  imageFingerprint: FP,
  representation: ruler(server.images[0].sopInstanceUid, `{length} ${note}`),
});
const draw = async (note?: string) => {
  void queue().submit(id, { deleted: false, payload: payload(note) });
  await settled();
};
const retry = async () => {
  void queue().retry(id);
  await settled();
};
const expectNothingShown = () => {
  const page = document.body.textContent ?? '';
  for (const secret of [
    NOTE, id, OWNER, `Name of ${OWNER}`,
    ...Object.values(server.scope), server.images[0].sopInstanceUid,
  ])
    expect(page).not.toContain(secret);
  expect(document.body.innerHTML).not.toContain(server.scope.seriesId);
};

/** The three kinds of unsaved work; `release` lets a held request be answered. */
const KINDS = {
  'an ordinary unsaved change (saving was paused)': async () => {
    server.db.frozen = true;
    await draw();
    server.db.frozen = false;
    expect(entry()).toMatchObject({ status: 'error', code: 'REVIEW_FROZEN' });
    return async () => undefined;
  },
  'a save whose outcome is unknown': async () => {
    server.faults.push('dropResponse');
    await draw();
    expect(entry()).toMatchObject({ status: 'error', unknown: true });
    return async () => undefined;
  },
  'a save in flight': async () => {
    const answer = deferred();
    server.beforeRespond = (r) => (r.method === 'PUT' ? answer.promise : undefined);
    await draw();
    expect(entry()).toMatchObject({ status: 'saving' });
    return async () => {
      server.beforeRespond = null;
      answer.resolve();
      await settled();
    };
  },
};

describe.each(Object.entries(KINDS))('the session ends with %s', (_kind, make) => {
  it('81.4a finding 2: the content is hidden, the page does not leave, the work stays in memory', async () => {
    const adapter = await start();
    await make();
    await endSession(adapter);
    expect(content()).toBeNull();
    expect(adapter.login).not.toHaveBeenCalled();
    expect(screen.getByText('Your session has ended')).toBeTruthy();
    expect(entry()?.status).not.toBe('saved');
    expectNothingShown();
  });

  it('the same user signs in again: nothing is sent by itself; Retry sends the same key and bytes', async () => {
    const adapter = await start();
    const release = await make();
    await endSession(adapter);
    await release();
    expect(entry()).toMatchObject({ status: expect.stringMatching(/error|blocked/) });
    const sent = server.writes().length;
    await signIn(OWNER);
    expect(content()).toBeTruthy();
    expect(server.writes()).toHaveLength(sent);
    expect(entry()?.status).not.toBe('saved');
    await retry();
    expect(entry()).toMatchObject({ status: 'saved', unknown: false, revision: 1 });
    const [first, again, ...more] = server.writes();
    expect(more).toHaveLength(0);
    expect(again).toMatchObject({
      subject: OWNER,
      idempotencyKey: first.idempotencyKey,
      body: first.body,
    });
    expect(server.db.rows.size).toBe(1);
  });

  it('another account sees neither the work nor its owner and sends nothing; then the owner continues', async () => {
    const adapter = await start();
    const release = await make();
    await endSession(adapter);
    const other = await signIn(OTHER);
    expect(screen.getByText('Signed in with a different account')).toBeTruthy();
    expectNothingShown();
    expect(content()).toBeNull();
    expect(other.token).toBeUndefined();
    await release();
    await retry();
    expect(server.log.every((r) => r.subject === OWNER)).toBe(true);
    expect(server.writes()).toHaveLength(1);
    await signIn(OWNER);
    expect(content()).toBeTruthy();
    await retry();
    expect(entry()?.status).toBe('saved');
    expect(server.writes()[1].idempotencyKey).toBe(server.writes()[0].idempotencyKey);
    expect([...server.db.rows.values()].map((r) => r.ownerId)).toEqual([OWNER]);
  });

  it('another account discards it after a confirmation: nothing is sent, also when an answer comes later', async () => {
    const adapter = await start();
    const release = await make();
    await endSession(adapter);
    await signIn(OTHER);
    const old = queue();
    click('Discard unsaved work');
    expect(old.isDisposed()).toBe(false);
    click('Discard and leave');
    expect(old.isDisposed()).toBe(true);
    expect(leave).toHaveBeenCalledWith('/');
    expect(unsavedWorkSubjects().size).toBe(0);
    const sent = server.log.length;
    await release();
    void old.retry(id);
    void old.submit(id, { deleted: false, payload: payload('later') });
    await settled();
    expect(server.log).toHaveLength(sent);
    // The browser does not ask any more: there is nothing left to lose.
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('late answers of an ended session', () => {
  const held = async () => {
    const adapter = await start();
    const release = await KINDS['a save in flight']();
    await endSession(adapter);
    return release;
  };

  it('a commit confirmed while nobody is signed in is not "saved" and starts nothing', async () => {
    const release = await held();
    await release();
    expect(entry()).toMatchObject({ status: 'blocked', code: 'SESSION_CHANGED', unknown: true });
    expect(screen.getByText('Your session has ended')).toBeTruthy();
    expect(server.writes()).toHaveLength(1);
  });

  it('nor after the same user signed in again, also with a newer change waiting', async () => {
    const release = await held();
    await signIn(OWNER);
    await draw('newer');
    await release();
    expect(entry()).toMatchObject({ status: 'blocked', unknown: true });
    expect(server.writes()).toHaveLength(1);
    await retry();
    expect(entry()).toMatchObject({ status: 'saved', revision: 2 });
    const [first, again, newer] = server.writes();
    expect(again).toMatchObject({ idempotencyKey: first.idempotencyKey, body: first.body });
    expect(newer.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(JSON.stringify([...server.db.rows.values()][0].representation)).toContain('newer');
  });
});

it('a stalled token refresh closes the session and keeps the work; its late answer changes nothing', async () => {
  const adapter = await start();
  await KINDS['a save whose outcome is unknown']();
  jest.useFakeTimers();
  const refreshed = deferred();
  adapter.updateToken.mockImplementation(async () => {
    await refreshed.promise;
    adapter.token = tokenOf(OWNER);
    adapter.authenticated = true;
    adapter.onAuthRefreshSuccess?.();
    return true;
  });
  act(() => void adapter.onTokenExpired?.());
  void queue().retry(id);
  await settled();
  act(() => {
    jest.advanceTimersByTime(10_000);
  });
  await settled();
  expect(content()).toBeNull();
  expect(screen.getByText('Your session has ended')).toBeTruthy();
  expect(entry()).toMatchObject({ status: 'blocked', unknown: true });
  refreshed.resolve();
  await settled();
  expect(screen.getByText('Your session has ended')).toBeTruthy();
  expect(adapter.token).toBeUndefined();
  expect(server.writes()).toHaveLength(1);
});

it('without unsaved annotations the page goes to the sign-in, as before', async () => {
  const adapter = await start();
  await draw();
  expect(entry()?.status).toBe('saved');
  await endSession(adapter);
  expect(adapter.login).toHaveBeenCalledTimes(1);
});

describe('logout', () => {
  const ask = async () => {
    server.faults.push('dropResponse', 'outcomeUnknown', 'outcomeUnknown');
    await draw();
    click('logout');
    await settled();
    expect(screen.getByText('Log out with unsaved annotations?')).toBeTruthy();
  };

  it('asks; "Stay signed in" keeps the session and the work', async () => {
    const adapter = await start();
    await ask();
    click('Stay signed in');
    expect(adapter.logout).not.toHaveBeenCalled();
    expect(content()).toBeTruthy();
    expect([...unsavedWorkSubjects()]).toEqual([OWNER]);
  });

  it('"Log out and discard" gives it up before the logout, without a new sign-in', async () => {
    const adapter = await start();
    await ask();
    click('Log out and discard');
    expect(unsavedWorkSubjects().size).toBe(0);
    expect(adapter.logout).toHaveBeenCalledTimes(1);
    expect(adapter.login).not.toHaveBeenCalled();
    expect(screen.getByText(/Signing out/)).toBeTruthy();
  });

  it('a session that ends during the question withdraws it: the owner is not asked again later', async () => {
    const adapter = await start();
    await ask();
    await endSession(adapter);
    await signIn(OWNER);
    expect(content()).toBeTruthy();
    expect(screen.queryByText('Log out with unsaved annotations?')).toBeNull();
    expect([...unsavedWorkSubjects()]).toEqual([OWNER]);
  });

  it('a session that ends while a save is awaited logs nobody out later', async () => {
    const adapter = await start();
    const release = await KINDS['a save in flight']();
    click('logout');
    await endSession(adapter);
    const next = await signIn(OWNER);
    await release();
    expect(adapter.logout).not.toHaveBeenCalled();
    expect(next.logout).not.toHaveBeenCalled();
    expect([...unsavedWorkSubjects()]).toEqual([OWNER]);
  });
});

describe('the registration', () => {
  it('names each owner once, and only of work that is not saved', async () => {
    await start();
    expect(unsavedWorkSubjects().size).toBe(0);
    await KINDS['a save whose outcome is unknown']();
    expect([...unsavedWorkSubjects()]).toEqual([OWNER]);
    await retry();
    expect(unsavedWorkSubjects().size).toBe(0);
  });

  it('belongs to the current runtime only: a replaced one is not asked any more', async () => {
    await start();
    await KINDS['a save whose outcome is unknown']();
    const replaced = annotationRuntime();
    setAnnotationRuntimeForTests(createAnnotationRuntime({ fetch: server.fetch }));
    expect(unsavedWorkSubjects().size).toBe(0);
    setAnnotationRuntimeForTests(replaced);
    expect([...unsavedWorkSubjects()]).toEqual([OWNER]);
    setAnnotationRuntimeForTests(undefined);
    expect(unsavedWorkSubjects().size).toBe(0);
    setAnnotationRuntimeForTests(replaced);
  });
});
