/** Run with TEST_DATABASE_URL pointing at a disposable PostgreSQL test database.
 * Creates and drops its own randomly named database; never touches clinical data. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryTypes, Sequelize } from 'sequelize';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
jest.setTimeout(60_000);

suite('project upload and archive row serialization (PostgreSQL)', () => {
  let admin: Sequelize;
  let db: Sequelize;
  let project: typeof import('../../db/models/ResearchProject.model').ResearchProject;
  let access: typeof import('../project-access.service');
  let database: string;
  let root: string;
  let uploadService: import('./upload-session.service').UploadSessionService;
  const previousDbEnv = {
    DB_HOST: process.env.DB_HOST,
    DB_USER: process.env.DB_USER,
    DB_PASS: process.env.DB_PASS,
    DB_NAME: process.env.DB_NAME,
  };
  const projectId = randomUUID();

  beforeAll(async () => {
    const parsed = new URL(url as string);
    const base = parsed.pathname.slice(1);
    if (
      (!base.endsWith('_test') && !base.includes('disposable')) ||
      (parsed.port && parsed.port !== '5432')
    )
      throw new Error(
        'TEST_DATABASE_URL must name a disposable test database on port 5432'
      );
    database = `childbex_101_${randomBytes(8).toString('hex')}`;
    admin = new Sequelize(url as string, { logging: false });
    await admin.query(`CREATE DATABASE "${database}"`);
    process.env.DB_HOST = parsed.hostname;
    process.env.DB_USER = decodeURIComponent(parsed.username);
    process.env.DB_PASS = decodeURIComponent(parsed.password);
    process.env.DB_NAME = database;
    jest.resetModules();
    ({ sequelize: db } = require('../../db/sequelize'));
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
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    if (db) await db.close();
    if (admin && database) {
      await admin.query(`DROP DATABASE "${database}"`);
      await admin.close();
    }
    for (const [key, value] of Object.entries(previousDbEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const waitForRowWaiter = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [state] = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        { type: QueryTypes.SELECT }
      );
      if (state.count > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Expected PostgreSQL row-lock waiter');
  };

  it.each(['create session', 'commit chunk'])(
    'serializes %s behind archive and rejects its ACTIVE check',
    async (operation) => {
      await project.update({ status: 'ACTIVE' }, { where: { id: projectId } });
      const existing =
        operation === 'commit chunk'
          ? await uploadService.createProject({
              ownerSub: 'synthetic-admin',
              fileName: 'synthetic.zip',
              fileSize: 3,
              intent: {
                projectId,
                ownerName: 'Synthetic admin',
                target: { kind: 'NEW', name: 'Synthetic' },
              },
            })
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
            ? access.withActiveProjectWrite(projectId, () =>
                uploadService.createProject({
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
    const operation = access.withActiveProjectWrite(projectId, async () => {
      const session = await uploadService.createProject({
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
    });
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
    try {
      await expect(
        Promise.race([
          second,
          new Promise<string>((_resolve, reject) =>
            setTimeout(() => reject(new Error('FOR SHARE was blocked')), 2000)
          ),
        ])
      ).resolves.toBe('second');
    } finally {
      release();
    }
    await expect(first).resolves.toBe('first');
  });
});
