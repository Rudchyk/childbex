/** Synthetic #101.3D resolver validation in disposable childbex_test schemas. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryTypes, Sequelize } from 'sequelize';
import type { Ctx } from '../../api/v1/lib/types';
import type { UploadSessionService } from '../upload-sessions/upload-session.service';
import { migrateUp } from '../../db/migrator';
import {
  assertCanonicalSuiteReady,
  createOperationOwnedScratch,
  dropOperationOwnedScratch,
  verifyOperationWorker,
} from '../../db/test/legacy-scratch-schema';
import type { ProjectImportAttributes } from '../../db/models/ProjectImport.model';
import {
  buildZip,
  makeSyntheticDicom,
  syntheticExplicitElement,
} from '../archive/__fixtures__/synthetic';
import { uploadWorkRoot } from '../archive/archive.service';
import { buildSeriesManifests } from './manifest';
import { classifyStrictBytes } from './strict-dicom';
import {
  resolveStrictIdentity,
  withValidatedProjectImportPlan,
} from './identity-plan';

// Route the real internal planner's singleton database dependency to this
// test's guarded scratch connection; the resolver and SQL remain unmocked.
jest.mock('../../db/sequelize', () => ({
  ...jest.requireActual('../../db/sequelize'),
  sequelize: new Proxy(jest.requireActual('../../db/sequelize').sequelize, {
    get(_target, key) {
      const current =
        (globalThis as typeof globalThis & { __strictTestDb?: Sequelize })
          .__strictTestDb ?? _target;
      const value = (current as unknown as Record<string, unknown>)[
        key as string
      ];
      return typeof value === 'function' ? value.bind(current) : value;
    },
  }),
}));
jest.mock('../storage-roots', () => ({
  uploadRoot: require('node:path').join(
    require('node:os').tmpdir(),
    `childbex-d5-pg-existing-${process.pid}`
  ),
}));
jest.mock('../stored-file', () => ({
  ...jest.requireActual('../stored-file'),
  resolveStoredFile: (...args: unknown[]) => {
    const override = (
      globalThis as typeof globalThis & {
        __strictResolveStoredFileOverride?: (...args: unknown[]) => unknown;
      }
    ).__strictResolveStoredFileOverride;
    return override
      ? override(...args)
      : jest.requireActual('../stored-file').resolveStoredFile(...args);
  },
}));

const planningStorageRoot = path.join(
  os.tmpdir(),
  `childbex-d5-pg-existing-${process.pid}`
);

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const schemaName = () => `childbex_scratch_identity_${randomBytes(8).toString('hex')}`;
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
  const allowed = ['localhost', '127.0.0.1', '[::1]'];
  const gateway = wslGateway();
  if (gateway && process.env.CHILDBEX_TEST_WSL_HOST === gateway)
    allowed.push(gateway);
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    parsed.pathname !== '/childbex_test' ||
    !allowed.includes(parsed.hostname) ||
    (parsed.port && parsed.port !== '5432') ||
    parsed.search ||
    parsed.hash
  )
    throw new Error('TEST_DATABASE_URL must target local childbex_test:5432');
};

jest.setTimeout(120_000);
suite('strict identity planning (isolated PostgreSQL)', () => {
  let admin: Sequelize;
  let db: Sequelize;
  let scratch: string;
  let created = false;
  let root: string;
  const projectId = randomUUID();
  const patientId = randomUUID();
  const studyId = randomUUID();
  const seriesId = randomUUID();
  const actorId = 'synthetic-actor';
  const archiveSha256 = 'a'.repeat(64);
  const run = (sql: string, bind: unknown[] = []) => db.query(sql, { bind });

  const intent = async (
    target: 'NEW' | 'EXISTING',
    targetPatientId: string,
    hash = archiveSha256,
    size = 100,
    expiresAt = new Date(Date.now() + 3_600_000)
  ) => {
    const uploadId = randomUUID();
    await run(
      `INSERT INTO project_imports
      ("uploadId", "sessionVersion", "storageId", "projectId", "actorId", "actorName",
       "targetKind", "patientId", "newPatientName", "declaredSize", "archiveExtension", state, "expiresAt")
      VALUES ($1, 3, $2, $3, $4, 'Synthetic Actor', $5, $6, $7, $8, '.zip', 'PENDING', $9)`,
      [
        uploadId,
        randomUUID(),
        projectId,
        actorId,
        target,
        targetPatientId,
        target === 'NEW' ? 'Synthetic Reserved' : null,
        size,
        expiresAt,
      ]
    );
    await run(
      `UPDATE project_imports SET state = 'HASH_BOUND', "archiveSha256" = $2,
      "hashBoundAt" = now() WHERE "uploadId" = $1`,
      [uploadId, hash]
    );
    const [binding] = await db.query<ProjectImportAttributes>(
      'SELECT * FROM project_imports WHERE "uploadId" = $1',
      { bind: [uploadId], type: QueryTypes.SELECT }
    );
    return binding;
  };

  const incoming = (bytes = makeSyntheticDicom()) => {
    const parsed = classifyStrictBytes(bytes, '/private/synthetic', '1:2');
    if (parsed.kind !== 'IMAGE')
      throw new Error('Synthetic fixture is not an image');
    return buildSeriesManifests([parsed.instance]);
  };

  const seedExisting = async (storageRoot = root) => {
    const bytes = makeSyntheticDicom();
    const entry = incoming(bytes)[0].manifest.instances[0];
    const imageId = randomUUID();
    await mkdir(path.join(storageRoot, 'synthetic'), { recursive: true });
    await writeFile(
      path.join(storageRoot, 'synthetic', `${imageId}.dcm`),
      bytes
    );
    await run(
      `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
      VALUES ($1, 'Synthetic Patient', 'synthetic-identity-patient', 'tester', 'Tester', now(), now())`,
      [patientId]
    );
    await run(
      `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,$3,now(),now())`,
      [studyId, patientId, incoming(bytes)[0].manifest.studyInstanceUid]
    );
    await run(
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,$3,now(),now())`,
      [seriesId, studyId, incoming(bytes)[0].manifest.seriesInstanceUid]
    );
    await run(
      `INSERT INTO patients_images (id, source, "seriesId", "sopInstanceUid",
       "studyInstanceUid", "seriesInstanceUid", "fileSha256", "fileSize", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now())`,
      [
        imageId,
        `/uploads/synthetic/${imageId}.dcm`,
        seriesId,
        entry.sopInstanceUid,
        incoming(bytes)[0].manifest.studyInstanceUid,
        incoming(bytes)[0].manifest.seriesInstanceUid,
        entry.fileSha256,
        entry.byteLength,
      ]
    );
    return { bytes, imageId };
  };

  beforeAll(async () => {
    assertCanonicalSuiteReady();
    assertUrl(url as string);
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
  });

  beforeEach(async () => {
    scratch = schemaName();
    created = false;
    root = await mkdtemp(path.join(os.tmpdir(), 'childbex-identity-'));
    await createOperationOwnedScratch(admin, scratch);
    created = true;
    db = new Sequelize(url as string, {
      logging: false,
      dialectOptions: {
        options: `-c search_path=${scratch} -c application_name=${scratch}`,
      },
    });
    await verifyOperationWorker(db, scratch);
    (
      globalThis as typeof globalThis & { __strictTestDb?: Sequelize }
    ).__strictTestDb = db;
    const [where] = await db.query<{ schema: string }>(
      'SELECT current_schema() AS schema',
      { type: QueryTypes.SELECT }
    );
    if (where.schema !== scratch) throw new Error('Scratch schema not active');
    await run('CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)');
    await migrateUp(db);
    await run(
      `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
      VALUES ($1, 'synthetic-identity', 'Synthetic Identity', now(), now())`,
      [projectId]
    );
  });

  afterEach(async () => {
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
      try {
        if (root) await rm(root, { recursive: true, force: true });
      } finally {
        await rm(planningStorageRoot, { recursive: true, force: true });
        delete (
          globalThis as typeof globalThis & { __strictTestDb?: Sequelize }
        ).__strictTestDb;
      }
    }
  });
  afterAll(async () => {
    if (admin) await admin.close();
  });

  it('plans a new series only when the global inventory is proven empty', async () => {
    const binding = await intent('NEW', randomUUID());
    const result = await resolveStrictIdentity(
      db,
      binding,
      actorId,
      incoming(),
      new Date(),
      root
    );
    expect(result.map((series) => series.disposition)).toEqual(['NEW_SERIES']);
    const [count] = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM patients_images',
      { type: QueryTypes.SELECT }
    );
    expect(count.count).toBe(0);
  });

  it('verifies actual bytes and distinguishes existing membership', async () => {
    const { bytes, imageId } = await seedExisting();
    const binding = await intent('EXISTING', patientId);
    await expect(
      resolveStrictIdentity(
        db,
        binding,
        actorId,
        incoming(bytes),
        new Date(),
        root
      )
    ).rejects.toThrow('PATIENT_TARGET_INVALID');
    await run(
      `INSERT INTO project_series
      ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
      VALUES ($1,$2,'synthetic-actor','Synthetic Actor',now(),'initial')`,
      [projectId, seriesId]
    );
    const plan = await resolveStrictIdentity(
      db,
      binding,
      actorId,
      incoming(bytes),
      new Date(),
      root
    );
    expect(plan[0]).toMatchObject({
      disposition: 'IDENTICAL_ALREADY_MEMBER',
      existingSeriesId: seriesId,
    });
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 1;
    await writeFile(path.join(root, 'synthetic', `${imageId}.dcm`), changed);
    await expect(
      resolveStrictIdentity(
        db,
        binding,
        actorId,
        incoming(bytes),
        new Date(),
        root
      )
    ).rejects.toThrow('EXISTING_IDENTITY_MISMATCH');
  });

  it('re-resolves an existing source after reading its bytes', async () => {
    const { bytes } = await seedExisting(planningStorageRoot);
    await run(
      `INSERT INTO project_series
      ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
      VALUES ($1,$2,'synthetic-actor','Synthetic Actor',now(),'initial')`,
      [projectId, seriesId]
    );
    const binding = await intent('EXISTING', patientId);
    const original = jest.requireActual('../stored-file').resolveStoredFile;
    let calls = 0;
    (
      globalThis as typeof globalThis & {
        __strictResolveStoredFileOverride?: (...args: unknown[]) => unknown;
      }
    ).__strictResolveStoredFileOverride = async (...args: unknown[]) => {
      if (++calls === 2) return { ok: false, reason: 'missing' };
      return original(...args);
    };
    try {
      await expect(
        resolveStrictIdentity(
          db,
          binding,
          actorId,
          incoming(bytes),
          new Date(),
          planningStorageRoot
        )
      ).rejects.toThrow('EXISTING_FILE_CHANGED');
      expect(calls).toBe(2);
    } finally {
      delete (
        globalThis as typeof globalThis & {
          __strictResolveStoredFileOverride?: (...args: unknown[]) => unknown;
        }
      ).__strictResolveStoredFileOverride;
    }
  });

  it('plans identical membership addition only when another Series authorizes the existing target', async () => {
    const { bytes } = await seedExisting();
    const secondBytes = makeSyntheticDicom({
      instance: 2,
      attributes: { SeriesInstanceUID: '2.25.300000000000000000000000002' },
    });
    const second = classifyStrictBytes(secondBytes, '/private/second', '1:3');
    if (second.kind !== 'IMAGE')
      throw new Error('Synthetic second Series must parse');
    const secondSeriesId = randomUUID();
    const secondImageId = randomUUID();
    await writeFile(
      path.join(root, 'synthetic', `${secondImageId}.dcm`),
      secondBytes
    );
    await run(
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,$3,now(),now())`,
      [secondSeriesId, studyId, second.instance.seriesInstanceUid]
    );
    await run(
      `INSERT INTO patients_images (id, source, "seriesId", "sopInstanceUid",
      "studyInstanceUid", "seriesInstanceUid", "fileSha256", "fileSize", "createdAt", "updatedAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now())`,
      [
        secondImageId,
        `/uploads/synthetic/${secondImageId}.dcm`,
        secondSeriesId,
        second.instance.sopInstanceUid,
        second.instance.studyInstanceUid,
        second.instance.seriesInstanceUid,
        second.instance.fileSha256,
        second.instance.byteLength,
      ]
    );
    await run(
      `INSERT INTO project_series
      ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
      VALUES ($1,$2,'synthetic-actor','Synthetic Actor',now(),'initial')`,
      [projectId, secondSeriesId]
    );
    const binding = await intent('EXISTING', patientId);
    const first = classifyStrictBytes(bytes, '/private/first', '1:2');
    if (first.kind !== 'IMAGE')
      throw new Error('Synthetic first Series must parse');
    const complete = buildSeriesManifests([first.instance, second.instance]);
    const plan = await resolveStrictIdentity(
      db,
      binding,
      actorId,
      complete,
      new Date(),
      root
    );
    expect(plan.map((entry) => entry.disposition)).toEqual([
      'IDENTICAL_NOT_MEMBER',
      'IDENTICAL_ALREADY_MEMBER',
    ]);
    const [count] = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM project_series',
      { type: QueryTypes.SELECT }
    );
    expect(count.count).toBe(1); // planning did not add the first Series
  });

  it('fails closed on an unrelated historical row despite an indexed SOP miss', async () => {
    await seedExisting();
    const binding = await intent('NEW', randomUUID());
    const unrelated = makeSyntheticDicom({
      instance: 2,
      attributes: {
        StudyInstanceUID: '2.25.8888',
        SeriesInstanceUID: '2.25.9999',
      },
    });
    await expect(
      resolveStrictIdentity(
        db,
        binding,
        actorId,
        incoming(unrelated),
        new Date(),
        root
      )
    ).rejects.toThrow('HISTORICAL_IDENTITY_READINESS_REQUIRED');
  });

  it('rejects a reserved NEW UUID already in use and a trashed EXISTING patient', async () => {
    await seedExisting();
    const newBinding = await intent('NEW', patientId);
    await expect(
      resolveStrictIdentity(
        db,
        newBinding,
        actorId,
        incoming(),
        new Date(),
        root
      )
    ).rejects.toThrow('PATIENT_TARGET_INVALID');
    await run('UPDATE patients SET "deletedAt" = now() WHERE id = $1', [
      patientId,
    ]);
    const existingBinding = await intent('EXISTING', patientId);
    await expect(
      resolveStrictIdentity(
        db,
        existingBinding,
        actorId,
        incoming(),
        new Date(),
        root
      )
    ).rejects.toThrow('PATIENT_TARGET_INVALID');
  });

  it('rejects database intent expiry even when a supplied binding is fresh', async () => {
    const binding = await intent(
      'NEW',
      randomUUID(),
      archiveSha256,
      100,
      new Date(0)
    );
    await expect(
      resolveStrictIdentity(
        db,
        { ...binding, expiresAt: new Date(Date.now() + 3_600_000) },
        actorId,
        incoming(),
        new Date(),
        root
      )
    ).rejects.toThrow('INTENT_BINDING_INVALID');
  });

  const adminCtx = (sub = actorId, adminRole = true) =>
    ({
      req: {
        kauth: {
          grant: {
            access_token: {
              content: {
                sub,
                resource_access: {
                  dashboard: { roles: adminRole ? ['admin'] : [] },
                },
              },
            },
          },
        },
      },
    } as unknown as Ctx);
  const assembled = async (entries: { name: string; data: Buffer }[]) => {
    const bytes = buildZip(entries);
    const archivePath = path.join(root, 'assembled.zip');
    await writeFile(archivePath, bytes);
    return {
      archivePath,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
    };
  };
  const session = (binding: ProjectImportAttributes, archivePath: string) =>
    ({
      projectPlanningArchive: jest.fn(async () => ({
        binding,
        assembledPath: archivePath,
      })),
    } as unknown as UploadSessionService);
  const workspaces = async () =>
    new Set(
      (await readdir(uploadWorkRoot).catch(() => [] as string[])).filter(
        (name) => name.startsWith('upload-')
      )
    );

  it('runs the real internal entry point from archive to a read-only NEW plan', async () => {
    const original = makeSyntheticDicom();
    const archive = await assembled([{ name: 'IM1', data: original }]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    const sessions = session(binding, archive.archivePath);
    let stagedPath = '';
    const plan = await withValidatedProjectImportPlan(
      sessions,
      adminCtx(),
      binding.uploadId,
      projectId,
      async (value) => {
        stagedPath = value.series[0].stagedFiles[0].filePath;
        expect(value.series[0].disposition).toBe('NEW_SERIES');
        expect(value.archiveSha256).toBe(archive.sha256);
        expect(value.revalidateAtPublication).toBe(true);
        return value;
      }
    );
    expect(plan.series).toHaveLength(1);
    expect(
      (sessions.projectPlanningArchive as jest.Mock).mock.calls
    ).toHaveLength(2);
    await expect(stat(stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const [unchanged] = await db.query<{
      state: string;
      members: number;
      images: number;
    }>(
      `SELECT (SELECT state FROM project_imports WHERE "uploadId" = $1) AS state,
              (SELECT count(*)::int FROM project_series) AS members,
              (SELECT count(*)::int FROM patients_images) AS images`,
      { bind: [binding.uploadId], type: QueryTypes.SELECT }
    );
    expect(unchanged).toMatchObject({
      state: 'HASH_BOUND',
      members: 0,
      images: 0,
    });
  });

  it('rejects patient and SOP substitution after encapsulated Pixel Data through the real planner', async () => {
    const patientA = makeSyntheticDicom({ attributes: { PatientID: 'A' } });
    const patientBCompressed = makeSyntheticDicom({
      instance: 2,
      transferSyntaxUid: '1.2.840.10008.1.2.4.50',
      encapsulatedPixelData: Buffer.from([1, 2]),
      attributes: { PatientID: 'B' },
    });
    const substitutedSop = '2.25.199999999999999999999999999';
    const originalSopCompressed = makeSyntheticDicom({
      instance: 2,
      transferSyntaxUid: '1.2.840.10008.1.2.4.50',
      encapsulatedPixelData: Buffer.from([1, 2]),
      mediaStorageSopInstanceUid: substitutedSop,
      attributes: { PatientID: 'A' },
    });
    for (const candidate of [
      Buffer.concat([
        patientBCompressed,
        syntheticExplicitElement(0x0010, 0x0020, 'LO', 'A'),
      ]),
      Buffer.concat([
        originalSopCompressed,
        syntheticExplicitElement(0x0008, 0x0018, 'UI', substitutedSop),
      ]),
    ]) {
      const archive = await assembled([
        { name: 'CT', data: patientA },
        { name: 'COMPRESSED', data: candidate },
      ]);
      const binding = await intent(
        'NEW',
        randomUUID(),
        archive.sha256,
        archive.size
      );
      await expect(
        withValidatedProjectImportPlan(
          session(binding, archive.archivePath),
          adminCtx(),
          binding.uploadId,
          projectId,
          async (plan) => plan
        )
      ).rejects.toThrow('AMBIGUOUS_DICOM_ELEMENTS');
    }
  });

  it('accepts ordinary spaced archive paths through the real planner', async () => {
    const archive = await assembled([
      { name: 'CT Thorax/IM-0001.dcm', data: makeSyntheticDicom() },
    ]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    const plan = await withValidatedProjectImportPlan(
      session(binding, archive.archivePath),
      adminCtx(),
      binding.uploadId,
      projectId,
      async (value) => value
    );
    expect(plan.series).toHaveLength(1);
  });

  it('rejects concealed ZIP entries and unauthorized actors through the real entry point', async () => {
    const first = makeSyntheticDicom();
    const archive = await assembled([
      { name: 'IM1', data: first },
      { name: 'IM1', data: makeSyntheticDicom({ instance: 2 }) },
    ]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    const sessions = session(binding, archive.archivePath);
    await expect(
      withValidatedProjectImportPlan(
        sessions,
        adminCtx(),
        binding.uploadId,
        projectId,
        async (plan) => plan
      )
    ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
    await expect(
      withValidatedProjectImportPlan(
        sessions,
        adminCtx(actorId, false),
        binding.uploadId,
        projectId,
        async (plan) => plan
      )
    ).rejects.toThrow();
    await expect(
      withValidatedProjectImportPlan(
        sessions,
        adminCtx('wrong-actor'),
        binding.uploadId,
        projectId,
        async (plan) => plan
      )
    ).rejects.toThrow('INTENT_BINDING_INVALID');
  });

  it('returns both existing membership dispositions through the real entry point', async () => {
    const { bytes: firstBytes } = await seedExisting(planningStorageRoot);
    const secondBytes = makeSyntheticDicom({
      instance: 2,
      attributes: {
        SeriesInstanceUID: '2.25.300000000000000000000000002',
      },
    });
    const second = classifyStrictBytes(secondBytes, '/private/second', '1:3');
    if (second.kind !== 'IMAGE')
      throw new Error('Synthetic second image must parse');
    const secondSeriesId = randomUUID();
    const secondImageId = randomUUID();
    await writeFile(
      path.join(planningStorageRoot, 'synthetic', `${secondImageId}.dcm`),
      secondBytes
    );
    await run(
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,$3,now(),now())`,
      [secondSeriesId, studyId, second.instance.seriesInstanceUid]
    );
    await run(
      `INSERT INTO patients_images (id, source, "seriesId", "sopInstanceUid",
      "studyInstanceUid", "seriesInstanceUid", "fileSha256", "fileSize", "createdAt", "updatedAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now())`,
      [
        secondImageId,
        `/uploads/synthetic/${secondImageId}.dcm`,
        secondSeriesId,
        second.instance.sopInstanceUid,
        second.instance.studyInstanceUid,
        second.instance.seriesInstanceUid,
        second.instance.fileSha256,
        second.instance.byteLength,
      ]
    );
    await run(
      `INSERT INTO project_series
      ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
      VALUES ($1,$2,'synthetic-actor','Synthetic Actor',now(),'initial')`,
      [projectId, secondSeriesId]
    );
    const archive = await assembled([
      { name: 'IM1', data: firstBytes },
      { name: 'IM2', data: secondBytes },
    ]);
    const binding = await intent(
      'EXISTING',
      patientId,
      archive.sha256,
      archive.size
    );
    const plan = await withValidatedProjectImportPlan(
      session(binding, archive.archivePath),
      adminCtx(),
      binding.uploadId,
      projectId,
      async (value) => value
    );
    expect(plan.series.map((row) => row.disposition)).toEqual([
      'IDENTICAL_NOT_MEMBER',
      'IDENTICAL_ALREADY_MEMBER',
    ]);
    const [membership] = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM project_series',
      { type: QueryTypes.SELECT }
    );
    expect(membership.count).toBe(1);
  });

  it('runs patient consistency and second archive verification through the real entry point', async () => {
    const conflicting = await assembled([
      {
        name: 'IM1',
        data: makeSyntheticDicom({ attributes: { PatientID: 'SYNTHETIC-A' } }),
      },
      {
        name: 'IM2',
        data: makeSyntheticDicom({
          instance: 2,
          attributes: { PatientID: 'SYNTHETIC-B' },
        }),
      },
    ]);
    const conflictIntent = await intent(
      'NEW',
      randomUUID(),
      conflicting.sha256,
      conflicting.size
    );
    await expect(
      withValidatedProjectImportPlan(
        session(conflictIntent, conflicting.archivePath),
        adminCtx(),
        conflictIntent.uploadId,
        projectId,
        async (value) => value
      )
    ).rejects.toThrow('PATIENT_METADATA_CONFLICT');

    const archive = await assembled([
      { name: 'IM1', data: makeSyntheticDicom() },
    ]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    const original = db.transaction.bind(db) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    const spy = jest.spyOn(db, 'transaction').mockImplementation(
      (...args: unknown[]) =>
        original(...args).then(async (result) => {
          await writeFile(archive.archivePath, Buffer.from('changed archive'));
          return result;
        }) as never
    );
    try {
      await expect(
        withValidatedProjectImportPlan(
          session(binding, archive.archivePath),
          adminCtx(),
          binding.uploadId,
          projectId,
          async (value) => value
        )
      ).rejects.toThrow('ARCHIVE_BINDING_INVALID');
    } finally {
      spy.mockRestore();
    }
  });

  it('rechecks the authoritative binding at handoff', async () => {
    const archive = await assembled([
      { name: 'IM1', data: makeSyntheticDicom() },
    ]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    for (const changed of [
      { patientId: randomUUID() },
      { state: 'CANCELLED' },
      { expiresAt: new Date(0) },
    ]) {
      const sessions = session(binding, archive.archivePath);
      const accessor = sessions.projectPlanningArchive as jest.Mock;
      accessor.mockResolvedValueOnce({
        binding,
        assembledPath: archive.archivePath,
      });
      accessor.mockResolvedValueOnce({
        binding: { ...binding, ...changed },
        assembledPath: archive.archivePath,
      });
      await expect(
        withValidatedProjectImportPlan(
          sessions,
          adminCtx(),
          binding.uploadId,
          projectId,
          async (value) => value
        )
      ).rejects.toThrow('INTENT_BINDING_INVALID');
    }
  });

  it('rejects altered durable intent fields through the real entry point without workspace residue', async () => {
    const archive = await assembled([
      { name: 'IM1', data: makeSyntheticDicom() },
    ]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    const before = await workspaces();
    const variants: [string, Partial<ProjectImportAttributes>][] = [
      ['project', { projectId: randomUUID() }],
      ['actor', { actorId: 'different-actor' }],
      ['patient', { patientId: randomUUID() }],
      ['target', { targetKind: 'EXISTING' }],
      ['size', { declaredSize: archive.size + 1 }],
      ['format', { archiveExtension: '.tar' }],
      ['hash', { archiveSha256: '0'.repeat(64) }],
      ['state', { state: 'PENDING' }],
      ['expiry', { expiresAt: new Date(0) }],
    ];
    for (const [label, change] of variants) {
      await expect(
        withValidatedProjectImportPlan(
          session({ ...binding, ...change }, archive.archivePath),
          adminCtx(),
          binding.uploadId,
          projectId,
          async (value) => value
        )
      ).rejects.toThrow();
      expect(await workspaces()).toEqual(before);
      expect(label).toBeTruthy();
    }
    const valid = await withValidatedProjectImportPlan(
      session(binding, archive.archivePath),
      adminCtx(),
      binding.uploadId,
      projectId,
      async (value) => value
    );
    expect(valid.series).toHaveLength(1);
    expect(await workspaces()).toEqual(before);
  });

  it('rejects unsupported-only series and mixed imports without partial publication', async () => {
    const unsupported = makeSyntheticDicom({
      instance: 2,
      attributes: {
        SOPClassUID: '1.2.840.10008.5.1.4.1.1.4',
        SeriesInstanceUID: '2.25.300000000000000000000000003',
      },
    });
    for (const entries of [
      [{ name: 'MR', data: unsupported }],
      [
        { name: 'CT', data: makeSyntheticDicom() },
        { name: 'MR', data: unsupported },
      ],
    ]) {
      const archive = await assembled(entries);
      const binding = await intent(
        'NEW',
        randomUUID(),
        archive.sha256,
        archive.size
      );
      await expect(
        withValidatedProjectImportPlan(
          session(binding, archive.archivePath),
          adminCtx(),
          binding.uploadId,
          projectId,
          async (value) => value
        )
      ).rejects.toThrow('BROKEN_ONLY_SERIES');
    }
    const [counts] = await db.query<{
      patients: number;
      studies: number;
      series: number;
      images: number;
      members: number;
    }>(
      `SELECT (SELECT count(*)::int FROM patients) AS patients,
              (SELECT count(*)::int FROM studies) AS studies,
              (SELECT count(*)::int FROM series) AS series,
              (SELECT count(*)::int FROM patients_images) AS images,
              (SELECT count(*)::int FROM project_series) AS members`,
      { type: QueryTypes.SELECT }
    );
    expect(counts).toEqual({
      patients: 0,
      studies: 0,
      series: 0,
      images: 0,
      members: 0,
    });
  });

  it('enforces a PostgreSQL read-only transaction during the real plan', async () => {
    const archive = await assembled([
      { name: 'IM1', data: makeSyntheticDicom() },
    ]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    let observedReadOnly = false;
    const original = db.query.bind(db);
    const spy = jest
      .spyOn(db, 'query')
      .mockImplementation((...args: Parameters<Sequelize['query']>) => {
        const result = original(...args);
        if (args[0] === 'SET TRANSACTION READ ONLY') {
          const transaction = args[1]?.transaction;
          return result.then(async () => {
            const [rows] = await original<{ transaction_read_only: string }>(
              'SHOW transaction_read_only',
              { type: QueryTypes.SELECT, transaction }
            );
            observedReadOnly = rows.transaction_read_only === 'on';
            return [];
          }) as ReturnType<Sequelize['query']>;
        }
        return result;
      });
    try {
      await withValidatedProjectImportPlan(
        session(binding, archive.archivePath),
        adminCtx(),
        binding.uploadId,
        projectId,
        async (value) => value
      );
    } finally {
      spy.mockRestore();
    }
    expect(observedReadOnly).toBe(true);
  });

  it('rejects an archived project through the real entry point', async () => {
    const archive = await assembled([
      { name: 'IM1', data: makeSyntheticDicom() },
    ]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    await run(
      "UPDATE research_projects SET status = 'ARCHIVED' WHERE id = $1",
      [projectId]
    );
    await expect(
      withValidatedProjectImportPlan(
        session(binding, archive.archivePath),
        adminCtx(),
        binding.uploadId,
        projectId,
        async (value) => value
      )
    ).rejects.toThrow('PROJECT_NOT_ACTIVE');
  });

  it('cleans the workspace after a retryable database failure', async () => {
    const archive = await assembled([
      { name: 'IM1', data: makeSyntheticDicom() },
    ]);
    const binding = await intent(
      'NEW',
      randomUUID(),
      archive.sha256,
      archive.size
    );
    const before = await workspaces();
    const spy = jest
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(new Error('synthetic database outage'));
    try {
      await expect(
        withValidatedProjectImportPlan(
          session(binding, archive.archivePath),
          adminCtx(),
          binding.uploadId,
          projectId,
          async (value) => value
        )
      ).rejects.toMatchObject({
        code: 'DATABASE_UNAVAILABLE',
        kind: 'RETRYABLE',
      });
    } finally {
      spy.mockRestore();
    }
    expect(await workspaces()).toEqual(before);
  });
});
