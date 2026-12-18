import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { apiRoute } from '@libs/constants';
import type * as RoutesModule from './routes';

jest.mock('../services/logger.service', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    fatal: jest.fn(),
  },
}));

const PATIENT = '11111111-1111-4111-8111-111111111111';
const CLUSTER = '33333333-3333-4333-8333-333333333333';
const content = Buffer.from('DICM synthetic image bytes');
const INDEX_HTML =
  '<!doctype html><html><head><base href="/"></head><body>spa</body></html>';
const WORKER_JS = 'self.onmessage = () => undefined; // synthetic worker';

const linkDirectory = (target: string, link: string) =>
  symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');

const canCreateFileSymlinks = () => {
  const probe = mkdtempSync(
    path.join(os.tmpdir(), 'childbex-file-link-probe-')
  );
  try {
    const target = path.join(probe, 'target.txt');
    writeFileSync(target, 'synthetic');
    try {
      symlinkSync(target, path.join(probe, 'link.txt'), 'file');
      return true;
    } catch (error) {
      if (
        ['EPERM', 'EACCES'].includes(
          (error as NodeJS.ErrnoException).code ?? ''
        )
      )
        return false;
      throw error;
    }
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
};

const fileSymlinkSuite = canCreateFileSymlinks() ? describe : describe.skip;

let tmp: string;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'childbex-static-'));
  const uploadRoot = path.join(tmp, 'uploads');
  process.env.UPLOAD_ROOT = uploadRoot;
  const folder = path.join(uploadRoot, PATIENT, CLUSTER);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'image.dcm'), content);
  // A built GUI with the dwv decoder workers (vite static copy).
  const guiDir = path.join(tmp, 'gui');
  await mkdir(path.join(guiDir, 'assets', 'workers'), { recursive: true });
  await writeFile(path.join(guiDir, 'index.html'), INDEX_HTML);
  await writeFile(
    path.join(guiDir, 'assets', 'workers', 'rle.worker.min.js'),
    WORKER_JS
  );
  process.env.GUI_DIR = path.relative(__dirname, guiDir);

  const { setupRoutes } = require('./routes') as typeof RoutesModule;
  const app = express();
  setupRoutes(app);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
  delete process.env.UPLOAD_ROOT;
  delete process.env.GUI_DIR;
});

