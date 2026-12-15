import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { AuthProvider } from './AuthProvider';
import { useAuth } from './useAuth';
import {
  createReauthBaseQuery,
  createTokenRefresher,
  SUBJECT_CHANGED,
  type SubjectBoundArgs,
} from './reauth';
import type { BaseQueryApi } from '@reduxjs/toolkit/query/react';
import {
  currentProjectSession,
  endProjectSession,
  trackProjectRefresh,
} from './projectSession';

const mockDispatch = jest.fn();
const mockClearToken = jest.fn();
let mockKeycloak: {
  token?: string;
  refreshToken?: string;
  idToken?: string;
  authenticated: boolean;
  clientId: string;
  onAuthSuccess?: () => void;
  onAuthRefreshSuccess?: () => void;
  onAuthLogout?: () => void;
  onAuthError?: () => void;
  onAuthRefreshError?: () => void;
  onTokenExpired?: () => Promise<void>;
  updateToken: jest.Mock;
  clearToken: () => void;
  logout: jest.Mock;
};

jest.mock('./keycloak', () => ({
  initKeycloak: () => Promise.resolve(mockKeycloak),
}));
jest.mock('../store/apis', () => ({
  apiStore: { util: { resetApiState: () => ({ type: 'reset-api' }) } },
}));
jest.mock('../store/useAppStore', () => ({
  useAppDispatch: () => mockDispatch,
}));

const jwt = (sub: string, roles: string[], admin = false) =>
  `h.${Buffer.from(
    JSON.stringify({
      sub,
      name: `Synthetic ${sub}`,
      realm_access: { roles },
      resource_access: { dashboard: { roles: admin ? ['admin'] : [] } },
    })
  ).toString('base64url')}.s`;
const View = () => {
  const auth = useAuth();
  return (
    <>
      <div data-testid="session">
        {JSON.stringify({
          ready: auth.ready,
          subject: auth.userId,
          admin: auth.canManageProjects,
          clinical: auth.canReviewProjects,
          readable: auth.canReadProjects,
          key: auth.sessionKey,
        })}
      </div>
      <button onClick={() => auth.logout()}>Sign out</button>
    </>
  );
};

beforeEach(() => {
  endProjectSession();
  mockDispatch.mockReset();
  mockClearToken.mockReset();
  mockKeycloak = {
    token: jwt('a', ['doctor']),
    refreshToken: 'synthetic-refresh-a',
    idToken: 'synthetic-id-a',
    authenticated: true,
    clientId: 'dashboard',
    updateToken: jest.fn(async () => false),
    clearToken: mockClearToken,
    logout: jest.fn(),
  };
  mockClearToken.mockImplementation(() => {
    if (!mockKeycloak.token) return;
    mockKeycloak.token = undefined;
    mockKeycloak.refreshToken = undefined;
    mockKeycloak.idToken = undefined;
    mockKeycloak.authenticated = false;
    mockKeycloak.onAuthLogout?.();
  });
});

afterEach(() => {
  (window as unknown as { keycloak?: typeof mockKeycloak }).keycloak =
    undefined;
});

const shown = () =>
  JSON.parse(screen.getByTestId('session').textContent ?? '{}') as {
    key?: string;
    subject?: string;
  };

/** Matches keycloak-js: replace the whole token bundle before the callback. */
const refreshAs = async (token: string) => {
  await act(async () => {
    await trackProjectRefresh(mockKeycloak, async () => {
      mockKeycloak.token = token;
      mockKeycloak.refreshToken = `refresh-${token}`;
      mockKeycloak.idToken = `id-${token}`;
      mockKeycloak.onAuthRefreshSuccess?.();
      return true;
    });
  });
};

