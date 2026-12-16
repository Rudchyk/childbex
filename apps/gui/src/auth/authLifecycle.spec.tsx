/** Issue #114: logout, a failed start, an ended session and its recovery. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from './AuthProvider';
import { HeaderAuth } from '../components/lib/Header/HeaderAuth';
import { ProtectedRoute } from './ProtectedRoute';
import { currentProjectSession, endProjectSession, trackProjectRefresh } from './projectSession';
import { registerUnsavedWork } from './unsavedWork';
import { announceSignIn } from './signInWindow';

const jwt = (sub: string) =>
  `h.${Buffer.from(
    JSON.stringify({ sub, name: `Synthetic ${sub}`, realm_access: { roles: ['doctor'] } })
  ).toString('base64url')}.s`;

const makeAdapter = (sub?: string) => {
  const adapter = {
    token: sub && jwt(sub),
    authenticated: !!sub,
    clientId: 'dashboard',
    onAuthLogout: undefined as undefined | (() => void),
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
const setGlobal = (adapter?: Adapter) => {
  (window as unknown as { keycloak?: Adapter }).keycloak = adapter;
};

const mockInit = jest.fn<Promise<unknown>, []>();
const mockRenew = jest.fn<Promise<unknown>, []>();
const mockDispatch = jest.fn();
jest.mock('./keycloak', () => ({
  initKeycloak: () => mockInit(),
  renewKeycloak: () => mockRenew(),
}));
jest.mock('../store/apis', () => ({
  apiStore: { util: { resetApiState: () => ({ type: 'reset-api' }) } },
}));
jest.mock('../store/useAppStore', () => ({ useAppDispatch: () => mockDispatch }));

/** jsdom has no BroadcastChannel: every channel of one name in one process. */
class Channel {
  static all = new Set<Channel>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    Channel.all.add(this);
  }
  postMessage(data: unknown) {
    for (const other of Channel.all) if (other !== this && other.name === this.name) other.onmessage?.({ data });
  }
  close() {
    Channel.all.delete(this);
  }
}

const open = jest.fn();
const assign = jest.fn();
let drafts: { subject: string }[];
let unregister: () => void;
beforeEach(() => {
  jest.resetAllMocks();
  endProjectSession();
  Object.assign(window, { BroadcastChannel: Channel, open });
  open.mockReturnValue({});
  drafts = [];
  unregister = registerUnsavedWork({
    subjects: () => drafts.map((d) => d.subject),
    discard: () => {
      drafts = [];
    },
  });
});
afterEach(() => {
  unregister();
  setGlobal(undefined);
  jest.useRealTimers();
});

/** The answers of the adapter arrive in microtasks. */
const settled = () => act(async () => undefined);
const show = async (adapter: Adapter) => {
  setGlobal(adapter);
  mockInit.mockResolvedValue(adapter);
  render(
    <AuthProvider leave={assign}>
      <MemoryRouter initialEntries={['/private?x=1']}>
        <HeaderAuth />
        <ProtectedRoute>
          <p>protected content</p>
        </ProtectedRoute>
      </MemoryRouter>
    </AuthProvider>
  );
  await settled();
};
const signedIn = async (sub = 'a') => {
  const adapter = makeAdapter(sub);
  await show(adapter);
  await screen.findByText('protected content');
  return adapter;
};
const content = () => screen.queryByText('protected content');
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const announce = () =>
  act(async () => {
    announceSignIn();
  });

describe('logout', () => {
  it('starts no sign-in, hides protected content and ends the authorization at once', async () => {
    const adapter = await signedIn();
    click('logout');
    expect(adapter.logout).toHaveBeenCalledWith({ redirectUri: window.location.origin });
    expect(content()).toBeNull();
    expect(currentProjectSession()).toBeUndefined();
    expect(screen.getByText(/Signing out/)).toBeTruthy();
    expect(adapter.login).not.toHaveBeenCalled();
  });

  it('stays a logout when the token disappears meanwhile, also with unsaved work', async () => {
    const adapter = await signedIn();
    drafts = [{ subject: 'a' }];
    click('logout');
    act(() => adapter.clearToken());
    expect(screen.getByText(/Signing out/)).toBeTruthy();
    expect(adapter.login).not.toHaveBeenCalled();
  });

  it('can be repeated when the browser stayed on the page', async () => {
    jest.useFakeTimers();
    const adapter = makeAdapter('a');
    await show(adapter);
    click('logout');
    act(() => {
      jest.advanceTimersByTime(5000);
    });
    click('Sign out again');
    expect(adapter.logout).toHaveBeenCalledTimes(2);
  });
});

describe('a start without Keycloak', () => {
  it('says so and recovers with "Try again"', async () => {
    const adapter = makeAdapter('a');
    mockInit.mockRejectedValueOnce(new Error('timeout'));
    render(
      <AuthProvider>
        <MemoryRouter>
          <ProtectedRoute>
            <p>protected content</p>
          </ProtectedRoute>
        </MemoryRouter>
      </AuthProvider>
    );
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toMatch(/sign-in server did not answer/i);
    setGlobal(adapter);
    mockInit.mockResolvedValue(adapter);
    click('Try again');
    await screen.findByText('protected content');
  });

  it('never waits on a refresh that was still running when the page connected', async () => {
    const adapter = makeAdapter('a');
    void trackProjectRefresh(adapter, () => new Promise(() => undefined));
    await show(adapter);
    expect(adapter.token).toBeUndefined();
    expect(adapter.login).toHaveBeenCalledTimes(1);
  });

  it('offers the same in the header of a public page', async () => {
    mockInit.mockRejectedValueOnce(new Error('timeout'));
    render(
      <AuthProvider>
        <HeaderAuth />
      </AuthProvider>
    );
    const again = await screen.findByRole('button', { name: /Sign-in is unavailable/ });
    setGlobal(makeAdapter());
    mockInit.mockResolvedValue(window.keycloak);
    fireEvent.click(again);
    await screen.findByRole('button', { name: 'login' });
  });
});

