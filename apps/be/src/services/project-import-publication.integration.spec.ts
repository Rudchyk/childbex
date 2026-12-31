/** #101.3E.3B: synthetic files and isolated, migrated PostgreSQL schemas only. */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryTypes, Sequelize, type Transaction } from 'sequelize';
import { PatientImageReviewVoteTypes as Vote } from '@libs/schemas';
import type { Ctx } from '../api/v1/lib/types';
import type { ProjectImportAttributes } from '../db/models/ProjectImport.model';
import { migrateUp } from '../db/migrator';
import {
  assertCanonicalSuiteReady,
  createOperationOwnedScratch,
  dropOperationOwnedScratch,
  verifyOperationWorker,
} from '../db/test/legacy-scratch-schema';
import { buildZip, makeSyntheticDicom } from './archive/__fixtures__/synthetic';
import { buildSeriesManifests } from './strict-import/manifest';
import {
  hashStableFile,
  classifyStrictFile,
} from './strict-import/strict-dicom';
import {
  resolveStrictIdentity,
  type ValidatedImportPlan,
} from './strict-import/identity-plan';
import {
  publishProjectImportInternal,
  PublicationFailure,
  type PublicationPlacementEvidence,
} from './project-import-publication.service';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const schemaName = () => `childbex_scratch_publish_${randomBytes(8).toString('hex')}`;
const gateway = () => {
  if (!/microsoft/i.test(os.release())) return undefined;
  const row = readFileSync('/proc/net/route', 'utf8')
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .find((fields) => fields[1] === '00000000');
  return row?.[2]
    .match(/../g)
    ?.reverse()
    .map((byte) => parseInt(byte, 16))
    .join('.');
};
const assertUrl = (value: string) => {
  const parsed = new URL(value);
  const allowed = ['localhost', '127.0.0.1', '[::1]'];
  const host = gateway();
  if (host && process.env.CHILDBEX_TEST_WSL_HOST === host) allowed.push(host);
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    parsed.pathname !== '/childbex_test' ||
    !allowed.includes(parsed.hostname) ||
    (parsed.port && parsed.port !== '5432') ||
    parsed.search ||
    parsed.hash
  )
    throw Error('Unsafe test database');
};

