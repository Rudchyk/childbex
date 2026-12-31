/** Issue #114: opening the Keycloak adapter never waits forever and can be tried again. */
import type { initKeycloak as InitKeycloak, renewKeycloak as RenewKeycloak } from './keycloak';

type Init = (options: Record<string, unknown>) => Promise<boolean>;
const mockInits: Init[] = [];
const mockAdapters: Array<{ init: jest.Mock; clearToken: jest.Mock }> = [];
jest.mock('keycloak-js', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {
    const adapter = {
      init: jest.fn((options) => (mockInits.shift() as Init)(options)),
      clearToken: jest.fn(),
    };
    mockAdapters.push(adapter);
    return adapter;
  }),
}));

let initKeycloak: typeof InitKeycloak;
let renewKeycloak: typeof RenewKeycloak;
beforeEach(() => {
  mockInits.length = 0;
  mockAdapters.length = 0;
  window.keycloak = undefined;
  window.history.replaceState(null, '', '/');
  jest.isolateModules(() => {
    ({ initKeycloak, renewKeycloak } = require('./keycloak'));
  });
});
afterEach(() => {
  jest.useRealTimers();
  window.keycloak = undefined;
});

const deferred = () => {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

it('shares one adapter between concurrent callers', async () => {
  mockInits.push(async () => true);
  const [a, b] = await Promise.all([initKeycloak(), initKeycloak()]);
  expect(a).toBe(b);
  expect(mockAdapters).toHaveLength(1);
  expect(window.keycloak).toBe(a);
});

it('gives up when Keycloak never answers; a late answer is dropped, not used', async () => {
  jest.useFakeTimers();
  const late = deferred();
  mockInits.push(() => late.promise);
  const failure = expect(initKeycloak()).rejects.toThrow('did not answer');
  await jest.advanceTimersByTimeAsync(20_000);
  await failure;
  expect(window.keycloak).toBeUndefined();
  late.resolve(true);
  await jest.advanceTimersByTimeAsync(0);
  expect(mockAdapters[0].clearToken).toHaveBeenCalledTimes(1);
  expect(window.keycloak).toBeUndefined();
});

it('opens a new adapter after a failure', async () => {
  mockInits.push(() => Promise.reject(new Error('down')), async () => true);
  await expect(initKeycloak()).rejects.toThrow('down');
  const keycloak = await initKeycloak();
  expect(keycloak).toBe(mockAdapters[1]);
});

it('asks once more when the sign-in answer in the address was used up or expired', async () => {
  window.history.replaceState(null, '', '/patients#state=s&code=expired');
  mockInits.push(
    () => {
      window.history.replaceState(null, '', '/patients');
      return Promise.reject(new Error('400'));
    },
    async () => true
  );
  const keycloak = await initKeycloak();
  expect(keycloak).toBe(mockAdapters[1]);
});

it('renewal opens a new adapter that can never leave the page', async () => {
  mockInits.push(async () => true, async () => true);
  const first = await initKeycloak();
  const second = await renewKeycloak();
  expect(second).not.toBe(first);
  expect(mockAdapters[1].init).toHaveBeenCalledWith(
    expect.objectContaining({ onLoad: 'check-sso', silentCheckSsoFallback: false })
  );
  // Whose session it is is not known yet: nobody may use it.
  expect(window.keycloak).toBe(first);
});

it('the expiry of the very first token reaches a handler that is set after the start', async () => {
  // keycloak-js arms its timer with the handler it finds while it starts.
  let armed: (() => void) | undefined;
  mockInits.push(async () => {
    armed = (mockAdapters[0] as { onTokenExpired?: () => void }).onTokenExpired;
    return true;
  });
  const keycloak = await initKeycloak();
  expect(armed).toBeDefined();
  armed?.(); // Nobody listens yet: no error.
  keycloak.onTokenExpired = jest.fn();
  armed?.();
  expect(keycloak.onTokenExpired).toHaveBeenCalledTimes(1);
});
