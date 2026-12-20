/** Synthetic #101.3D resolver validation in disposable childbex_test schemas. */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryTypes, Sequelize } from 'sequelize';
import { migrateUp } from '../../db/migrator';
import type { ProjectImportAttributes } from '../../db/models/ProjectImport.model';
import { makeSyntheticDicom } from '../archive/__fixtures__/synthetic';
import { buildSeriesManifests } from './manifest';
import { classifyStrictBytes } from './strict-dicom';
import { resolveStrictIdentity } from './identity-plan';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const schemaName = () => `issue101_identity_${randomBytes(8).toString('hex')}`;
const sqlName = (name: string) => {
  if (!/^issue101_identity_[0-9a-f]{16}$/.test(name))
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
    targetPatientId: string
  ) => {
    const uploadId = randomUUID();
    await run(
      `INSERT INTO project_imports
      ("uploadId", "sessionVersion", "storageId", "projectId", "actorId", "actorName",
       "targetKind", "patientId", "newPatientName", "declaredSize", "archiveExtension", state, "expiresAt")
      VALUES ($1, 3, $2, $3, $4, 'Synthetic Actor', $5, $6, $7, 100, '.zip', 'PENDING', now() + interval '1 hour')`,
      [
        uploadId,
        randomUUID(),
        projectId,
        actorId,
        target,
        targetPatientId,
        target === 'NEW' ? 'Synthetic Reserved' : null,
      ]
    );
    await run(
      `UPDATE project_imports SET state = 'HASH_BOUND', "archiveSha256" = $2,
      "hashBoundAt" = now() WHERE "uploadId" = $1`,
      [uploadId, archiveSha256]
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

  const seedExisting = async () => {
    const bytes = makeSyntheticDicom();
    const entry = incoming(bytes)[0].manifest.instances[0];
    const imageId = randomUUID();
    await mkdir(path.join(root, 'synthetic'), { recursive: true });
    await writeFile(path.join(root, 'synthetic', `${imageId}.dcm`), bytes);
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
    assertUrl(url as string);
    admin = new Sequelize(url as string, { logging: false });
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
    await admin.query(`CREATE SCHEMA ${sqlName(scratch)}`);
    created = true;
    db = new Sequelize(url as string, {
      logging: false,
      dialectOptions: {
        options: `-c search_path=${scratch} -c application_name=${scratch}`,
      },
    });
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
    if (db) await db.close();
    if (admin && created) {
      await admin.query(`DROP SCHEMA ${sqlName(scratch)} CASCADE`);
      const [result] = await admin.query<{ present: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname = :name) AS present',
        { replacements: { name: scratch }, type: QueryTypes.SELECT }
      );
      expect(result.present).toBe(false);
    }
    if (root) await rm(root, { recursive: true, force: true });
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
});
