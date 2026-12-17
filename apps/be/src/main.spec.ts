/** Startup wiring: both API modes maintain the shared upload store. */
import type { ApiMode } from './api/v1/api-mode';

const init = jest.fn(async () => undefined);
const startCleanupTimer = jest.fn();
const dbSetup = jest.fn(async () => undefined);
const setupAPIRoutes = jest.fn();
const setupRoutes = jest.fn();
const listen = jest.fn(() => ({ on: jest.fn() }));
const app = { set: jest.fn(), use: jest.fn(), listen };
const mockExpress = Object.assign(
  jest.fn(() => app),
  {
    json: jest.fn(() => jest.fn()),
  }
);

jest.mock('express', () => ({ __esModule: true, default: mockExpress }));
jest.mock('compression', () => ({
  __esModule: true,
  default: () => jest.fn(),
}));
jest.mock('morgan', () => ({ __esModule: true, default: () => jest.fn() }));
jest.mock('./db/sequelize', () => ({ dbSetup }));
jest.mock('./services/upload-sessions', () => ({
  uploadSessionService: {
    init,
    startCleanupTimer,
    storageRoot: '/synthetic/private-sessions',
  },
}));
jest.mock('./services/security.service', () => ({
  setupSecurity: () => ({ keycloak: {} }),
}));
jest.mock('./routes/routes', () => ({
  serverRoutes: {},
  setupRoutes,
  getPublicStaticRoots: () => ({
    clientDir: '/synthetic/gui',
    oauthDir: '/synthetic/oauth',
    assetsDir: '/synthetic/assets',
  }),
}));
jest.mock('./api/v1/api', () => ({ setupAPIRoutes }));
jest.mock('./services/server.service', () => ({
  port: 0,
  errorHandler: jest.fn(),
  onError: jest.fn(),
  onListening: () => jest.fn(),
}));
jest.mock('./services/logger.service', () => ({
  logger: { error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('./services/diagnostics/event-loop.diagnostics', () => ({
  isEventLoopDiagnosticsEnabled: () => false,
  startEventLoopDiagnostics: jest.fn(),
}));

const previousMode = process.env.CHILDBEX_API_MODE;
afterAll(() => {
  if (previousMode === undefined) delete process.env.CHILDBEX_API_MODE;
  else process.env.CHILDBEX_API_MODE = previousMode;
});

it.each(['LEGACY', 'PROJECT_SCOPED'] as ApiMode[])(
  'initializes and schedules cleanup before listening in %s mode',
  async (mode) => {
    jest.clearAllMocks();
    process.env.CHILDBEX_API_MODE = mode;
    jest.isolateModules(() => require('./main'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(dbSetup).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledWith([
      '/synthetic/gui',
      '/synthetic/oauth',
      '/synthetic/assets',
    ]);
    expect(startCleanupTimer).toHaveBeenCalledTimes(1);
    expect(setupRoutes).toHaveBeenCalledWith(
      app,
      {
        clientDir: '/synthetic/gui',
        oauthDir: '/synthetic/oauth',
        assetsDir: '/synthetic/assets',
      },
      '/synthetic/private-sessions'
    );
    expect(setupAPIRoutes).toHaveBeenCalledWith(app, expect.anything(), mode);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(init.mock.invocationCallOrder[0]).toBeLessThan(
      listen.mock.invocationCallOrder[0]
    );
  }
);

it.each(['LEGACY', 'PROJECT_SCOPED'] as ApiMode[])(
  'does not listen when upload storage overlaps GUI in %s mode',
  async (mode) => {
    jest.clearAllMocks();
    process.env.CHILDBEX_API_MODE = mode;
    init.mockRejectedValueOnce(
      new Error('UPLOAD_SESSIONS_DIR must not be public')
    );
    const exit = jest
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    try {
      jest.isolateModules(() => require('./main'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(startCleanupTimer).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
    }
  }
);
