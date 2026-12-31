/** Run with TEST_DATABASE_URL pointing at childbex_test.
 * Creates and drops only its own scratch schema; never touches clinical data. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryTypes, Sequelize } from 'sequelize';
import {
  assertCanonicalSuiteReady,
  createOperationOwnedScratch,
  dropOperationOwnedScratch,
  verifyOperationWorker,
} from '../../db/test/legacy-scratch-schema';

/** WSL exposes the Windows host gateway in procfs; no iproute2 dependency. */
const wslGateway = () => {
  if (!/microsoft/i.test(os.release())) return undefined;
  try {
    const route = readFileSync('/proc/net/route', 'utf8')
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .find(
        (fields) =>
          fields[1] === '00000000' && /^[0-9A-Fa-f]{8}$/.test(fields[2])
      );
    if (!route) return undefined;
    return route[2]
      .match(/../g)
      ?.reverse()
      .map((byte) => parseInt(byte, 16))
      .join('.');
  } catch {
    return undefined;
  }
};

const assertTestDatabaseUrl = (value: string) => {
  const parsed = new URL(value);
  const gateway = wslGateway();
  const explicitlyAllowedWslHost = process.env.CHILDBEX_TEST_WSL_HOST;
  const allowedHosts = ['localhost', '127.0.0.1', '[::1]'];
  if (gateway && explicitlyAllowedWslHost === gateway)
    allowedHosts.push(gateway);
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    parsed.pathname !== '/childbex_test' ||
    (parsed.port && parsed.port !== '5432') ||
    parsed.search ||
    parsed.hash ||
    !allowedHosts.includes(parsed.hostname)
  )
    throw new Error(
      'TEST_DATABASE_URL must name childbex_test on port 5432 at an allowed local host'
    );
  return parsed;
};

const dropOwnedSchema = (connection: Sequelize, name: string) =>
  dropOperationOwnedScratch(connection, name);

const initializeOwnedSchema = async (
  connection: Sequelize,
  name: string,
  initialize: () => Promise<void>,
  closeWorker: () => Promise<void> = async () => undefined,
  onDropped: () => void = () => undefined
) => {
  await createOperationOwnedScratch(connection, name);
  try {
    await initialize();
  } catch (error) {
    try {
      await closeWorker();
      await dropOwnedSchema(connection, name);
      onDropped();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Scratch setup and safe cleanup failed'
      );
    }
    throw error;
  }
};

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
jest.setTimeout(60_000);

