/**
 * Issue #85 (Blind Review) Phase 85.2: Ordinary Review noninterference against
 * PostgreSQL, over HTTP with a fake Keycloak, in PROJECT_SCOPED mode.
 * Synthetic data only.
 *
 * Reviewer A's own state and A's request sequence are held constant while
 * reviewer B's clinical evidence varies: none; B Normal; B Abnormal; B Not
 * sure with a comment; B Complete Review (implicit Normals); B's votes and
 * completion on the same physical Series in another project; legacy and
 * project resolution evidence; and all of them at once. Every response A
 * receives (patient, studies, Series list and detail, vote create and patch,
 * bulk, Complete Review, their error responses, Cache-Control and Vary) must
 * be identical across these states, also after A's own Complete Review.
 *
 * Determinism: fixture identifiers and timestamps are constants. The only
 * values the server generates for A (A's new vote IDs, completion ID and
 * completion time) are relabelled by order of first appearance, and only
 * after proving that each one is A's own row. Every other UUID and timestamp
 * in A's responses must be a fixture constant, so a peer identifier, time or
 * value cannot hide behind the relabelling.
 *
 * Exposure rows do not exist yet (Phase 85.3): nothing here creates or
 * simulates one.
 *
 * Runs only when TEST_DATABASE_URL is set, in its own database
 * "<name of TEST_DATABASE_URL>_blind_review" (created when missing), or under
 * scripts/issue81-postgres-runner.js in a scratch schema of the authorized
 * disposable database. Every variant recreates and migrates its schema.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import * as schemaLibrary from '@libs/schemas';
import { QueryTypes, Sequelize } from 'sequelize';
import type * as MigratorModule from '../db/migrator';
// Plain CommonJS outside the Nx projects, like the #81 guard (scripts/).
const scratchTarget: typeof import('../../../../scripts/issue81-scratch-target') = require('../../../../scripts/issue81-scratch-target');
type ScratchTarget =
  import('../../../../scripts/issue81-scratch-target').ScratchTarget;

jest.mock('./logger.service', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    fatal: jest.fn(),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- synthetic JSON under test
type Json = any;

const databaseUrl = process.env.TEST_DATABASE_URL;
const scratchMode = scratchTarget.enabled();
let target: ScratchTarget | undefined;
let schema = '';
const resetSchemaSql = () =>
  target
    ? target.resetSql(schema)
    : 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;';
const describeWithDatabase =
  databaseUrl || scratchMode ? describe : describe.skip;
if (!databaseUrl && !scratchMode) {
  console.info(
    'Skipping PostgreSQL Blind Review tests: TEST_DATABASE_URL is not set.'
  );
}

jest.setTimeout(240_000);

// --- Synthetic fixture -----------------------------------------------------------
const id = (n: number) =>
  `85858585-8585-4585-8585-${String(n).padStart(12, '0')}`;
const PATIENT = id(1);
const STUDY = id(2);
const SHARED = id(3); // physical Series in both projects
const ONLY_A = id(4); // physical Series in project A only
const PA = id(5);
const PB = id(6);
const I1 = id(11);
const I2 = id(12);
const I3 = id(13);
const BROKEN = id(14);
const IA = id(15);
const A_VOTE = id(21);
const A_COMPLETION = id(22);
const PEER_PROJECT_RESOLUTION = id(31);
const PEER_LEGACY_VOTE = id(32);
const PEER_LEGACY_RESOLUTION = id(33);
const MISSING = id(99);
const FIXTURE_IDS = new Set([
  PATIENT,
  STUDY,
  SHARED,
  ONLY_A,
  PA,
  PB,
  I1,
  I2,
  I3,
  BROKEN,
  IA,
  A_VOTE,
  A_COMPLETION,
  MISSING,
]);
const A_COMPLETED_AT = '2026-01-01T01:00:00.000Z';
const FIXTURE_TIMES = new Set([A_COMPLETED_AT]);
const REVIEWABLE = [I1, I2, I3];
const revision = (ids: readonly string[]) =>
  createHash('sha256')
    .update([...ids].sort().join('\n'))
    .digest('hex');
/** Text that exists only in peer evidence; never in A's responses. */
const PEER_COMMENT = 'PEER-B-COMMENT-85';
const PEER_NAME = 'PEER-B-NAME-85';

interface Actor {
  user: string | null;
  roles?: string;
  client?: string;
  dashboard?: string;
  untrusted?: string;
}
const A: Actor = { user: 'a', roles: 'doctor' };
const B: Actor = { user: 'b', roles: 'doctor' };
const ADMIN: Actor = { user: 'admin', roles: 'user', dashboard: 'admin' };

const base = (project: string) => `/projects/${project}/patients/${PATIENT}`;
const write = (project: string, series = SHARED) =>
  `${base(project)}/studies/${STUDY}/series/${series}`;
