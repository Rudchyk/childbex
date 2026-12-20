/** Real HTTP against Express/fets with synthetic authentication and mocked
 * archive reads only; no clinical database, Patient insert or ingestion. */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type * as ApiModule from '../api';
import type * as UploadSessionsModule from '../../../services/upload-sessions';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const P = '11111111-1111-4111-8111-111111111111';
const UNKNOWN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const mockImport = jest.fn();
let mockArchived = false;
const mockIntents = new Map<string, Record<string, unknown>>();

jest.mock('../../../services/project-import-intent.service', () => ({
  projectImportIntentStore: {
    create: async (input: { uploadId: string }) => {
      mockIntents.set(input.uploadId, { ...input, archiveSha256: null });
    },
    get: async (uploadId: string) => mockIntents.get(uploadId) ?? null,
    storageIds: async () => [
      ...new Set([...mockIntents.values()].map((intent) => intent.storageId)),
    ],
    renew: async (uploadId: string, at: Date, expiresAt: Date) => {
      const current = mockIntents.get(uploadId);
      if (
        !current ||
        current.state !== 'PENDING' ||
        (current.expiresAt as Date).getTime() <= at.getTime()
      )
        return false;
      mockIntents.set(uploadId, { ...current, expiresAt });
      return true;
    },
    expireIfDue: async (uploadId: string, at: Date) => {
      const current = mockIntents.get(uploadId);
      if (!current) return false;
      if ((current.expiresAt as Date).getTime() > at.getTime()) return false;
      mockIntents.set(uploadId, { ...current, state: 'EXPIRED' });
      return true;
    },
    listOpenBefore: async () => [],
    close: async (uploadId: string, state: string) => {
      const current = mockIntents.get(uploadId);
      if (!current || current.state === 'COMMITTED') return false;
      mockIntents.set(uploadId, { ...current, state });
      return true;
    },
  },
}));

jest.mock('../../../services/logger.service', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    fatal: jest.fn(),
  },
}));
jest.mock('../../../services/patients.service', () => ({
  ...jest.requireActual('../../../services/patients.service'),
  importPatientArchiveFile: (...args: unknown[]) => mockImport(...args),
}));
jest.mock('../../../services/project-access.service', () => ({
  ...jest.requireActual('../../../services/project-access.service'),
  withProjectRead: (read: (transaction: unknown) => unknown) => read({}),
  withActiveProjectWrite: (
    projectId: string,
    write: (transaction: unknown) => unknown
  ) => {
    if (mockArchived || projectId === UNKNOWN) {
      const { HTTPError } = jest.requireActual('fets');
      throw new HTTPError(404, 'Not found', {}, { message: 'Not found.' });
    }
    return write({});
  },
}));
jest.mock('../../../services/project-read.service', () => ({
  ...jest.requireActual('../../../services/project-read.service'),
  projectPatient: jest.fn(async (projectId: string, patientId: string) =>
    projectId === A && patientId === P ? { id: P } : null
  ),
}));

let root: string;
let server: Server;
let legacyServer: Server;
let base: string;
let legacyBase: string;
let sessions: typeof UploadSessionsModule;
let patientCreate: jest.SpyInstance;

const fakeKeycloak = {
  protect:
    () =>
    (
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      const user = req.header('x-test-user');
      if (!user) {
        res.status(401).json({ message: 'unauthenticated' });
        return;
      }
      const role = req.header('x-test-role') ?? 'dashboard-admin';
      (req as unknown as { kauth: unknown }).kauth = {
        grant: {
          access_token: {
            content: {
              sub: user,
              name: 'Synthetic user',
              realm_access: {
                roles: role === 'realm-admin' ? ['admin'] : ['doctor'],
              },
              resource_access:
                role === 'dashboard-admin'
                  ? { dashboard: { roles: ['admin'] } }
                  : { unrelated: { roles: ['admin'] } },
            },
          },
        },
      };
      next();
    },
};

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'childbex-project-upload-'));
  process.env.UPLOAD_SESSIONS_DIR = root;
  process.env.UPLOAD_CHUNK_SIZE_BYTES = String(8 * 1024 * 1024);
  const { setupAPIRoutes } = require('../api') as typeof ApiModule;
  sessions = require('../../../services/upload-sessions');
  const {
    ResearchProject,
  } = require('../../../db/models/ResearchProject.model');
  const { Patient } = require('../../../db/models/Patient.model');
  jest
    .spyOn(ResearchProject, 'findByPk')
    .mockImplementation(async (id: unknown) =>
      id === A || id === B
        ? { id, status: id === A && mockArchived ? 'ARCHIVED' : 'ACTIVE' }
        : null
    );
  jest
    .spyOn(Patient, 'findByPk')
    .mockImplementation(async (id: unknown) => (id === P ? { id: P } : null));
  patientCreate = jest.spyOn(Patient, 'create').mockImplementation(async () => {
    throw new Error('unexpected Patient creation');
  });
  await sessions.uploadSessionService.init();
  const start = async (mode: 'PROJECT_SCOPED' | 'LEGACY') => {
    const app = express();
    app.use(express.json());
    setupAPIRoutes(app, fakeKeycloak as never, mode);
    const instance = app.listen(0);
    await new Promise((resolve) => instance.once('listening', resolve));
    return {
      instance,
      url: `http://127.0.0.1:${
        (instance.address() as AddressInfo).port
      }/api/v1`,
    };
  };
  ({ instance: server, url: base } = await start('PROJECT_SCOPED'));
  ({ instance: legacyServer, url: legacyBase } = await start('LEGACY'));
});