describe('dwv decoder workers', () => {
  it('are served as JavaScript at /assets/workers/ (compressed transfer syntaxes)', async () => {
    const response = await fetch(`${baseUrl}/assets/workers/rle.worker.min.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/javascript/);
    expect(await response.text()).toBe(WORKER_JS);
  });

  it('a missing worker is a 404, never the SPA index.html', async () => {
    const response = await fetch(
      `${baseUrl}/assets/workers/jpeg2000.worker.min.js`
    );
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('spa');
  });

  it('deep SPA routes still get index.html (whose <base href="/"> resolves the workers)', async () => {
    const response = await fetch(`${baseUrl}/patients/p/studies/s/series/x`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(INDEX_HTML);
  });
});

describe('/uploads', () => {
  it.each([
    `/uploads/${PATIENT}/${CLUSTER}/image.dcm`,
    `/uploads/${PATIENT}/${CLUSTER}/`,
    '/uploads/',
  ])('no longer serves stored files (%s)', async (url) => {
    const response = await fetch(`${baseUrl}${url}`);
    const body = Buffer.from(await response.arrayBuffer());

    expect(response.status).toBe(404);
    // Neither the file nor the SPA index.html fallback.
    expect(response.headers.get('content-type')).toMatch(/application\/json/);
    expect(body.includes(content)).toBe(false);
  });
});

describe('private upload storage boundary on public file routes', () => {
  const SESSION = '44444444-4444-4444-8444-444444444444';
  let boundaryRoot: string;
  let privateRoot: string;
  let gui: string;
  let oauth: string;
  let assets: string;
  let boundaryServer: Server;
  let boundaryUrl: string;

  beforeEach(async () => {
    boundaryRoot = await mkdtemp(
      path.join(os.tmpdir(), 'childbex-public-boundary-')
    );
    privateRoot = path.join(boundaryRoot, 'private');
    gui = path.join(boundaryRoot, 'gui');
    oauth = path.join(boundaryRoot, 'oauth');
    assets = path.join(boundaryRoot, 'assets');
    await Promise.all([
      mkdir(path.join(privateRoot, 'project-v2', SESSION), { recursive: true }),
      mkdir(path.join(privateRoot, 'project-v3', SESSION), { recursive: true }),
      mkdir(gui),
      mkdir(oauth),
      mkdir(assets),
    ]);
    await writeFile(
      path.join(privateRoot, 'project-v2', SESSION, 'session.json'),
      '{"private":"synthetic-project-intent"}'
    );
    await writeFile(
      path.join(privateRoot, 'project-v3', SESSION, 'session.json'),
      '{"private":"synthetic-v3-intent"}'
    );
    await writeFile(path.join(gui, 'index.html'), '<h1>public GUI</h1>');
    await writeFile(path.join(assets, 'public.js'), 'window.publicAsset=true;');
    await writeFile(path.join(oauth, 'redirect.html'), '<h1>oauth</h1>');
    const { setupRoutes } = require('./routes') as typeof RoutesModule;
    const app = express();
    const configure = setupRoutes as (
      app: express.Express,
      roots: { clientDir: string; oauthDir: string; assetsDir: string },
      storageRoot: string
    ) => void;
    configure(
      app,
      { clientDir: gui, oauthDir: oauth, assetsDir: assets },
      privateRoot
    );
    boundaryServer = app.listen(0);
    await new Promise((resolve) => boundaryServer.once('listening', resolve));
    boundaryUrl = `http://127.0.0.1:${
      (boundaryServer.address() as AddressInfo).port
    }`;
  });

  afterEach(async () => {
    await new Promise((resolve) => boundaryServer.close(resolve));
    await rm(boundaryRoot, { recursive: true, force: true });
  });

  it.each([
    ['GUI', 'gui', ''],
    ['OAuth', 'oauth', apiRoute],
    ['assets', 'assets', '/assets'],
  ])(
    'blocks a %s symlink into storage created after startup',
    async (_name, directory, prefix) => {
      const base = { gui, oauth, assets }[directory];
      if (!base) throw new Error('Unknown static root');
      await mkdir(path.join(base, 'nested'));
      await linkDirectory(privateRoot, path.join(base, 'nested', 'linked'));
      const response = await fetch(
        `${boundaryUrl}${prefix}/nested/linked/project-v2/${SESSION}/session.json`
      );
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('synthetic-project-intent');
    }
  );

  it('blocks a runtime symlink to a v3 session record', async () => {
    await mkdir(path.join(gui, 'nested'));
    await linkDirectory(privateRoot, path.join(gui, 'nested', 'linked'));
    const response = await fetch(
      `${boundaryUrl}/nested/linked/project-v3/${SESSION}/session.json`
    );
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('synthetic-v3-intent');
  });

  it('blocks a nested symlink to the parent of storage', async () => {
    await mkdir(path.join(gui, 'nested'));
    await linkDirectory(boundaryRoot, path.join(gui, 'nested', 'parent'));
    const response = await fetch(
      `${boundaryUrl}/nested/parent/private/project-v2/${SESSION}/session.json`
    );
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('synthetic-project-intent');
    await writeFile(path.join(boundaryRoot, 'otherwise-public.txt'), 'public');
    expect(
      (await fetch(`${boundaryUrl}/nested/parent/otherwise-public.txt`)).status
    ).toBe(404);
  });

  fileSymlinkSuite('file symlinks (requires symlink permission)', () => {
    it.each([
      ['OAuth', 'oauth', apiRoute],
      ['assets', 'assets', '/assets'],
    ])(
      'blocks a symlinked %s directory index',
      async (_name, directory, prefix) => {
        const base = { oauth, assets }[directory];
        if (!base) throw new Error('Unknown static root');
        await mkdir(path.join(base, 'linked-index'));
        await symlink(
          path.join(privateRoot, 'project-v2', SESSION, 'session.json'),
          path.join(base, 'linked-index', 'index.html'),
          'file'
        );
        const response = await fetch(`${boundaryUrl}${prefix}/linked-index/`);
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain('synthetic-project-intent');
      }
    );

    it('blocks a symlinked SPA fallback added after startup', async () => {
      await rm(path.join(gui, 'index.html'));
      await symlink(
        path.join(privateRoot, 'project-v2', SESSION, 'session.json'),
        path.join(gui, 'index.html'),
        'file'
      );
      const response = await fetch(`${boundaryUrl}/some/deep/route`);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('synthetic-project-intent');
    });
  });

  it('fails closed when public path resolution throws', async () => {
    const linked = path.join(gui, 'fault-link');
    await linkDirectory(privateRoot, linked);
    const fs = require('node:fs/promises') as typeof import('node:fs/promises');
    const fault = jest
      .spyOn(fs, 'realpath')
      .mockRejectedValueOnce(
        Object.assign(new Error('synthetic realpath failure'), { code: 'EIO' })
      );
    try {
      const response = await fetch(
        `${boundaryUrl}/fault-link/project-v2/${SESSION}/session.json`
      );
      expect(fault).toHaveBeenCalled();
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('');
    } finally {
      fault.mockRestore();
    }
  });

  it('still serves ordinary GUI and asset files', async () => {
    const [home, asset, redirect] = await Promise.all([
      fetch(`${boundaryUrl}/`),
      fetch(`${boundaryUrl}/assets/public.js`),
      fetch(`${boundaryUrl}${apiRoute}/redirect.html`),
    ]);
    expect(home.status).toBe(200);
    expect(await home.text()).toBe('<h1>public GUI</h1>');
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe('window.publicAsset=true;');
    expect(redirect.status).toBe(200);
    expect(await redirect.text()).toBe('<h1>oauth</h1>');
  });
});