const route = {
  patients: (p: string) => `/projects/${p}/patients`,
  patient: (p: string) => base(p),
  studies: (p: string) => `${base(p)}/studies`,
  seriesList: (p: string) => `${base(p)}/studies/${STUDY}/series`,
  detail: (p: string, series = SHARED) => `${base(p)}/series/${series}`,
  vote: (p: string, image: string) =>
    `${write(p)}/images/${image}/review/votes`,
  patch: (p: string, image: string, vote: string) =>
    `${write(p)}/images/${image}/review/votes/${vote}`,
  bulk: (p: string) => `${write(p)}/review/votes`,
  complete: (p: string) => `${write(p)}/review/complete`,
};
const NONE = { voteId: null, revision: null };

describeWithDatabase(
  'Issue #85 Ordinary Review noninterference (PostgreSQL)',
  () => {
    let sequelize: Sequelize;
    let migrator: typeof MigratorModule;
    let tmp: string;
    let server: Server;
    let origin: string;
    const savedClient = process.env.KEYCLOAK_CLIENT;

    beforeAll(async () => {
      if (scratchMode) {
        target = await scratchTarget.createTarget();
        schema = await target.createSchema();
      } else {
        const url = new URL(databaseUrl as string);
        const database = `${url.pathname.slice(1)}_blind_review`;
        if (!/test/i.test(database)) {
          throw new Error(
            `TEST_DATABASE_URL must name a test database (got "${database}").`
          );
        }
        if (url.port && url.port !== '5432') {
          throw new Error(
            'TEST_DATABASE_URL must use port 5432 (DB_* has no port).'
          );
        }
        const admin = new Sequelize(databaseUrl as string, { logging: false });
        const exists = await admin.query(
          'SELECT 1 FROM pg_database WHERE datname = $1',
          {
            bind: [database],
            type: QueryTypes.SELECT,
          }
        );
        if (!exists.length) await admin.query(`CREATE DATABASE "${database}"`);
        await admin.close();
        process.env.DB_USER = decodeURIComponent(url.username);
        process.env.DB_PASS = decodeURIComponent(url.password);
        process.env.DB_HOST = url.hostname;
        process.env.DB_NAME = database;
      }
      // The technical-admin check reads resource_access.dashboard; the trusted
      // ChildBEx client is the same one here.
      process.env.KEYCLOAK_CLIENT = 'dashboard';
      tmp = await mkdtemp(path.join(os.tmpdir(), 'childbex-85-'));
      process.env.UPLOAD_ROOT = path.join(tmp, 'uploads');
      process.env.UPLOAD_SESSIONS_DIR = path.join(tmp, 'sessions');

      // patients.service first: it and the models import each other.
      require('./patients.service');
      ({ sequelize } = require('../db/sequelize'));
      if (target) target.pin(sequelize, schema);
      migrator = require('../db/migrator');

      const roles = (request: express.Request, name: string) =>
        (request.header(name) ?? '').split(',').filter(Boolean);
      const fakeKeycloak = {
        protect:
          () =>
          (
            request: express.Request,
            response: express.Response,
            next: express.NextFunction
          ) => {
            const user = request.header('x-test-user');
            if (!user) return void response.status(401).end();
            (request as unknown as { kauth: unknown }).kauth = {
              grant: {
                access_token: {
                  content: {
                    sub: `sub-${user}`,
                    name: user === 'b' ? PEER_NAME : `Reviewer ${user}`,
                    realm_access: { roles: roles(request, 'x-test-roles') },
                    resource_access: {
                      dashboard: {
                        roles: [
                          ...roles(request, 'x-test-dashboard'),
                          ...roles(request, 'x-test-client'),
                        ],
                      },
                      untrusted: { roles: roles(request, 'x-test-untrusted') },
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
      await sequelize?.query(resetSchemaSql());
      await sequelize?.close();
      await target?.close();
      if (tmp) await rm(tmp, { recursive: true, force: true });
      if (savedClient === undefined) delete process.env.KEYCLOAK_CLIENT;
      else process.env.KEYCLOAK_CLIENT = savedClient;
    });

    const sql = async (text: string, bind: unknown[] = []) => {
      try {
        return await sequelize.query(text, { bind });
      } catch (error) {
        const cause = (
          error as { parent?: { code?: string; message?: string } }
        ).parent;
        throw new Error(
          `Fixture SQL failed: ${cause?.code ?? ''} ${
            cause?.message ?? (error as Error).message
          }`
        );
      }
    };
    const rows = <T extends object>(text: string, bind: unknown[] = []) =>
      sequelize.query<T>(text, { bind, type: QueryTypes.SELECT });

    const call = async (
      actor: Actor,
      method: string,
      url: string,
      body?: unknown
    ) => {
      const response = await fetch(`${origin}/api/v1${url}`, {
        method,
        headers: {
          ...(actor.user ? { 'x-test-user': actor.user } : {}),
          ...(actor.roles ? { 'x-test-roles': actor.roles } : {}),
          ...(actor.client ? { 'x-test-client': actor.client } : {}),
          ...(actor.dashboard ? { 'x-test-dashboard': actor.dashboard } : {}),
          ...(actor.untrusted ? { 'x-test-untrusted': actor.untrusted } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let json: unknown = text;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        // not JSON: kept as text
      }
      return {
        status: response.status,
        cacheControl: response.headers.get('cache-control'),
        vary: response.headers.get('vary'),
        body: json as Json,
      };
    };
    const ok = async (
      actor: Actor,
      method: string,
      url: string,
      body?: unknown
    ) => {
      const result = await call(actor, method, url, body);
      if (result.status >= 300)
        throw new Error(
          `${method} ${url}: ${result.status} ${JSON.stringify(result.body)}`
        );
      return result.body;
    };

    /** Fresh schema, all migrations, the physical archive and A's constant own state. */
    const seedBase = async () => {
      await sequelize.query(resetSchemaSql());
      await migrator.migrateUp(sequelize);
      await sql(
        `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
       VALUES ($1, 'Synthetic', 'synthetic-85', 'synthetic', 'Synthetic', '2026-01-01', '2026-01-01')`,
        [PATIENT]
      );
      await sql(
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "studyDate", "studyTime", "createdAt", "updatedAt")
       VALUES ($1, $2, '2.25.8501', '2026-01-02', '101500', '2026-01-01', '2026-01-01')`,
        [STUDY, PATIENT]
      );
      for (const [series, number, uid] of [
        [SHARED, 1, '2.25.8511'],
        [ONLY_A, 2, '2.25.8512'],
      ] as const) {
        await sql(
          `INSERT INTO series (id, "studyId", "seriesInstanceUid", "seriesNumber", "seriesDescription", modality,
           "sliceThickness", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, 'SYNTHETIC', 'CT', 1.25, '2026-01-01', '2026-01-01')`,
          [series, STUDY, uid, number]
        );
      }
      for (const [image, series, n, broken] of [
        [I1, SHARED, 1, false],
        [I2, SHARED, 2, false],
        [I3, SHARED, 3, false],
        [BROKEN, SHARED, 4, true],
        [IA, ONLY_A, 1, false],
      ] as const) {
        await sql(
          `INSERT INTO patients_images (id, source, "seriesId", "isBrocken", status, notes,
           "instanceNumber", "imageOrientationPatient", "imagePositionPatient", "numberOfFrames",
           "sopInstanceUid", "studyInstanceUid", "fileSha256", rows, columns, "pixelSpacing",
           "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, 'not_reviewed', $5, $6,
           ARRAY[1,0,0,0,1,0]::double precision[], ARRAY[0, 0, $9::double precision], 1,
           $7, '2.25.8501', $8, 512, 512, ARRAY[0.7,0.7]::double precision[], '2026-01-01', '2026-01-01')`,
          [
            image,
            `/uploads/${PATIENT}/${series}/${image}.dcm`,
            series,
            broken,
            broken ? 'Synthetic decoding failure' : null,
            n,
            `2.25.85${n}${series === SHARED ? 1 : 2}`,
            'e'.repeat(64),
            n,
          ]
        );
      }
      for (const [project, slug] of [
        [PA, 'synthetic-a'],
        [PB, 'synthetic-b'],
      ]) {
        await sql(
          `INSERT INTO research_projects (id, slug, name, status, "createdAt", "updatedAt")
         VALUES ($1, $2, $2, 'ACTIVE', '2026-01-01', '2026-01-01')`,
          [project, slug]
        );
      }
      for (const [project, series] of [
        [PA, SHARED],
        [PA, ONLY_A],
        [PB, SHARED],
      ]) {
        await sql(
          `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
         VALUES ($1, $2, 'synthetic', 'Synthetic', '2026-01-01', 'initial')`,
          [project, series]
        );
      }
      // A's own state: an Abnormal vote with a comment and an earlier completion.
      await sql(
        `INSERT INTO project_image_review_votes (id, "projectId", "seriesId", "patientImageId",
         "reviewerId", "reviewerName", vote, comment, revision, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'sub-a', 'Reviewer a', 'abnormal', 'own A comment', 1,
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        [A_VOTE, PA, SHARED, I1]
      );
      await sql(
        `INSERT INTO project_series_review_completions (id, "projectId", "seriesId", "reviewerId",
         "reviewerName", "imageIds", "imageCount", "imageSetHash", "completedAt", "clinicalOrder")
       VALUES ($1, $2, $3, 'sub-a', 'Reviewer a', ARRAY[$4, $5, $6]::uuid[], 3, $7, $8, NULL)`,
        [
          A_COMPLETION,
          PA,
          SHARED,
          I1,
          I2,
          I3,
          revision(REVIEWABLE),
          A_COMPLETED_AT,
        ]
      );
    };

    /** B's clinical evidence, written through the real API where one exists. */
    const peer = {
      normal: async () => {
        await ok(B, 'POST', route.vote(PA, I1), {
          vote: 'normal',
          expected: NONE,
        });
      },
      abnormal: async () => {
        await ok(B, 'POST', route.bulk(PA), {
          imageIds: [I1, I2],
          vote: 'abnormal',
          expected: [I1, I2].map((imageId) => ({ imageId, ...NONE })),
        });
      },
      uncertainWithComment: async () => {
        await ok(B, 'POST', route.vote(PA, I2), {
          vote: 'uncertain',
          comment: PEER_COMMENT,
          expected: NONE,
        });
      },
      completeReview: async () => {
        const detail = await ok(B, 'GET', route.detail(PA));
        await ok(B, 'POST', route.complete(PA), {
          presentedImageIds: REVIEWABLE,
          expectedImageSetRevision: detail.currentImageSetRevision,
        });
      },
      otherProject: async () => {
        await ok(B, 'POST', route.vote(PB, I1), {
          vote: 'abnormal',
          comment: PEER_COMMENT,
          expected: NONE,
        });
        await ok(B, 'POST', route.vote(PB, I3), {
          vote: 'normal',
          expected: NONE,
        });
        await ok(B, 'POST', route.complete(PB), {
          presentedImageIds: REVIEWABLE,
          expectedImageSetRevision: revision(REVIEWABLE),
        });
      },
      resolutions: async () => {
        await sql(
          `INSERT INTO project_image_review_resolutions (id, "projectId", "seriesId", "patientImageId", label,
           origin, "resolverId", "resolverName", comment, "createdAt")
         VALUES ($1, $2, $3, $4, 'NORMAL', 'admin', 'sub-resolver', $5, $6, now())`,
          [PEER_PROJECT_RESOLUTION, PA, SHARED, I1, PEER_NAME, PEER_COMMENT]
        );
        await sql(
          `INSERT INTO patient_image_review_votes (id, "patientImageId", "reviewerId", "reviewerName", vote,
           comment, "createdAt", "updatedAt")
         VALUES ($1, $2, 'sub-b', $3, 'normal', $4, now(), now())`,
          [PEER_LEGACY_VOTE, I1, PEER_NAME, PEER_COMMENT]
        );
        await sql(
          `INSERT INTO patient_image_review_resolutions (id, "patientImageId", label, origin, "resolverId",
           "resolverName", comment, "createdAt")
         VALUES ($1, $2, 'ABNORMAL', 'admin', 'sub-resolver', $3, $4, now())`,
          [PEER_LEGACY_RESOLUTION, I1, PEER_NAME, PEER_COMMENT]
        );
        // Legacy global caches: project reads must never consult them.
        await sql(
          `UPDATE patients_images SET "reviewState" = 'CONFLICTED', "reviewStateSource" = 'RESOLUTION',
           "votesCount" = 7, "resolutionComment" = $2 WHERE id = $1`,
          [I1, PEER_COMMENT]
        );
      },
    };
    type Variant = [string, () => Promise<void>, () => Promise<void>];
    /** Each variant with a check that the peer evidence really is there (non-vacuity). */
    const state = (project: string, image: string) =>
      rows<{
        reviewState: string;
        votesCount: number;
        abnormalVotes: number;
        uncertainVotes: number;
        implicitNormals: number;
      }>(
        `SELECT "reviewState", "votesCount", "abnormalVotes", "uncertainVotes", "implicitNormals"
       FROM project_image_review_states
       WHERE "projectId" = $1 AND "patientImageId" = $2`,
        [project, image]
      ).then(([row]) => row);
    const variants: Variant[] = [
      [
        'peer Normal vote',
        peer.normal,
        async () =>
          expect((await state(PA, I1)).reviewState).toBe('CONFLICTED'),
      ],
      [
        'peer Abnormal votes',
        peer.abnormal,
        async () => expect((await state(PA, I2)).abnormalVotes).toBe(1),
      ],
      [
        'peer Not sure vote with comment',
        peer.uncertainWithComment,
        async () => expect((await state(PA, I2)).uncertainVotes).toBe(1),
      ],
      [
        'peer Complete Review with implicit Normals',
        peer.completeReview,
        async () => expect((await state(PA, I3)).implicitNormals).toBe(2),
      ],
      [
        'peer votes and completion on the same physical Series in another project',
        peer.otherProject,
        async () => expect((await state(PB, I1)).votesCount).toBe(1),
      ],
      [
        'legacy and project resolution evidence',
        peer.resolutions,
        async () =>
          expect(
            await rows(
              `SELECT 1 FROM project_image_review_resolutions WHERE "patientImageId" = $1`,
              [I1]
            )
          ).toHaveLength(1),
      ],
      [
        'all peer evidence at once',
        async () => {
          await peer.normal();
          await peer.uncertainWithComment();
          await peer.completeReview();
          await peer.otherProject();
          await peer.resolutions();
        },
        async () =>
          expect((await state(PA, I1)).reviewState).toBe('CONFLICTED'),
      ],
    ];

    /**
     * A's constant request sequence. Requests depend only on A's own earlier
     * responses. Returns the transcript: step, status, cache headers and body.
     */
    const scenario = async () => {
      const transcript: {
        step: string;
        status: number;
        cacheControl: string | null;
        vary: string | null;
        body: Json;
      }[] = [];
      const record = async (
        step: string,
        actor: Actor,
        method: string,
        url: string,
        body?: unknown
      ) => {
        const result = await call(actor, method, url, body);
        transcript.push({ step, ...result });
        return result.body;
      };
      // Reads before A writes.
      await record('patients', A, 'GET', route.patients(PA));
      await record('patient', A, 'GET', route.patient(PA));
      await record('studies', A, 'GET', route.studies(PA));
      await record('series list', A, 'GET', route.seriesList(PA));
      await record('series detail', A, 'GET', route.detail(PA));
      await record(
        'exclusive series detail',
        A,
        'GET',
        route.detail(PA, ONLY_A)
      );
      // Readers without a clinical capability see the physical archive only.
      await record(
        'user series list',
        { user: 'u', roles: 'user' },
        'GET',
        route.seriesList(PA)
      );
      await record(
        'user series detail',
        { user: 'u', roles: 'user' },
        'GET',
        route.detail(PA)
      );
      await record('admin series detail', ADMIN, 'GET', route.detail(PA));
      await record(
        'mixed admin+doctor series detail',
        { user: 'a', roles: 'doctor', dashboard: 'admin' },
        'GET',
        route.detail(PA)
      );
      // Error responses.
      await record(
        'detail outside the project',
        A,
        'GET',
        route.detail(PB, ONLY_A)
      );
      await record(
        'detail of a missing series',
        A,
        'GET',
        route.detail(PA, MISSING)
      );
      await record('vote without precondition', A, 'POST', route.vote(PA, I2), {
        vote: 'normal',
      });
      await record(
        'vote on an image A already voted',
        A,
        'POST',
        route.vote(PA, I1),
        { vote: 'normal', expected: NONE }
      );
      await record(
        'patch with a stale revision',
        A,
        'PATCH',
        route.patch(PA, I1, A_VOTE),
        {
          vote: 'normal',
          expected: { voteId: A_VOTE, revision: 7 },
        }
      );
      await record(
        'patch of a missing vote',
        A,
        'PATCH',
        route.patch(PA, I2, MISSING),
        {
          vote: 'normal',
          expected: { voteId: MISSING, revision: 1 },
        }
      );
      await record(
        'vote on a broken image',
        A,
        'POST',
        route.vote(PA, BROKEN),
        { vote: 'normal', expected: NONE }
      );
      await record('bulk with stale preconditions', A, 'POST', route.bulk(PA), {
        imageIds: [I1, I2],
        vote: 'abnormal',
        expected: [I1, I2].map((imageId) => ({ imageId, ...NONE })),
      });
      await record(
        'complete with a changed image set',
        A,
        'POST',
        route.complete(PA),
        {
          presentedImageIds: [I1, I2],
          expectedImageSetRevision: revision([I1, I2]),
        }
      );
      await ok(ADMIN, 'POST', '/review/freeze', {
        reason: 'Synthetic #85 freeze',
      });
      await record('vote while frozen', A, 'POST', route.vote(PA, I2), {
        vote: 'normal',
        expected: NONE,
      });
      await record('complete while frozen', A, 'POST', route.complete(PA), {
        presentedImageIds: REVIEWABLE,
        expectedImageSetRevision: revision(REVIEWABLE),
      });
      await ok(ADMIN, 'POST', '/review/unfreeze');
      // Successful writes.
      const created = await record(
        'vote create',
        A,
        'POST',
        route.vote(PA, I2),
        { vote: 'normal', expected: NONE }
      );
      await record('vote patch', A, 'PATCH', route.patch(PA, I1, A_VOTE), {
        vote: 'uncertain',
        comment: 'own A comment, changed',
        expected: { voteId: A_VOTE, revision: 1 },
      });
      await record(
        'vote patch without change',
        A,
        'PATCH',
        route.patch(PA, I1, A_VOTE),
        {
          comment: 'own A comment, changed',
          expected: { voteId: A_VOTE, revision: 2 },
        }
      );
      await record('bulk', A, 'POST', route.bulk(PA), {
        imageIds: [I2, I3],
        vote: 'abnormal',
        expected: [
          {
            imageId: I2,
            voteId: created?.id ?? null,
            revision: created?.revision ?? null,
          },
          { imageId: I3, ...NONE },
        ],
      });
      await record('series detail after votes', A, 'GET', route.detail(PA));
      const detail = await record(
        'series detail before completion',
        A,
        'GET',
        route.detail(PA)
      );
      await record('complete review', A, 'POST', route.complete(PA), {
        presentedImageIds: REVIEWABLE,
        expectedImageSetRevision: detail?.currentImageSetRevision,
      });
      // Ordinary Review stays blind after Complete Review.
      await record(
        'series list after completion',
        A,
        'GET',
        route.seriesList(PA)
      );
      await record(
        'series detail after completion',
        A,
        'GET',
        route.detail(PA)
      );
      await record('patients after completion', A, 'GET', route.patients(PA));
      await record('studies after completion', A, 'GET', route.studies(PA));
      // A has no evidence in project B: own-only there too.
      await record(
        'series detail in the other project',
        A,
        'GET',
        route.detail(PB)
      );
      return transcript;
    };

    const UUID =
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
    const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g;
    /**
     * Proves that every server-generated identifier and time in A's transcript
     * is A's own, then relabels exactly those by order of first appearance.
     */
    const canonical = async (transcript: unknown) => {
      const own = new Set<string>();
      for (const { id: vote } of await rows<{ id: string }>(
        `SELECT id FROM project_image_review_votes WHERE "reviewerId" = 'sub-a'`
      ))
        own.add(vote);
      for (const { id: completion, completedAt } of await rows<{
        id: string;
        completedAt: Date;
      }>(
        `SELECT id, "completedAt" FROM project_series_review_completions WHERE "reviewerId" = 'sub-a'`
      )) {
        own.add(completion);
        own.add(completedAt.toISOString());
      }
      const text = JSON.stringify(transcript);
      for (const value of text.match(UUID) ?? []) {
        expect({
          uuid: value,
          known: FIXTURE_IDS.has(value) || own.has(value),
        }).toEqual({ uuid: value, known: true });
      }
      for (const value of text.match(TIME) ?? []) {
        expect({
          time: value,
          known: FIXTURE_TIMES.has(value) || own.has(value),
        }).toEqual({ time: value, known: true });
      }
      for (const marker of [
        PEER_COMMENT,
        PEER_NAME,
        'sub-b',
        'sub-resolver',
        'CONFLICTED',
      ]) {
        expect(text).not.toContain(marker);
      }
      const generated = new Set(
        [...own].filter(
          (value) => !FIXTURE_IDS.has(value) && !FIXTURE_TIMES.has(value)
        )
      );
      const labels = new Map<string, string>();
      const visit = (value: unknown): unknown => {
        if (typeof value === 'string' && generated.has(value)) {
          if (!labels.has(value))
            labels.set(value, `<A own generated ${labels.size + 1}>`);
          return labels.get(value);
        }
        if (Array.isArray(value)) return value.map(visit);
        if (value && typeof value === 'object')
          return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, visit(item)])
          );
        return value;
      };
      return visit(transcript);
    };

    /** B's own rows (votes, events, completions, resolutions), as text. */
    const peerRows = async () => ({
      votes: await rows(
        `SELECT t::text FROM project_image_review_votes t WHERE "reviewerId" = 'sub-b' ORDER BY id`
      ),
      events: await rows(
        `SELECT t::text FROM project_image_review_vote_events t WHERE "reviewerId" = 'sub-b' ORDER BY id`
      ),
      completions: await rows(
        `SELECT t::text FROM project_series_review_completions t WHERE "reviewerId" = 'sub-b' ORDER BY id`
      ),
      resolutions: await rows(
        `SELECT t::text FROM project_image_review_resolutions t ORDER BY id`
      ),
      legacyVotes: await rows(
        `SELECT t::text FROM patient_image_review_votes t ORDER BY id`
      ),
    });

    let baseline: unknown;

    it('records reviewer A’s responses with no peer evidence (baseline)', async () => {
      await seedBase();
      const transcript = await scenario();
      baseline = await canonical(transcript);
      // The baseline is a meaningful Ordinary Review session.
      const byStep = new Map(transcript.map((entry) => [entry.step, entry]));
      expect(byStep.get('series detail')?.status).toBe(200);
      expect(byStep.get('vote create')?.status).toBe(201);
      expect(byStep.get('vote while frozen')?.body).toEqual(
        expect.objectContaining({ code: 'REVIEW_FROZEN' })
      );
      expect(byStep.get('vote on an image A already voted')?.body).toEqual(
        expect.objectContaining({ code: 'VOTE_CONFLICT' })
      );
      expect(byStep.get('complete with a changed image set')?.body).toEqual(
        expect.objectContaining({ code: 'SERIES_CHANGED' })
      );
      expect(byStep.get('vote without precondition')?.status).toBe(428);
      expect(byStep.get('complete review')?.body).toEqual(
        expect.objectContaining({
          imageCount: 3,
          explicitAbnormal: 2,
          explicitUncertain: 1,
          implicitNormal: 0,
          skippedBroken: 1,
        })
      );
      expect(
        byStep
          .get('user series detail')
          ?.body.images.every(
            (image: Json) => image.ownVote === null && !image.ownImplicitNormal
          )
      ).toBe(true);
      expect(byStep.get('user series detail')?.body.ownCompletion).toBeNull();
      for (const entry of transcript.filter(({ status }) => status < 300)) {
        expect({
          step: entry.step,
          cacheControl: entry.cacheControl,
          vary: entry.vary,
        }).toEqual({
          step: entry.step,
          cacheControl: 'private, no-store',
          vary: 'Authorization',
        });
      }
    });

    it.each(variants)(
      'keeps every response reviewer A receives identical with %s',
      async (name, seedPeer, assertPeerEvidence) => {
        if (baseline === undefined)
          throw new Error('The baseline test must run first.');
        await seedBase();
        await seedPeer();
        await assertPeerEvidence();
        const peerBefore = await peerRows();
        const transcript = await canonical(await scenario());
        expect({ variant: name, transcript }).toEqual({
          variant: name,
          transcript: baseline,
        });
        // A's session left every row of B's evidence unchanged.
        expect(await peerRows()).toEqual(peerBefore);
      }
    );

    /** A fingerprint of all clinical evidence and the internal projections. */
    const evidence = async () => {
      const tables = [
        'project_image_review_votes',
        'project_image_review_vote_events',
        'project_series_review_completions',
        'project_series_completion_images',
        'project_image_review_completions',
        'project_image_review_states',
        'project_image_review_resolutions',
        'patient_image_review_votes',
        'patient_image_review_resolutions',
        'patients_images',
      ];
      const result: Record<string, unknown> = {};
      for (const table of tables) {
        const [row] = await rows<{ count: number; digest: string | null }>(
          `SELECT count(*)::int AS count, md5(string_agg(t::text, '|' ORDER BY t::text)) AS digest FROM ${table} t`
        );
        result[table] = row;
      }
      return result;
    };

    /**
     * QA-85.2-04: a mutation whose response fails its closed contract must
     * commit nothing. The contract check runs inside the clinical transaction,
     * so the refusal rolls back the vote, its event, the completion and every
     * internal projection; the reviewer's OCC base stays valid and the same
     * request succeeds once the fault is gone.
     *
     * Controlled fault: the response schema shared with the service
     * temporarily requires a property no body has, so every response of that
     * mutation fails the check after all of its writes have been made.
     */
    describe('a refused mutation response commits nothing', () => {
      const FAULT = 'syntheticContractFault85';
      const schemas = () =>
        schemaLibrary as unknown as Record<
          string,
          { properties: Record<string, unknown>; required?: string[] }
        >;
      const cases: [
        string,
        string,
        string,
        () => string,
        unknown,
        number,
        boolean
      ][] = [
        [
          'create vote',
          'ProjectVoteResponseSchema',
          'POST',
          () => route.vote(PA, I2),
          { vote: 'abnormal', comment: 'own retry', expected: NONE },
          201,
          true,
        ],
        [
          'patch vote',
          'ProjectVoteResponseSchema',
          'PATCH',
          () => route.patch(PA, I1, A_VOTE),
          { vote: 'normal', expected: { voteId: A_VOTE, revision: 1 } },
          200,
          true,
        ],
        [
          'bulk votes',
          'ProjectBulkVoteResponseSchema',
          'POST',
          () => route.bulk(PA),
          {
            imageIds: [I2, I3],
            vote: 'uncertain',
            expected: [I2, I3].map((imageId) => ({ imageId, ...NONE })),
          },
          200,
          true,
        ],
        [
          'Complete Review',
          'ProjectCompleteResponseSchema',
          'POST',
          () => route.complete(PA),
          {
            presentedImageIds: REVIEWABLE,
            expectedImageSetRevision: revision(REVIEWABLE),
          },
          200,
          false,
        ],
      ];

      it.each(cases)(
        '%s: rolled back, OCC base intact, the same request succeeds afterwards',
        async (_name, schemaName, method, url, body, status, occGuarded) => {
          await seedBase();
          await peer.normal();
          const before = await evidence();
          const ownBefore = await ok(A, 'GET', route.detail(PA));

          // New objects, never in-place edits: the bulk and completion
          // schemas share their `properties` object with the legacy ones.
          const schema = schemas()[schemaName];
          const { properties, required } = schema;
          schema.properties = {
            ...properties,
            [FAULT]: schemaLibrary.Type.String(),
          };
          schema.required = [...(required ?? []), FAULT];
          let refused: Awaited<ReturnType<typeof call>>;
          try {
            refused = await call(A, method, url(), body);
          } finally {
            schema.properties = properties;
            schema.required = required;
          }
          expect(refused.status).toBe(500);
          expect(refused.body).toEqual({
            message: 'Internal Server Error',
            code: 'RESPONSE_CONTRACT_VIOLATION',
          });
          expect([refused.cacheControl, refused.vary]).toEqual([
            'private, no-store',
            'Authorization',
          ]);
          // Nothing committed: no vote, event, completion or projection change.
          expect(await evidence()).toEqual(before);
          // The authoritative state the client reads is the unchanged one.
          expect(await ok(A, 'GET', route.detail(PA))).toEqual(ownBefore);

          // No automatic retry happened; a deliberate one with the same OCC
          // base is accepted exactly once.
          const retried = await call(A, method, url(), body);
          expect(retried.status).toBe(status);
          expect(await evidence()).not.toEqual(before);
          if (occGuarded) {
            const replay = await call(A, method, url(), body);
            expect(replay.status).toBe(409);
            expect(replay.body.code).toBe('VOTE_CONFLICT');
          }
        }
      );
    });

    describe('authorization boundary of clinical writes', () => {
      const refused: [string, Actor, number][] = [
        ['unauthenticated', { user: null }, 401],
        ['ordinary user', { user: 'u', roles: 'user' }, 403],
        ['technical admin', ADMIN, 403],
        [
          'mixed technical admin and doctor',
          { user: 'm', roles: 'doctor', dashboard: 'admin' },
          403,
        ],
        [
          'mixed technical admin and principle',
          { user: 'm', roles: 'principle', dashboard: 'admin' },
          403,
        ],
        ['realm admin only', { user: 'r', roles: 'admin' }, 403],
        [
          'doctor on an untrusted client',
          { user: 'w', roles: 'user', untrusted: 'doctor' },
          403,
        ],
        [
          'principle on an untrusted client',
          { user: 'w', roles: 'user', untrusted: 'principle' },
          403,
        ],
      ];

      it('refuses non-clinical, mixed and wrong-client callers without any side effect', async () => {
        await seedBase();
        await peer.normal();
        const before = await evidence();
        for (const [name, actor, status] of refused) {
          const attempts = [
            await call(actor, 'POST', route.vote(PA, I2), {
              vote: 'abnormal',
              expected: NONE,
            }),
            await call(actor, 'PATCH', route.patch(PA, I1, A_VOTE), {
              vote: 'normal',
              expected: { voteId: A_VOTE, revision: 1 },
            }),
            await call(actor, 'POST', route.bulk(PA), {
              imageIds: [I2, I3],
              vote: 'abnormal',
              expected: [I2, I3].map((imageId) => ({ imageId, ...NONE })),
            }),
            await call(actor, 'POST', route.complete(PA), {
              presentedImageIds: REVIEWABLE,
              expectedImageSetRevision: revision(REVIEWABLE),
            }),
          ];
          expect({
            name,
            statuses: attempts.map(({ status }) => status),
          }).toEqual({
            name,
            statuses: [status, status, status, status],
          });
          for (const attempt of attempts)
            expect(JSON.stringify(attempt.body ?? '')).not.toMatch(
              /PEER|sub-b|sub-a/
            );
        }
        expect(await evidence()).toEqual(before);
      });

      it('lets doctor and principle (realm or trusted client) write only their own evidence and stay blind', async () => {
        await seedBase();
        await peer.normal();
        for (const actor of [
          { user: 'p', roles: 'principle' },
          { user: 'c', roles: 'user', client: 'principle' },
          { user: 'd', roles: 'user', client: 'doctor' },
        ] as Actor[]) {
          const created = await call(actor, 'POST', route.vote(PA, I1), {
            vote: 'uncertain',
            expected: NONE,
          });
          expect(created.status).toBe(201);
          expect(Object.keys(created.body).sort()).toEqual([
            'comment',
            'id',
            'revision',
            'vote',
          ]);
          const detail = await ok(actor, 'GET', route.detail(PA));
          const image = detail.images.find((item: Json) => item.id === I1);
          // Only the caller's own vote: not A's Abnormal, not B's Normal.
          expect(image.ownVote).toEqual({
            id: created.body.id,
            vote: 'uncertain',
            comment: null,
            revision: 1,
          });
          expect(JSON.stringify(detail)).not.toMatch(
            /own A comment|sub-a|sub-b|PEER/
          );
          const [{ reviewerId }] = await rows<{ reviewerId: string }>(
            `SELECT "reviewerId" FROM project_image_review_votes WHERE id = $1`,
            [created.body.id]
          );
          expect(reviewerId).toBe(`sub-${actor.user}`);
        }
      });
    });
  }
);
