import { act, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider } from './AuthProvider';
import { useAuth } from './useAuth';

const mockDispatch = jest.fn();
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
  clearToken: jest.Mock;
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
    <div>
      {JSON.stringify({
        ready: auth.ready,
        subject: auth.userId,
        admin: auth.canManageProjects,
        clinical: auth.canReviewProjects,
        readable: auth.canReadProjects,
        key: auth.sessionKey,
      })}
    </div>
  );
};

beforeEach(() => {
  mockDispatch.mockReset();
  mockKeycloak = {
    token: jwt('a', ['doctor']),
    authenticated: true,
    clientId: 'dashboard',
    updateToken: jest.fn(async () => false),
    clearToken: jest.fn(),
  };
});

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
});
