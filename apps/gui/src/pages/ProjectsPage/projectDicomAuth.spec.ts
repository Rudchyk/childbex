import {
  beginProjectSession,
  currentProjectSession,
  endProjectSession,
} from '../../auth/projectSession';
import { TextDecoder } from 'util';
import {
  projectCapabilitySignature,
  tokenClaims,
} from '../../auth/projectCapabilities';
import { ensureFreshToken, tokenSubject } from '../../auth/reauth';
import { projectDicomAuthorization } from './projectDicomAuth';

jest.mock('../../auth/reauth', () => ({
  ...jest.requireActual('../../auth/reauth'),
  ensureFreshToken: jest.fn(),
}));

const subject = 'synthetic-reviewer';
Object.defineProperty(globalThis, 'TextDecoder', {
  value: TextDecoder,
  configurable: true,
});
const token = (role = 'doctor', nonce = 0) =>
  `head.${btoa(
    JSON.stringify({ sub: subject, nonce, realm_access: { roles: [role] } })
  )}.sig`;
const context = (sessionKey: string) => ({
  subject,
  sessionKey,
  projectId: '00000000-0000-4000-8000-000000000001',
  patientId: '00000000-0000-4000-8000-000000000002',
  seriesId: '00000000-0000-4000-8000-000000000003',
});
const start = (adapter: { token: string; clientId: string }) => {
  window.keycloak = adapter as unknown as typeof window.keycloak;
  return beginProjectSession(
    projectCapabilitySignature(tokenClaims(adapter.token), adapter.clientId) ??
      '',
    true,
    adapter.token,
    adapter
  );
};

beforeEach(() => {
  endProjectSession();
  jest.mocked(ensureFreshToken).mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  endProjectSession();
  window.keycloak = undefined;
});

describe('project DICOM authorization', () => {
  it('keeps a normal same-generation refresh valid', async () => {
    const adapter = { token: token(), clientId: 'dashboard' };
    const generation = start(adapter);
    const guard = projectDicomAuthorization(
      context(generation),
      window.location.pathname
    );
    expect(tokenSubject(adapter.token)).toBe(subject);
    expect(currentProjectSession()?.generation).toBe(generation);
    expect(guard.isCurrent()).toBe(true);
    jest.mocked(ensureFreshToken).mockImplementation(async () => {
      adapter.token = token('doctor', 1);
      beginProjectSession(
        projectCapabilitySignature(
          tokenClaims(adapter.token),
          adapter.clientId
        ) ?? '',
        false,
        adapter.token,
        adapter
      );
    });
    expect(await guard.getHeaders()).toEqual({
      authorization: `Bearer ${adapter.token}`,
    });
    expect(guard.isCurrent()).toBe(true);
  });

  it('keeps session ownership while a POP changes the pathname, but refuses DICOM headers', async () => {
    const originalPath = window.location.pathname;
    try {
      window.history.replaceState(null, '', '/synthetic-review');
      const adapter = { token: token(), clientId: 'dashboard' };
      const generation = start(adapter);
      const guard = projectDicomAuthorization(
        context(generation),
        window.location.pathname
      );
      expect(guard.isAuthorizedSession()).toBe(true);
      expect(guard.isCurrent()).toBe(true);
      window.history.replaceState(null, '', '/synthetic-previous-page');
      expect(guard.isAuthorizedSession()).toBe(true);
      expect(guard.isCurrent()).toBe(false);
      expect(await guard.getHeaders()).toEqual({});
    } finally {
      window.history.replaceState(null, '', originalPath);
    }
  });

  it('rejects a deferred refresh after logout and same-account login', async () => {
    const adapter = { token: token(), clientId: 'dashboard' };
    const generation = start(adapter);
    const guard = projectDicomAuthorization(
      context(generation),
      window.location.pathname
    );
    let resolveRefresh: (() => void) | undefined;
    jest.mocked(ensureFreshToken).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const pending = guard.getHeaders();
    endProjectSession(generation);
    const successor = { token: token(), clientId: 'dashboard' };
    const next = start(successor);
    expect(next).not.toBe(generation);
    resolveRefresh?.();
    expect(await pending).toEqual({});
    expect(guard.isAuthorizedSession()).toBe(false);
    expect(guard.isCurrent()).toBe(false);
  });

  it('rejects role replacement and route replacement before file loading', async () => {
    const adapter = { token: token(), clientId: 'dashboard' };
    const generation = start(adapter);
    const guard = projectDicomAuthorization(
      context(generation),
      window.location.pathname
    );
    adapter.token = token('user');
    beginProjectSession(
      projectCapabilitySignature(
        tokenClaims(adapter.token),
        adapter.clientId
      ) ?? '',
      true,
      adapter.token,
      adapter
    );
    expect(guard.isAuthorizedSession()).toBe(false);
    expect(guard.isCurrent()).toBe(false);
    expect(await guard.getHeaders()).toEqual({});
    expect(ensureFreshToken).not.toHaveBeenCalled();
    const newGuard = projectDicomAuthorization(
      context(start(adapter)),
      '/different-route'
    );
    expect(newGuard.isCurrent()).toBe(false);
  });
});