describe('a session that ends', () => {
  it('without unsaved work goes to the sign-in, and offers a button if the browser stays', async () => {
    const adapter = await signedIn();
    act(() => adapter.clearToken());
    expect(content()).toBeNull();
    const target = { redirectUri: `${window.location.origin}/private?x=1` };
    expect(adapter.login).toHaveBeenCalledTimes(1);
    expect(adapter.login).toHaveBeenCalledWith(target);
    click('Sign in');
    expect(adapter.login).toHaveBeenCalledTimes(2);
    expect(adapter.login).toHaveBeenLastCalledWith(target);
  });

  it('with unsaved work hides the content but never leaves the page by itself', async () => {
    const adapter = await signedIn();
    drafts = [{ subject: 'a' }];
    act(() => adapter.clearToken());
    expect(content()).toBeNull();
    expect(screen.getByText('Your session has ended')).toBeTruthy();
    expect(screen.queryByText(/Synthetic a/)).toBeNull();
    expect(adapter.login).not.toHaveBeenCalled();
    click('Sign in again');
    expect(open).toHaveBeenCalledWith('/sign-in', expect.any(String), expect.any(String));
    expect(adapter.login).not.toHaveBeenCalled();
    expect(drafts).toHaveLength(1);
  });

  it('the same user continues in the same page under a new authorization', async () => {
    const old = await signedIn();
    const before = currentProjectSession()?.generation;
    drafts = [{ subject: 'a' }];
    act(() => old.clearToken());
    const next = makeAdapter('a');
    mockRenew.mockResolvedValue(next);
    await announce();
    await screen.findByText('protected content');
    expect(window.keycloak).toBe(next);
    expect(drafts).toEqual([{ subject: 'a' }]);
    expect(currentProjectSession()?.generation).not.toBe(before);
    // The old adapter has no say any more.
    act(() => old.onAuthLogout?.());
    expect(content()).toBeTruthy();
  });

  it('another user sees nothing, keeps no token here and discards nothing', async () => {
    const old = await signedIn();
    drafts = [{ subject: 'a' }];
    act(() => old.clearToken());
    const other = makeAdapter('b');
    mockRenew.mockResolvedValue(other);
    await announce();
    await screen.findByText(/belongs to another account/);
    expect(content()).toBeNull();
    expect(other.token).toBeUndefined();
    expect(window.keycloak?.token).toBeUndefined();
    expect(currentProjectSession()).toBeUndefined();
    expect(drafts).toEqual([{ subject: 'a' }]);
    expect(document.body.textContent).not.toMatch(/Synthetic/);
    click('Sign in with that account');
    expect(open).toHaveBeenLastCalledWith('/sign-in?switch=1', expect.any(String), expect.any(String));
    // Then the owner comes back.
    mockRenew.mockResolvedValue(makeAdapter('a'));
    await announce();
    await screen.findByText('protected content');
    expect(drafts).toHaveLength(1);
  });

  it('a different account is also stopped when the token of a running session changes', async () => {
    const adapter = (await signedIn()) as Adapter & { onAuthSuccess?: () => void };
    drafts = [{ subject: 'a' }];
    act(() => {
      adapter.token = jwt('b');
      adapter.onAuthSuccess?.();
    });
    expect(content()).toBeNull();
    expect(adapter.token).toBeUndefined();
    expect(screen.getByText(/belongs to another account/)).toBeTruthy();
  });

  it.each([
    ['nobody signed in', () => Promise.resolve(makeAdapter()), /not signed in yet/i],
    ['Keycloak did not answer', () => Promise.reject(new Error('timeout')), /did not answer/i],
  ])('a check that fails (%s) keeps the work and can be repeated', async (_name, renew, message) => {
    const old = await signedIn();
    drafts = [{ subject: 'a' }];
    act(() => old.clearToken());
    mockRenew.mockImplementationOnce(renew);
    click('I have signed in');
    await screen.findByText(message);
    expect(drafts).toHaveLength(1);
    mockRenew.mockResolvedValue(makeAdapter('a'));
    click('I have signed in');
    await screen.findByText('protected content');
  });

  it('says so when the browser blocks the window', async () => {
    const old = await signedIn();
    drafts = [{ subject: 'a' }];
    act(() => old.clearToken());
    open.mockReturnValue(null);
    click('Sign in again');
    expect(screen.getByRole('link', { name: /sign-in page/ }).getAttribute('href')).toBe('/sign-in');
  });

  it('discards only after an explicit confirmation, then leaves with an empty memory', async () => {
    const old = await signedIn();
    drafts = [{ subject: 'a' }];
    act(() => old.clearToken());
    click('Discard unsaved work');
    expect(drafts).toHaveLength(1);
    click('Keep it');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(drafts).toHaveLength(1);
    click('Discard unsaved work');
    click('Discard and leave');
    expect(drafts).toHaveLength(0);
    expect(assign).toHaveBeenCalledWith('/');
  });

  it('a sign-in elsewhere does not disturb a page that needs none', async () => {
    await signedIn();
    await announce();
    expect(mockRenew).not.toHaveBeenCalled();
    expect(content()).toBeTruthy();
  });
});