afterAll(async () => {
  await sessions?.uploadSessionService.whenIdle();
  await Promise.all(
    [server, legacyServer]
      .filter(Boolean)
      .map((s) => new Promise((resolve) => s.close(resolve)))
  );
  if (root) await rm(root, { recursive: true, force: true });
  delete process.env.UPLOAD_SESSIONS_DIR;
  delete process.env.UPLOAD_CHUNK_SIZE_BYTES;
});

const data = Buffer.from('synthetic archive');
const url = (project = A) => `/projects/${project}/upload-sessions`;
const call = (
  method: string,
  route: string,
  opts: {
    user?: string | null;
    role?: string;
    json?: unknown;
    body?: Buffer;
    legacy?: boolean;
  } = {}
) =>
  fetch((opts.legacy ? legacyBase : base) + route, {
    signal: AbortSignal.timeout(5000),
    method,
    headers: {
      ...(opts.user === null ? {} : { 'x-test-user': opts.user ?? 'admin-a' }),
      ...(opts.role ? { 'x-test-role': opts.role } : {}),
      ...(opts.json ? { 'content-type': 'application/json' } : {}),
      ...(opts.body
        ? {
            'content-type': 'application/octet-stream',
            'x-chunk-count': '1',
            'x-chunk-sha256': createHash('sha256')
              .update(opts.body)
              .digest('hex'),
          }
        : {}),
    },
    body: opts.json
      ? JSON.stringify(opts.json)
      : opts.body && new Uint8Array(opts.body),
  });
const newBody = {
  fileName: 'synthetic.zip',
  fileSize: data.length,
  target: {
    kind: 'NEW',
    name: 'Synthetic pending patient',
    notes: 'Private draft',
  },
};
const create = async (project = A) => {
  const res = await call('POST', url(project), { json: newBody });
  expect(res.status).toBe(201);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  return res.json();
};

