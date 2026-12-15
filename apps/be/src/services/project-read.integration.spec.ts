/** Issue #99: synthetic project reads in a fresh scratch schema of the approved
 * disposable database. Public and all pre-existing contents are untouched. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { QueryTypes, Sequelize } from 'sequelize';
// Plain CommonJS outside the Nx projects, like the #81 guard (scripts/).
const scratchTarget: typeof import('../../../../scripts/issue81-scratch-target') = require('../../../../scripts/issue81-scratch-target');
type ScratchTarget = import('../../../../scripts/issue81-scratch-target').ScratchTarget;

jest.mock('./logger.service', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    fatal: jest.fn(),
  },
}));

/**
 * Issue #81 Phase 81.2d: under scripts/issue81-postgres-runner.js this suite
 * runs in a scratch schema of the authorized #81 disposable database
 * (scripts/issue81-scratch-target.js); otherwise it is unchanged.
 */
const scratchMode = scratchTarget.enabled();
const enabled = process.env.CHILDBEX_99_DISPOSABLE === '1' || scratchMode;
const suite = enabled ? describe : describe.skip;
if (!enabled)
  console.info('Skipping Issue #99 PostgreSQL test: opt-in is unset.');
jest.setTimeout(90_000);

const A = '99999999-9999-4999-8999-000000000001';
const B = '99999999-9999-4999-8999-000000000002';
const P1 = '99999999-9999-4999-8999-000000000011';
const P2 = '99999999-9999-4999-8999-000000000012';
const ST1 = '99999999-9999-4999-8999-000000000021';
const ST2 = '99999999-9999-4999-8999-000000000022';
const ST3 = '99999999-9999-4999-8999-000000000023';
const SHARED = '99999999-9999-4999-8999-000000000031';
const ONLY_A = '99999999-9999-4999-8999-000000000032';
const ONLY_B = '99999999-9999-4999-8999-000000000033';
const I1 = '99999999-9999-4999-8999-000000000041';
const I2 = '99999999-9999-4999-8999-000000000042';
const IA = '99999999-9999-4999-8999-000000000043';
const IB = '99999999-9999-4999-8999-000000000044';
const I_NEW = '99999999-9999-4999-8999-000000000045';
const IB_MORE = '99999999-9999-4999-8999-000000000046';
const imageSetRevisionFor = (ids: readonly string[]) =>
  createHash('sha256')
    .update([...ids].sort().join('\n'))
    .digest('hex');

