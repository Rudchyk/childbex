/** #101.3C: disposable scratch schema only; no shared public schema writes. */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryTypes, Sequelize } from 'sequelize';
import { migrateUp } from './migrator';
import {
  assertCanonicalSuiteReady,
  createOperationOwnedScratch,
  dropOperationOwnedScratch,
  verifyOperationWorker,
} from './test/legacy-scratch-schema';
import {
  ProjectImport,
  ProjectImportSeries,
} from './models/ProjectImport.model';
import { listOpenProjectImportsBefore } from '../services/project-import-intent.service';
import {
  closeProjectImportIntent,
  commitImportReceipt,
  expireProjectImportIfDue,
  renewProjectImport,
  validImportSeriesReceipt,
  type CommittedImportSeries,
  type ImportIntentScanCursor,
  type ImportIntentStore,
} from '../services/project-import-intent.service';
import { UploadSessionService } from '../services/upload-sessions/upload-session.service';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const schemaName = () => `childbex_scratch_intent_${randomBytes(8).toString('hex')}`;
const sqlName = (name: string) => {
  if (!/^childbex_scratch_intent_[0-9a-f]{16}$/.test(name))
    throw new Error('Unsafe schema name');
  return `"${name}"`;
};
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
    return route?.[2]
      .match(/../g)
      ?.reverse()
      .map((byte) => parseInt(byte, 16))
      .join('.');
  } catch {
    return undefined;
  }
};
const assertUrl = (value: string) => {
  const parsed = new URL(value);
  const gateway = wslGateway();
  const allowedHosts = ['localhost', '127.0.0.1', '[::1]'];
  if (gateway && process.env.CHILDBEX_TEST_WSL_HOST === gateway)
    allowedHosts.push(gateway);
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    parsed.pathname !== '/childbex_test' ||
    !allowedHosts.includes(parsed.hostname) ||
    (parsed.port && parsed.port !== '5432') ||
    parsed.search ||
    parsed.hash
  )
    throw new Error('TEST_DATABASE_URL must target local childbex_test:5432');
  return parsed;
};