describe('project upload HTTP', () => {
  it('requires dashboard admin and a valid active project; disallows cross-project patient IDs and payload overrides', async () => {
    expect(
      (await call('POST', url(), { user: null, json: newBody })).status
    ).toBe(401);
    for (const role of ['doctor', 'realm-admin', 'unrelated']) {
      expect((await call('POST', url(), { role, json: newBody })).status).toBe(
        403
      );
    }
    expect((await call('POST', url(UNKNOWN), { json: newBody })).status).toBe(
      404
    );
    expect(
      (await call('POST', url(), { json: { ...newBody, projectId: B } })).status
    ).toBe(400);
    expect(
      (
        await call('POST', url(), {
          json: { ...newBody, target: { kind: 'NEW', name: '  ' } },
        })
      ).status
    ).toBe(400);
    const existing = { ...newBody, target: { kind: 'EXISTING', patientId: P } };
    expect((await call('POST', url(B), { json: existing })).status).toBe(404);
    const res = await call('POST', url(), { json: existing });
    expect(res.status).toBe(201);
    const session = await res.json();
    expect(session).toMatchObject({
      projectId: A,
      patientId: P,
      targetKind: 'EXISTING',
    });
    expect((await call('DELETE', url() + '/' + session.uploadId)).status).toBe(
      204
    );
  });

  it('scopes every operation to project and owner, rejects legacy publication, and hides pending patient data', async () => {
    const session = await create();
    const id = session.uploadId;
    expect(session).toMatchObject({
      projectId: A,
      targetKind: 'NEW',
      missingChunks: [0],
    });
    expect(JSON.stringify(session)).not.toContain('Private draft');
    expect(JSON.stringify(session)).not.toContain('Synthetic pending patient');
    expect(await (await call('GET', url(B))).json()).toEqual([]);
    expect(
      await (await call('GET', url(), { user: 'admin-b' })).json()
    ).toEqual([]);
    for (const [method, suffix] of [
      ['GET', ''],
      ['DELETE', ''],
      ['POST', '/complete'],
      ['PUT', '/chunks/0'],
    ]) {
      const opts = method === 'PUT' ? { body: data } : {};
      expect(
        (await call(method, url(B) + '/' + id + suffix, opts)).status
      ).toBe(404);
      expect(
        (
          await call(method, url() + '/' + id + suffix, {
            ...opts,
            user: 'admin-b',
          })
        ).status
      ).toBe(404);
      expect(
        (
          await call(method, url() + '/' + id + suffix, {
            ...opts,
            role: 'doctor',
          })
        ).status
      ).toBe(403);
    }
    expect((await call('GET', '/upload-sessions/' + id)).status).toBe(410);
    expect((await call('GET', url() + '/' + id, { legacy: true })).status).toBe(
      410
    );
    expect(
      (await call('GET', '/upload-sessions/' + id, { legacy: true })).status
    ).toBe(404);
    expect(
      (
        await call('POST', '/upload-sessions/' + id + '/complete', {
          legacy: true,
        })
      ).status
    ).toBe(404);
    expect(
      (await call('PUT', url() + '/' + id + '/chunks/0', { body: data })).status
    ).toBe(201);
    expect(
      (await call('PUT', url() + '/' + id + '/chunks/0', { body: data })).status
    ).toBe(200);
    const done = await call('POST', url() + '/' + id + '/complete');
    expect(done.status).toBe(409);
    expect(done.headers.get('cache-control')).toBe('private, no-store');
    expect(await done.json()).toMatchObject({
      code: 'PROJECT_IMPORT_NOT_READY',
    });
    expect(await (await call('GET', url() + '/' + id)).json()).toMatchObject({
      projectId: A,
      targetKind: 'NEW',
      missingChunks: [],
      status: 'uploading',
    });
    const raw = JSON.parse(
      await readFile(path.join(root, 'project-v3', id, 'session.json'), 'utf8')
    );
    expect(raw).toMatchObject({ version: 3, projectIntent: { projectId: A } });
    expect(patientCreate).not.toHaveBeenCalled();
    expect(mockImport).not.toHaveBeenCalled();
    expect((await call('DELETE', url() + '/' + id)).status).toBe(204);
  });

  it('allows owner read and cancel after archive, but not create/chunk/complete', async () => {
    const session = await create();
    mockArchived = true;
    try {
      expect((await call('POST', url(), { json: newBody })).status).toBe(404);
      expect(
        (
          await call('PUT', url() + '/' + session.uploadId + '/chunks/0', {
            body: data,
          })
        ).status
      ).toBe(404);
      expect(
        (await call('POST', url() + '/' + session.uploadId + '/complete'))
          .status
      ).toBe(404);
      expect((await call('GET', url() + '/' + session.uploadId)).status).toBe(
        200
      );
      expect(
        (await call('DELETE', url() + '/' + session.uploadId)).status
      ).toBe(204);
    } finally {
      mockArchived = false;
    }
  });

  it('authorizes the actor before returning a committed receipt without session files', async () => {
    const session = await create();
    const id = session.uploadId as string;
    const intent = mockIntents.get(id);
    if (!intent) throw new Error('Missing synthetic intent');
    mockIntents.set(id, {
      ...intent,
      state: 'COMMITTED',
      committedAt: new Date(),
      receiptImportedImages: 1,
      receiptReusedImages: 0,
      receiptSeriesCount: 1,
      receiptBrokenImages: 0,
      receiptSkippedFiles: 0,
    });
    await rm(path.join(root, 'project-v3', id), { recursive: true });
    for (const suffix of ['', '/complete']) {
      const method = suffix ? 'POST' : 'GET';
      expect(
        (await call(method, url() + '/' + id + suffix, { user: 'admin-b' }))
          .status
      ).toBe(404);
      expect((await call(method, url(B) + '/' + id + suffix)).status).toBe(404);
    }
    const receipt = await call('POST', url() + '/' + id + '/complete');
    expect(receipt.status).toBe(202);
    expect(await receipt.json()).toMatchObject({
      uploadId: id,
      status: 'completed',
      result: { importedImages: 1, series: 1 },
    });
  });
});
