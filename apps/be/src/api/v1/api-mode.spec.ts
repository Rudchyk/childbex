import express from 'express';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { router } from './apiRouter';
import { setupAPIRoutes } from './api';
import {
  apiRouteScope,
  assertClinicalMode,
  BLIND_REVIEW_ENV,
  readApiMode,
  readBlindReviewRequirement,
  type ApiMode,
} from './api-mode';
import { setupRoutes } from '../../routes/routes';

jest.mock('../../services/logger.service', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const protect =
  () =>
  (
    request: express.Request,
    response: express.Response,
    next: express.NextFunction
  ) => {
    if (request.headers.authorization !== 'Bearer synthetic') {
      response.status(401).json({ code: 'UNAUTHENTICATED' });
      return;
    }
    next();
  };

const start = async (mode: ApiMode, productionRoutes = false) => {
  const app = express();
  if (productionRoutes) setupRoutes(app);
  setupAPIRoutes(app, { protect } as never, mode);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    server,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
};
const stop = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));
const authenticated = { Authorization: 'Bearer synthetic' };

describe('clinical API mode', () => {
  it('defaults to LEGACY and rejects every invalid explicit value', () => {
    expect(readApiMode(undefined)).toBe('LEGACY');
    expect(readApiMode('LEGACY')).toBe('LEGACY');
    expect(readApiMode('PROJECT_SCOPED')).toBe('PROJECT_SCOPED');
    for (const invalid of [
      '',
      'project_scoped',
      'BOTH',
      'LEGACY,PROJECT_SCOPED',
    ]) {
      expect(() => readApiMode(invalid)).toThrow('CHILDBEX_API_MODE');
    }
  });

  it('classifies every registered clinical/archive route and keeps operations shared', () => {
    const paths = Object.keys(router.openAPIDocument.paths ?? {});
    expect(paths.filter((path) => apiRouteScope(path) === 'legacy')).toEqual(
      expect.arrayContaining([
        '/patients',
        '/patients/{id}',
        '/patients/slug/{slug}',
        '/patients/{id}/images/{imageId}/file',
        '/upload-sessions/{uploadId}/chunks/{index}',
        '/dataset-snapshots/{id}/items',
        '/llm/check-items',
        '/llm/inference',
      ])
    );
    expect(paths.filter((path) => apiRouteScope(path) === 'project')).toEqual(
      expect.arrayContaining(['/projects', '/projects/{projectId}/patients'])
    );
    expect(paths.filter((path) => apiRouteScope(path) === 'shared')).toEqual(
      expect.arrayContaining([
        '/review/freeze',
        '/review/unfreeze',
        '/llm/health',
        '/security/config',
      ])
    );
    expect(apiRouteScope('/new-unscoped-clinical-path')).toBe('legacy');
  });

  it.each([
    ['LEGACY', 'project'],
    ['PROJECT_SCOPED', 'legacy'],
  ] as const)(
    '%s retires all %s operations after authentication',
    async (mode, retired) => {
      const { server, origin } = await start(mode);
      try {
        const operations = Object.entries(router.openAPIDocument.paths ?? {})
          .filter(([path]) => apiRouteScope(path) === retired)
          .flatMap(([path, methods]) =>
            Object.keys(methods ?? {})
              .filter((method) =>
                ['get', 'post', 'put', 'patch', 'delete'].includes(method)
              )
              .map((method) => ({ path, method: method.toUpperCase() }))
          );
        expect(operations.length).toBeGreaterThan(10);
        for (const { path, method } of operations) {
          const concrete = path.replace(/\{[^/{}]+\}/g, 'synthetic');
          const url = `${origin}/api/v1${concrete}`;
          const response = await fetch(url, { method, headers: authenticated });
          expect({ path, method, status: response.status }).toEqual({
            path,
            method,
            status: 410,
          });
          expect(response.headers.get('cache-control')).toBe(
            'private, no-store'
          );
          expect(await response.json()).toEqual({
            code: 'API_MODE_RETIRED',
            message:
              'This API route is unavailable in the current clinical mode.',
          });
        }
        const direct =
          retired === 'legacy'
            ? '/patients/synthetic/images/synthetic/file'
            : '/projects/synthetic/patients';
        for (const suffix of ['', '/']) {
          const response = await fetch(`${origin}/api/v1${direct}${suffix}`, {
            method: 'HEAD',
            headers: authenticated,
          });
          expect(response.status).toBe(410);
          expect(await response.text()).toBe('');
        }
        const unauthenticated = await fetch(`${origin}/api/v1${direct}`);
        expect(unauthenticated.status).toBe(401);
        const unknown = await fetch(`${origin}/api/v1/unknown-clinical-route`, {
          headers: authenticated,
        });
        expect(unknown.status).toBe(404);
        expect(unknown.headers.get('content-type') ?? '').not.toContain(
          'text/html'
        );
      } finally {
        await stop(server);
      }
    }
  );

  it.each(['LEGACY', 'PROJECT_SCOPED'] as const)(
    '%s isolates API paths with production route order and keeps the Viewer public',
    async (mode) => {
      const gui = await mkdtemp(path.join(os.tmpdir(), 'childbex-mode-gui-'));
      const previousGuiDir = process.env.GUI_DIR;
      const fakeClinicalFile = path.join(gui, 'api', 'v1', 'patients');
      await mkdir(path.dirname(fakeClinicalFile), { recursive: true });
      await writeFile(fakeClinicalFile, 'synthetic static clinical marker');
      await writeFile(
        path.join(gui, 'index.html'),
        '<html>synthetic viewer</html>'
      );
      process.env.GUI_DIR = path.relative(
        path.dirname(require.resolve('../../routes/routes')),
        gui
      );
      let server: Server | undefined;
      try {
        const started = await start(mode, true);
        server = started.server;
        const { origin } = started;
        const retired = mode === 'PROJECT_SCOPED' ? '/patients' : '/projects';
        for (const suffix of ['', '/'])
          for (const method of ['GET', 'HEAD']) {
            const response = await fetch(
              `${origin}/api/v1${retired}${suffix}`,
              {
                method,
                headers: authenticated,
              }
            );
            expect(response.status).toBe(410);
            expect(await response.text()).not.toContain('synthetic');
          }
        const caseVariant = await fetch(
          `${origin}/API/V1${retired.toUpperCase()}`,
          { headers: authenticated }
        );
        expect(caseVariant.status).toBe(410);
        const unknown = await fetch(`${origin}/api/v1/unknown-clinical-route`);
        expect(unknown.status).toBe(404);
        expect(await unknown.text()).not.toContain('synthetic viewer');
        for (const url of ['/uploads/image.dcm', '/UPLOADS/image.dcm']) {
          const blocked = await fetch(`${origin}${url}`);
          expect(blocked.status).toBe(404);
          expect(await blocked.text()).not.toContain('synthetic viewer');
        }
        const viewer = await fetch(`${origin}/dwv/synthetic`);
        expect(viewer.status).toBe(200);
        expect(await viewer.text()).toContain('synthetic viewer');
      } finally {
        if (server) await stop(server);
        if (previousGuiDir === undefined) delete process.env.GUI_DIR;
        else process.env.GUI_DIR = previousGuiDir;
        await rm(gui, { recursive: true, force: true });
      }
    }
  );
});