describe('project session lifecycle', () => {
  it('updates trusted roles on refresh and clears private cache on scope changes', async () => {
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByText(/"subject":"a"/)).toBeTruthy());
    expect(screen.getByText(/"clinical":true/)).toBeTruthy();
    expect(mockDispatch).toHaveBeenCalledWith({ type: 'reset-api' });
    mockDispatch.mockClear();
    await refreshAs(jwt('a', ['doctor']));
    expect(mockDispatch).not.toHaveBeenCalled();
    await refreshAs(jwt('a', ['user']));
    expect(screen.getByText(/"clinical":false/)).toBeTruthy();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    await refreshAs(jwt('b', ['doctor']));
    expect(screen.getByText(/"subject":"b"/)).toBeTruthy();
    expect(mockDispatch).toHaveBeenCalledTimes(2);
  });

  it('removes subject and capabilities on logout', async () => {
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByText(/"subject":"a"/)).toBeTruthy());
    mockDispatch.mockClear();
    act(() => {
      mockKeycloak.token = undefined;
      mockKeycloak.authenticated = false;
      mockKeycloak.onAuthLogout?.();
    });
    expect(screen.getByText(/"ready":true/)).toBeTruthy();
    expect(screen.getByText(/"admin":false/)).toBeTruthy();
    expect(screen.getByText(/"readable":false/)).toBeTruthy();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });

  it('invalidates the generation before the logout promise settles', async () => {
    let finishLogout!: () => void;
    mockKeycloak.logout.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishLogout = resolve;
        })
    );
    (window as unknown as { keycloak: typeof mockKeycloak }).keycloak =
      mockKeycloak;
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(currentProjectSession()).toBeUndefined();
    expect(shown().key).toBeUndefined();
    expect(mockKeycloak.logout).toHaveBeenCalledTimes(1);
    finishLogout();
  });

  it('withholds clinical rights from a mixed admin and doctor token', async () => {
    mockKeycloak.token = jwt('a', ['doctor'], true);
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByText(/"admin":true/)).toBeTruthy());
    expect(screen.getByText(/"clinical":false/)).toBeTruthy();
  });

  it('rotates on same-account logout/login and A to B to A, but preserves a normal refresh', async () => {
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    const first = shown().key;
    await refreshAs(jwt('a', ['doctor']).replace(/^h\./, 'refreshed.'));
    expect(shown().key).toBe(first);
    expect(currentProjectSession()?.token).toBe(mockKeycloak.token);
    act(() => {
      mockKeycloak.token = undefined;
      mockKeycloak.authenticated = false;
      mockKeycloak.onAuthLogout?.();
    });
    expect(currentProjectSession()).toBeUndefined();
    act(() => {
      mockKeycloak.token = jwt('a', ['doctor']);
      mockKeycloak.authenticated = true;
      mockKeycloak.onAuthSuccess?.();
    });
    const second = shown().key;
    expect(second).not.toBe(first);
    act(() => {
      mockKeycloak.token = jwt('b', ['doctor']);
      mockKeycloak.onAuthSuccess?.();
    });
    const third = shown().key;
    act(() => {
      mockKeycloak.token = jwt('a', ['doctor']);
      mockKeycloak.onAuthSuccess?.();
    });
    expect(shown().key).not.toBe(first);
    expect(shown().key).not.toBe(second);
    expect(shown().key).not.toBe(third);
  });

  it('rotates for role removal and restoration, even when the final signature matches', async () => {
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    const first = shown().key;
    await refreshAs(jwt('a', ['user']));
    const second = shown().key;
    await refreshAs(jwt('a', ['doctor']));
    expect(new Set([first, second, shown().key]).size).toBe(3);
  });

  it('fails closed when an obsolete success overwrites all adapter tokens', async () => {
    let finishRefresh!: () => void;
    mockKeycloak.updateToken.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishRefresh = () => {
            mockKeycloak.token = jwt('a', ['doctor']).replace(
              /^h\./,
              'obsolete.'
            );
            mockKeycloak.refreshToken = 'obsolete-refresh';
            mockKeycloak.idToken = 'obsolete-id';
            mockKeycloak.authenticated = true;
            mockKeycloak.onAuthRefreshSuccess?.();
            resolve(true);
          };
        })
    );
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    const oldGeneration = shown().key;
    let pending!: Promise<void>;
    act(() => {
      pending = mockKeycloak.onTokenExpired?.() as Promise<void>;
    });
    act(() => {
      mockKeycloak.token = jwt('b', ['doctor']);
      mockKeycloak.refreshToken = 'new-refresh';
      mockKeycloak.idToken = 'new-id';
      mockKeycloak.onAuthSuccess?.();
    });
    expect(currentProjectSession()).toBeUndefined();
    expect(mockKeycloak.token).toBeUndefined();
    await act(async () => {
      finishRefresh();
      await pending;
    });
    expect(shown().key).toBeUndefined();
    expect(mockKeycloak.token).toBeUndefined();
    expect(mockKeycloak.refreshToken).toBeUndefined();
    expect(mockKeycloak.idToken).toBeUndefined();
    expect(mockClearToken).toHaveBeenCalledTimes(2);
    const sent = jest.fn(async () => ({ data: [] }));
    const request = createReauthBaseQuery(sent, {
      getAuth: () => mockKeycloak,
      refresher: { recover: async () => false },
    });
    const result = await request(
      {
        url: '/projects',
        subject: 'a',
        sessionKey: oldGeneration,
      } as SubjectBoundArgs,
      {} as BaseQueryApi,
      {}
    );
    expect(result.error).toMatchObject({ data: { code: SUBJECT_CHANGED } });
    expect(sent).not.toHaveBeenCalled();
  });

  it('fails closed on an obsolete refresh failure after session replacement', async () => {
    let rejectRefresh!: (error: Error) => void;
    mockKeycloak.updateToken.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectRefresh = reject;
        })
    );
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    let pending!: Promise<void>;
    act(() => {
      pending = mockKeycloak.onTokenExpired?.() as Promise<void>;
    });
    act(() => {
      mockKeycloak.token = jwt('b', ['doctor']);
      mockKeycloak.refreshToken = 'new-refresh';
      mockKeycloak.idToken = 'new-id';
      mockKeycloak.onAuthSuccess?.();
    });
    expect(shown().key).toBeUndefined();
    // This is the callback keycloak-js makes on an HTTP 400 from the old
    // refresh endpoint, before its refresh-error event and promise rejection.
    act(() => mockKeycloak.clearToken());
    act(() => mockKeycloak.onAuthRefreshError?.());
    await act(async () => {
      rejectRefresh(new Error('obsolete refresh failed'));
      await pending;
    });
    expect(shown().key).toBeUndefined();
    expect(mockKeycloak.token).toBeUndefined();
    expect(mockKeycloak.refreshToken).toBeUndefined();
    expect(mockKeycloak.idToken).toBeUndefined();
    expect(mockClearToken).toHaveBeenCalledTimes(3);
  });

  it('fails closed across concurrent proactive and forced refreshes', async () => {
    const resolveUpdates: Array<(value: boolean) => void> = [];
    mockKeycloak.updateToken.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveUpdates.push(resolve);
        })
    );
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    const oldGeneration = shown().key;
    const oldToken = mockKeycloak.token;
    let proactive!: Promise<void>;
    act(() => {
      proactive = mockKeycloak.onTokenExpired?.() as Promise<void>;
    });
    const expired = jest.fn();
    const forced = createTokenRefresher(() => mockKeycloak, expired).recover(
      oldToken,
      oldGeneration
    );
    expect(mockKeycloak.updateToken).toHaveBeenCalledWith(60);
    expect(mockKeycloak.updateToken).toHaveBeenCalledWith(-1);
    act(() => {
      mockKeycloak.token = jwt('b', ['doctor']);
      mockKeycloak.refreshToken = 'new-refresh';
      mockKeycloak.idToken = 'new-id';
      mockKeycloak.onAuthSuccess?.();
    });
    await act(async () => {
      mockKeycloak.token = jwt('a', ['doctor']).replace(/^h\./, 'obsolete.');
      mockKeycloak.refreshToken = 'obsolete-refresh';
      mockKeycloak.idToken = 'obsolete-id';
      mockKeycloak.authenticated = true;
      mockKeycloak.onAuthRefreshSuccess?.();
      resolveUpdates.forEach((resolve) => resolve(true));
      await proactive;
      await expect(forced).resolves.toBe(false);
    });
    expect(expired).not.toHaveBeenCalled();
    expect(currentProjectSession()).toBeUndefined();
    expect(mockKeycloak.token).toBeUndefined();
    expect(mockKeycloak.refreshToken).toBeUndefined();
    expect(mockKeycloak.idToken).toBeUndefined();
  });

  it('does not let an old adapter callback invalidate a newer adapter instance', async () => {
    let finishOld!: () => void;
    const oldAdapter = mockKeycloak;
    oldAdapter.updateToken.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishOld = () => {
            oldAdapter.token = jwt('a', ['doctor']).replace(
              /^h\./,
              'obsolete.'
            );
            oldAdapter.refreshToken = 'obsolete-refresh';
            oldAdapter.idToken = 'obsolete-id';
            oldAdapter.onAuthRefreshSuccess?.();
            resolve(true);
          };
        })
    );
    oldAdapter.clearToken = jest.fn(() => {
      oldAdapter.token = undefined;
      oldAdapter.refreshToken = undefined;
      oldAdapter.idToken = undefined;
      oldAdapter.onAuthLogout?.();
    });
    const first = render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    let oldPending!: Promise<void>;
    act(() => {
      oldPending = oldAdapter.onTokenExpired?.() as Promise<void>;
    });
    first.unmount();

    const newAdapter: typeof mockKeycloak = {
      ...oldAdapter,
      token: jwt('b', ['doctor']),
      refreshToken: 'new-refresh',
      idToken: 'new-id',
      updateToken: jest.fn(async () => false),
    };
    newAdapter.clearToken = jest.fn(() => {
      newAdapter.token = undefined;
      newAdapter.refreshToken = undefined;
      newAdapter.idToken = undefined;
      newAdapter.onAuthLogout?.();
    });
    mockKeycloak = newAdapter;
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('b'));
    const newGeneration = shown().key;
    await act(async () => {
      finishOld();
      await oldPending;
    });
    expect(shown().key).toBe(newGeneration);
    expect(newAdapter.token).toBe(jwt('b', ['doctor']));
    expect(newAdapter.clearToken).not.toHaveBeenCalled();
    expect(oldAdapter.clearToken).toHaveBeenCalledTimes(1);
  });

  it('invalidates the active session immediately on authentication failure', async () => {
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    act(() => mockKeycloak.onAuthError?.());
    expect(shown().key).toBeUndefined();
    expect(currentProjectSession()).toBeUndefined();
  });

  it('allows token clearing for the current session', async () => {
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    act(() => mockKeycloak.clearToken());
    expect(mockClearToken).toHaveBeenCalledTimes(1);
    expect(shown().key).toBeUndefined();
  });

  it('honors session invalidation during a pending refresh and clears its later success', async () => {
    let finishRefresh!: () => void;
    mockKeycloak.updateToken.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishRefresh = () => {
            mockKeycloak.token = jwt('a', ['doctor']).replace(
              /^h\./,
              'obsolete.'
            );
            mockKeycloak.refreshToken = 'obsolete-refresh';
            mockKeycloak.idToken = 'obsolete-id';
            mockKeycloak.authenticated = true;
            mockKeycloak.onAuthRefreshSuccess?.();
            resolve(true);
          };
        })
    );
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    let pending!: Promise<void>;
    act(() => {
      pending = mockKeycloak.onTokenExpired?.() as Promise<void>;
    });
    // Models Keycloak's session-check iframe or another legitimate clearToken.
    act(() => mockKeycloak.clearToken());
    expect(shown().key).toBeUndefined();
    await act(async () => {
      finishRefresh();
      await pending;
    });
    expect(shown().key).toBeUndefined();
    expect(mockKeycloak.token).toBeUndefined();
    expect(mockKeycloak.refreshToken).toBeUndefined();
    expect(mockKeycloak.idToken).toBeUndefined();
    expect(mockClearToken).toHaveBeenCalledTimes(2);
  });

  it('ignores the expiry timer and refresh callback after explicit logout', async () => {
    (window as unknown as { keycloak: typeof mockKeycloak }).keycloak =
      mockKeycloak;
    render(
      <AuthProvider>
        <View />
      </AuthProvider>
    );
    await waitFor(() => expect(shown().subject).toBe('a'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await act(async () => {
      await mockKeycloak.onTokenExpired?.();
    });
    expect(mockKeycloak.updateToken).not.toHaveBeenCalled();
    act(() => {
      mockKeycloak.token = jwt('a', ['doctor']).replace(/^h\./, 'late.');
      mockKeycloak.refreshToken = 'late-refresh';
      mockKeycloak.idToken = 'late-id';
      mockKeycloak.onAuthRefreshSuccess?.();
    });
    expect(shown().key).toBeUndefined();
    expect(mockKeycloak.token).toBeUndefined();
    expect(mockKeycloak.refreshToken).toBeUndefined();
    expect(mockKeycloak.idToken).toBeUndefined();
  });
});
