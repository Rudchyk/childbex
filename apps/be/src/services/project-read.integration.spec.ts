/** Issue #99: synthetic project reads in a fresh scratch schema of the approved
 * disposable database. Public and all pre-existing contents are untouched. */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { QueryTypes, Sequelize } from 'sequelize';

jest.mock('./logger.service', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    fatal: jest.fn(),
  },
}));

const enabled = process.env.CHILDBEX_99_DISPOSABLE === '1';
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

suite('Issue #99 project read API (approved disposable PostgreSQL)', () => {
  let admin: Sequelize;
  let db: Sequelize;
  let scratch: string;
  let root: string;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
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
    root = await mkdtemp(path.join(os.tmpdir(), 'childbex-99-'));
    process.env.UPLOAD_ROOT = root;
    process.env.DB_NAME = database;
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
      "reviewerName", "imageIds", "imageCount", "imageSetHash", "completedAt")
      VALUES ($1, $2, $3, 'sub-r1', 'R1', ARRAY[$4,$5]::uuid[], 2, $6, now())`,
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
    setupAPIRoutes(app, fakeKeycloak as never);
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db?.close();
    if (admin && scratch && /^issue99_[0-9a-f]{16}$/.test(scratch)) {
      await admin.query(`DROP SCHEMA "${scratch}" CASCADE`);
    }
    await admin?.close();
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
});