jest.setTimeout(120_000);
suite('project import intent constraints (isolated PostgreSQL)', () => {
  let admin: Sequelize;
  let db: Sequelize;
  let scratch: string;
  let created = false;
  const projectId = randomUUID();
  const patientId = randomUUID();
  const studyId = randomUUID();
  const seriesId = randomUUID();
  const storageId = randomUUID();
  const hash = 'a'.repeat(64);

  const run = (query: string, bind: unknown[] = []) =>
    db.query(query, { bind });
  const insert = async (
    uploadId = randomUUID(),
    target: 'NEW' | 'EXISTING' = 'NEW',
    targetProjectId = projectId,
    expiresAt = new Date(Date.now() + 3_600_000)
  ) => {
    await run(
      `INSERT INTO project_imports
      ("uploadId", "storageId", "projectId", "actorId", "actorName", "targetKind", "patientId",
       "newPatientName", "declaredSize", "archiveExtension", state, "expiresAt")
      VALUES ($1, $2, $3, 'synthetic-actor', 'Synthetic Actor', $4, $5, $6, 17, '.zip', 'PENDING', $7)`,
      [
        uploadId,
        storageId,
        targetProjectId,
        target,
        target === 'NEW' ? randomUUID() : patientId,
        target === 'NEW' ? 'Reserved synthetic' : null,
        expiresAt,
      ]
    );
    return uploadId;
  };
  const bindHash = (id: string) =>
    run(
      `UPDATE project_imports SET state = 'HASH_BOUND',
    "archiveSha256" = $2, "hashBoundAt" = now() WHERE "uploadId" = $1`,
      [id, hash]
    );
  const receipt = (id: string, count = 1) =>
    run(
      `UPDATE project_imports SET state = 'COMMITTED',
    "receiptImportedImages" = 0, "receiptReusedImages" = 1,
    "receiptSeriesCount" = $2, "receiptBrokenImages" = 0,
    "receiptSkippedFiles" = 0, "archiveStorageKey" = 'private/synthetic.zip',
    "committedAt" = now() WHERE "uploadId" = $1`,
      [id, count]
    );

  beforeAll(async () => {
    assertCanonicalSuiteReady();
    const parsed = assertUrl(url as string);
    scratch = schemaName();
    admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    const [identity] = await admin.query<{ db: string; port: number }>(
      'SELECT current_database() AS db, inet_server_port()::int AS port',
      { type: QueryTypes.SELECT }
    );
    if (identity.db !== 'childbex_test' || identity.port !== 5432)
      throw new Error('Unexpected database identity');
    await createOperationOwnedScratch(admin, scratch);
    created = true;
    db = new Sequelize(url as string, {
      logging: false,
      dialectOptions: {
        options: `-c search_path=${scratch} -c application_name=${scratch}`,
      },
    });
    await verifyOperationWorker(db, scratch);
    const [path] = await db.query<{ schema: string }>(
      'SELECT current_schema() AS schema',
      { type: QueryTypes.SELECT }
    );
    if (path.schema !== scratch || parsed.pathname !== '/childbex_test')
      throw new Error('Scratch schema not active');
    await db.query(
      'CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)'
    );
    await migrateUp(db);
    await run(
      `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
      VALUES ($1, 'synthetic-import', 'Synthetic Import', now(), now())`,
      [projectId]
    );
    await run(
      `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
      VALUES ($1, 'Synthetic Patient', 'synthetic-patient', 'tester', 'Tester', now(), now())`,
      [patientId]
    );
    await run(
      `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
      VALUES ($1, $2, '2.25.1013', now(), now())`,
      [studyId, patientId]
    );
    await run(
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
      VALUES ($1, $2, '2.25.1014', now(), now())`,
      [seriesId, studyId]
    );
    try {
      await run(
        `INSERT INTO project_series
        ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
        VALUES ($1, $2, 'synthetic-actor', 'Synthetic Actor', now(), 'initial')`,
        [projectId, seriesId]
      );
    } catch (error) {
      const pg = error as { parent?: { message?: string; code?: string } };
      throw new Error(
        `Synthetic membership fixture failed: ${pg.parent?.code ?? ''} ${
          pg.parent?.message ?? ''
        }`
      );
    }
  });

  afterAll(async () => {
    try {
      if (db) await db.close();
      if (admin && created) {
        await dropOperationOwnedScratch(admin, scratch);
        created = false;
        const [result] = await admin.query<{ present: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname = :name) AS present',
          { replacements: { name: scratch }, type: QueryTypes.SELECT }
        );
        expect(result.present).toBe(false);
      }
    } finally {
      if (admin) await admin.close();
    }
  });

  it('expires a database-only upload through real cleanup and retains its durable intent', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'childbex-import-pg-'));
    let clock = Date.now();
    const store: ImportIntentStore = {
      create: async (input, transaction) => {
        await db.query(
          `INSERT INTO project_imports
           ("uploadId", "storageId", "projectId", "actorId", "actorName",
            "targetKind", "patientId", "newPatientName", "declaredSize",
            "archiveExtension", state, "expiresAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'PENDING',$11)`,
          {
            bind: [
              input.uploadId,
              input.storageId,
              input.projectId,
              input.actorId,
              input.actorName,
              input.targetKind,
              input.patientId,
              input.newPatientName,
              input.declaredSize,
              input.archiveExtension,
              input.expiresAt,
            ],
            transaction,
          }
        );
      },
      get: async (uploadId) => {
        const [row] = await db.query<ProjectImport['dataValues']>(
          `SELECT * FROM project_imports WHERE "uploadId" = $1`,
          { bind: [uploadId], type: QueryTypes.SELECT }
        );
        return row ?? null;
      },
      storageIds: async () =>
        (
          await db.query<{ storageId: string }>(
            `SELECT DISTINCT "storageId" FROM project_imports`,
            { type: QueryTypes.SELECT }
          )
        ).map((row) => row.storageId),
      listOpenBefore: (cutoff, after, limit) =>
        listOpenProjectImportsBefore(db, cutoff, after, limit),
      expireIfDue: (id, at) => expireProjectImportIfDue(db, id, at),
      renew: (id, at, expiry) => renewProjectImport(db, id, at, expiry),
      close: (id, state) => closeProjectImportIntent(db, id, state),
    };
    const serviceConfig = {
      rootDir: root,
      chunkSizeBytes: 10,
      maxFileBytes: 1000,
      maxActiveSessionsPerUser: 3,
      maxActiveBytesTotal: 3000,
      sessionTtlMs: 60_000,
      finishedRetentionMs: 10_000,
      incomingMaxAgeMs: 5000,
      cleanupIntervalMs: 60_000,
      maxConcurrentChunkWrites: 4,
      minFreeDiskBytes: 0,
    };
    const serviceDeps = {
      importArchive: async () => {
        throw new Error('Unexpected archive import');
      },
      patientExists: async () => true,
      importIntents: store,
      now: () => clock,
    };
    const makeService = () =>
      new UploadSessionService(serviceConfig, serviceDeps);
    const service = makeService();
    try {
      await service.init();
      const session = await db.transaction((transaction) =>
        service.createProject({
          transaction,
          ownerSub: 'synthetic-actor',
          fileName: 'synthetic.zip',
          fileSize: 17,
          intent: {
            projectId,
            ownerName: 'Synthetic Actor',
            target: { kind: 'NEW', name: 'Reserved synthetic' },
          },
        })
      );
      const marker = path.join(root, '.project-import-storage.json');
      const markerContents = await readFile(marker, 'utf8');
      await rm(marker);
      await expect(makeService().init()).rejects.toThrow(
        /storage identity is unavailable/
      );
      const [open] = await db.query<{ state: string }>(
        `SELECT state FROM project_imports WHERE "uploadId" = $1`,
        { bind: [session.uploadId], type: QueryTypes.SELECT }
      );
      expect(open.state).toBe('PENDING');
      expect(
        await readFile(
          path.join(root, 'project-v3', session.uploadId, 'session.json'),
          'utf8'
        )
      ).toContain(session.uploadId);
      await writeFile(marker, markerContents);
      await rm(path.join(root, 'project-v3', session.uploadId), {
        recursive: true,
      });
      clock += 60_001;
      await service.cleanup();
      const [row] = await db.query<{ state: string }>(
        `SELECT state FROM project_imports WHERE "uploadId" = $1`,
        { bind: [session.uploadId], type: QueryTypes.SELECT }
      );
      expect(row.state).toBe('EXPIRED');
      const sentinel = path.join(root, 'project-v3', 'synthetic-sentinel');
      await writeFile(sentinel, 'retain');
      await rm(marker);
      await expect(makeService().init()).rejects.toThrow(
        /storage identity is unavailable/
      );
      expect(await readFile(sentinel, 'utf8')).toBe('retain');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('matches the Sequelize model and uniquely reserves NEW patient UUID without a Patient row', async () => {
    const parent = await db
      .getQueryInterface()
      .describeTable('project_imports', { schema: scratch });
    const child = await db
      .getQueryInterface()
      .describeTable('project_import_series', { schema: scratch });
    expect(Object.keys(parent).sort()).toEqual(
      Object.keys(ProjectImport.rawAttributes).sort()
    );
    expect(Object.keys(child).sort()).toEqual(
      Object.keys(ProjectImportSeries.rawAttributes).sort()
    );
    const id = await insert();
    await expect(insert(id)).rejects.toBeDefined();
    const [row] = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM patients
      WHERE id = (SELECT "patientId" FROM project_imports WHERE "uploadId" = :id)`,
      { replacements: { id }, type: QueryTypes.SELECT }
    );
    expect(row.count).toBe(0);
  });

  it('requires a Project and restricts deletion while an intent exists', async () => {
    const missingProject = randomUUID();
    await expect(
      insert(randomUUID(), 'NEW', missingProject)
    ).rejects.toMatchObject({
      parent: { code: '23503' },
    });
    const retainedProject = randomUUID();
    const suffix = retainedProject.slice(0, 8);
    await run(
      `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, now(), now())`,
      [retainedProject, `intent-${suffix}`, `Intent ${suffix}`]
    );
    await insert(randomUUID(), 'NEW', retainedProject);
    await expect(
      run('DELETE FROM research_projects WHERE id = $1', [retainedProject])
    ).rejects.toBeDefined();
    const [constraint] = await db.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = 'project_imports'::regclass AND contype = 'f'
         AND confrelid = 'research_projects'::regclass`,
      { type: QueryTypes.SELECT }
    );
    expect(constraint.definition).toContain('ON DELETE RESTRICT');
  });

  it('pages only old open intents with a stable database cursor', async () => {
    const due = new Date(Date.now() - 1000);
    const first = await insert(randomUUID(), 'NEW', projectId, due);
    const second = await insert(randomUUID(), 'NEW', projectId, due);
    const closed = await insert(randomUUID(), 'NEW', projectId, due);
    await run(
      `UPDATE project_imports SET state = 'EXPIRED' WHERE "uploadId" = $1`,
      [closed]
    );
    expect(
      await listOpenProjectImportsBefore(
        db,
        new Date(Date.now() - 60_000),
        undefined,
        100
      )
    ).toEqual([]);
    const cutoff = new Date();
    const found: string[] = [];
    let cursor: ImportIntentScanCursor | undefined;
    for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
      const page = await listOpenProjectImportsBefore(db, cutoff, cursor, 1);
      if (page.length === 0) break;
      expect(page[0]).not.toEqual(cursor);
      found.push(page[0].uploadId);
      cursor = page[0];
    }
    expect(found).toContain(first);
    expect(found).toContain(second);
    expect(found).not.toContain(closed);
    expect(new Set(found).size).toBe(found.length);
  });

  it('uses a typed UTC cursor across DST and identical microsecond timestamps', async () => {
    const due = new Date('2026-11-01T05:30:00.000Z');
    const ids = await Promise.all(
      Array.from({ length: 5 }, () =>
        insert(randomUUID(), 'NEW', projectId, due)
      )
    );
    await db.transaction(async (transaction) => {
      await db.query(`SET LOCAL TIME ZONE 'America/New_York'`, { transaction });
      const found: string[] = [];
      let cursor: ImportIntentScanCursor | undefined;
      for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
        const page = await listOpenProjectImportsBefore(
          db,
          new Date('2026-11-01T07:00:00.000Z'),
          cursor,
          1,
          transaction
        );
        expect(page).toHaveLength(1);
        found.push(page[0].uploadId);
        expect(page[0].expiresAt).toBe('2026-11-01T05:30:00.000000Z');
        cursor = page[0];
      }
      expect(found.sort()).toEqual(ids.sort());
    });
  });

  it('uses the partial expiry index for a bounded 5000 row synthetic scan', async () => {
    await run(
      `INSERT INTO project_imports
       ("uploadId", "storageId", "projectId", "actorId", "actorName",
        "targetKind", "patientId", "newPatientName", "declaredSize",
        "archiveExtension", state, "expiresAt")
       SELECT gen_random_uuid(), $1, $2, 'synthetic-actor', 'Synthetic Actor',
         'NEW', gen_random_uuid(), 'Reserved synthetic', 17, '.zip',
         'PENDING', $3::timestamptz + (n * interval '1 microsecond')
       FROM generate_series(1, 5000) AS n`,
      [storageId, projectId, new Date('2026-01-01T00:00:00Z')]
    );
    await run('ANALYZE project_imports');
    const [result] = await db.query<{
      'QUERY PLAN': [{ Plan: unknown; 'Execution Time': number }];
    }>(
      `EXPLAIN (ANALYZE, FORMAT JSON)
       SELECT "uploadId", "storageId",
         to_char(project_imports."expiresAt" AT TIME ZONE 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "expiresAt"
       FROM project_imports
       WHERE state IN ('PENDING', 'HASH_BOUND') AND project_imports."expiresAt" <= $1
       ORDER BY project_imports."expiresAt", project_imports."uploadId" LIMIT 100`,
      { bind: [new Date()], type: QueryTypes.SELECT }
    );
    const plan = result['QUERY PLAN'][0];
    const planText = JSON.stringify(plan.Plan);
    expect(planText).toContain('project_imports_orphan_scan');
    console.info(
      `project import expiry scan: ${plan['Execution Time']} ms; partial index used`
    );
  });

  it('serializes legitimate renewal and due expiry without resurrection', async () => {
    const start = new Date(Date.now() + 1000);
    const id = await insert(randomUUID(), 'NEW', projectId, start);
    const later = new Date(start.getTime() + 60_000);
    expect(await renewProjectImport(db, id, new Date(), later)).toBe(true);
    expect(await expireProjectImportIfDue(db, id, start)).toBe(false);
    expect(await expireProjectImportIfDue(db, id, later)).toBe(true);
    expect(
      await renewProjectImport(db, id, later, new Date(later.getTime() + 1000))
    ).toBe(false);
    const [row] = await db.query<{ state: string }>(
      `SELECT state FROM project_imports WHERE "uploadId" = $1`,
      { bind: [id], type: QueryTypes.SELECT }
    );
    expect(row.state).toBe('EXPIRED');
  });

  it('rejects renewal exactly at and after database expiry without scheduling delays', async () => {
    const at = new Date('2026-06-01T12:00:00.000Z');
    const future = new Date(at.getTime() + 60_000);
    const before = await insert(randomUUID(), 'NEW', projectId, at);
    expect(
      await renewProjectImport(db, before, new Date(at.getTime() - 1), future)
    ).toBe(true);
    const exact = await insert(randomUUID(), 'NEW', projectId, at);
    expect(await renewProjectImport(db, exact, at, future)).toBe(false);
    const past = await insert(randomUUID(), 'NEW', projectId, at);
    expect(
      await renewProjectImport(db, past, new Date(at.getTime() + 1), future)
    ).toBe(false);
    await run(
      `UPDATE project_imports SET state = 'EXPIRED' WHERE "uploadId" = $1`,
      [past]
    );
    expect(
      await renewProjectImport(db, past, new Date(at.getTime() - 1), future)
    ).toBe(false);
    const rows = await db.query<{ uploadId: string; expiresAt: Date }>(
      `SELECT "uploadId", "expiresAt" FROM project_imports
       WHERE "uploadId" IN ($1, $2, $3)`,
      { bind: [before, exact, past], type: QueryTypes.SELECT }
    );
    expect(
      rows.find((row) => row.uploadId === before)?.expiresAt.getTime()
    ).toBe(future.getTime());
    expect(
      rows.find((row) => row.uploadId === exact)?.expiresAt.getTime()
    ).toBe(at.getTime());
  });

  it('makes expiry and renewal wait for the same intent row lock', async () => {
    const initial = new Date(Date.now() + 1000);
    const later = new Date(initial.getTime() + 60_000);
    const renewed = await insert(randomUUID(), 'NEW', projectId, initial);
    const first = await db.transaction();
    let firstCommitted = false;
    try {
      await db.query(
        `UPDATE project_imports SET "expiresAt" = $2 WHERE "uploadId" = $1`,
        { bind: [renewed, later], transaction: first }
      );
      let settled = false;
      const pending = expireProjectImportIfDue(db, renewed, initial).finally(
        () => {
          settled = true;
        }
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      await first.commit();
      firstCommitted = true;
      expect(await pending).toBe(false);
      const [row] = await db.query<{ state: string; expiresAt: Date }>(
        `SELECT state, "expiresAt" FROM project_imports WHERE "uploadId" = $1`,
        { bind: [renewed], type: QueryTypes.SELECT }
      );
      expect(row).toMatchObject({ state: 'PENDING' });
      expect(row.expiresAt.getTime()).toBe(later.getTime());
    } finally {
      if (!firstCommitted) await first.rollback();
    }

    const closed = await insert(randomUUID(), 'NEW', projectId, initial);
    const second = await db.transaction();
    let secondCommitted = false;
    try {
      await db.query(
        `UPDATE project_imports SET state = 'EXPIRED' WHERE "uploadId" = $1`,
        { bind: [closed], transaction: second }
      );
      let settled = false;
      const pending = renewProjectImport(
        db,
        closed,
        new Date(initial.getTime() - 100),
        later
      ).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      await second.commit();
      secondCommitted = true;
      expect(await pending).toBe(false);
    } finally {
      if (!secondCommitted) await second.rollback();
    }
  });

  it('validates the actual receipt entry point before any write', async () => {
    const id = await insert(randomUUID(), 'EXISTING');
    await bindHash(id);
    const input = {
      uploadId: id,
      archiveSha256: hash,
      archiveStorageKey: 'private/synthetic.zip',
      importedImages: 0,
      alreadyImported: 1,
      brokenImages: 0,
      skippedFiles: 0,
      series: [
        {
          seriesId,
          disposition: 'REUSED_ALREADY_MEMBER',
          provenance: 'initial',
        },
      ],
    } as unknown as Parameters<typeof commitImportReceipt>[0];
    await expect(
      db.transaction((transaction) =>
        commitImportReceipt(input, transaction, db, scratch)
      )
    ).rejects.toThrow('Invalid project import Series receipt');
    const [row] = await db.query<{ state: string; count: number }>(
      `SELECT state,
         (SELECT count(*)::int FROM project_import_series WHERE "uploadId" = $1) AS count
       FROM project_imports WHERE "uploadId" = $1`,
      { bind: [id], type: QueryTypes.SELECT }
    );
    expect(row).toEqual({ state: 'HASH_BOUND', count: 0 });
    await db.transaction((transaction) =>
      commitImportReceipt(
        {
          ...input,
          series: [
            {
              seriesId,
              disposition: 'REUSED_ALREADY_MEMBER',
              provenance: null,
            },
          ],
        },
        transaction,
        db,
        scratch
      )
    );
    const [committed] = await db.query<{ state: string; count: number }>(
      `SELECT state,
         (SELECT count(*)::int FROM project_import_series WHERE "uploadId" = $1) AS count
       FROM project_imports WHERE "uploadId" = $1`,
      { bind: [id], type: QueryTypes.SELECT }
    );
    expect(committed).toEqual({ state: 'COMMITTED', count: 1 });
  });

  it('blocks rebinding, invalid transitions and hash replacement', async () => {
    const id = await insert();
    await expect(
      run(
        `UPDATE project_imports SET "actorId" = 'other' WHERE "uploadId" = $1`,
        [id]
      )
    ).rejects.toBeDefined();
    await expect(
      run(
        `UPDATE project_imports SET "newPatientName" = 'other' WHERE "uploadId" = $1`,
        [id]
      )
    ).rejects.toBeDefined();
    await expect(receipt(id)).rejects.toBeDefined();
    await bindHash(id);
    await expect(
      run(
        `UPDATE project_imports SET "archiveSha256" = $2 WHERE "uploadId" = $1`,
        [id, 'b'.repeat(64)]
      )
    ).rejects.toBeDefined();
    await expect(
      run(
        `UPDATE project_imports SET state = 'PENDING' WHERE "uploadId" = $1`,
        [id]
      )
    ).rejects.toBeDefined();
  });

  it('clears private NEW input on cancellation and rejection, then freezes terminal rows', async () => {
    const cancelled = await insert();
    await run(
      `UPDATE project_imports SET state = 'CANCELLED' WHERE "uploadId" = $1`,
      [cancelled]
    );
    const rejected = await insert();
    await bindHash(rejected);
    await run(
      `UPDATE project_imports SET state = 'REJECTED' WHERE "uploadId" = $1`,
      [rejected]
    );
    const rows = await db.query<{
      state: string;
      newPatientName: string | null;
    }>(
      `SELECT state, "newPatientName" FROM project_imports WHERE "uploadId" IN ($1, $2)`,
      { bind: [cancelled, rejected], type: QueryTypes.SELECT }
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { state: 'CANCELLED', newPatientName: null },
        { state: 'REJECTED', newPatientName: null },
      ])
    );
    await expect(
      run(
        `UPDATE project_imports SET state = 'EXPIRED' WHERE "uploadId" = $1`,
        [cancelled]
      )
    ).rejects.toBeDefined();
  });

  it('enforces complete receipt, membership, uniqueness and terminal immutability', async () => {
    const id = await insert(randomUUID(), 'EXISTING');
    await bindHash(id);
    await expect(receipt(id)).rejects.toBeDefined();
    await expect(
      run(
        `INSERT INTO project_import_series ("uploadId", "seriesId", disposition)
      VALUES ($1, $2, 'REUSED_ALREADY_MEMBER')`,
        [id, seriesId]
      )
    ).rejects.toBeDefined();
    await db.transaction(async (transaction) => {
      await db.query(
        `INSERT INTO project_import_series ("uploadId", "seriesId", disposition)
        VALUES ($1, $2, 'REUSED_ALREADY_MEMBER')`,
        { bind: [id, seriesId], transaction }
      );
      await db.query(
        `UPDATE project_imports SET state = 'COMMITTED',
        "receiptImportedImages" = 0, "receiptReusedImages" = 1,
        "receiptSeriesCount" = 1, "receiptBrokenImages" = 0,
        "receiptSkippedFiles" = 0, "archiveStorageKey" = 'private/synthetic.zip',
        "committedAt" = now() WHERE "uploadId" = $1`,
        { bind: [id], transaction }
      );
    });
    await expect(receipt(id)).rejects.toBeDefined();
    await expect(
      run(
        `UPDATE project_imports SET "actorName" = 'other' WHERE "uploadId" = $1`,
        [id]
      )
    ).rejects.toBeDefined();
    await expect(
      run(`DELETE FROM project_import_series WHERE "uploadId" = $1`, [id])
    ).rejects.toBeDefined();
    await expect(
      run(`DELETE FROM project_imports WHERE "uploadId" = $1`, [id])
    ).rejects.toBeDefined();
    await expect(
      run(
        `INSERT INTO project_import_series ("uploadId", "seriesId", disposition)
      VALUES ($1, $2, 'REUSED_ALREADY_MEMBER')`,
        [id, seriesId]
      )
    ).rejects.toBeDefined();
  });

  it('rejects TRUNCATE of immutable intents and receipt rows, including CASCADE', async () => {
    const id = await insert(randomUUID(), 'EXISTING');
    await bindHash(id);
    await db.transaction(async (transaction) => {
      await db.query(
        `INSERT INTO project_import_series ("uploadId", "seriesId", disposition)
         VALUES ($1, $2, 'REUSED_ALREADY_MEMBER')`,
        { bind: [id, seriesId], transaction }
      );
      await db.query(
        `UPDATE project_imports SET state = 'COMMITTED',
         "receiptImportedImages" = 0, "receiptReusedImages" = 1,
         "receiptSeriesCount" = 1, "receiptBrokenImages" = 0,
         "receiptSkippedFiles" = 0, "archiveStorageKey" = 'private/synthetic.zip',
         "committedAt" = now() WHERE "uploadId" = $1`,
        { bind: [id], transaction }
      );
    });
    for (const statement of [
      'TRUNCATE project_import_series',
      'TRUNCATE project_imports CASCADE',
    ]) {
      await expect(run(statement)).rejects.toBeDefined();
    }
    const [row] = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM project_import_series WHERE "uploadId" = $1`,
      { bind: [id], type: QueryTypes.SELECT }
    );
    expect(row.count).toBe(1);
    const [parent] = await db.query<{ state: string }>(
      `SELECT state FROM project_imports WHERE "uploadId" = $1`,
      { bind: [id], type: QueryTypes.SELECT }
    );
    expect(parent.state).toBe('COMMITTED');
  });

  it('requires exact disposition/provenance pairs in SQL and at runtime', async () => {
    const id = await insert();
    expect(validImportSeriesReceipt(null)).toBe(false);
    expect(validImportSeriesReceipt([])).toBe(false);
    const cases = [
      ['CREATED', 'initial', true],
      ['CREATED', 'archive_add', false],
      ['CREATED', null, false],
      ['REUSED_MEMBERSHIP_ADDED', 'archive_add', true],
      ['REUSED_MEMBERSHIP_ADDED', 'initial', false],
      ['REUSED_MEMBERSHIP_ADDED', null, false],
      ['REUSED_ALREADY_MEMBER', null, true],
      ['REUSED_ALREADY_MEMBER', 'initial', false],
      ['REUSED_ALREADY_MEMBER', 'archive_add', false],
    ] as const;
    for (const [disposition, provenance, valid] of cases) {
      const series = { seriesId: randomUUID(), disposition, provenance };
      expect(validImportSeriesReceipt([series as CommittedImportSeries])).toBe(
        valid
      );
      if (valid) {
        const transaction = await db.transaction();
        try {
          await db.query(
            `INSERT INTO project_import_series ("uploadId", "seriesId", disposition, provenance)
             VALUES ($1, $2, $3, $4)`,
            {
              bind: [id, series.seriesId, disposition, provenance],
              transaction,
            }
          );
        } finally {
          await transaction.rollback();
        }
      } else {
        await expect(
          run(
            `INSERT INTO project_import_series ("uploadId", "seriesId", disposition, provenance)
             VALUES ($1, $2, $3, $4)`,
            [id, series.seriesId, disposition, provenance]
          )
        ).rejects.toMatchObject({ parent: { code: '23514' } });
      }
    }
  });

  it('resolves receipt tables from its own schema despite a forged TEMP membership', async () => {
    const unlinkedSeries = randomUUID();
    await run(
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, now(), now())`,
      [
        unlinkedSeries,
        studyId,
        `2.25.${BigInt('0x' + randomBytes(8).toString('hex'))}`,
      ]
    );
    const id = await insert(randomUUID(), 'EXISTING');
    await bindHash(id);
    const configs = await db.query<{ proname: string; proconfig: string[] }>(
      `SELECT proname, proconfig FROM pg_proc
       WHERE proname IN ('project_import_protect', 'project_import_series_immutable', 'project_import_receipt_integrity')
         AND pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)`,
      { bind: [scratch], type: QueryTypes.SELECT }
    );
    expect(configs).toHaveLength(3);
    for (const config of configs)
      expect(config.proconfig?.join(',')).toContain(
        `search_path=pg_catalog, ${scratch}, pg_temp`
      );
    await expect(
      db.transaction(async (transaction) => {
        await db.query(
          `CREATE TEMP TABLE project_series ("projectId" uuid, "seriesId" uuid) ON COMMIT DROP`,
          { transaction }
        );
        await db.query(
          `INSERT INTO pg_temp.project_series ("projectId", "seriesId") VALUES ($1, $2)`,
          { bind: [projectId, unlinkedSeries], transaction }
        );
        await db.query(
          `INSERT INTO project_import_series ("uploadId", "seriesId", disposition)
           VALUES ($1, $2, 'REUSED_ALREADY_MEMBER')`,
          { bind: [id, unlinkedSeries], transaction }
        );
        await db.query(
          `UPDATE project_imports SET state = 'COMMITTED',
           "receiptImportedImages" = 0, "receiptReusedImages" = 1,
           "receiptSeriesCount" = 1, "receiptBrokenImages" = 0,
           "receiptSkippedFiles" = 0, "archiveStorageKey" = 'private/synthetic.zip',
           "committedAt" = now() WHERE "uploadId" = $1`,
          { bind: [id], transaction }
        );
      })
    ).rejects.toThrow(
      /Project import receipt has unlinked or wrong-patient Series/
    );
    const [actual] = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ${sqlName(scratch)}.project_series
       WHERE "projectId" = $1 AND "seriesId" = $2`,
      { bind: [projectId, unlinkedSeries], type: QueryTypes.SELECT }
    );
    expect(actual.count).toBe(0);
  });

  it('rejects a receipt for a Series without project membership', async () => {
    const id = await insert(randomUUID(), 'EXISTING');
    await bindHash(id);
    await expect(
      db.transaction(async (transaction) => {
        await db.query(
          `INSERT INTO project_import_series ("uploadId", "seriesId", disposition)
        VALUES ($1, $2, 'REUSED_ALREADY_MEMBER')`,
          { bind: [id, randomUUID()], transaction }
        );
        await db.query(
          `UPDATE project_imports SET state = 'COMMITTED',
        "receiptImportedImages" = 0, "receiptReusedImages" = 1,
        "receiptSeriesCount" = 1, "receiptBrokenImages" = 0,
        "receiptSkippedFiles" = 0, "archiveStorageKey" = 'private/synthetic.zip',
        "committedAt" = now() WHERE "uploadId" = $1`,
          { bind: [id], transaction }
        );
      })
    ).rejects.toThrow(
      /Project import receipt has unlinked or wrong-patient Series/
    );
  });

  it('serializes cancellation and expiry against hash binding', async () => {
    const id = await insert();
    const first = await db.transaction();
    let committed = false;
    try {
      await db.query(
        `SELECT 1 FROM project_imports WHERE "uploadId" = $1 FOR UPDATE`,
        { bind: [id], transaction: first }
      );
      const pending = run(
        `UPDATE project_imports SET state = 'EXPIRED' WHERE "uploadId" = $1`,
        [id]
      );
      let settled = false;
      pending
        .finally(() => {
          settled = true;
        })
        .catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      await first.commit();
      committed = true;
      await pending;
      await expect(bindHash(id)).rejects.toBeDefined();
      await expect(
        run(
          `UPDATE project_imports SET state = 'CANCELLED' WHERE "uploadId" = $1`,
          [id]
        )
      ).rejects.toBeDefined();
    } finally {
      if (!committed) await first.rollback();
    }
  });

  it('re-reads terminal state under the close row lock after a concurrent transition', async () => {
    const id = await insert();
    const first = await db.transaction();
    let committed = false;
    try {
      await db.query(
        `UPDATE project_imports SET state = 'CANCELLED' WHERE "uploadId" = $1`,
        { bind: [id], transaction: first }
      );
      const pending = closeProjectImportIntent(db, id, 'EXPIRED');
      let waitingQuery = '';
      for (let attempt = 0; attempt < 50 && !waitingQuery; attempt += 1) {
        const waiting = await db.query<{ query: string }>(
          `SELECT query FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND application_name = $1
             AND query LIKE '%project_imports%'
           ORDER BY query LIMIT 1`,
          { bind: [scratch], type: QueryTypes.SELECT }
        );
        waitingQuery = waiting[0]?.query ?? '';
        if (!waitingQuery)
          await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await first.commit();
      committed = true;
      const outcome = await pending.then(
        (value) => ({ value }),
        (error: Error) => ({ error: error.message })
      );
      expect(waitingQuery).toMatch(
        /SELECT state FROM project_imports.*FOR UPDATE/i
      );
      expect(outcome).toEqual({ value: false });
      const [row] = await db.query<{ state: string }>(
        `SELECT state FROM project_imports WHERE "uploadId" = $1`,
        { bind: [id], type: QueryTypes.SELECT }
      );
      expect(row.state).toBe('CANCELLED');
    } finally {
      if (!committed) await first.rollback();
    }
  });
});