jest.setTimeout(120_000);
suite('project import publication (isolated PostgreSQL)', () => {
  let admin: Sequelize;
  let db: Sequelize;
  let schema: string;
  let root: string;
  let created = false;
  const actorId = 'synthetic-admin';
  const ctx = (id = actorId, adminRole = true) =>
    ({
      req: {
        kauth: {
          grant: {
            access_token: {
              content: {
                sub: id,
                resource_access: {
                  dashboard: { roles: adminRole ? ['admin'] : [] },
                },
              },
            },
          },
        },
      },
    } as unknown as Ctx);
  const sql = (query: string, bind: unknown[] = []) =>
    db.query(query, { bind });
  const count = async (table: string) => {
    if (
      ![
        'patients',
        'studies',
        'series',
        'patients_images',
        'project_series',
        'project_import_series',
        'series_review_completions',
      ].includes(table)
    )
      throw Error('Unsafe table');
    const [row] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table}`,
      { type: QueryTypes.SELECT }
    );
    return row.n;
  };
  const projectId = randomUUID();
  const existingPatientId = randomUUID();
  let serverAddress = '';
  const archiveRoot = () => path.join(root, 'archives');
  const uploadsRoot = () => path.join(root, 'uploads');
  const stagedRoot = () => path.join(root, 'staged');

  beforeAll(async () => {
    assertCanonicalSuiteReady();
    assertUrl(url as string);
    admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    const [identity] = await admin.query<{
      db: string;
      version: string;
      port: number;
      address: string;
    }>(
      `SELECT current_database() AS db, current_setting('server_version') AS version,
       inet_server_port()::int AS port, host(inet_server_addr()) AS address`,
      { type: QueryTypes.SELECT }
    );
    if (
      identity.db !== 'childbex_test' ||
      identity.version !== '17.4' ||
      identity.port !== 5432
    )
      throw Error('Unexpected PostgreSQL target');
    serverAddress = identity.address;
  });
  beforeEach(async () => {
    schema = schemaName();
    root = await mkdtemp(path.join(os.tmpdir(), 'childbex-publish-'));
    await Promise.all([
      mkdir(archiveRoot()),
      mkdir(uploadsRoot()),
      mkdir(stagedRoot()),
    ]);
    await createOperationOwnedScratch(admin, schema);
    created = true;
    db = new Sequelize(url as string, {
      logging: false,
      dialectOptions: {
        options: `-c search_path=${schema} -c application_name=${schema}`,
      },
      pool: { max: 2, min: 0 },
    });
    await verifyOperationWorker(db, schema);
    const [current] = await db.query<{ name: string }>(
      'SELECT current_schema() AS name',
      { type: QueryTypes.SELECT }
    );
    if (current.name !== schema) throw Error('Scratch search path failed');
    await sql('CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)');
    await migrateUp(db);
    await sql(
      `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
      VALUES ($1,'synthetic-publish','Synthetic Publish',now(),now())`,
      [projectId]
    );
    await sql(
      `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
      VALUES ($1,'Synthetic Existing','synthetic-existing','synthetic','Synthetic',now(),now())`,
      [existingPatientId]
    );
  });
  afterEach(async () => {
    try {
      if (db) await db.close();
      if (created) {
        await dropOperationOwnedScratch(admin, schema);
        created = false;
        const [row] = await admin.query<{ exists: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists',
          { bind: [schema], type: QueryTypes.SELECT }
        );
        expect(row.exists).toBe(false);
      }
    } finally {
      if (root) await rm(root, { recursive: true, force: true });
    }
  });
  afterAll(async () => {
    if (admin) await admin.close();
  });

  const prepare = async (
    options: {
      target?: 'NEW' | 'EXISTING';
      member?: boolean;
      existing?: boolean;
      second?: boolean;
      broken?: boolean;
      expiry?: Date;
    } = {}
  ) => {
    const target = options.target ?? 'NEW';
    const patientId = target === 'NEW' ? randomUUID() : existingPatientId;
    const first = makeSyntheticDicom();
    const second = makeSyntheticDicom({
      instance: 2,
      attributes: { SeriesInstanceUID: '2.25.913099' },
    });
    const broken = makeSyntheticDicom({ instance: 3, pixelDataBytes: 4 });
    const bytes = [
      first,
      ...(options.second ? [second] : []),
      ...(options.broken ? [broken] : []),
    ];
    const archivePath = path.join(archiveRoot(), `${randomUUID()}.zip`);
    await writeFile(
      archivePath,
      buildZip(bytes.map((data, i) => ({ name: `synthetic-${i}.dcm`, data })))
    );
    const archive = await hashStableFile(archivePath);
    const uploadId = randomUUID();
    await sql(
      `INSERT INTO project_imports
      ("uploadId", "storageId", "projectId", "actorId", "actorName", "targetKind", "patientId",
       "newPatientName", "declaredSize", "archiveExtension", state, "expiresAt")
      VALUES ($1,$2,$3,$4,'Synthetic Admin',$5,$6,$7,$8,'.zip','PENDING',$9)`,
      [
        uploadId,
        randomUUID(),
        projectId,
        actorId,
        target,
        patientId,
        target === 'NEW' ? 'Synthetic New' : null,
        archive.byteLength,
        options.expiry ?? new Date(Date.now() + 3600_000),
      ]
    );
    await sql(
      `UPDATE project_imports SET state = 'HASH_BOUND', "archiveSha256" = $2,
      "hashBoundAt" = now() WHERE "uploadId" = $1`,
      [uploadId, archive.sha256]
    );
    const images = [];
    const placed: PublicationPlacementEvidence['files'][number][] = [];
    for (let i = 0; i < bytes.length; i++) {
      const stage = path.join(stagedRoot(), `${i}.dcm`);
      await writeFile(stage, bytes[i]);
      const candidate = await classifyStrictFile(stage, stagedRoot());
      if (candidate.kind !== 'IMAGE')
        throw Error('Synthetic fixture is not DICOM');
      images.push(candidate.instance);
      if (!options.existing || i > 0) {
        const targetPath = path.join(uploadsRoot(), `${randomUUID()}.dcm`);
        await copyFile(stage, targetPath);
        placed.push({
          sopInstanceUid: candidate.instance.sopInstanceUid,
          source: `/uploads/${path.basename(targetPath)}`,
          fileSha256: candidate.instance.fileSha256,
          byteLength: candidate.instance.byteLength,
        });
      }
    }
    const built = buildSeriesManifests(images);
    if (options.existing) {
      const seriesId = randomUUID();
      const studyId = randomUUID();
      await sql(
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
        VALUES ($1,$2,$3,now(),now())`,
        [studyId, patientId, built[0].manifest.studyInstanceUid]
      );
      await sql(
        `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
        VALUES ($1,$2,$3,now(),now())`,
        [seriesId, studyId, built[0].manifest.seriesInstanceUid]
      );
      const entry = built[0].manifest.instances[0];
      const targetPath = path.join(uploadsRoot(), `${randomUUID()}.dcm`);
      await writeFile(targetPath, first);
      placed.push({
        sopInstanceUid: entry.sopInstanceUid,
        source: `/uploads/${path.basename(targetPath)}`,
        fileSha256: entry.fileSha256,
        byteLength: entry.byteLength,
      });
      await sql(
        `INSERT INTO patients_images (id, source, "seriesId", "sopInstanceUid", "studyInstanceUid",
        "seriesInstanceUid", "fileSha256", "fileSize", rows, columns, "pixelSpacing",
        "imageOrientationPatient", "imagePositionPatient", "createdAt", "updatedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,4,4,'{0.5,0.5}','{1,0,0,0,1,0}','{0,0,1}',now(),now())`,
        [
          randomUUID(),
          `/uploads/${path.basename(targetPath)}`,
          seriesId,
          entry.sopInstanceUid,
          built[0].manifest.studyInstanceUid,
          built[0].manifest.seriesInstanceUid,
          entry.fileSha256,
          entry.byteLength,
        ]
      );
      if (options.member)
        await sql(
          `INSERT INTO project_series
        ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
        VALUES ($1,$2,'synthetic','Synthetic',now(),'initial')`,
          [projectId, seriesId]
        );
    }
    const [binding] = await db.query<ProjectImportAttributes>(
      'SELECT * FROM project_imports WHERE "uploadId" = $1',
      { bind: [uploadId], type: QueryTypes.SELECT }
    );
    // Existing target must have at least one membership to be visible. For an unlinked reuse,
    // seed an unrelated linked Series in the same patient.
    if (target === 'EXISTING' && !options.member) {
      const sid = randomUUID(),
        tid = randomUUID();
      await sql(
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
        VALUES ($1,$2,'2.25.913091',now(),now())`,
        [tid, patientId]
      );
      await sql(
        `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
        VALUES ($1,$2,'2.25.913092',now(),now())`,
        [sid, tid]
      );
      await sql(
        `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
        VALUES ($1,$2,'synthetic','Synthetic',now(),'initial')`,
        [projectId, sid]
      );
    }
    const series = await resolveStrictIdentity(
      db,
      binding,
      actorId,
      built,
      new Date(),
      uploadsRoot()
    );
    const plan: ValidatedImportPlan = {
      uploadId,
      projectId,
      actorId,
      targetKind: target,
      patientId,
      archiveSha256: archive.sha256,
      archiveSize: archive.byteLength,
      archiveExtension: '.zip',
      intentState: 'HASH_BOUND',
      series,
      diagnostics: {
        duplicateFiles: 0,
        nonDicomFiles: 0,
        excludedDicomdir: 0,
        trackableBroken: options.broken ? 1 : 0,
        missingPatientId: 0,
        missingIssuer: 0,
        differingNames: false,
        undecodablePatientNames: 0,
      },
      revalidateAtPublication: true,
    };
    const evidence: PublicationPlacementEvidence = {
      uploadId,
      projectId,
      patientId,
      archiveSha256: archive.sha256,
      archiveSize: archive.byteLength,
      archivePath,
      archiveStorageKey: `private/${uploadId}`,
      recoveryId: randomUUID(),
      skippedFiles: 0,
      brokenImages: options.broken ? 1 : 0,
      manifests: series.map((item) => item.manifest),
      files: placed,
    };
    const publish = (
      overrides: Partial<
        Parameters<typeof publishProjectImportInternal>[0]
      > = {}
    ) =>
      publishProjectImportInternal({
        ctx: ctx(),
        plan,
        db,
        schema,
        stagedRoot: stagedRoot(),
        archiveRoot: archiveRoot(),
        uploadsRoot: uploadsRoot(),
        placement: { verify: async () => evidence },
        ...overrides,
      });
    return { plan, evidence, publish };
  };

  it('creates NEW Patient, physical hierarchy, Images, membership and receipt atomically', async () => {
    const fixture = await prepare({ second: true, broken: true });
    const receipt = await fixture.publish();
    expect(receipt.replay).toBe(false);
    expect(receipt.importedImages).toBe(3);
    expect(receipt.brokenImages).toBe(1);
    expect(receipt.series).toHaveLength(2);
    expect(await count('patients')).toBe(2);
    expect(await count('project_series')).toBe(2);
    expect(await count('patients_images')).toBe(3);
    const usable = await db.query<{
      rows: number | null;
      columns: number | null;
      pixelSpacing: number[] | null;
      imageOrientationPatient: number[] | null;
      imagePositionPatient: number[] | null;
    }>(
      `SELECT rows, columns, "pixelSpacing", "imageOrientationPatient", "imagePositionPatient"
       FROM patients_images WHERE NOT "isBrocken"`,
      { type: QueryTypes.SELECT }
    );
    expect(usable).toHaveLength(2);
    for (const image of usable) {
      expect(image.rows).toBeGreaterThan(0);
      expect(image.columns).toBeGreaterThan(0);
      expect(image.pixelSpacing).toHaveLength(2);
      expect(image.imageOrientationPatient).toHaveLength(6);
      expect(image.imagePositionPatient).toHaveLength(3);
    }
    expect(await count('project_import_series')).toBe(2);
    const [intent] = await db.query<{ state: string }>(
      'SELECT state FROM project_imports',
      { type: QueryTypes.SELECT }
    );
    expect(intent.state).toBe('COMMITTED');
    const replay = await fixture.publish();
    expect(replay).toMatchObject({
      ...receipt,
      series: expect.arrayContaining(receipt.series),
      replay: true,
    });
    expect(await count('patients_images')).toBe(3);
  });

  it('creates a new Series for an authorized EXISTING Patient', async () => {
    const fixture = await prepare({ target: 'EXISTING' });
    const receipt = await fixture.publish();
    expect(receipt.series[0].disposition).toBe('CREATED');
    expect(await count('patients')).toBe(1);
    expect(await count('patients_images')).toBe(1);
  });

  it.each([false, true])(
    'reuses complete existing Series (already member: %s) without Image writes',
    async (member) => {
      const fixture = await prepare({
        target: 'EXISTING',
        existing: true,
        member,
      });
      const before = await count('patients_images');
      const receipt = await fixture.publish();
      expect(receipt.series[0].disposition).toBe(
        member ? 'REUSED_ALREADY_MEMBER' : 'REUSED_MEMBERSHIP_ADDED'
      );
      expect(receipt.series[0].provenance).toBe(member ? null : 'archive_add');
      expect(await count('patients_images')).toBe(before);
      expect(await count('project_import_series')).toBe(1);
    }
  );

  it('rolls back all prior effects when a later membership insert fails', async () => {
    const fixture = await prepare({ second: true });
    await db.query(`CREATE FUNCTION fail_second_membership() RETURNS trigger AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM project_series WHERE "projectId" = NEW."projectId") THEN
          RAISE EXCEPTION 'synthetic later failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await sql(`CREATE TRIGGER fail_second_membership_trigger BEFORE INSERT ON project_series
      FOR EACH ROW EXECUTE FUNCTION fail_second_membership()`);
    await expect(fixture.publish()).rejects.toBeInstanceOf(PublicationFailure);
    expect(await count('patients_images')).toBe(0);
    expect(await count('patients')).toBe(1);
    expect(await count('studies')).toBe(0);
    expect(await count('series')).toBe(0);
    expect(await count('project_series')).toBe(0);
    expect(await count('project_import_series')).toBe(0);
    const [row] = await db.query<{ state: string }>(
      'SELECT state FROM project_imports',
      { type: QueryTypes.SELECT }
    );
    expect(row.state).toBe('HASH_BOUND');
  });

  it('rejects placement mismatch and wrong actor before writes', async () => {
    const fixture = await prepare();
    await expect(fixture.publish({ ctx: ctx('wrong') })).rejects.toThrow();
    const bad = { ...fixture.evidence, archiveSha256: '0'.repeat(64) };
    await expect(
      fixture.publish({ placement: { verify: async () => bad } })
    ).rejects.toMatchObject({ code: 'INVALID_PLACEMENT' });
    expect(await count('project_import_series')).toBe(0);
    expect(await count('patients')).toBe(1);
  });

  it('serializes two completions of the same upload and returns one stored receipt', async () => {
    const fixture = await prepare();
    const [first, second] = await Promise.all([
      fixture.publish(),
      fixture.publish(),
    ]);
    expect([first.replay, second.replay].sort()).toEqual([false, true]);
    expect(await count('patients_images')).toBe(1);
    expect(await count('project_import_series')).toBe(1);
  });

  it('rejects stale membership without changing disposition', async () => {
    const fixture = await prepare({ target: 'EXISTING', existing: true });
    const [row] = await db.query<{ id: string }>(
      'SELECT id FROM series WHERE "seriesInstanceUid" = $1',
      {
        bind: [fixture.plan.series[0].manifest.seriesInstanceUid],
        type: QueryTypes.SELECT,
      }
    );
    await sql(
      `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
      VALUES ($1,$2,'synthetic','Synthetic',now(),'initial')`,
      [projectId, row.id]
    );
    await expect(fixture.publish()).rejects.toMatchObject({
      code: 'STALE_PLAN',
    });
    expect(await count('project_import_series')).toBe(0);
    expect(await count('patients_images')).toBe(1);
  });

  it('rejects a stale physical-first append after waiting for the direct writer', async () => {
    const fixture = await prepare({ target: 'EXISTING', existing: true });
    const [series] = await db.query<{ id: string }>(
      'SELECT id FROM series WHERE "seriesInstanceUid"=$1',
      {
        bind: [fixture.plan.series[0].manifest.seriesInstanceUid],
        type: QueryTypes.SELECT,
      }
    );
    const extraFile = path.join(uploadsRoot(), `${randomUUID()}.dcm`);
    await writeFile(extraFile, makeSyntheticDicom({ instance: 2 }));
    const extra = await classifyStrictFile(extraFile, uploadsRoot());
    if (extra.kind !== 'IMAGE') throw Error('Synthetic append must classify');
    const writer = await db.transaction();
    let committed = false;
    try {
      await db.query(
        `INSERT INTO patients_images
        (id,source,"seriesId","sopInstanceUid","studyInstanceUid","seriesInstanceUid",
         "fileSha256","fileSize","createdAt","updatedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now())`,
        {
          bind: [
            randomUUID(),
            `/uploads/${path.basename(extraFile)}`,
            series.id,
            extra.instance.sopInstanceUid,
            extra.instance.studyInstanceUid,
            extra.instance.seriesInstanceUid,
            extra.instance.fileSha256,
            extra.instance.byteLength,
          ],
          transaction: writer,
        }
      );
      const [holder] = await db.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
        { transaction: writer, type: QueryTypes.SELECT }
      );
      const pending = fixture.publish();
      pending.catch(() => undefined);
      let observed = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [row] = await admin.query<{ blocked: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM pg_stat_activity a
           WHERE a.application_name=$1 AND a.pid<>$2
             AND $2=ANY(pg_blocking_pids(a.pid))) AS blocked`,
          { bind: [schema, holder.pid], type: QueryTypes.SELECT }
        );
        if (row.blocked) {
          observed = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await writer.commit();
      committed = true;
      expect(observed).toBe(true);
      await expect(pending).rejects.toMatchObject({
        code: 'IDENTITY_CONFLICT',
      });
      expect(await count('patients_images')).toBe(2);
      expect(await count('project_import_series')).toBe(0);
      expect(
        (
          await db.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM project_series WHERE "seriesId"=$1',
            { bind: [series.id], type: QueryTypes.SELECT }
          )
        )[0].n
      ).toBe(0);
    } finally {
      if (!committed) await writer.rollback();
    }
  });

  it('rejects an inactive Project and an active global review freeze', async () => {
    const fixture = await prepare();
    await sql(
      `UPDATE research_projects SET status = 'ARCHIVED' WHERE id = $1`,
      [projectId]
    );
    await expect(fixture.publish()).rejects.toMatchObject({
      code: 'INACTIVE_PROJECT',
    });
    await sql(`UPDATE research_projects SET status = 'ACTIVE' WHERE id = $1`, [
      projectId,
    ]);
    await sql(
      `INSERT INTO review_freezes (id, scope, reason, "frozenById", "frozenByName", "frozenAt")
      VALUES ($1,'global','synthetic','synthetic','Synthetic',now())`,
      [randomUUID()]
    );
    await expect(fixture.publish()).rejects.toMatchObject({
      code: 'REVIEW_FROZEN',
    });
    expect(await count('project_import_series')).toBe(0);
  });

  it('uses the post-lock database clock for an expired intent', async () => {
    const fixture = await prepare({ expiry: new Date(Date.now() + 2000) });
    for (;;) {
      const [clock] = await db.query<{ due: boolean }>(
        'SELECT "expiresAt" <= clock_timestamp() AS due FROM project_imports WHERE "uploadId" = $1',
        { bind: [fixture.plan.uploadId], type: QueryTypes.SELECT }
      );
      if (clock.due) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await expect(fixture.publish()).rejects.toMatchObject({
      code: 'EXPIRED_INTENT',
    });
    expect(await count('patients')).toBe(1);
    expect(await count('project_import_series')).toBe(0);
  });

  it('treats lost COMMIT acknowledgement as unknown and replays the durable receipt', async () => {
    const fixture = await prepare();
    const uncertainDb = new Proxy(db, {
      get(target, key) {
        if (key === 'transaction')
          return async (...args: unknown[]) => {
            const invoke = target.transaction.bind(target) as (
              ...parameters: unknown[]
            ) => Promise<unknown>;
            if (typeof args[1] === 'function') return invoke(...args);
            const transaction = (await invoke(...args)) as Transaction;
            const commit = transaction.commit.bind(transaction);
            transaction.commit = async () => {
              await commit();
              throw Error('Synthetic acknowledgement loss after COMMIT');
            };
            return transaction;
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(fixture.publish({ db: uncertainDb })).rejects.toMatchObject({
      code: 'UNKNOWN_COMMIT_OUTCOME',
    });
    expect(await count('patients_images')).toBe(1);
    expect(await count('project_import_series')).toBe(1);
    const replay = await fixture.publish();
    expect(replay.replay).toBe(true);
    expect(await count('patients_images')).toBe(1);
  });

  it.each([
    'vote-create',
    'vote-patch',
    'vote-bulk',
    'review-complete',
    'review-complete-publication-first',
    'project-vote-create',
    'project-vote-patch',
    'project-vote-bulk',
    'project-review-complete',
  ] as const)(
    'serializes actual %s service against publication without losing evidence',
    async (mode) => {
      const publicationFirst = mode === 'review-complete-publication-first';
      const fixture = await prepare({
        target: 'EXISTING',
        existing: true,
        member: true,
      });
      const seriesPlan = fixture.plan.series[0];
      if (seriesPlan.disposition === 'NEW_SERIES')
        throw Error('Expected existing Series');
      const seriesId = seriesPlan.existingSeriesId;
      const studyId = seriesPlan.existingStudyId;
      const [image] = await db.query<{ id: string }>(
        'SELECT id FROM patients_images WHERE "seriesId"=$1',
        { bind: [seriesId], type: QueryTypes.SELECT }
      );
      const parsed = new URL(url as string);
      const keys = [
        'DB_USER',
        'DB_PASS',
        'DB_HOST',
        'DB_NAME',
        'PGOPTIONS',
        'KEYCLOAK_CLIENT',
      ] as const;
      const previous = Object.fromEntries(
        keys.map((key) => [key, process.env[key]])
      );
      process.env.DB_USER = decodeURIComponent(parsed.username);
      process.env.DB_PASS = decodeURIComponent(parsed.password);
      process.env.DB_HOST = serverAddress;
      process.env.DB_NAME = 'childbex_test';
      process.env.PGOPTIONS = `-c search_path=${schema} -c application_name=${schema}`;
      process.env.KEYCLOAK_CLIENT = 'dashboard';
      let clinicalDb: Sequelize | undefined;
      try {
        let review!: typeof import('./review.service');
        let project!: typeof import('./project-review.service');
        let imageSetRevision!: typeof import('./series-review').imageSetRevision;
        jest.isolateModules(() => {
          clinicalDb = (
            require('../db/sequelize') as typeof import('../db/sequelize')
          ).sequelize;
          review =
            require('./review.service') as typeof import('./review.service');
          project =
            require('./project-review.service') as typeof import('./project-review.service');
          imageSetRevision = (
            require('./series-review') as typeof import('./series-review')
          ).imageSetRevision;
        });
        if (!clinicalDb) throw Error('Clinical database was not initialized');
        await verifyOperationWorker(clinicalDb, schema);
        const [binding] = await clinicalDb.query<{
          database: string;
          schema: string;
        }>(
          'SELECT current_database() AS database, current_schema() AS schema',
          { type: QueryTypes.SELECT }
        );
        expect(binding).toEqual({ database: 'childbex_test', schema });
        const reviewer = { id: 'synthetic-doctor', name: 'Synthetic Doctor' };
        const doctorCtx = {
          req: {
            kauth: {
              grant: {
                access_token: {
                  content: {
                    sub: reviewer.id,
                    name: reviewer.name,
                    realm_access: { roles: ['doctor'] },
                  },
                },
              },
            },
          },
        } as unknown as Ctx;
        const context = {
          projectId,
          patientId: existingPatientId,
          studyId,
          seriesId,
        };
        let voteId: string | undefined;
        if (mode === 'vote-patch') {
          voteId = (
            await review.castVote(image.id, reviewer, {
              vote: Vote.NORMAL,
              expected: { voteId: null, revision: null },
            })
          ).id;
        }
        if (mode === 'project-vote-patch') {
          voteId = (
            await project.createProjectVote(doctorCtx, context, image.id, {
              vote: Vote.NORMAL,
              expected: { voteId: null, revision: null },
            })
          ).id;
        }
        const original = (
          clinicalDb as unknown as {
            query: (...args: unknown[]) => Promise<unknown>;
          }
        ).query;
        const clinicalSql: string[] = [];
        const clinicalKeys: { index: number; key: number; sql: string }[] = [];
        let release!: () => void;
        const pause = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered!: (pid: number) => void;
        const holding = new Promise<number>((resolve) => {
          entered = resolve;
        });
        let paused = false;
        (
          clinicalDb as unknown as {
            query: (...args: unknown[]) => Promise<unknown>;
          }
        ).query = async (...args) => {
          const result = await original.apply(clinicalDb, args);
          const text =
            typeof args[0] === 'string'
              ? args[0]
              : (args[0] as { query?: string } | undefined)?.query ?? '';
          clinicalSql.push(text);
          const key = (
            args[1] as { replacements?: { key?: number } } | undefined
          )?.replacements?.key;
          if (typeof key === 'number')
            clinicalKeys.push({
              index: clinicalSql.length - 1,
              key,
              sql: text,
            });
          if (
            !publicationFirst &&
            !paused &&
            /patients_images/i.test(text) &&
            /FOR NO KEY UPDATE/i.test(text)
          ) {
            paused = true;
            const transaction = (
              args[1] as { transaction?: Transaction } | undefined
            )?.transaction;
            const rows = (await original.call(
              clinicalDb,
              'SELECT pg_backend_pid() AS pid',
              {
                transaction,
                type: QueryTypes.SELECT,
              }
            )) as { pid: number }[];
            entered(rows[0].pid);
            await pause;
          }
          return result;
        };
        const operation = () => {
          switch (mode) {
            case 'vote-create':
              return review.castVote(image.id, reviewer, {
                vote: Vote.ABNORMAL,
                expected: { voteId: null, revision: null },
              });
            case 'vote-patch':
              return review.changeOwnVote(
                image.id,
                voteId as string,
                reviewer,
                {
                  vote: Vote.ABNORMAL,
                  expected: { voteId: voteId as string, revision: 1 },
                }
              );
            case 'vote-bulk':
              return review.castBulkVote(
                existingPatientId,
                seriesId,
                reviewer,
                [image.id],
                Vote.ABNORMAL,
                [{ imageId: image.id, voteId: null, revision: null }]
              );
            case 'review-complete':
            case 'review-complete-publication-first':
              return review.completeSeriesReview(
                existingPatientId,
                seriesId,
                reviewer,
                [image.id]
              );
            case 'project-vote-create':
              return project.createProjectVote(doctorCtx, context, image.id, {
                vote: Vote.ABNORMAL,
                expected: { voteId: null, revision: null },
              });
            case 'project-vote-patch':
              return project.patchProjectVote(
                doctorCtx,
                context,
                image.id,
                voteId as string,
                {
                  vote: Vote.ABNORMAL,
                  expected: { voteId: voteId as string, revision: 1 },
                }
              );
            case 'project-vote-bulk':
              return project.bulkProjectVotes(doctorCtx, context, {
                imageIds: [image.id],
                vote: Vote.ABNORMAL,
                expected: [{ imageId: image.id, voteId: null, revision: null }],
              });
            case 'project-review-complete':
              return project.completeProjectSeries(doctorCtx, context, {
                presentedImageIds: [image.id],
                expectedImageSetRevision: imageSetRevision([image.id]),
              });
          }
        };
        let clinical!: Promise<unknown>;
        let publication: ReturnType<typeof fixture.publish> | undefined;
        if (publicationFirst) {
          const publicationHost = db as unknown as {
            query: (...args: unknown[]) => Promise<unknown>;
          };
          const publicationQuery = publicationHost.query;
          let resumePublication!: () => void;
          const pausePublication = new Promise<void>((resolve) => {
            resumePublication = resolve;
          });
          let enteredPublication!: (pid: number) => void;
          const holdingPublication = new Promise<number>((resolve) => {
            enteredPublication = resolve;
          });
          let held = false;
          publicationHost.query = async (...args) => {
            const result = await publicationQuery.apply(db, args);
            const text = typeof args[0] === 'string' ? args[0] : '';
            if (!held && /FROM series WHERE id = \$1 FOR UPDATE/i.test(text)) {
              held = true;
              const transaction = (
                args[1] as { transaction?: Transaction } | undefined
              )?.transaction;
              const rows = (await publicationQuery.call(
                db,
                'SELECT pg_backend_pid() AS pid',
                { transaction, type: QueryTypes.SELECT }
              )) as { pid: number }[];
              enteredPublication(rows[0].pid);
              await pausePublication;
            }
            return result;
          };
          publication = fixture.publish();
          publication.catch(() => undefined);
          try {
            await Promise.race([
              holdingPublication,
              publication.then(() => {
                throw Error('Publication did not acquire a Series lock');
              }),
            ]);
            clinical = operation();
            clinical.catch(() => undefined);
            await expect(clinical).rejects.toMatchObject({
              code: 'DICOM_PERSISTENCE_BUSY',
              status: 409,
            });
            expect(await count('series_review_completions')).toBe(0);
            expect(
              clinicalSql.some(
                (sql) =>
                  /patients_images/i.test(sql) && /FOR NO KEY UPDATE/i.test(sql)
              )
            ).toBe(false);
          } finally {
            resumePublication();
            publicationHost.query = publicationQuery;
          }
        } else {
          clinical = operation();
          clinical.catch(() => undefined);
          try {
            const holderPid = await Promise.race([
              holding,
              clinical.then(() => {
                throw Error('Clinical service did not acquire an Image lock');
              }),
            ]);
            publication = fixture.publish();
            publication.catch(() => undefined);
            let blocked = false;
            for (let attempt = 0; attempt < 400; attempt++) {
              const [state] = await admin.query<{ blocked: boolean }>(
                `SELECT EXISTS(SELECT 1 FROM pg_stat_activity a
                 WHERE a.application_name=$1 AND a.pid<>$2
                   AND $2=ANY(pg_blocking_pids(a.pid))) AS blocked`,
                { bind: [schema, holderPid], type: QueryTypes.SELECT }
              );
              if (state.blocked) {
                blocked = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            expect(blocked).toBe(true);
          } finally {
            release();
          }
        }
        if (!publication) throw Error('Publication did not start');
        const [clinicalResult, publicationResult] = await Promise.allSettled([
          clinical,
          publication,
        ]);
        if (clinicalResult.status === 'rejected') {
          if (!publicationFirst) throw clinicalResult.reason;
          expect(clinicalResult.reason).toMatchObject({
            code: 'DICOM_PERSISTENCE_BUSY',
            status: 409,
          });
        }
        if (publicationResult.status === 'rejected') {
          // A deadlock must never erase the completed clinical operation or
          // leave any partial publication effect.
          const [completion] = await db.query<{ total: number }>(
            'SELECT count(*)::int AS total FROM series_review_completions',
            { type: QueryTypes.SELECT }
          );
          const [intent] = await db.query<{ state: string }>(
            'SELECT state FROM project_imports WHERE "uploadId"=$1',
            { bind: [fixture.plan.uploadId], type: QueryTypes.SELECT }
          );
          if (mode === 'review-complete') expect(completion.total).toBe(1);
          expect(intent.state).toBe('HASH_BOUND');
          expect(await count('project_import_series')).toBe(0);
          expect(await count('patients_images')).toBe(1);
          if (
            mode === 'review-complete' &&
            !publicationFirst &&
            (publicationResult.reason as { code?: string })?.code ===
              'KNOWN_ROLLBACK'
          )
            throw Error('E42_EARLY_LOCK_ROLLBACK: KNOWN_ROLLBACK');
          throw publicationResult.reason;
        }
        const receipt = publicationResult.value;
        if (mode === 'review-complete') {
          const freezeLock =
            clinicalKeys.find(
              (query) =>
                query.key === 4_352_002 &&
                /pg_try_advisory_xact_lock_shared\(/i.test(query.sql)
            )?.index ?? -1;
          const importLock =
            clinicalKeys.find(
              (query) =>
                query.key === 4_352_001 &&
                /pg_try_advisory_xact_lock_shared\(/i.test(query.sql)
            )?.index ?? -1;
          const patientLock = clinicalSql.findIndex((sql) =>
            /FROM patients WHERE id.*FOR SHARE/i.test(sql)
          );
          const studyLock = clinicalSql.findIndex((sql) =>
            /FROM studies WHERE id.*FOR SHARE/i.test(sql)
          );
          const seriesLock = clinicalSql.findIndex((sql) =>
            /FROM series WHERE id.*FOR SHARE/i.test(sql)
          );
          const imageLock = clinicalSql.findIndex(
            (sql) =>
              /patients_images/i.test(sql) && /FOR NO KEY UPDATE/i.test(sql)
          );
          const insert = clinicalSql.findIndex((sql) =>
            /INSERT INTO "?series_review_completions"?/i.test(sql)
          );
          expect(freezeLock).toBeGreaterThanOrEqual(0);
          expect(importLock).toBeGreaterThan(freezeLock);
          expect(patientLock).toBeGreaterThan(importLock);
          expect(studyLock).toBeGreaterThan(patientLock);
          expect(seriesLock).toBeGreaterThan(studyLock);
          expect(imageLock).toBeGreaterThan(seriesLock);
          expect(insert).toBeGreaterThan(imageLock);
          expect(
            clinicalKeys.some(
              (query) =>
                query.index > importLock &&
                query.key === 4_352_001 &&
                /pg_advisory_xact_lock\(/i.test(query.sql)
            )
          ).toBe(false);
        }
        expect(receipt.series[0].disposition).toBe('REUSED_ALREADY_MEMBER');
        expect(await count('patients_images')).toBe(1);
        expect(await count('project_import_series')).toBe(1);
        const table = mode.startsWith('project-')
          ? mode.endsWith('complete')
            ? 'project_series_review_completions'
            : 'project_image_review_votes'
          : mode === 'review-complete' || publicationFirst
          ? 'series_review_completions'
          : 'patient_image_review_votes';
        const [evidence] = await db.query<{ total: number }>(
          `SELECT count(*)::int AS total FROM ${table}`,
          { type: QueryTypes.SELECT }
        );
        expect(evidence.total).toBe(publicationFirst ? 0 : 1);
      } finally {
        await clinicalDb?.close();
        for (const key of keys) {
          const prior = previous[key];
          if (prior === undefined) delete process.env[key];
          else process.env[key] = prior;
        }
      }
    }
  );
});
