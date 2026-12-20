/**
 * Patient trash/delete over real HTTP with a fake Keycloak. The patient row
 * is mocked; the real post-delete hook and upload session store are used.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type * as ApiModule from '../api';
import type * as PatientModel from '../../../db/models/Patient.model';
import type * as UploadSessionsModule from '../../../services/upload-sessions';

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  fatal: jest.fn(),
};
jest.mock('../../../services/project-import-intent.service', () => ({
  projectImportIntentStore: {
    storageIds: async () => [],
    listOpenBefore: async () => [],
    get: async () => {
      throw new Error('Unexpected project intent read');
    },
    create: async () => {
      throw new Error('Unexpected project intent write');
    },
    renew: async () => {
      throw new Error('Unexpected project intent renewal');
    },
    expireIfDue: async () => {
      throw new Error('Unexpected project intent expiry');
    },
    close: async () => {
      throw new Error('Unexpected project intent closure');
    },
  },
}));
jest.mock('../../../services/logger.service', () => ({ logger: mockLogger }));
// No database here: run the guarded change directly (the review-freeze
// protocol itself is covered by services/review.integration.spec.ts).
// (The dataset snapshot pre-check is covered by dataset-snapshot.integration.spec.ts.)
jest.mock('../../../services/dataset-snapshot/snapshot.service', () => ({
  ...jest.requireActual('../../../services/dataset-snapshot/snapshot.service'),
  assertPatientNotInDatasetSnapshots: async () => undefined,
}));
jest.mock('../../../services/review.service', () => ({
  ...jest.requireActual('../../../services/review.service'),
  withReviewFreezeGuard: (run: (transaction: undefined) => unknown) =>
    Promise.resolve().then(() => run(undefined)),
}));

const PATIENT = '11111111-1111-4111-8111-111111111111';

let tmp: string;
let server: Server;
let baseUrl: string;
let Patient: typeof PatientModel.Patient;
let sessions: typeof UploadSessionsModule.uploadSessionService;
let destroyImpl: (options: { force?: boolean }) => Promise<void>;
let dbQuery: jest.SpyInstance;
let dbConnect: jest.SpyInstance;
let dbQueryCalls = 0;
let dbConnectCalls = 0;

const fakeKeycloak = {
  protect:
    () =>
    (
      req: express.Request,
      _res: express.Response,
      next: express.NextFunction
    ) => {
      (req as unknown as { kauth: unknown }).kauth = {
        grant: { access_token: { content: { sub: 'user-a' } } },
      };
      next();
    },
};

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'childbex-patient-delete-'));
  process.env.UPLOAD_ROOT = path.join(tmp, 'uploads');
  process.env.UPLOAD_SESSIONS_DIR = path.join(tmp, 'sessions');

  const { sequelize } = require('../../../db/sequelize');
  dbQuery = jest.spyOn(sequelize, 'query').mockImplementation(async () => {
    dbQueryCalls += 1;
    throw new Error('DB-free patient test attempted a database query');
  });
  dbConnect = jest
    .spyOn(sequelize.connectionManager, 'getConnection')
    .mockImplementation(async () => {
      dbConnectCalls += 1;
      throw new Error('DB-free patient test attempted a database connection');
    });

  const { setupAPIRoutes } = require('../api') as typeof ApiModule;
  ({ Patient } = require('../../../db/models/Patient.model'));
  ({
    uploadSessionService: sessions,
  } = require('../../../services/upload-sessions'));

  await sessions.init();

  jest.spyOn(Patient, 'findByPk').mockImplementation((async (id: unknown) => ({
    id,
    destroy: (options: { force?: boolean } = {}) => destroyImpl(options),
    restore: async () => undefined,
    toJSON: () => ({ id }),
  })) as never);

  const app = express();
  app.use(express.json());
  setupAPIRoutes(app, fakeKeycloak as never);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

afterAll(async () => {
  dbQuery.mockRestore();
  dbConnect.mockRestore();
  await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
  delete process.env.UPLOAD_ROOT;
  delete process.env.UPLOAD_SESSIONS_DIR;
  expect(dbQueryCalls).toBe(0);
  expect(dbConnectCalls).toBe(0);
});

beforeEach(() => {
  jest.clearAllMocks();
  // Behaves like Sequelize: the row is deleted, then afterDestroy runs.
  destroyImpl = (options) =>
    (
      Patient as unknown as {
        runHooks(name: string, ...args: unknown[]): Promise<void>;
      }
    ).runHooks('afterDestroy', Patient.build({ id: PATIENT } as never), {
      force: !!options.force,
    });
});

const pendingSession = () =>
  sessions.create({
    patientId: PATIENT,
    ownerSub: 'user-a',
    fileName: 'study.zip',
    fileSize: 100,
  });

describe('patient delete', () => {
  it('permanent delete succeeds without an upload directory and removes pending uploads', async () => {
    const { uploadId } = await pendingSession();
    const response = await fetch(
      `${baseUrl}/patients/${PATIENT}/trash?type=delete`,
      { method: 'POST' }
    );
    expect(response.status).toBe(200);
    expect(await readdir(path.join(tmp, 'sessions'))).not.toContain(uploadId);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('trashing a patient also removes pending uploads', async () => {
    const { uploadId } = await pendingSession();
    const response = await fetch(`${baseUrl}/patients/${PATIENT}`, {
      method: 'DELETE',
    });
    expect(response.status).toBe(200);
    expect(await readdir(path.join(tmp, 'sessions'))).not.toContain(uploadId);
  });

  it('reports a failed database delete as a generic 500 and logs it', async () => {
    const { uploadId } = await pendingSession();
    destroyImpl = async () => {
      throw new Error('FK violation on /secret/path');
    };
    const response = await fetch(
      `${baseUrl}/patients/${PATIENT}/trash?type=delete`,
      { method: 'POST' }
    );
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('/secret/path');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ patientId: PATIENT }),
      'patient delete failed'
    );
    // Nothing was deleted, so the upload stays.
    expect(await readdir(path.join(tmp, 'sessions'))).toContain(uploadId);
    await sessions.cancelForPatient(PATIENT);
  });

  it('does not fail the deletion when removing upload sessions fails', async () => {
    const spy = jest
      .spyOn(sessions, 'cancelForPatient')
      .mockRejectedValueOnce(new Error('disk error'));
    const response = await fetch(
      `${baseUrl}/patients/${PATIENT}/trash?type=delete`,
      { method: 'POST' }
    );
    expect(response.status).toBe(200);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ patientId: PATIENT }),
      'removing upload sessions of a deleted patient failed'
    );
    spy.mockRestore();
  });
});

describe('removed cluster API', () => {
  it.each([
    ['GET', '/patients/slug/synthetic/clusters/cluster/0'],
    ['PATCH', '/patients/clusters/33333333-3333-4333-8333-333333333333'],
    ['DELETE', '/patients/clusters/33333333-3333-4333-8333-333333333333'],
    [
      'POST',
      '/patients/clusters/33333333-3333-4333-8333-333333333333/review/finish',
    ],
  ])(
    '%s %s is 410 Gone with guidance (no guessed Series)',
    async (method, url) => {
      const response = await fetch(`${baseUrl}${url}`, { method });

      expect(response.status).toBe(410);
      const body = await response.json();
      expect(body).toMatchObject({ code: 'CLUSTERS_REMOVED' });
      expect(body.message).toContain('/patients/{patientId}/studies');
      expect(JSON.stringify(body)).not.toMatch(/seriesId":|"location"/i);
    }
  );
});