/** Issue #85 Phase 85.2 (OD-1, OD-7): the fail-closed Blind Review mode guard. */
describe('Blind Review clinical-mode guard', () => {
  const saved = process.env[BLIND_REVIEW_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[BLIND_REVIEW_ENV];
    else process.env[BLIND_REVIEW_ENV] = saved;
  });

  it('is off when unset and rejects every value other than REQUIRED and NOT_REQUIRED', () => {
    expect(readBlindReviewRequirement(undefined)).toBe('NOT_REQUIRED');
    expect(readBlindReviewRequirement('NOT_REQUIRED')).toBe('NOT_REQUIRED');
    expect(readBlindReviewRequirement('REQUIRED')).toBe('REQUIRED');
    for (const invalid of [
      '',
      'required',
      'true',
      '1',
      'yes',
      'ON',
      'REQUIRED ',
      ' REQUIRED',
    ]) {
      expect(() => readBlindReviewRequirement(invalid)).toThrow(
        BLIND_REVIEW_ENV
      );
      // An invalid requirement fails startup whatever the API mode is.
      expect(() => readApiMode('PROJECT_SCOPED', invalid)).toThrow(
        BLIND_REVIEW_ENV
      );
      expect(() => readApiMode(undefined, invalid)).toThrow(BLIND_REVIEW_ENV);
    }
  });

  it('keeps the existing behaviour when Blind Review is not required', () => {
    for (const requirement of [undefined, 'NOT_REQUIRED']) {
      expect(readApiMode(undefined, requirement)).toBe('LEGACY');
      expect(readApiMode('LEGACY', requirement)).toBe('LEGACY');
      expect(readApiMode('PROJECT_SCOPED', requirement)).toBe('PROJECT_SCOPED');
      expect(() => readApiMode('project_scoped', requirement)).toThrow(
        'CHILDBEX_API_MODE'
      );
    }
  });

  it('refuses LEGACY, an unset mode and an invalid mode when Blind Review is required', () => {
    expect(readApiMode('PROJECT_SCOPED', 'REQUIRED')).toBe('PROJECT_SCOPED');
    // No silent fallback to the LEGACY default.
    expect(() => readApiMode(undefined, 'REQUIRED')).toThrow(
      /must be set to PROJECT_SCOPED/
    );
    expect(() => readApiMode('LEGACY', 'REQUIRED')).toThrow(
      /needs CHILDBEX_API_MODE=PROJECT_SCOPED/
    );
    for (const invalid of ['', 'project_scoped', 'BOTH']) {
      expect(() => readApiMode(invalid, 'REQUIRED')).toThrow(
        'CHILDBEX_API_MODE'
      );
    }
    expect(assertClinicalMode('PROJECT_SCOPED', 'REQUIRED')).toBe(
      'PROJECT_SCOPED'
    );
    expect(() => assertClinicalMode('LEGACY', 'REQUIRED')).toThrow(
      BLIND_REVIEW_ENV
    );
    expect(assertClinicalMode('LEGACY', 'NOT_REQUIRED')).toBe('LEGACY');
  });

  it('reads the process environment by default', () => {
    process.env[BLIND_REVIEW_ENV] = 'REQUIRED';
    expect(() => readApiMode('LEGACY')).toThrow(BLIND_REVIEW_ENV);
    expect(() => assertClinicalMode('LEGACY')).toThrow(BLIND_REVIEW_ENV);
    expect(readApiMode('PROJECT_SCOPED')).toBe('PROJECT_SCOPED');
    delete process.env[BLIND_REVIEW_ENV];
    expect(readApiMode('LEGACY')).toBe('LEGACY');
  });

  it('registers no route when LEGACY is passed in directly while Blind Review is required', () => {
    process.env[BLIND_REVIEW_ENV] = 'REQUIRED';
    const app = express();
    const spies = (
      ['use', 'all', 'get', 'head', 'post', 'put', 'patch', 'delete'] as const
    ).map((method) => jest.spyOn(app, method));
    expect(() => setupAPIRoutes(app, { protect } as never, 'LEGACY')).toThrow(
      BLIND_REVIEW_ENV
    );
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('still retires every legacy clinical route with 410 in PROJECT_SCOPED when Blind Review is required', async () => {
    process.env[BLIND_REVIEW_ENV] = 'REQUIRED';
    const { server, origin } = await start('PROJECT_SCOPED');
    try {
      const paths = Object.entries(router.openAPIDocument.paths ?? {}).filter(
        ([path]) => apiRouteScope(path) === 'legacy'
      );
      expect(paths.length).toBeGreaterThan(20);
      let checked = 0;
      for (const [path, methods] of paths) {
        for (const method of Object.keys(methods ?? {})) {
          if (!['get', 'post', 'put', 'patch', 'delete'].includes(method))
            continue;
          const url = path.replace(
            /\{[^/{}]+\}/g,
            '00000000-0000-4000-8000-000000000001'
          );
          const response = await fetch(`${origin}/api/v1${url}`, {
            method: method.toUpperCase(),
            headers: authenticated,
          });
          expect({ path, method, status: response.status }).toEqual({
            path,
            method,
            status: 410,
          });
          expect(response.headers.get('cache-control')).toBe(
            'private, no-store'
          );
          expect(await response.json()).toEqual(
            expect.objectContaining({ code: 'API_MODE_RETIRED' })
          );
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(30);
    } finally {
      await stop(server);
    }
  });
});
