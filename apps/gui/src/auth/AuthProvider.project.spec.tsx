import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { AuthProvider } from './AuthProvider';
import { useAuth } from './useAuth';
import { currentProjectSession, endProjectSession } from './projectSession';

const mockDispatch = jest.fn();
const mockClearToken = jest.fn();
let mockKeycloak: {
  token?: string;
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
    authenticated: true,
    clientId: 'dashboard',
    updateToken: jest.fn(async () => false),
    clearToken: mockClearToken,
    logout: jest.fn(),
  };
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
    act(() => {
      mockKeycloak.token = jwt('a', ['doctor']);
      mockKeycloak.onAuthRefreshSuccess?.();
    });
    expect(mockDispatch).not.toHaveBeenCalled();
    act(() => {
      mockKeycloak.token = jwt('a', ['user']);
      mockKeycloak.onAuthRefreshSuccess?.();
    });
    expect(screen.getByText(/"clinical":false/)).toBeTruthy();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    act(() => {
      mockKeycloak.token = jwt('b', ['doctor']);
      mockKeycloak.onAuthRefreshSuccess?.();
    });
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
    act(() => {
      mockKeycloak.token = jwt('a', ['doctor']).replace(/^h\./, 'refreshed.');
      mockKeycloak.onAuthRefreshSuccess?.();
    });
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
    act(() => {
      mockKeycloak.token = jwt('a', ['user']);
      mockKeycloak.onAuthRefreshSuccess?.();
    });
    const second = shown().key;
    act(() => {
      mockKeycloak.token = jwt('a', ['doctor']);
      mockKeycloak.onAuthRefreshSuccess?.();
    });
    expect(new Set([first, second, shown().key]).size).toBe(3);
  });

  it('does not let an obsolete token-expiration failure clear a newer login', async () => {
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
      mockKeycloak.token = jwt('a', ['doctor']);
      mockKeycloak.onAuthSuccess?.();
    });
    const newer = shown().key;
    mockClearToken.mockImplementation(() => {
      mockKeycloak.token = undefined;
      mockKeycloak.authenticated = false;
      mockKeycloak.onAuthLogout?.();
    });
    // This is the callback keycloak-js makes on an HTTP 400 from the old
    // refresh endpoint, before its refresh-error event and promise rejection.
    act(() => mockKeycloak.clearToken());
    expect(mockClearToken).not.toHaveBeenCalled();
    act(() => mockKeycloak.onAuthRefreshError?.());
    expect(shown().key).toBe(newer);
    await act(async () => {
      rejectRefresh(new Error('obsolete refresh failed'));
      await pending;
    });
    expect(shown().key).toBe(newer);
    expect(mockClearToken).not.toHaveBeenCalled();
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
    mockKeycloak.clearToken();
    expect(mockClearToken).toHaveBeenCalledTimes(1);
  });
});