suite('Issue #99 project API (approved disposable PostgreSQL)', () => {
  let admin: Sequelize;
  let db: Sequelize;
  let scratch: string;
  let scratchCreated = false;
  let target: ScratchTarget | undefined;
  let root: string;
  let server: Server;
  let origin: string;
  const arrivals = new Map<string, () => void>();

  beforeAll(async () => {
    if (scratchMode) {
      target = await scratchTarget.createTarget();
      admin = target.admin;
      scratch = await target.createSchema();
      scratchCreated = true;
      // The original path reads KEYCLOAK_CLIENT from apps/be/.env.local
      // (`dashboard`), which is never loaded under the runner. The tests rely on
      // that value: the technical-admin check reads resource_access.dashboard.
      process.env.KEYCLOAK_CLIENT = 'dashboard';
    } else {
      require('dotenv').config({ path: 'apps/be/.env.local', quiet: true });
      const gateway = require('node:child_process')
        .execFileSync('ip', ['route', 'show', 'default'], { encoding: 'utf8' })
        .match(/\bvia\s+(\S+)/)?.[1];
      if (
        !gateway ||
        process.env.DB_HOST !== gateway ||
        !process.env.DB_USER ||
        !process.env.DB_PASS
      ) {
        throw new Error(
          'Issue #99 test requires the established Windows PostgreSQL connection.'
        );
      }
      const database = 'childbex_98_disposable_schema';
      admin = new Sequelize(database, process.env.DB_USER, process.env.DB_PASS, {
        host: gateway,
        dialect: 'postgres',
        logging: false,
      });
      const [identity] = await admin.query<{
        db: string;
        address: string;
        port: number;
      }>(
        'SELECT current_database() AS db, host(inet_server_addr()) AS address, inet_server_port()::int AS port',
        { type: QueryTypes.SELECT }
      );
      if (
        identity.db !== database ||
        identity.address !== gateway ||
        identity.port !== 5432
      ) {
        throw new Error('Issue #99 disposable database identity check failed.');
      }
      scratch = `issue99_${randomBytes(8).toString('hex')}`;
      await admin.query(`CREATE SCHEMA "${scratch}"`);
      scratchCreated = true;
      process.env.DB_NAME = database;
    }
    root = await mkdtemp(path.join(os.tmpdir(), 'childbex-99-'));
    process.env.UPLOAD_ROOT = root;
    require('./patients.service');
    ({ sequelize: db } = require('../db/sequelize'));
    const options = Reflect.get(db, 'options') as {
      searchPath?: string;
      dialectOptions?: Record<string, unknown>;
    };
    options.searchPath = scratch;
    options.dialectOptions = {
      ...options.dialectOptions,
      prependSearchPath: true,
    };
    const [schema] = await db.query<{ name: string }>(
      'SELECT current_schema() AS name',
      {
        type: QueryTypes.SELECT,
      }
    );
    if (schema.name !== scratch)
      throw new Error('Scratch schema isolation failed.');
    // Umzug's storage model checks its table before running the first migration.
    await db.query(
      'CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)'
    );
    const { migrateUp } = require('../db/migrator');
    try {
      await migrateUp(db);
    } catch (error) {
      const cause = (error as { parent?: { code?: string; message?: string } })
        .parent;
      throw new Error(
        `Scratch migration failed: ${cause?.code ?? 'unknown'} ${
          cause?.message ?? (error as Error).message
        }`
      );
    }
    const [{ count: migrationCount }] = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM migrations_meta',
      { type: QueryTypes.SELECT }
    );
    expect(migrationCount).toBe(require('../db/migrations').migrations.length);

    const query = async (sql: string, bind: unknown[] = []) => {
      const replacements: unknown[] = [];
      const text = sql.replace(/\$(\d+)/g, (_match, number: string) => {
        replacements.push(bind[Number(number) - 1]);
        return '?';
      });
      try {
        return await db.query(text, { replacements });
      } catch (error) {
        const cause = (
          error as { parent?: { code?: string; message?: string } }
        ).parent;
        throw new Error(
          `Scratch fixture failed: ${cause?.code ?? 'unknown'} ${
            cause?.message ?? (error as Error).message
          }`
        );
      }
    };
    for (const [id, slug] of [
      [P1, 'synthetic-one'],
      [P2, 'synthetic-two'],
    ]) {
      await query(
        `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
        VALUES ($1, 'Synthetic', $2, 'synthetic', 'Synthetic', now(), now())`,
        [id, slug]
      );
    }
    for (const [id, patient, uid] of [
      [ST1, P1, '2.25.991'],
      [ST2, P1, '2.25.992'],
      [ST3, P2, '2.25.993'],
    ]) {
      await query(
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
        VALUES ($1, $2, $3, now(), now())`,
        [id, patient, uid]
      );
    }
    for (const [id, study, uid] of [
      [SHARED, ST1, '2.25.981'],
      [ONLY_A, ST2, '2.25.982'],
      [ONLY_B, ST3, '2.25.983'],
    ]) {
      await query(
        `INSERT INTO series (id, "studyId", "seriesInstanceUid", modality, "createdAt", "updatedAt")
        VALUES ($1, $2, $3, 'CT', now(), now())`,
        [id, study, uid]
      );
    }
    for (const [id, series, n] of [
      [I1, SHARED, 1],
      [I2, SHARED, 2],
      [IA, ONLY_A, 3],
      [IB, ONLY_B, 4],
    ] as const) {
      const patient = series === ONLY_B ? P2 : P1;
      const studyUid =
        series === ONLY_A
          ? '2.25.992'
          : series === ONLY_B
          ? '2.25.993'
          : '2.25.991';
      const source = `/uploads/${patient}/${series}/${id}.dcm`;
      await query(
        `INSERT INTO patients_images (id, source, "seriesId", "isBrocken", status,
        "instanceNumber", "imageOrientationPatient", "imagePositionPatient", "numberOfFrames",
        "sopInstanceUid", "studyInstanceUid", "fileSha256", rows, columns, "pixelSpacing",
        "createdAt", "updatedAt") VALUES ($1, $2, $3, false, 'not_reviewed', $4,
        ARRAY[1,0,0,0,1,0]::double precision[], ARRAY[0,0,0]::double precision[], 1,
        $5, $6, $7, 512, 512, ARRAY[0.7,0.7]::double precision[], now(), now())`,
        [id, source, series, n, `2.25.97${n}`, studyUid, 'f'.repeat(64)]
      );
      const dir = path.join(root, patient, series);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${id}.dcm`), 'synthetic-dicom');
    }
    for (const [id, slug] of [
      [A, 'project-a'],
      [B, 'project-b'],
    ]) {
      await query(
        `INSERT INTO research_projects (id, slug, name, status, "createdAt", "updatedAt")
        VALUES ($1, $2, $2, 'ACTIVE', now(), now())`,
        [id, slug]
      );
    }
    for (const [project, series] of [
      [A, SHARED],
      [A, ONLY_A],
      [B, SHARED],
      [B, ONLY_B],
    ]) {
      await query(
        `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
        VALUES ($1, $2, 'synthetic', 'Synthetic', now(), 'initial')`,
        [project, series]
      );
    }
    for (const [id, project, reviewer, vote, comment] of [
      [
        '99999999-9999-4999-8999-000000000051',
        A,
        'sub-r1',
        'abnormal',
        'own A',
      ],
      ['99999999-9999-4999-8999-000000000052', A, 'sub-r2', 'normal', 'peer A'],
      [
        '99999999-9999-4999-8999-000000000053',
        B,
        'sub-r1',
        'uncertain',
        'own B',
      ],
    ]) {
      await query(
        `INSERT INTO project_image_review_votes (id, "projectId", "seriesId", "patientImageId",
        "reviewerId", "reviewerName", vote, comment, revision, "createdAt", "updatedAt")
        VALUES ($1, $2, $3, $4, $5, $5, $6, $7, 1, now(), now())`,
        [id, project, SHARED, I1, reviewer, vote, comment]
      );
    }
    // Deliberately inconsistent legacy cache: project reads must ignore it.
    await query(
      `UPDATE patients_images SET "reviewState" = 'CONFLICTED',
         "reviewStateSource" = 'VOTES', "votesCount" = 99 WHERE id = $1`,
      [I1]
    );
    const hash = createHash('sha256')
      .update([I1, I2].sort().join('\n'))
      .digest('hex');
    await query(
      `INSERT INTO project_series_review_completions (id, "projectId", "seriesId", "reviewerId",
      "reviewerName", "imageIds", "imageCount", "imageSetHash", "completedAt",
      "clinicalOrder")
      VALUES ($1, $2, $3, 'sub-r1', 'R1', ARRAY[$4,$5]::uuid[], 2, $6, now(), NULL)`,
      ['99999999-9999-4999-8999-000000000061', A, SHARED, I1, I2, hash]
    );

    const fakeKeycloak = {
      protect:
        () =>
        (
          req: express.Request,
          res: express.Response,
          next: express.NextFunction
        ) => {
          const user = req.header('x-test-user');
          if (!user) return void res.status(401).end();
          arrivals.get(req.header('x-test-arrival') ?? '')?.();
          (req as unknown as { kauth: unknown }).kauth = {
            grant: {
              access_token: {
                content: {
                  sub: `sub-${user}`,
                  realm_access: {
                    roles: (req.header('x-test-roles') ?? 'doctor').split(','),
                  },
                  resource_access: {
                    [process.env.KEYCLOAK_CLIENT as string]: {
                      roles: (req.header('x-test-client-roles') ?? '').split(
                        ','
                      ),
                    },
                    untrusted: { roles: ['admin'] },
                  },
                },
              },
            },
          };
          next();
        },
    };
    const { setupAPIRoutes } = require('../api/v1/api');
    const app = express();
    app.use(express.json());
    setupAPIRoutes(app, fakeKeycloak as never, 'PROJECT_SCOPED');
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db?.close();
    if (
      admin &&
      scratchCreated &&
      (/^issue99_[0-9a-f]{16}$/.test(scratch) || (target && scratchTarget.SCRATCH.test(scratch)))
    ) {
      await admin.query(`DROP SCHEMA "${scratch}" CASCADE`);
      const [cleanup] = await admin.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = :schema) AS "exists"`,
        { replacements: { schema: scratch }, type: QueryTypes.SELECT }
      );
      expect(cleanup.exists).toBe(false);
    }
    if (target) await target.close();
    else await admin?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const call = (
    method: string,
    route: string,
    user: string | null = 'r1',
    roles = 'doctor',
    body?: unknown,
    clientRoles = ''
  ) =>
    fetch(`${origin}/api/v1${route}`, {
      method,
      headers: {
        ...(user ? { 'x-test-user': user, 'x-test-roles': roles } : {}),
        ...(clientRoles ? { 'x-test-client-roles': clientRoles } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const adminCall = (method: string, route: string, body?: unknown) =>
    call(method, route, 'admin', 'user', body, 'admin');

  const pauseCompletionLookup = () => {
    const {
      ProjectSeriesReviewCompletion,
    } = require('../db/models/ProjectReview.model');
    let entered!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const hookName = `issue99_${randomBytes(8).toString('hex')}`;
    ProjectSeriesReviewCompletion.addHook('beforeFind', hookName, async () => {
      ProjectSeriesReviewCompletion.removeHook('beforeFind', hookName);
      entered();
      await held;
    });
    return {
      reached,
      resume,
      cleanup: () =>
        ProjectSeriesReviewCompletion.removeHook('beforeFind', hookName),
    };
  };

  const pauseProjectVoteLookup = () => {
    const {
      ProjectImageReviewVote,
    } = require('../db/models/ProjectReview.model');
    let entered!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const hookName = `issue99_${randomBytes(8).toString('hex')}`;
    ProjectImageReviewVote.addHook('beforeFind', hookName, async () => {
      ProjectImageReviewVote.removeHook('beforeFind', hookName);
      entered();
      await held;
    });
    return {
      reached,
      resume,
      cleanup: () => ProjectImageReviewVote.removeHook('beforeFind', hookName),
    };
  };

  const pauseCompletionCreate = () => {
    const {
      ProjectSeriesReviewCompletion,
    } = require('../db/models/ProjectReview.model');
    let entered!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const hookName = `issue99_${randomBytes(8).toString('hex')}`;
    ProjectSeriesReviewCompletion.addHook(
      'beforeCreate',
      hookName,
      async () => {
        ProjectSeriesReviewCompletion.removeHook('beforeCreate', hookName);
        entered();
        await held;
      }
    );
    return {
      reached,
      resume,
      cleanup: () =>
        ProjectSeriesReviewCompletion.removeHook('beforeCreate', hookName),
    };
  };

  const arrivedRequest = (
    key: string,
    route: string,
    body: unknown,
    user = 'r2',
    roles = 'doctor',
    clientRoles = ''
  ) => {
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    arrivals.set(key, arrived);
    const response = fetch(`${origin}/api/v1${route}`, {
      method: 'POST',
      headers: {
        'x-test-user': user,
        'x-test-roles': roles,
        'x-test-arrival': key,
        ...(clientRoles ? { 'x-test-client-roles': clientRoles } : {}),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { reached, response, cleanup: () => arrivals.delete(key) };
  };

  it('manages active and archived projects without deletion or slug changes', async () => {
    expect((await call('GET', '/projects', null)).status).toBe(401);
    expect(
      (
        await call('POST', '/projects', 'r1', 'doctor', {
          slug: 'third',
          name: 'Third',
        })
      ).status
    ).toBe(403);
    expect(
      (
        await call('POST', '/projects', 'realm-admin', 'admin', {
          slug: 'realm-only',
          name: 'Realm only',
        })
      ).status
    ).toBe(403);
    expect(
      (await call('GET', '/projects/archived', 'realm-admin', 'admin')).status
    ).toBe(403);
    expect(
      (await call('GET', '/projects/archived', 'guest', 'unrelated')).status
    ).toBe(403);
    expect((await call('GET', '/projects/archived', 'guest', '')).status).toBe(
      403
    );
    const created = await fetch(`${origin}/api/v1/projects`, {
      method: 'POST',
      headers: {
        'x-test-user': 'client-admin',
        'x-test-roles': 'user',
        'x-test-client-roles': 'admin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ slug: 'third', name: 'Third' }),
    });
    expect(created.status).toBe(201);
    const id = (await created.json()).id;
    expect(
      (await adminCall('PATCH', `/projects/${id}`, { slug: 'changed' })).status
    ).toBe(400);
    expect((await adminCall('POST', `/projects/${id}/archive`)).status).toBe(
      200
    );
    expect((await call('GET', `/projects/${id}`)).status).toBe(404);
    expect(
      (await call('GET', '/projects').then((r) => r.json())).find(
        (p: { id: string }) => p.id === id
      )
    ).toBeUndefined();
    expect((await call('GET', '/projects/archived')).status).toBe(403);
    const archivedIds = (
      await adminCall('GET', '/projects/archived').then((r) => r.json())
    ).map((p: { id: string }) => p.id);
    expect(archivedIds).toContain(id);
    expect(archivedIds).not.toContain(A);
    expect((await adminCall('GET', `/projects/${id}`)).status).toBe(200);
    expect((await adminCall('POST', `/projects/${id}/restore`)).status).toBe(
      200
    );
    expect((await adminCall('DELETE', `/projects/${id}`)).status).not.toBe(200);
  });

  it('scopes patients, studies, Series and direct DICOM URLs to membership', async () => {
    const base = `/projects/${A}/patients/${P1}`;
    const patients = await (
      await call('GET', `/projects/${A}/patients`)
    ).json();
    expect(patients).toHaveLength(1);
    expect(patients[0]).toMatchObject({
      id: P1,
      seriesCount: 2,
      imageCount: 3,
    });
    expect((await call('GET', `${base}/studies`)).status).toBe(200);
    const scopedSeries = await (
      await call('GET', `${base}/studies/${ST1}/series`)
    ).json();
    expect(scopedSeries).toHaveLength(1);
    expect(scopedSeries[0]).toMatchObject({
      id: SHARED,
      orientationCount: 1,
      geometryCount: 1,
      reviewable: true,
    });
    expect((await call('GET', `${base}/studies/${ST3}/series`)).status).toBe(
      404
    );
    expect((await call('GET', `${base}/series/${ONLY_B}`)).status).toBe(404);
    expect(
      (await call('GET', `/projects/${B}/patients/${P2}/series/${SHARED}`))
        .status
    ).toBe(404);
    expect((await call('GET', `/projects/${A}/patients/${P2}`)).status).toBe(
      404
    );
    const valid = `${base}/series/${SHARED}/images/${I1}/file`;
    const file = await call('GET', valid);
    expect(file.status).toBe(200);
    expect(file.headers.get('cache-control')).toBe('private, no-store');
    expect(file.headers.get('content-type')).toContain('application/dicom');
    const sharedFile = await call('GET', valid.replace(A, B));
    expect(sharedFile.status).toBe(200);
    expect(await file.text()).toBe(await sharedFile.text()); // one physical file
    expect((await call('GET', valid.replace(SHARED, ONLY_A))).status).toBe(404);
    expect((await call('GET', valid.replace(I1, IB))).status).toBe(404);
    expect((await call('GET', valid, null)).status).toBe(401);
    expect((await call('GET', valid, 'guest', 'unrelated')).status).toBe(403);
    expect((await call('GET', valid.replace(A, 'not-a-uuid'))).status).not.toBe(
      200
    );
  });

  it('returns only caller-owned project review evidence and hides archived data', async () => {
    const route = (project: string) =>
      `/projects/${project}/patients/${P1}/series/${SHARED}`;
    const a = await (await call('GET', route(A), 'r1')).json();
    const b = await (await call('GET', route(B), 'r1')).json();
    const r2 = await (await call('GET', route(A), 'r2')).json();
    expect(a.images[0].ownVote).toMatchObject({
      vote: 'abnormal',
      comment: 'own A',
    });
    expect(a.images[0].fileUrl).toBe(`/api/v1${route(A)}/images/${I1}/file`);
    expect(b.images[0].ownVote).toMatchObject({
      vote: 'uncertain',
      comment: 'own B',
    });
    expect(r2.images[0].ownVote).toMatchObject({
      vote: 'normal',
      comment: 'peer A',
    });
    expect(a.images[1].ownImplicitNormal).toBe(true);
    expect(b.images[1].ownImplicitNormal).toBe(false);
    expect(a.ownCompletion.current).toBe(true);
    expect(a.currentImageSetRevision).toBe(a.ownCompletion.imageSetRevision);
    expect(a.series.currentImageSetRevision).toBe(a.currentImageSetRevision);
    expect(b.ownCompletion).toBeNull();
    expect(JSON.stringify(a)).not.toMatch(
      /peer A|own B|reviewState|resolution|votesCount|implicitNormals/
    );
    expect(
      (await adminCall('GET', route(A)).then((r) => r.json())).images[0].ownVote
    ).toBeNull();
    expect(
      (await call('GET', route(A), 'r1', 'user').then((r) => r.json()))
        .images[0].ownVote
    ).toBeNull();
    expect(
      (
        await call('GET', route(A), 'r1', 'doctor', undefined, 'admin').then(
          (r) => r.json()
        )
      ).images[0].ownVote
    ).toBeNull();
    expect(
      (await call('GET', route(A), 'r1', 'doctor,admin').then((r) => r.json()))
        .images[0].ownVote.vote
    ).toBe('abnormal');
    expect((await adminCall('POST', `/projects/${B}/archive`)).status).toBe(
      200
    );
    expect((await call('GET', route(B))).status).toBe(404);
    expect((await adminCall('GET', route(B))).status).toBe(404);
    expect((await call('GET', `${route(B)}/images/${I1}/file`)).status).toBe(
      404
    );
    expect(
      (await adminCall('GET', `${route(B)}/images/${I1}/file`)).status
    ).toBe(404);
    expect((await adminCall('POST', `/projects/${B}/restore`)).status).toBe(
      200
    );
  });

  it('keeps votes, completion and summary in one snapshot during a concurrent vote', async () => {
    const route = `/projects/${A}/patients/${P1}/series/${SHARED}`;
    const pause = pauseCompletionLookup();
    const response = call('GET', route).then((result) => result.json());
    try {
      await Promise.race([
        pause.reached,
        response.then(() => {
          throw new Error('Read finished before completion barrier.');
        }),
      ]);
      await db.query(
        `INSERT INTO project_image_review_votes (id, "projectId", "seriesId", "patientImageId",
         "reviewerId", "reviewerName", vote, comment, revision, "createdAt", "updatedAt")
         VALUES ('99999999-9999-4999-8999-000000000071', :project, :series, :image,
         'sub-r1', 'Synthetic reviewer', 'normal', 'concurrent vote', 1, now(), now())`,
        { replacements: { project: A, series: SHARED, image: I2 } }
      );
    } finally {
      pause.resume();
      pause.cleanup();
    }
    const during = await response;
    expect(during.series.ownVotedCount).toBe(1);
    expect(during.images[1].ownVote).toBeNull();
    expect(during.images[1].ownImplicitNormal).toBe(true);
    expect(during.ownCompletion.current).toBe(true);
    const after = await (await call('GET', route)).json();
    expect(after.series.ownVotedCount).toBe(2);
    expect(after.images[1].ownVote.comment).toBe('concurrent vote');
    expect(after.images[1].ownImplicitNormal).toBe(false);
  });

  it('keeps physical image count and image-set revision in one snapshot during an archive insert', async () => {
    const route = `/projects/${A}/patients/${P1}/series/${SHARED}`;
    const before = await (await call('GET', route)).json();
    const pause = pauseCompletionLookup();
    const response = call('GET', route).then((result) => result.json());
    try {
      await Promise.race([
        pause.reached,
        response.then(() => {
          throw new Error('Read finished before completion barrier.');
        }),
      ]);
      await writeFile(
        path.join(root, P1, SHARED, `${I_NEW}.dcm`),
        'synthetic-dicom'
      );
      await db.query(
        `INSERT INTO patients_images (id, source, "seriesId", "isBrocken", status,
         "instanceNumber", "sopInstanceUid", "studyInstanceUid", "fileSha256", "createdAt", "updatedAt")
         VALUES (:id, :source, :series, false, 'not_reviewed', 5, '2.25.9795',
         '2.25.991', :hash, now(), now())`,
        {
          replacements: {
            id: I_NEW,
            source: `/uploads/${P1}/${SHARED}/${I_NEW}.dcm`,
            series: SHARED,
            hash: 'e'.repeat(64),
          },
        }
      );
    } finally {
      pause.resume();
      pause.cleanup();
    }
    const during = await response;
    expect(during.series.imageCount).toBe(2);
    expect(during.images).toHaveLength(2);
    expect(during.currentImageSetRevision).toBe(before.currentImageSetRevision);
    expect(during.ownCompletion.current).toBe(true);
    const after = await (await call('GET', route)).json();
    expect(after.series.imageCount).toBe(3);
    expect(after.images).toHaveLength(3);
    expect(after.currentImageSetRevision).not.toBe(
      before.currentImageSetRevision
    );
    expect(after.ownCompletion.imageSetRevision).toBe(
      before.ownCompletion.imageSetRevision
    );
    expect(after.ownCompletion.current).toBe(false);
  });

  const writeBase = (
    projectId: string,
    patientId = P1,
    studyId = ST1,
    seriesId = SHARED
  ) =>
    `/projects/${projectId}/patients/${patientId}/studies/${studyId}/series/${seriesId}`;
  const votePath = (projectId: string, imageId: string) =>
    `${writeBase(projectId)}/images/${imageId}/review/votes`;
  const none = { voteId: null, revision: null };

  it('writes independent project votes and projection state without changing legacy clinical fields', async () => {
    const physical = path.join(root, P1, SHARED, `${I_NEW}.dcm`);
    const beforeFile = await readFile(physical);
    const before = await db.query<{
      status: string;
      reviewState: string;
      votesCount: number;
    }>(
      'SELECT status, "reviewState", "votesCount" FROM patients_images WHERE id = :id',
      { replacements: { id: I_NEW }, type: QueryTypes.SELECT }
    );
    const a = await call('POST', votePath(A, I_NEW), 'r1', 'doctor', {
      vote: 'normal',
      expected: none,
    });
    expect(a.status).toBe(201);
    expect(a.headers.get('cache-control')).toBe('private, no-store');
    expect(await a.json()).toMatchObject({ vote: 'normal', revision: 1 });
    const b = await call('POST', votePath(B, I_NEW), 'r1', 'principle', {
      vote: 'abnormal',
      comment: 'B only',
      expected: none,
    });
    expect(b.status).toBe(201);
    expect(await b.json()).toMatchObject({
      vote: 'abnormal',
      comment: 'B only',
      revision: 1,
    });
    const peer = await call('POST', votePath(A, I_NEW), 'r2', 'doctor', {
      vote: 'abnormal',
      expected: none,
    });
    expect(peer.status).toBe(201);
    const states = await db.query<{
      projectId: string;
      reviewState: string;
      votesCount: number;
    }>(
      'SELECT "projectId", "reviewState", "votesCount" FROM project_image_review_states WHERE "patientImageId" = :id ORDER BY "projectId"',
      { replacements: { id: I_NEW }, type: QueryTypes.SELECT }
    );
    expect(states).toEqual([
      expect.objectContaining({
        projectId: A,
        reviewState: 'CONFLICTED',
        votesCount: 2,
      }),
      expect.objectContaining({
        projectId: B,
        reviewState: 'ABNORMAL',
        votesCount: 1,
      }),
    ]);
    const after = await db.query<{
      status: string;
      reviewState: string;
      votesCount: number;
    }>(
      'SELECT status, "reviewState", "votesCount" FROM patients_images WHERE id = :id',
      { replacements: { id: I_NEW }, type: QueryTypes.SELECT }
    );
    expect(after).toEqual(before);
    expect(await readFile(physical)).toEqual(beforeFile);
    const own = await (
      await call('GET', `/projects/${A}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    expect(
      own.images.find((image: { id: string }) => image.id === I_NEW).ownVote
        .vote
    ).toBe('normal');
    expect(JSON.stringify(own)).not.toMatch(/B only|sub-r2|CONFLICTED/);
  });

  it('enforces role, hierarchy and OCC while preserving no-op and comment-only history', async () => {
    const pathA = votePath(A, I_NEW);
    const ownA = await (
      await call('GET', `/projects/${A}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    const voteA = ownA.images.find(
      (image: { id: string }) => image.id === I_NEW
    ).ownVote;
    const ownB = await (
      await call('GET', `/projects/${B}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    const voteB = ownB.images.find(
      (image: { id: string }) => image.id === I_NEW
    ).ownVote;
    const patch = (
      expected: { voteId: string; revision: number },
      body: Record<string, unknown>
    ) =>
      call('PATCH', `${pathA}/${voteA.id}`, 'r1', 'doctor', {
        ...body,
        expected,
      });
    const expected = { voteId: voteA.id, revision: 1 };
    const eventCount = async () => {
      const [row] = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM project_image_review_vote_events WHERE "projectId" = :project AND "patientImageId" = :image AND "reviewerId" = :reviewer',
        {
          replacements: { project: A, image: I_NEW, reviewer: 'sub-r1' },
          type: QueryTypes.SELECT,
        }
      );
      return row.count;
    };
    expect(await eventCount()).toBe(1);
    const comment = await patch(expected, { comment: 'own note' });
    expect(comment.status).toBe(200);
    expect(await comment.json()).toMatchObject({
      vote: 'normal',
      comment: 'own note',
      revision: 2,
    });
    expect(await eventCount()).toBe(2);
    const same = await patch(
      { voteId: voteA.id, revision: 2 },
      { comment: 'own note' }
    );
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ revision: 2 });
    expect(await eventCount()).toBe(2);
    const stale = await patch(expected, { comment: 'own note' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'VOTE_CONFLICT' });
    const abnormal = await patch(
      { voteId: voteA.id, revision: 2 },
      { vote: 'abnormal' }
    );
    expect(abnormal.status).toBe(200);
    expect(await abnormal.json()).toMatchObject({
      revision: 3,
      vote: 'abnormal',
      comment: 'own note',
    });
    const back = await patch(
      { voteId: voteA.id, revision: 3 },
      { vote: 'normal' }
    );
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({ revision: 4, vote: 'normal' });
    expect(
      (await patch({ voteId: voteA.id, revision: 2 }, { vote: 'normal' }))
        .status
    ).toBe(409);
    expect(await eventCount()).toBe(4);
    expect(
      (
        await call('POST', pathA, 'r1', 'doctor', {
          vote: 'normal',
          expected: none,
        })
      ).status
    ).toBe(409);
    expect(
      (
        await call('PATCH', `${pathA}/${voteB.id}`, 'r1', 'doctor', {
          vote: 'normal',
          expected: { voteId: voteB.id, revision: 1 },
        })
      ).status
    ).toBe(404);
    expect(
      (
        await call('POST', pathA, 'user', 'user', {
          vote: 'normal',
          expected: none,
        })
      ).status
    ).toBe(403);
    expect(
      (await adminCall('POST', pathA, { vote: 'normal', expected: none }))
        .status
    ).toBe(403);
    expect(
      (
        await call(
          'POST',
          pathA,
          'r1',
          'doctor',
          { vote: 'normal', expected: none },
          'admin'
        )
      ).status
    ).toBe(403);
    expect(
      (
        await call('POST', pathA.replace(ST1, ST3), 'r2', 'doctor', {
          vote: 'normal',
          expected: none,
        })
      ).status
    ).toBe(404);
    expect(
      (
        await call('POST', pathA.replace(P1, P2), 'r2', 'doctor', {
          vote: 'normal',
          expected: none,
        })
      ).status
    ).toBe(404);
    expect(
      (
        await call('POST', pathA.replace(SHARED, ONLY_A), 'r2', 'doctor', {
          vote: 'normal',
          expected: none,
        })
      ).status
    ).toBe(404);
    expect(
      (
        await call('POST', pathA.replace(I_NEW, IB), 'r2', 'doctor', {
          vote: 'normal',
          expected: none,
        })
      ).status
    ).toBe(404);
    expect(
      (
        await call(
          'POST',
          `${writeBase(A, P2, ST3, ONLY_B)}/images/${IB}/review/votes`,
          'r2',
          'doctor',
          { vote: 'normal', expected: none }
        )
      ).status
    ).toBe(404);
    expect(
      (
        await call('POST', pathA, 'r2', 'doctor', {
          vote: 'normal',
          expected: none,
          projectId: B,
        })
      ).status
    ).toBe(400);
    expect(
      (await call('POST', pathA, 'r2', 'doctor', { vote: 'normal' })).status
    ).toBe(428);
    const wrong = await call('POST', pathA, 'r2', 'doctor', {
      vote: 'normal',
      expected: { voteId: null, revision: 1 },
    });
    expect(wrong.status).toBe(400);
    expect(await eventCount()).toBe(4);
  });

  it('bulk votes atomically with per-image OCC and preserves comments', async () => {
    const route = `${writeBase(B)}/review/votes`;
    const own = await (
      await call('GET', `/projects/${B}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    const first = own.images.find(
      (image: { id: string }) => image.id === I1
    ).ownVote;
    const beforeA = await (
      await call('GET', `/projects/${A}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    const body = {
      imageIds: [I2, I1],
      vote: 'normal',
      expected: [
        { imageId: I1, voteId: first.id, revision: first.revision },
        { imageId: I2, ...none },
      ],
    };
    const response = await call('POST', route, 'r1', 'doctor', body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      requested: 2,
      created: 1,
      changed: 1,
      unchanged: 0,
    });
    const after = await (
      await call('GET', `/projects/${B}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    const nowFirst = after.images.find(
      (image: { id: string }) => image.id === I1
    ).ownVote;
    const nowSecond = after.images.find(
      (image: { id: string }) => image.id === I2
    ).ownVote;
    expect(nowFirst).toMatchObject({
      vote: 'normal',
      comment: 'own B',
      revision: 2,
    });
    expect(nowSecond).toMatchObject({ vote: 'normal', revision: 1 });
    const noOp = await call('POST', route, 'r1', 'doctor', {
      imageIds: [I1, I2],
      vote: 'normal',
      expected: [
        { imageId: I1, voteId: nowFirst.id, revision: 2 },
        { imageId: I2, voteId: nowSecond.id, revision: 1 },
      ],
    });
    expect(noOp.status).toBe(200);
    expect(await noOp.json()).toEqual({
      requested: 2,
      created: 0,
      changed: 0,
      unchanged: 2,
    });
    const stale = await call('POST', route, 'r1', 'doctor', {
      imageIds: [I1, I2],
      vote: 'abnormal',
      expected: body.expected,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'VOTE_CONFLICT' });
    const duplicate = await call('POST', route, 'r1', 'doctor', {
      imageIds: [I1, I1],
      vote: 'abnormal',
      expected: body.expected,
    });
    expect(duplicate.status).toBe(400);
    const unchanged = await (
      await call('GET', `/projects/${B}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    expect(
      unchanged.images.find((image: { id: string }) => image.id === I2).ownVote
    ).toMatchObject({ vote: 'normal', revision: 1 });
    const afterA = await (
      await call('GET', `/projects/${A}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    expect(
      afterA.images.find((image: { id: string }) => image.id === I1).ownVote
    ).toEqual(
      beforeA.images.find((image: { id: string }) => image.id === I1).ownVote
    );
  });

  it('completes only the exact loaded reviewable image set and maintains implicit Normal', async () => {
    const read = `/projects/${B}/patients/${P2}/series/${ONLY_B}`;
    const route = `${writeBase(B, P2, ST3, ONLY_B)}/review/complete`;
    const before = await (await call('GET', read, 'r1')).json();
    expect(before.series.reviewable).toBe(true);
    const body = {
      presentedImageIds: [IB],
      expectedImageSetRevision: before.currentImageSetRevision,
    };
    expect(
      (
        await call('POST', route, 'r1', 'doctor', {
          ...body,
          presentedImageIds: [],
        })
      ).status
    ).toBe(400);
    const stale = await call('POST', route, 'r1', 'doctor', {
      ...body,
      expectedImageSetRevision: '0'.repeat(64),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'SERIES_CHANGED' });
    const completion = await call('POST', route, 'r1', 'doctor', body);
    expect(completion.status).toBe(200);
    const saved = await completion.json();
    expect(saved).toMatchObject({
      imageCount: 1,
      implicitNormal: 1,
      imageSetRevision: body.expectedImageSetRevision,
    });
    const own = await (await call('GET', read, 'r1')).json();
    expect(own.images[0]).toMatchObject({
      ownVote: null,
      ownImplicitNormal: true,
    });
    const [state] = await db.query<{
      reviewState: string;
      reviewStateSource: string;
      implicitNormals: number;
    }>(
      'SELECT "reviewState", "reviewStateSource", "implicitNormals" FROM project_image_review_states WHERE "projectId" = :project AND "patientImageId" = :image',
      { replacements: { project: B, image: IB }, type: QueryTypes.SELECT }
    );
    expect(state).toMatchObject({
      reviewState: 'NORMAL',
      reviewStateSource: 'FINISH_REVIEW',
      implicitNormals: 1,
    });
    expect(
      (
        await call('POST', `${writeBase(A)}/review/complete`, 'r1', 'doctor', {
          presentedImageIds: [I1, I2, I_NEW],
          expectedImageSetRevision: imageSetRevisionFor([I1, I2, I_NEW]),
        })
      ).status
    ).toBe(409);
    expect((await call('POST', route, 'user', 'user', body)).status).toBe(403);
    expect((await adminCall('POST', route, body)).status).toBe(403);
  });

  it('serializes an overlapping single vote after an atomic bulk vote', async () => {
    const bulkRoute = `${writeBase(B)}/review/votes`;
    const first = {
      imageIds: [I1, I2],
      vote: 'abnormal',
      expected: [
        { imageId: I1, ...none },
        { imageId: I2, ...none },
      ],
    };
    const pause = pauseProjectVoteLookup();
    const bulk = call('POST', bulkRoute, 'r2', 'doctor', first);
    let single: ReturnType<typeof arrivedRequest> | undefined;
    try {
      await pause.reached;
      single = arrivedRequest('single-bulk', votePath(B, I2), {
        vote: 'normal',
        expected: none,
      });
      await single.reached;
    } finally {
      pause.resume();
      pause.cleanup();
      single?.cleanup();
    }
    if (!single) throw new Error('The competing request did not start.');
    const [bulkResult, singleResult] = await Promise.all([
      bulk,
      single.response,
    ]);
    expect(bulkResult.status).toBe(200);
    expect(await bulkResult.json()).toMatchObject({ created: 2, changed: 0 });
    expect(singleResult.status).toBe(409);
    expect(await singleResult.json()).toMatchObject({ code: 'VOTE_CONFLICT' });
    const own = await (
      await call('GET', `/projects/${B}/patients/${P1}/series/${SHARED}`, 'r2')
    ).json();
    expect(
      own.images.find((image: { id: string }) => image.id === I1).ownVote.vote
    ).toBe('abnormal');
    expect(
      own.images.find((image: { id: string }) => image.id === I2).ownVote.vote
    ).toBe('abnormal');
  });

  it('serializes overlapping bulk votes and rejects the stale second request', async () => {
    const route = `${writeBase(B)}/review/votes`;
    const own = await (
      await call('GET', `/projects/${B}/patients/${P1}/series/${SHARED}`, 'r2')
    ).json();
    const expected = [I1, I2].map((imageId) => {
      const vote = own.images.find(
        (image: { id: string }) => image.id === imageId
      ).ownVote;
      return { imageId, voteId: vote.id, revision: vote.revision };
    });
    const pause = pauseProjectVoteLookup();
    const first = call('POST', route, 'r2', 'doctor', {
      imageIds: [I1, I2],
      vote: 'normal',
      expected,
    });
    let second: ReturnType<typeof arrivedRequest> | undefined;
    try {
      await pause.reached;
      second = arrivedRequest('bulk-bulk', route, {
        imageIds: [I1, I2],
        vote: 'uncertain',
        expected,
      });
      await second.reached;
    } finally {
      pause.resume();
      pause.cleanup();
      second?.cleanup();
    }
    if (!second) throw new Error('The competing request did not start.');
    const [a, b] = await Promise.all([first, second.response]);
    expect(a.status).toBe(200);
    expect(await a.json()).toMatchObject({ changed: 2 });
    expect(b.status).toBe(409);
    expect(await b.json()).toMatchObject({ code: 'VOTE_CONFLICT' });
    const after = await (
      await call('GET', `/projects/${B}/patients/${P1}/series/${SHARED}`, 'r2')
    ).json();
    for (const id of [I1, I2])
      expect(
        after.images.find((image: { id: string }) => image.id === id).ownVote
      ).toMatchObject({ vote: 'normal', revision: 2 });
  });

  it('serializes project archiving after an in-flight clinical write', async () => {
    const path = votePath(B, IB)
      .replace(P1, P2)
      .replace(ST1, ST3)
      .replace(SHARED, ONLY_B);
    const pause = pauseProjectVoteLookup();
    const write = call('POST', path, 'r2', 'doctor', {
      vote: 'uncertain',
      expected: none,
    });
    let archive: ReturnType<typeof arrivedRequest> | undefined;
    try {
      await pause.reached;
      archive = arrivedRequest(
        'archive-write',
        `/projects/${B}/archive`,
        undefined,
        'admin',
        'user',
        'admin'
      );
      await archive.reached;
    } finally {
      pause.resume();
      pause.cleanup();
      archive?.cleanup();
    }
    if (!archive) throw new Error('The archive request did not start.');
    const [saved, archived] = await Promise.all([write, archive.response]);
    expect(saved.status).toBe(201);
    expect(archived.status).toBe(200);
    expect(
      (
        await call('POST', path, 'r1', 'doctor', {
          vote: 'normal',
          expected: none,
        })
      ).status
    ).toBe(404);
    expect(
      (await call('GET', `/projects/${B}/patients/${P2}/series/${ONLY_B}`))
        .status
    ).toBe(404);
    expect((await adminCall('POST', `/projects/${B}/restore`)).status).toBe(
      200
    );
  });

  it('honors the global freeze and transient snapshot lock without partial writes', async () => {
    const {
      freezeReview,
      unfreezeReview,
      REVIEW_FREEZE_LOCK_KEY,
    } = require('./review.service');
    const route = votePath(A, I_NEW);
    const own = await (
      await call('GET', `/projects/${A}/patients/${P1}/series/${SHARED}`, 'r1')
    ).json();
    const current = own.images.find(
      (image: { id: string }) => image.id === I_NEW
    ).ownVote;
    const other = await (
      await call('GET', `/projects/${B}/patients/${P1}/series/${SHARED}`, 'r2')
    ).json();
    const otherVote = other.images.find(
      (image: { id: string }) => image.id === I1
    ).ownVote;
    const before = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM project_image_review_vote_events WHERE "projectId" = :project',
      { replacements: { project: A }, type: QueryTypes.SELECT }
    );
    await freezeReview(
      { id: 'synthetic-admin', name: 'Synthetic' },
      'Synthetic freeze'
    );
    try {
      const frozen = await call(
        'PATCH',
        `${route}/${current.id}`,
        'r1',
        'doctor',
        {
          comment: 'blocked',
          expected: { voteId: current.id, revision: current.revision },
        }
      );
      expect(frozen.status).toBe(409);
      expect(await frozen.json()).toMatchObject({ code: 'REVIEW_FROZEN' });
      const bulk = await call(
        'POST',
        `${writeBase(B)}/review/votes`,
        'r2',
        'doctor',
        {
          imageIds: [I1],
          vote: 'uncertain',
          expected: [
            { imageId: I1, voteId: otherVote.id, revision: otherVote.revision },
          ],
        }
      );
      expect(bulk.status).toBe(409);
      expect(await bulk.json()).toMatchObject({ code: 'REVIEW_FROZEN' });
      const complete = await call(
        'POST',
        `${writeBase(B, P2, ST3, ONLY_B)}/review/complete`,
        'r1',
        'doctor',
        {
          presentedImageIds: [IB],
          expectedImageSetRevision: imageSetRevisionFor([IB]),
        }
      );
      expect(complete.status).toBe(409);
      expect(await complete.json()).toMatchObject({ code: 'REVIEW_FROZEN' });
    } finally {
      await unfreezeReview({ id: 'synthetic-admin', name: 'Synthetic' });
    }
    await db.transaction(async (transaction) => {
      await db.query('SELECT pg_advisory_xact_lock(:key)', {
        replacements: { key: REVIEW_FREEZE_LOCK_KEY },
        transaction,
      });
      const locked = await call('POST', route, 'r3', 'doctor', {
        vote: 'normal',
        expected: none,
      });
      expect(locked.status).toBe(409);
      expect(await locked.json()).toMatchObject({ code: 'REVIEW_LOCKED' });
    });
    const after = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM project_image_review_vote_events WHERE "projectId" = :project',
      { replacements: { project: A }, type: QueryTypes.SELECT }
    );
    expect(after).toEqual(before);
  });

  it('blocks a physical image insert until Complete Review commits and rejects its stale image set', async () => {
    const route = `${writeBase(B, P2, ST3, ONLY_B)}/review/complete`;
    const body = {
      presentedImageIds: [IB],
      expectedImageSetRevision: imageSetRevisionFor([IB]),
    };
    const count = async () => {
      const [row] = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM project_series_review_completions WHERE "projectId" = :project AND "seriesId" = :series',
        {
          replacements: { project: B, series: ONLY_B },
          type: QueryTypes.SELECT,
        }
      );
      return row.count;
    };
    const before = await count();
    const pause = pauseCompletionCreate();
    const completing = call('POST', route, 'r1', 'doctor', body);
    const insert = (transaction?: import('sequelize').Transaction) =>
      db.query(
        `INSERT INTO patients_images (id, source, "seriesId", "isBrocken", status,
       "instanceNumber", "imageOrientationPatient", "imagePositionPatient", "numberOfFrames",
       "sopInstanceUid", "studyInstanceUid", "fileSha256", rows, columns, "pixelSpacing",
       "createdAt", "updatedAt") VALUES (:id, :source, :series, false, 'not_reviewed', 6,
       ARRAY[1,0,0,0,1,0]::double precision[], ARRAY[0,0,5]::double precision[], 1,
       '2.25.9796', '2.25.993', :hash, 512, 512,
       ARRAY[0.7,0.7]::double precision[], now(), now())`,
        {
          replacements: {
            id: IB_MORE,
            source: `/uploads/${P2}/${ONLY_B}/${IB_MORE}.dcm`,
            series: ONLY_B,
            hash: 'd'.repeat(64),
          },
          transaction,
        }
      );
    let blockedCode: string | undefined;
    try {
      await pause.reached;
      try {
        await db.transaction(async (transaction) => {
          await db.query("SET LOCAL lock_timeout = '150ms'", { transaction });
          await insert(transaction);
        });
      } catch (error) {
        blockedCode = (error as { parent?: { code?: string } }).parent?.code;
      }
    } finally {
      pause.resume();
      pause.cleanup();
    }
    expect(blockedCode).toBe('55P03');
    const saved = await completing;
    expect(saved.status).toBe(200);
    expect(await count()).toBe(before + 1);
    await writeFile(
      path.join(root, P2, ONLY_B, `${IB_MORE}.dcm`),
      'synthetic-dicom'
    );
    await insert();
    const stale = await call('POST', route, 'r1', 'doctor', body);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'SERIES_CHANGED' });
    expect(await count()).toBe(before + 1);
  });

  it('derives the internal projection from project-only votes, implicit and historical evidence with resolution precedence', async () => {
    const state = async () => {
      const [row] = await db.query<{
        reviewState: string;
        reviewStateSource: string;
        votesCount: number;
        uncertainVotes: number;
        implicitNormals: number;
      }>(
        'SELECT "reviewState", "reviewStateSource", "votesCount", "uncertainVotes", "implicitNormals" FROM project_image_review_states WHERE "projectId" = :project AND "patientImageId" = :image',
        { replacements: { project: B, image: IB }, type: QueryTypes.SELECT }
      );
      return row;
    };
    expect(await state()).toMatchObject({
      reviewState: 'CONFLICTED',
      implicitNormals: 1,
      uncertainVotes: 1,
    });
    await db.query(
      `INSERT INTO project_image_review_completions
       (id, "projectId", "seriesId", "patientImageId", "runId", "scopeSeriesId",
        "completedById", "completedByName", "createdAt")
       VALUES ('99999999-9999-4999-8999-000000000081', :project, :series, :image,
       '99999999-9999-4999-8999-000000000082', :series, 'historical', 'Synthetic historical', now())`,
      { replacements: { project: B, series: ONLY_B, image: IB } }
    );
    await db.query(
      `INSERT INTO project_image_review_resolutions
       (id, "projectId", "seriesId", "patientImageId", label, origin,
        "confirmedByName", "createdAt")
       VALUES ('99999999-9999-4999-8999-000000000083', :project, :series, :image,
       'ABNORMAL', 'legacy_confirmed', 'Synthetic historical', now())`,
      { replacements: { project: B, series: ONLY_B, image: IB } }
    );
    const own = await (
      await call('GET', `/projects/${B}/patients/${P2}/series/${ONLY_B}`, 'r2')
    ).json();
    const vote = own.images.find(
      (image: { id: string }) => image.id === IB
    ).ownVote;
    const patch = await call(
      'PATCH',
      `${writeBase(B, P2, ST3, ONLY_B)}/images/${IB}/review/votes/${vote.id}`,
      'r2',
      'doctor',
      {
        comment: 'own follow-up',
        expected: { voteId: vote.id, revision: vote.revision },
      }
    );
    expect(patch.status).toBe(200);
    expect(await state()).toMatchObject({
      reviewState: 'ABNORMAL',
      reviewStateSource: 'RESOLUTION',
      votesCount: 1,
      uncertainVotes: 1,
      implicitNormals: 1,
    });
    const history = await db.query<{ completedById: string }>(
      'SELECT "completedById" FROM project_image_review_completions WHERE "projectId" = :project AND "patientImageId" = :image',
      { replacements: { project: B, image: IB }, type: QueryTypes.SELECT }
    );
    expect(history).toEqual([{ completedById: 'historical' }]);
    const ordinary = await (
      await call('GET', `/projects/${B}/patients/${P2}/series/${ONLY_B}`, 'r1')
    ).json();
    expect(JSON.stringify(ordinary)).not.toMatch(
      /RESOLUTION|ABNORMAL|Synthetic historical|own follow-up/
    );
  });

  it('rolls back a vote and its event when projection persistence fails', async () => {
    const {
      ProjectImageReviewState,
    } = require('../db/models/ProjectReview.model');
    const hookName = `issue99_${randomBytes(8).toString('hex')}`;
    ProjectImageReviewState.addHook('beforeBulkCreate', hookName, () => {
      throw new Error('Synthetic projection failure');
    });
    let response: globalThis.Response | undefined;
    try {
      response = await call(
        'POST',
        `${writeBase(B, P2, ST3, ONLY_B)}/images/${IB_MORE}/review/votes`,
        'r2',
        'doctor',
        { vote: 'normal', expected: none }
      );
    } finally {
      ProjectImageReviewState.removeHook('beforeBulkCreate', hookName);
    }
    if (!response) throw new Error('The rollback request did not finish.');
    expect(response.status).toBe(500);
    const [row] = await db.query<{
      votes: number;
      events: number;
      states: number;
    }>(
      `SELECT
       (SELECT count(*)::int FROM project_image_review_votes WHERE "projectId" = :project AND "patientImageId" = :image) AS votes,
       (SELECT count(*)::int FROM project_image_review_vote_events WHERE "projectId" = :project AND "patientImageId" = :image) AS events,
       (SELECT count(*)::int FROM project_image_review_states WHERE "projectId" = :project AND "patientImageId" = :image) AS states`,
      { replacements: { project: B, image: IB_MORE }, type: QueryTypes.SELECT }
    );
    expect(row).toEqual({ votes: 0, events: 0, states: 0 });
  });

  it('replaces a smaller latest completion without stale implicit opinions, even on timestamp ties and clock regression', async () => {
    const series = '99999999-9999-4999-8999-000000000091';
    const images = [
      '99999999-9999-4999-8999-000000000092',
      '99999999-9999-4999-8999-000000000093',
      '99999999-9999-4999-8999-000000000094',
    ];
    const [excluded, voted, retained] = images;
    await db.transaction(async (transaction) => {
      await db.query(
        `INSERT INTO series (id, "studyId", "seriesInstanceUid", modality,
         "createdAt", "updatedAt")
         VALUES (:series, :study, '2.25.99801', 'CT', now(), now())`,
        { replacements: { series, study: ST1 }, transaction }
      );
      for (const project of [A, B])
        await db.query(
          `INSERT INTO project_series ("projectId", "seriesId", "addedById",
           "addedByName", "addedAt", provenance)
           VALUES (:project, :series, 'synthetic', 'Synthetic', now(), 'initial')`,
          { replacements: { project, series }, transaction }
        );
      for (const [index, id] of images.entries())
        await db.query(
          `INSERT INTO patients_images (id, source, "seriesId", "isBrocken",
           status, "instanceNumber", "imageOrientationPatient",
           "imagePositionPatient", "numberOfFrames", "sopInstanceUid",
           "studyInstanceUid", "fileSha256", rows, columns, "pixelSpacing",
           "createdAt", "updatedAt")
           VALUES (:id, :source, :series, false, 'not_reviewed', :number,
           ARRAY[1,0,0,0,1,0]::double precision[],
           ARRAY[0,0,:position]::double precision[], 1, :sop,
           '2.25.991', :hash, 512, 512,
           ARRAY[0.7,0.7]::double precision[], now(), now())`,
          {
            replacements: {
              id,
              source: `/uploads/${P1}/${series}/${id}.dcm`,
              series,
              number: index + 10,
              position: index,
              sop: `2.25.9981${index}`,
              hash: String(index + 1).repeat(64),
            },
            transaction,
          }
        );
    });
    const route = `${writeBase(A, P1, ST1, series)}/review/complete`;
    const otherRoute = `${writeBase(B, P1, ST1, series)}/review/complete`;
    const detail = (project: string, reviewer = 'r1') =>
      call(
        'GET',
        `/projects/${project}/patients/${P1}/series/${series}`,
        reviewer
      ).then((response) => response.json());
    const complete = (path: string, presentedImageIds: string[]) =>
      call('POST', path, 'r1', 'doctor', {
        presentedImageIds,
        expectedImageSetRevision: imageSetRevisionFor(presentedImageIds),
      });
    const first = await complete(route, images);
    expect(first.status).toBe(200);
    const firstCompletion = await first.json();
    expect(firstCompletion).toMatchObject({
      imageCount: 3,
      implicitNormal: 3,
    });
    const other = await complete(otherRoute, images);
    expect(other.status).toBe(200);
    const otherCompletion = await other.json();
    const historical = await db.query<{ clinicalOrder: string | null }>(
      `SELECT "clinicalOrder" FROM project_series_review_completions
       WHERE id = '99999999-9999-4999-8999-000000000061'`,
      { type: QueryTypes.SELECT }
    );
    expect(historical).toEqual([{ clinicalOrder: null }]);
    const ownAbnormal = await call(
      'POST',
      `${writeBase(A, P1, ST1, series)}/images/${voted}/review/votes`,
      'r1',
      'doctor',
      { vote: 'abnormal', expected: none }
    );
    expect(ownAbnormal.status).toBe(201);
    const peerNormal = await call(
      'POST',
      `${writeBase(A, P1, ST1, series)}/images/${voted}/review/votes`,
      'r2',
      'doctor',
      { vote: 'normal', expected: none }
    );
    expect(peerNormal.status).toBe(201);
    const ownAndPeerVotes = () =>
      db.query<{ reviewerId: string; vote: string }>(
        `SELECT "reviewerId", vote FROM project_image_review_votes
         WHERE "projectId" = :project AND "patientImageId" = :image
         ORDER BY "reviewerId"`,
        {
          replacements: { project: A, image: voted },
          type: QueryTypes.SELECT,
        }
      );
    const votesBefore = await ownAndPeerVotes();
    expect(votesBefore).toEqual([
      { reviewerId: 'sub-r1', vote: 'abnormal' },
      { reviewerId: 'sub-r2', vote: 'normal' },
    ]);
    await db.query(
      `INSERT INTO project_image_review_completions
       (id, "projectId", "seriesId", "patientImageId", "runId",
        "scopeSeriesId", "completedById", "completedByName", "createdAt")
       VALUES ('99999999-9999-4999-8999-000000000095', :project, :series,
        :image, '99999999-9999-4999-8999-000000000096', :series,
        'historical', 'Synthetic historical', now())`,
      { replacements: { project: A, series, image: voted } }
    );
    await db.query(
      `INSERT INTO project_image_review_resolutions
       (id, "projectId", "seriesId", "patientImageId", label, origin,
        "confirmedByName", "createdAt")
       VALUES ('99999999-9999-4999-8999-000000000097', :project, :series,
        :image, 'ABNORMAL', 'legacy_confirmed', 'Synthetic historical', now())`,
      { replacements: { project: A, series, image: voted } }
    );
    await db.query(
      'UPDATE patients_images SET "isBrocken" = true WHERE id IN (:ids)',
      { replacements: { ids: [excluded, voted] } }
    );
    const {
      ProjectSeriesReviewCompletion,
      ProjectImageReviewState,
    } = require('../db/models/ProjectReview.model');
    const completionRows = () =>
      db.query<{
        id: string;
        projectId: string;
        imageIds: string[];
        completedAt: Date;
        clinicalOrder: string;
      }>(
        `SELECT id, "projectId", "imageIds", "completedAt", "clinicalOrder"
         FROM project_series_review_completions WHERE "seriesId" = :series
         ORDER BY "clinicalOrder" ASC`,
        { replacements: { series }, type: QueryTypes.SELECT }
      );
    const before = await completionRows();
    expect(before).toHaveLength(2);
    const forceCompletion = async (id: string, completedAt: Date) => {
      const hookName = `issue99_${randomBytes(8).toString('hex')}`;
      let overridden = false;
      ProjectSeriesReviewCompletion.addHook(
        'beforeCreate',
        hookName,
        (row: {
          setDataValue: (field: string, value: string | Date) => void;
        }) => {
          ProjectSeriesReviewCompletion.removeHook('beforeCreate', hookName);
          row.setDataValue('id', id);
          row.setDataValue('completedAt', completedAt);
          overridden = true;
        }
      );
      try {
        const response = await complete(route, [retained]);
        expect(overridden).toBe(true);
        return response;
      } finally {
        ProjectSeriesReviewCompletion.removeHook('beforeCreate', hookName);
      }
    };
    const tiedId = '00000000-0000-4000-8000-000000000001';
    const tied = await forceCompletion(tiedId, before[0].completedAt);
    expect(tied.status).toBe(200);
    expect((await tied.json()).completionId).toBe(tiedId);
    expect((await detail(A)).ownCompletion.id).toBe(tiedId);
    const regressedId = '00000000-0000-4000-8000-000000000000';
    const regressed = await forceCompletion(
      regressedId,
      new Date(before[0].completedAt.getTime() - 86_400_000)
    );
    expect(regressed.status).toBe(200);
    expect((await regressed.json()).completionId).toBe(regressedId);
    const latest = await detail(A);
    expect(latest.ownCompletion.id).toBe(regressedId);
    expect(latest.ownCompletion.current).toBe(true);
    expect(
      latest.images.find((image: { id: string }) => image.id === retained)
    ).toMatchObject({ ownImplicitNormal: true });
    expect(
      latest.images.find((image: { id: string }) => image.id === excluded)
    ).toMatchObject({ ownImplicitNormal: false });
    const summary = await (
      await call('GET', `/projects/${A}/patients/${P1}/studies/${ST1}/series`)
    ).json();
    expect(
      summary.find((entry: { id: string }) => entry.id === series)
    ).toMatchObject({ ownCompletionCurrent: true });
    const states = await db.query<{
      projectId: string;
      patientImageId: string;
      reviewState: string;
      votesCount: number;
      implicitNormals: number;
    }>(
      `SELECT "projectId", "patientImageId", "reviewState", "votesCount",
       "implicitNormals" FROM project_image_review_states
       WHERE "seriesId" = :series ORDER BY "projectId", "patientImageId"`,
      { replacements: { series }, type: QueryTypes.SELECT }
    );
    const state = (project: string, image: string) =>
      states.find(
        (row) => row.projectId === project && row.patientImageId === image
      );
    expect(state(A, excluded)).toMatchObject({
      reviewState: 'NOT_REVIEWED',
      votesCount: 0,
      implicitNormals: 0,
    });
    expect(state(A, voted)).toMatchObject({
      reviewState: 'ABNORMAL',
      votesCount: 2,
      implicitNormals: 0,
    });
    expect(await ownAndPeerVotes()).toEqual(votesBefore);
    const [resolved] = await db.query<{ source: string; completions: number }>(
      `SELECT s."reviewStateSource" AS source,
       (SELECT count(*)::int FROM project_image_review_completions
        WHERE "projectId" = :project AND "patientImageId" = :image) AS completions
       FROM project_image_review_states s
       WHERE s."projectId" = :project AND s."patientImageId" = :image`,
      {
        replacements: { project: A, image: voted },
        type: QueryTypes.SELECT,
      }
    );
    expect(resolved).toEqual({ source: 'RESOLUTION', completions: 1 });
    expect(state(A, retained)).toMatchObject({
      reviewState: 'NORMAL',
      votesCount: 0,
      implicitNormals: 1,
    });
    expect(state(B, excluded)).toMatchObject({
      reviewState: 'NORMAL',
      implicitNormals: 1,
    });
    expect(state(B, voted)).toMatchObject({
      reviewState: 'NORMAL',
      implicitNormals: 1,
    });
    expect((await detail(B)).ownCompletion.id).toBe(
      otherCompletion.completionId
    );
    const after = await completionRows();
    expect(after).toHaveLength(4);
    for (const original of before)
      expect(after.find((row) => row.id === original.id)).toEqual(original);
    const clinicalOrders = after.map((row) => BigInt(row.clinicalOrder));
    expect(new Set(clinicalOrders).size).toBe(4);
    expect(clinicalOrders[2]).toBeGreaterThan(clinicalOrders[0]);
    expect(clinicalOrders[3]).toBeGreaterThan(clinicalOrders[2]);

    const hookName = `issue99_${randomBytes(8).toString('hex')}`;
    ProjectImageReviewState.addHook('beforeBulkCreate', hookName, () => {
      throw new Error('Synthetic completion projection failure');
    });
    let failed: globalThis.Response | undefined;
    try {
      failed = await complete(route, [retained]);
    } finally {
      ProjectImageReviewState.removeHook('beforeBulkCreate', hookName);
    }
    expect(failed?.status).toBe(500);
    expect(await completionRows()).toEqual(after);
    expect((await detail(A)).ownCompletion.id).toBe(regressedId);
    const finalStates = await db.query<{
      projectId: string;
      patientImageId: string;
      reviewState: string;
      votesCount: number;
      implicitNormals: number;
    }>(
      `SELECT "projectId", "patientImageId", "reviewState", "votesCount",
       "implicitNormals" FROM project_image_review_states
       WHERE "seriesId" = :series ORDER BY "projectId", "patientImageId"`,
      { replacements: { series }, type: QueryTypes.SELECT }
    );
    expect(finalStates).toEqual(states);
  });

  it('keeps retired legacy HTTP routes out of PROJECT_SCOPED mode without side effects', async () => {
    const file = path.join(root, P1, SHARED, `${I1}.dcm`);
    const before = await readFile(file);
    const [patientBefore] = await db.query<{ deletedAt: Date | null }>(
      'SELECT "deletedAt" FROM patients WHERE id = :id',
      { replacements: { id: P1 }, type: QueryTypes.SELECT }
    );
    for (const [method, route, body] of [
      ['GET', '/patients'],
      ['GET', `/patients/${P1}`],
      ['GET', `/patients/slug/synthetic-one`],
      ['GET', `/patients/${P1}/studies`],
      ['GET', `/patients/${P1}/series/${SHARED}`],
      ['GET', `/patients/${P1}/images/${I1}/file`],
      ['DELETE', `/patients/${P1}`],
      ['POST', `/patients/${P1}/upload-sessions`, {}],
      ['GET', '/upload-sessions/synthetic'],
      ['PUT', '/upload-sessions/synthetic/chunks/0'],
      ['POST', '/upload-sessions/synthetic/complete'],
      ['GET', '/dataset-snapshots'],
      ['POST', '/llm/check-items', {}],
      ['POST', '/llm/inference', {}],
    ] as const) {
      const response = await call(method, route, 'r1', 'doctor', body);
      expect({ method, route, status: response.status }).toMatchObject({
        method,
        route,
        status: 410,
      });
      const text = await response.text();
      expect(text).not.toContain('synthetic-dicom');
      expect(text).not.toContain('own A');
    }
    expect(await readFile(file)).toEqual(before);
    const [patientAfter] = await db.query<{ deletedAt: Date | null }>(
      'SELECT "deletedAt" FROM patients WHERE id = :id',
      { replacements: { id: P1 }, type: QueryTypes.SELECT }
    );
    expect(patientAfter).toEqual(patientBefore);
  });

  it('protects member patients from legacy trash and permanent deletion, including archived projects', async () => {
    const legacyKeycloak = {
      protect:
        () =>
        (
          req: express.Request,
          res: express.Response,
          next: express.NextFunction
        ) => {
          if (!req.header('x-test-user')) return void res.status(401).end();
          next();
        },
    };
    const { setupAPIRoutes } = require('../api/v1/api');
    const app = express();
    app.use(express.json());
    setupAPIRoutes(app, legacyKeycloak as never, 'LEGACY');
    const legacy = app.listen(0);
    await new Promise((resolve) => legacy.once('listening', resolve));
    const url = `http://127.0.0.1:${
      (legacy.address() as AddressInfo).port
    }/api/v1`;
    const file = path.join(root, P2, ONLY_B, `${IB}.dcm`);
    const original = await readFile(file);
    try {
      await db.query(
        `UPDATE research_projects SET status = 'ARCHIVED' WHERE id = :id`,
        {
          replacements: { id: B },
        }
      );
      for (const [method, route] of [
        ['DELETE', `/patients/${P2}`],
        ['POST', `/patients/${P2}/trash?type=delete`],
      ]) {
        const response = await fetch(`${url}${route}`, {
          method,
          headers: { 'x-test-user': 'admin' },
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'PATIENT_IN_RESEARCH_PROJECT',
        });
      }
      expect(await readFile(file)).toEqual(original);
      const [patient] = await db.query<{ deletedAt: Date | null }>(
        'SELECT "deletedAt" FROM patients WHERE id = :id',
        { replacements: { id: P2 }, type: QueryTypes.SELECT }
      );
      expect(patient.deletedAt).toBeNull();
    } finally {
      await db.query(
        `UPDATE research_projects SET status = 'ACTIVE' WHERE id = :id`,
        {
          replacements: { id: B },
        }
      );
      await new Promise<void>((resolve) => legacy.close(() => resolve()));
    }
  });

  it('serializes a membership insert with patient trash in either order', async () => {
    for (const [n, membershipFirst] of [
      [7, true],
      [8, false],
    ] as const) {
      const patient = `99999999-9999-4999-8999-0000000000${n}1`;
      const study = `99999999-9999-4999-8999-0000000000${n}2`;
      const series = `99999999-9999-4999-8999-0000000000${n}3`;
      await db.query(
        `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
         VALUES (:patient, 'Synthetic', :slug, 'synthetic', 'Synthetic', now(), now())`,
        { replacements: { patient, slug: `concurrency-${n}` } }
      );
      await db.query(
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
         VALUES (:study, :patient, :uid, now(), now())`,
        { replacements: { study, patient, uid: `2.25.99${n}1` } }
      );
      await db.query(
        `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
         VALUES (:series, :study, :uid, now(), now())`,
        { replacements: { series, study, uid: `2.25.99${n}2` } }
      );
      const first = await db.transaction();
      const second = await db.transaction();
      let firstCommitted = false;
      try {
        const insert = (transaction: typeof first) =>
          db.query(
            `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
           VALUES (:project, :series, 'synthetic', 'Synthetic', now(), 'archive_add')`,
            { replacements: { project: A, series }, transaction }
          );
        const trash = (transaction: typeof first) =>
          db.query(
            `UPDATE patients SET "deletedAt" = now() WHERE id = :patient`,
            { replacements: { patient }, transaction }
          );
        await (membershipFirst ? insert(first) : trash(first));
        let settled = false;
        const pending = (membershipFirst ? trash(second) : insert(second))
          .then(() => {
            settled = true;
            return null;
          })
          .catch((error: unknown) => {
            settled = true;
            return error;
          });
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(settled).toBe(false);
        await first.commit();
        firstCommitted = true;
        const error = (await pending) as {
          parent?: { code?: string; constraint?: string };
        };
        expect(error?.parent).toMatchObject({
          code: '23514',
          constraint: membershipFirst
            ? 'patients_project_membership_protect'
            : 'project_series_patient_active',
        });
      } finally {
        if (!firstCommitted) await first.rollback();
        await second.rollback();
      }
    }
  });

  it('keeps the global freeze endpoint operational in PROJECT_SCOPED mode', async () => {
    const state = await call('GET', '/review/freeze');
    expect(state.status).toBe(200);
    const frozen = await adminCall('POST', '/review/freeze', {
      reason: 'Synthetic maintenance',
    });
    expect(frozen.status).toBe(200);
    const thawed = await adminCall('POST', '/review/unfreeze');
    expect(thawed.status).toBe(200);
  });

  it('rehearses two research directions sharing one physical archive without sharing historical review evidence', async () => {
    const [before] = await db.query<{
      patients: number;
      studies: number;
      series: number;
      images: number;
    }>(
      `SELECT (SELECT count(*)::int FROM patients) AS patients,
              (SELECT count(*)::int FROM studies) AS studies,
              (SELECT count(*)::int FROM series) AS series,
              (SELECT count(*)::int FROM patients_images) AS images`,
      { type: QueryTypes.SELECT }
    );
    const physicalFile = path.join(root, P1, SHARED, `${I1}.dcm`);
    const fileBefore = await readFile(physicalFile);
    const createA = await adminCall('POST', '/projects', {
      slug: 'synthetic-pediatric-bronchiectasis',
      name: 'Synthetic Pediatric Bronchiectasis',
    });
    const createB = await adminCall('POST', '/projects', {
      slug: 'synthetic-other-direction',
      name: 'Synthetic Other Direction',
    });
    expect([createA.status, createB.status]).toEqual([201, 201]);
    const projectA = (await createA.json()).id as string;
    const projectB = (await createB.json()).id as string;
    for (const [projectId, seriesId] of [
      [projectA, SHARED],
      [projectA, ONLY_A],
      [projectB, SHARED],
      [projectB, ONLY_B],
    ])
      await db.query(
        `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
         VALUES (:projectId, :seriesId, 'synthetic-admin', 'Synthetic Admin', now(), 'initial')`,
        { replacements: { projectId, seriesId } }
      );

    // Historical-shaped evidence is attributed only to A. The separate #98
    // suite validates the actual backfill and immutable source reconciliation.
    const historicalVote = randomUUID();
    const historicalCompletion = randomUUID();
    const historicalAt = new Date('2020-01-01T00:00:00.000Z');
    await db.query(
      `INSERT INTO project_image_review_votes (id, "projectId", "seriesId", "patientImageId",
       "reviewerId", "reviewerName", vote, comment, revision, "createdAt", "updatedAt")
       VALUES (:id, :projectId, :seriesId, :imageId, 'sub-r1', 'Synthetic Historical Reviewer',
       'abnormal', 'historical A only', 1, :historicalAt, :historicalAt)`,
      {
        replacements: {
          id: historicalVote,
          projectId: projectA,
          seriesId: SHARED,
          imageId: I1,
          historicalAt,
        },
      }
    );
    await db.query(
      `INSERT INTO project_series_review_completions (id, "projectId", "seriesId", "reviewerId",
       "reviewerName", "imageIds", "imageCount", "imageSetHash", "completedAt", "clinicalOrder")
       VALUES (:id, :projectId, :seriesId, 'sub-r1', 'Synthetic Historical Reviewer',
       ARRAY[:image1,:image2]::uuid[], 2, :hash, :historicalAt, NULL)`,
      {
        replacements: {
          id: historicalCompletion,
          projectId: projectA,
          seriesId: SHARED,
          image1: I1,
          image2: I2,
          hash: imageSetRevisionFor([I1, I2]),
          historicalAt,
        },
      }
    );
    for (const [imageId, state, source, votes, abnormal, implicit] of [
      [I1, 'ABNORMAL', 'VOTES', 1, 1, 0],
      [I2, 'NORMAL', 'FINISH_REVIEW', 0, 0, 1],
    ] as const)
      await db.query(
        `INSERT INTO project_image_review_states ("projectId", "seriesId", "patientImageId",
         "reviewState", "reviewStateSource", "votesCount", "normalVotes", "abnormalVotes",
         "uncertainVotes", "implicitNormals", "updatedAt")
         VALUES (:projectId, :seriesId, :imageId, :state, :source, :votes, 0, :abnormal, 0, :implicit, now())`,
        {
          replacements: {
            projectId: projectA,
            seriesId: SHARED,
            imageId,
            state,
            source,
            votes,
            abnormal,
            implicit,
          },
        }
      );

    const route = (projectId: string) =>
      `/projects/${projectId}/patients/${P1}/series/${SHARED}`;
    const ownA = await (await call('GET', route(projectA))).json();
    const ownB = await (await call('GET', route(projectB))).json();
    expect(
      ownA.images.find((image: { id: string }) => image.id === I1).ownVote
    ).toMatchObject({ id: historicalVote, comment: 'historical A only' });
    expect(ownA.ownCompletion).toMatchObject({ id: historicalCompletion });
    expect(
      ownB.images.every((image: { ownVote: unknown }) => !image.ownVote)
    ).toBe(true);
    expect(ownB.ownCompletion).toBeNull();
    const [emptyB] = await db.query<{ count: number }>(
      `SELECT (SELECT count(*) FROM project_image_review_votes WHERE "projectId" = :projectId)
            + (SELECT count(*) FROM project_series_review_completions WHERE "projectId" = :projectId)
            + (SELECT count(*) FROM project_image_review_states WHERE "projectId" = :projectId)
            AS count`,
      { replacements: { projectId: projectB }, type: QueryTypes.SELECT }
    );
    expect(Number(emptyB.count)).toBe(0);
    const aCompletionBefore = await db.query(
      `SELECT id, "completedAt", "clinicalOrder", "imageIds"
       FROM project_series_review_completions WHERE "projectId" = :projectId`,
      { replacements: { projectId: projectA }, type: QueryTypes.SELECT }
    );
    const aProjectionBefore = await db.query(
      `SELECT "patientImageId", "reviewState", "reviewStateSource", "implicitNormals", "updatedAt"
       FROM project_image_review_states WHERE "projectId" = :projectId ORDER BY "patientImageId"`,
      { replacements: { projectId: projectA }, type: QueryTypes.SELECT }
    );
    const seriesFor = async (
      projectId: string,
      patientId: string,
      studyId: string
    ) =>
      (
        await (
          await call(
            'GET',
            `/projects/${projectId}/patients/${patientId}/studies/${studyId}/series`
          )
        ).json()
      ).map((row: { id: string }) => row.id);
    expect(await seriesFor(projectA, P1, ST2)).toEqual([ONLY_A]);
    expect(await seriesFor(projectB, P2, ST3)).toEqual([ONLY_B]);
    expect(await seriesFor(projectA, P1, ST1)).toEqual([SHARED]);
    expect(await seriesFor(projectB, P1, ST1)).toEqual([SHARED]);
    const fileA = await call('GET', `${route(projectA)}/images/${I1}/file`);
    const fileB = await call('GET', `${route(projectB)}/images/${I1}/file`);
    expect([fileA.status, fileB.status]).toEqual([200, 200]);
    expect(await fileA.text()).toBe(await fileB.text());
    expect(
      (
        await adminCall(
          'POST',
          `${writeBase(projectB)}/images/${I1}/review/votes`,
          {
            vote: 'normal',
            expected: none,
          }
        )
      ).status
    ).toBe(403);
    expect(
      (
        await call(
          'POST',
          `${writeBase(projectB)}/images/${I1}/review/votes`,
          'r1',
          'doctor',
          { vote: 'normal', expected: none }
        )
      ).status
    ).toBe(201);
    const [persistedB] = await db.query<{ vote: string }>(
      `SELECT vote FROM project_image_review_votes WHERE "projectId" = :projectId AND "patientImageId" = :imageId`,
      {
        replacements: { projectId: projectB, imageId: I1 },
        type: QueryTypes.SELECT,
      }
    );
    expect(persistedB.vote).toBe('normal');
    const [bProjection] = await db.query<{ reviewState: string }>(
      `SELECT "reviewState" FROM project_image_review_states
       WHERE "projectId" = :projectId AND "patientImageId" = :imageId`,
      {
        replacements: { projectId: projectB, imageId: I1 },
        type: QueryTypes.SELECT,
      }
    );
    expect(bProjection.reviewState).toBe('NORMAL');
    expect(
      await db.query(
        `SELECT id, "completedAt", "clinicalOrder", "imageIds"
         FROM project_series_review_completions WHERE "projectId" = :projectId`,
        { replacements: { projectId: projectA }, type: QueryTypes.SELECT }
      )
    ).toEqual(aCompletionBefore);
    expect(
      await db.query(
        `SELECT "patientImageId", "reviewState", "reviewStateSource", "implicitNormals", "updatedAt"
         FROM project_image_review_states WHERE "projectId" = :projectId ORDER BY "patientImageId"`,
        { replacements: { projectId: projectA }, type: QueryTypes.SELECT }
      )
    ).toEqual(aProjectionBefore);
    const [unchangedA] = await db.query<{
      id: string;
      comment: string;
      createdAt: Date;
    }>(
      `SELECT id, comment, "createdAt" FROM project_image_review_votes WHERE id = :id`,
      { replacements: { id: historicalVote }, type: QueryTypes.SELECT }
    );
    expect(unchangedA).toMatchObject({
      id: historicalVote,
      comment: 'historical A only',
      createdAt: historicalAt,
    });
    const [after] = await db.query<typeof before>(
      `SELECT (SELECT count(*)::int FROM patients) AS patients,
              (SELECT count(*)::int FROM studies) AS studies,
              (SELECT count(*)::int FROM series) AS series,
              (SELECT count(*)::int FROM patients_images) AS images`,
      { type: QueryTypes.SELECT }
    );
    expect(after).toEqual(before);
    expect(await readFile(physicalFile)).toEqual(fileBefore);
  });
});