suite('project upload and archive row serialization (PostgreSQL)', () => {
  let admin: Sequelize;
  let db: Sequelize;
  let dbClosed = false;
  let project: typeof import('../../db/models/ResearchProject.model').ResearchProject;
  let access: typeof import('../project-access.service');
  let schema: string;
  let schemaCreated = false;
  let root: string;
  let uploadService: import('./upload-session.service').UploadSessionService;
  const importIntents = new Map<
    string,
    import('../../db/models/ProjectImport.model').ProjectImportAttributes
  >();
  const previousDbEnv = {
    DB_HOST: process.env.DB_HOST,
    DB_USER: process.env.DB_USER,
    DB_PASS: process.env.DB_PASS,
    DB_NAME: process.env.DB_NAME,
  };
  const projectId = randomUUID();

  beforeAll(async () => {
    assertCanonicalSuiteReady();
    const parsed = assertTestDatabaseUrl(url as string);
    schema = `childbex_scratch_upload_${randomBytes(8).toString('hex')}`;
    admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    const [identity] = await admin.query<{
      database: string;
      address: string;
      port: number;
      version: string;
    }>(
      `SELECT current_database() AS database, host(inet_server_addr()) AS address,
       inet_server_port()::int AS port, current_setting('server_version') AS version`,
      { type: QueryTypes.SELECT }
    );
    if (
      identity.database !== 'childbex_test' ||
      identity.version !== '17.4' ||
      identity.port !== 5432
    )
      throw new Error('Wrong test database');
    await initializeOwnedSchema(
      admin,
      schema,
      async () => {
        schemaCreated = true;
        process.env.DB_HOST = identity.address;
        process.env.DB_USER = decodeURIComponent(parsed.username);
        process.env.DB_PASS = decodeURIComponent(parsed.password);
        process.env.DB_NAME = 'childbex_test';
        jest.resetModules();
        require('../../../../../scripts/postgres-integration-jest-guard.cjs')
          .installCanonicalJestGuard('reinstalled');
        ({ sequelize: db } = require('../../db/sequelize'));
        const dbOptions = Reflect.get(db, 'options') as {
          dialectOptions: { options?: string };
        };
        dbOptions.dialectOptions.options =
          `-c search_path=${schema} -c application_name=${schema}`;
        db.addHook('afterConnect', async (connection) => {
          const client = connection as {
            query: (sql: string) => Promise<unknown>;
          };
          await client.query(`SET search_path TO "${schema}"`);
          await client.query(`SET application_name TO '${schema}'`);
        });
        await verifyOperationWorker(db, schema);
        const [searchPath] = await db.query<{ schema: string }>(
          'SELECT current_schema() AS schema',
          { type: QueryTypes.SELECT }
        );
        if (searchPath.schema !== schema)
          throw new Error('Scratch schema not active');
        ({
          ResearchProject: project,
        } = require('../../db/models/ResearchProject.model'));
        access = require('../project-access.service');
        root = await mkdtemp(path.join(os.tmpdir(), 'childbex-101-pg-'));
        const { UploadSessionService } = require('./upload-session.service');
        uploadService = new UploadSessionService(
          {
            rootDir: root,
            chunkSizeBytes: 3,
            maxFileBytes: 100,
            maxActiveSessionsPerUser: 20,
            maxActiveBytesTotal: 1000,
            sessionTtlMs: 60000,
            finishedRetentionMs: 10000,
            incomingMaxAgeMs: 5000,
            cleanupIntervalMs: 60000,
            maxConcurrentChunkWrites: 4,
            minFreeDiskBytes: 0,
          },
          {
            importArchive: async () => {
              throw new Error('no import');
            },
            patientExists: async () => true,
            importIntents: {
              create: async (
                input: import('../project-import-intent.service').ImportIntentInput
              ) => {
                importIntents.set(input.uploadId, {
                  ...input,
                  archiveSha256: null,
                  receiptImportedImages: null,
                  receiptReusedImages: null,
                  receiptSeriesCount: null,
                  receiptBrokenImages: null,
                  receiptSkippedFiles: null,
                  archiveStorageKey: null,
                  createdAt: new Date(),
                  hashBoundAt: null,
                  committedAt: null,
                  closedAt: null,
                });
              },
              get: async (uploadId: string) =>
                importIntents.get(uploadId) ?? null,
              storageIds: async () => [
                ...new Set(
                  [...importIntents.values()].map((intent) => intent.storageId)
                ),
              ],
              renew: async (uploadId: string, at: Date, expiresAt: Date) => {
                const intent = importIntents.get(uploadId);
                if (
                  !intent ||
                  intent.state !== 'PENDING' ||
                  intent.expiresAt.getTime() <= at.getTime()
                )
                  return false;
                importIntents.set(uploadId, { ...intent, expiresAt });
                return true;
              },
              expireIfDue: async (uploadId: string, at: Date) => {
                const intent = importIntents.get(uploadId);
                if (!intent || intent.expiresAt.getTime() > at.getTime())
                  return false;
                importIntents.set(uploadId, { ...intent, state: 'EXPIRED' });
                return true;
              },
              listOpenBefore: async () => [],
              close: async (
                uploadId: string,
                state: 'CANCELLED' | 'EXPIRED'
              ) => {
                const intent = importIntents.get(uploadId);
                if (!intent || intent.state === 'COMMITTED') return false;
                importIntents.set(uploadId, { ...intent, state });
                return true;
              },
            },
          }
        );
        await uploadService.init();
        await project.sync();
        await project.create({
          id: projectId,
          slug: 'synthetic',
          name: 'Synthetic',
          status: 'ACTIVE',
        });
      },
      async () => {
        if (db) {
          await db.close();
          dbClosed = true;
        }
      },
      () => {
        schemaCreated = false;
      }
    );
  });

  afterAll(async () => {
    const failures: unknown[] = [];
    const cleanup = async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        failures.push(error);
      }
    };
    if (db && !dbClosed) await cleanup(() => db.close());
    if (admin && schemaCreated)
      await cleanup(async () => {
        await dropOwnedSchema(admin, schema);
        schemaCreated = false;
      });
    if (admin) await cleanup(() => admin.close());
    if (root) await cleanup(() => rm(root, { recursive: true, force: true }));
    for (const [key, value] of Object.entries(previousDbEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (failures.length) throw failures[0];
  });

  const waitForRowWaiter = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [state] = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_stat_activity
         WHERE datname = current_database()
           AND application_name = $1
           AND wait_event_type = 'Lock'`,
        { bind: [schema], type: QueryTypes.SELECT }
      );
      if (state.count > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Expected PostgreSQL row-lock waiter');
  };

  it('drops a scratch schema after a partial initialization failure', async () => {
    const failedSchema = `childbex_scratch_upload_${randomBytes(8).toString('hex')}`;
    await expect(
      initializeOwnedSchema(admin, failedSchema, async () => {
        throw new Error('synthetic setup failure');
      })
    ).rejects.toThrow('synthetic setup failure');
    const [state] = await admin.query<{ present: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = :name) AS present',
      { replacements: { name: failedSchema }, type: QueryTypes.SELECT }
    );
    expect(state.present).toBe(false);
  });

  it.each(['create session', 'commit chunk'])(
    'serializes %s behind archive and rejects its ACTIVE check',
    async (operation) => {
      await project.update({ status: 'ACTIVE' }, { where: { id: projectId } });
      const existing =
        operation === 'commit chunk'
          ? await access.withActiveProjectWrite(
              projectId,
              (transaction: import('sequelize').Transaction) =>
                uploadService.createProject({
                  transaction,
                  ownerSub: 'synthetic-admin',
                  fileName: 'synthetic.zip',
                  fileSize: 3,
                  intent: {
                    projectId,
                    ownerName: 'Synthetic admin',
                    target: { kind: 'NEW', name: 'Synthetic' },
                  },
                })
            )
          : null;
      const archive = await db.transaction();
      let committed = false;
      try {
        const row = await project.findByPk(projectId, {
          lock: archive.LOCK.UPDATE,
          transaction: archive,
        });
        if (!row) throw new Error('Synthetic project missing');
        await row.update({ status: 'ARCHIVED' }, { transaction: archive });
        const existingId = existing?.uploadId;
        if (operation === 'commit chunk' && !existingId)
          throw new Error('Synthetic session missing');
        const pending =
          operation === 'create session'
            ? access.withActiveProjectWrite(
                projectId,
                (transaction: import('sequelize').Transaction) =>
                  uploadService.createProject({
                    transaction,
                    ownerSub: 'synthetic-admin',
                    fileName: 'synthetic.zip',
                    fileSize: 3,
                    intent: {
                      projectId,
                      ownerName: 'Synthetic admin',
                      target: { kind: 'NEW', name: 'Synthetic' },
                    },
                  })
              )
            : uploadService.putChunk({
                uploadId: existingId as string,
                ownerSub: 'synthetic-admin',
                projectId,
                index: '0',
                chunkCount: '1',
                contentLength: '3',
                sha256: createHash('sha256').update('abc').digest('hex'),
                body: (async function* () {
                  yield new Uint8Array(Buffer.from('abc'));
                })(),
                commitGuard: (commit) =>
                  access.withActiveProjectWrite(projectId, () => commit()),
              });
        pending.catch(() => undefined);
        await waitForRowWaiter();
        await archive.commit();
        committed = true;
        await expect(pending).rejects.toMatchObject({ status: 404 });
      } finally {
        if (!committed) await archive.rollback();
      }
      const [row] = await db.query<{ status: string }>(
        'SELECT status FROM research_projects WHERE id = :id',
        { replacements: { id: projectId }, type: QueryTypes.SELECT }
      );
      expect(row.status).toBe('ARCHIVED');
    }
  );

  it('makes archive wait for an active operation holding the project row', async () => {
    await project.update({ status: 'ACTIVE' }, { where: { id: projectId } });
    let release!: () => void;
    let acquired!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const locked = new Promise<void>((resolve) => (acquired = resolve));
    const operation = access.withActiveProjectWrite(
      projectId,
      async (transaction: import('sequelize').Transaction) => {
        const session = await uploadService.createProject({
          transaction,
          ownerSub: 'synthetic-admin',
          fileName: 'synthetic.zip',
          fileSize: 3,
          intent: {
            projectId,
            ownerName: 'Synthetic admin',
            target: { kind: 'NEW', name: 'Synthetic' },
          },
        });
        acquired();
        await gate;
        return session.uploadId;
      }
    );
    await locked;
    const archive = access.setProjectArchived(projectId, true);
    try {
      await waitForRowWaiter();
    } finally {
      release();
    }
    await expect(operation).resolves.toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/);
    await archive;
    expect((await project.findByPk(projectId))?.status).toBe('ARCHIVED');
  });

  it('allows two active upload preparations to share the project row', async () => {
    await project.update({ status: 'ACTIVE' }, { where: { id: projectId } });
    let release!: () => void;
    let acquired!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const locked = new Promise<void>((resolve) => (acquired = resolve));
    const first = access.withActiveProjectWrite(projectId, async () => {
      acquired();
      await gate;
      return 'first';
    });
    await locked;
    const second = access.withActiveProjectWrite(
      projectId,
      async () => 'second'
    );
    let timeout: NodeJS.Timeout | undefined;
    try {
      await expect(
        Promise.race([
          second,
          new Promise<string>(
            (_resolve, reject) =>
              (timeout = setTimeout(
                () => reject(new Error('FOR SHARE was blocked')),
                2000
              ))
          ),
        ])
      ).resolves.toBe('second');
    } finally {
      if (timeout) clearTimeout(timeout);
      release();
    }
    await expect(first).resolves.toBe('first');
  });
});
