/**
 * Phase 98.1 PostgreSQL constraints in a fresh scratch schema of the approved
 * Windows disposable database. Existing schemas are never migrated or reset.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { QueryTypes, Sequelize, type Transaction } from 'sequelize';
import { migrateUp } from './migrator';
// Plain CommonJS outside the Nx projects, like the #81 guard (scripts/).
const scratchTarget: typeof import('../../../../scripts/issue81-scratch-target') = require('../../../../scripts/issue81-scratch-target');
type ScratchTarget = import('../../../../scripts/issue81-scratch-target').ScratchTarget;

/**
 * Issue #81 Phase 81.2d: under scripts/issue81-postgres-runner.js this suite
 * runs in a scratch schema of the authorized #81 disposable database
 * (scripts/issue81-scratch-target.js); otherwise it is unchanged.
 */
const scratchMode = scratchTarget.enabled();
const enabled = process.env.CHILDBEX_98_DISPOSABLE === '1' || scratchMode;
const describeWithDatabase = enabled ? describe : describe.skip;

const ids = {
  patient: '10000000-0000-4000-8000-000000000001',
  study: '10000000-0000-4000-8000-000000000002',
  sharedSeries: '10000000-0000-4000-8000-000000000003',
  otherSeries: '10000000-0000-4000-8000-000000000004',
  sharedImage: '10000000-0000-4000-8000-000000000005',
  otherImage: '10000000-0000-4000-8000-000000000006',
  completionOnlyImage: '10000000-0000-4000-8000-000000000007',
  projectA: '20000000-0000-4000-8000-000000000001',
  projectB: '20000000-0000-4000-8000-000000000002',
};
const prior = {
  patient: '70000000-0000-4000-8000-000000000001',
  study: '70000000-0000-4000-8000-000000000002',
  series: '70000000-0000-4000-8000-000000000003',
  otherSeries: '70000000-0000-4000-8000-000000000007',
  image: '70000000-0000-4000-8000-000000000004',
  project: '70000000-0000-4000-8000-000000000005',
  completion: '70000000-0000-4000-8000-000000000006',
};

interface ExpectedPgError {
  code: string;
  constraint?: string;
  message?: string;
}

const expectPgError = async (
  work: Promise<unknown>,
  expected: ExpectedPgError
) => {
  let caught: unknown;
  try {
    await work;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  const wrapped = caught as {
    parent?: ExpectedPgError;
    original?: ExpectedPgError;
  };
  const pg =
    wrapped?.parent ?? wrapped?.original ?? (caught as ExpectedPgError);
  expect(pg.code).toBe(expected.code);
  if (expected.constraint) expect(pg.constraint).toBe(expected.constraint);
  if (expected.message) expect(pg.message).toContain(expected.message);
};

jest.setTimeout(120_000);

describeWithDatabase(
  'research project foundation (isolated PostgreSQL)',
  () => {
    let admin: Sequelize;
    let db: Sequelize;
    let scratch: string;
    let scratchCreated = false;
    let target: ScratchTarget | undefined;

    beforeAll(async () => {
      if (scratchMode) {
        target = await scratchTarget.createTarget();
        admin = target.admin;
        scratch = await target.createSchema();
        scratchCreated = true;
        db = target.connect(scratch);
      } else {
        require('dotenv').config({ path: 'apps/be/.env.local', quiet: true });
        const gateway = execFileSync('ip', ['route', 'show', 'default'], {
          encoding: 'utf8',
        }).match(/\bvia\s+(\S+)/)?.[1];
        if (
          !gateway ||
          process.env.DB_HOST !== gateway ||
          !process.env.DB_USER ||
          !process.env.DB_PASS
        ) {
          throw new Error(
            'Project schema test requires the established Windows PostgreSQL connection.'
          );
        }
        const database = 'childbex_98_disposable_schema';
        admin = new Sequelize(
          database,
          process.env.DB_USER,
          process.env.DB_PASS,
          {
            host: gateway,
            dialect: 'postgres',
            logging: false,
          }
        );
        const [identity] = await admin.query<{
          name: string;
          address: string;
          port: number;
        }>(
          `SELECT current_database() AS name,
                host(inet_server_addr()) AS address,
                inet_server_port()::int AS port`,
          { type: QueryTypes.SELECT }
        );
        if (
          identity.name !== database ||
          identity.address !== gateway ||
          identity.port !== 5432
        ) {
          throw new Error(
            'Project schema test refuses an unapproved disposable database.'
          );
        }
        scratch = `issue99_foundation_${randomBytes(8).toString('hex')}`;
        await admin.query(`CREATE SCHEMA "${scratch}"`);
        scratchCreated = true;
        db = new Sequelize(database, process.env.DB_USER, process.env.DB_PASS, {
          host: gateway,
          dialect: 'postgres',
          logging: false,
          dialectOptions: { options: `-c search_path=${scratch}` },
        });
      }
      const [schema] = await db.query<{ name: string }>(
        'SELECT current_schema() AS name',
        { type: QueryTypes.SELECT }
      );
      if (schema.name !== scratch) throw new Error('Scratch isolation failed.');
      await db.query(
        'CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)'
      );
      await migrateUp(db, undefined, {
        to: '202612030000-research-project-foundation',
      });
      // A valid completion predating the correction must gain FK references
      // without a change to its clinical record or fabricated vote event.
      await db.transaction(async (transaction) => {
        const run = (sql: string, bind: unknown[]) =>
          db.query(sql, { bind, transaction });
        await run(
          `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
           VALUES ($1, 'Synthetic Prior', 'synthetic-prior', 'tester', 'Tester', now(), now())`,
          [prior.patient]
        );
        await run(
          `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
           VALUES ($1, $2, '2.25.98701', now(), now())`,
          [prior.study, prior.patient]
        );
        await run(
          `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
           VALUES ($1, $2, '2.25.98702', now(), now())`,
          [prior.series, prior.study]
        );
        await run(
          `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
           VALUES ($1, $2, '2.25.98703', now(), now())`,
          [prior.otherSeries, prior.study]
        );
        await run(
          `INSERT INTO patients_images (id, source, "seriesId", "createdAt", "updatedAt")
           VALUES ($1, 'synthetic-prior', $2, now(), now())`,
          [prior.image, prior.series]
        );
        await run(
          `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
           VALUES ($1, 'synthetic-prior', 'Synthetic Prior', now(), now())`,
          [prior.project]
        );
        await run(
          `INSERT INTO project_series ("projectId", "seriesId", "addedAt", provenance)
           VALUES ($1, $2, now(), 'historical_backfill')`,
          [prior.project, prior.series]
        );
        await run(
          `INSERT INTO project_series_review_completions
           (id, "projectId", "seriesId", "reviewerId", "reviewerName", "imageIds",
            "imageCount", "imageSetHash", "completedAt")
           VALUES ($1, $2, $3, 'prior-reviewer', 'Prior Reviewer', $4::uuid[], 1, $5,
                   '2026-12-03T12:00:00.000Z')`,
          [
            prior.completion,
            prior.project,
            prior.series,
            [prior.image],
            createHash('sha256').update(prior.image).digest('hex'),
          ]
        );
      });
      await migrateUp(db);
    });

    afterAll(async () => {
      if (db) await db.close();
      if (
        admin &&
        scratchCreated &&
        (/^issue99_foundation_[0-9a-f]{16}$/.test(scratch ?? '') ||
          (target && scratchTarget.SCRATCH.test(scratch ?? '')))
      ) {
        await admin.query(`DROP SCHEMA "${scratch}" CASCADE`);
        const [cleanup] = await admin.query<{ exists: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = :schema) AS "exists"`,
          { replacements: { schema: scratch }, type: QueryTypes.SELECT }
        );
        expect(cleanup.exists).toBe(false);
      }
      if (target) await target.close();
      else if (admin) await admin.close();
    });

    const backendPid = async (transaction: Transaction) => {
      const [row] = await db.query<{ pid: number }>(
        'SELECT pg_backend_pid()::int AS pid',
        { type: QueryTypes.SELECT, transaction }
      );
      return row.pid;
    };

    const waitUntilBlocked = async (waiterPid: number, holderPid: number) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const [row] = await db.query<{ blockers: number[] }>(
          'SELECT pg_blocking_pids($1::int) AS blockers',
          { bind: [waiterPid], type: QueryTypes.SELECT }
        );
        if (row.blockers.includes(holderPid)) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('Expected PostgreSQL lock contention was not observed');
    };

    it('backfills image references without changing prior completion history', async () => {
      const [row] = await db.query<{
        reviewerId: string;
        imageIds: string[];
        completedAt: Date;
        references: number;
      }>(
        `SELECT c."reviewerId", c."imageIds", c."completedAt",
                count(r."patientImageId")::int AS references
         FROM project_series_review_completions c
         JOIN project_series_completion_images r ON r."completionId" = c.id
         WHERE c.id = $1
         GROUP BY c.id`,
        { bind: [prior.completion], type: QueryTypes.SELECT }
      );
      expect(row.reviewerId).toBe('prior-reviewer');
      expect(row.imageIds).toEqual([prior.image]);
      expect(row.completedAt.toISOString()).toBe('2026-12-03T12:00:00.000Z');
      expect(row.references).toBe(1);
      await expectPgError(
        db.query('DELETE FROM patients_images WHERE id = $1', {
          bind: [prior.image],
        }),
        {
          code: '23503',
          constraint: 'project_series_completion_images_image_fk',
        }
      );
      await expectPgError(
        db.query('UPDATE patients_images SET "seriesId" = $2 WHERE id = $1', {
          bind: [prior.image, prior.otherSeries],
        }),
        {
          code: '23503',
          constraint: 'project_series_completion_images_image_fk',
        }
      );
    });

    it('allows independent reviews of one physical Series and rejects cross-project references', async () => {
      await expect(
        db.transaction(async (transaction) => {
          const run = (sql: string, bind: unknown[]) =>
            db.query(sql, { bind, transaction });
          const rejected = (
            sql: string,
            bind: unknown[],
            expected: ExpectedPgError
          ) =>
            expectPgError(
              db.transaction({ transaction }, (savepoint) =>
                db.query(sql, { bind, transaction: savepoint })
              ),
              expected
            );

          await run(
            `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
         VALUES ($1, 'Synthetic', 'synthetic', 'tester', 'Tester', now(), now())`,
            [ids.patient]
          );
          await run(
            `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
         VALUES ($1, $2, '2.25.98001', now(), now())`,
            [ids.study, ids.patient]
          );
          for (const [seriesId, uid] of [
            [ids.sharedSeries, '2.25.98002'],
            [ids.otherSeries, '2.25.98003'],
          ]) {
            await run(
              `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, now(), now())`,
              [seriesId, ids.study, uid]
            );
          }
          for (const [imageId, seriesId, source] of [
            [ids.sharedImage, ids.sharedSeries, 'synthetic-98-shared'],
            [ids.otherImage, ids.otherSeries, 'synthetic-98-other'],
            [
              ids.completionOnlyImage,
              ids.sharedSeries,
              'synthetic-98-completion-only',
            ],
          ]) {
            await run(
              `INSERT INTO patients_images (id, source, "seriesId", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, now(), now())`,
              [imageId, source, seriesId]
            );
          }
          for (const [projectId, slug, name] of [
            [ids.projectA, 'synthetic-a', 'Synthetic A'],
            [ids.projectB, 'synthetic-b', 'Synthetic B'],
          ]) {
            await run(
              `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, now(), now())`,
              [projectId, slug, name]
            );
            await run(
              `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
           VALUES ($1, $2, 'tester', 'Tester', now(), 'initial')`,
              [projectId, ids.sharedSeries]
            );
          }
          await rejected(
            `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
         VALUES ($1, $2, 'tester', 'Tester', now(), 'archive_add')`,
            [ids.projectA, ids.sharedSeries],
            { code: '23505', constraint: 'project_series_pkey' }
          );
          await rejected(
            `INSERT INTO project_series ("projectId", "seriesId", "addedAt", provenance)
         VALUES ($1, $2, now(), 'archive_add')`,
            [ids.projectA, ids.otherSeries],
            { code: '23514', constraint: 'project_series_actor_required' }
          );
          await run(
            `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
         VALUES ($1, $2, 'tester', 'Tester', now(), 'archive_add')`,
            [ids.projectB, ids.otherSeries]
          );
          await rejected(
            'UPDATE research_projects SET slug = $2 WHERE id = $1',
            [ids.projectA, 'changed-slug'],
            { code: 'P0001', message: 'Research Project slug is immutable' }
          );
          await run('UPDATE research_projects SET name = $2 WHERE id = $1', [
            ids.projectA,
            'Synthetic A Renamed',
          ]);
          await run(
            "UPDATE research_projects SET status = 'ARCHIVED' WHERE id = $1",
            [ids.projectA]
          );
          await rejected(
            'DELETE FROM research_projects WHERE id = $1',
            [ids.projectA],
            {
              code: 'P0001',
              message: 'Research Projects are archived, not deleted',
            }
          );
          await rejected(
            'DELETE FROM project_series WHERE "projectId" = $1 AND "seriesId" = $2',
            [ids.projectA, ids.sharedSeries],
            { code: 'P0001', message: 'Project Series membership is permanent' }
          );
          await rejected(
            'UPDATE project_series SET "seriesId" = $3 WHERE "projectId" = $1 AND "seriesId" = $2',
            [ids.projectA, ids.sharedSeries, ids.otherSeries],
            { code: 'P0001', message: 'Project Series membership is permanent' }
          );

          const voteSql = `INSERT INTO project_image_review_votes
        (id, "projectId", "seriesId", "patientImageId", "reviewerId", "reviewerName", vote, "createdAt", "updatedAt")
        VALUES ($1, $2, $3, $4, 'same-reviewer', 'Tester', $5, now(), now())`;
          await run(voteSql, [
            '30000000-0000-4000-8000-000000000001',
            ids.projectA,
            ids.sharedSeries,
            ids.sharedImage,
            'normal',
          ]);
          await run(voteSql, [
            '30000000-0000-4000-8000-000000000002',
            ids.projectB,
            ids.sharedSeries,
            ids.sharedImage,
            'abnormal',
          ]);
          await rejected(
            voteSql,
            [
              '30000000-0000-4000-8000-000000000003',
              ids.projectA,
              ids.sharedSeries,
              ids.sharedImage,
              'uncertain',
            ],
            {
              code: '23505',
              constraint: 'project_image_review_votes_unique_reviewer',
            }
          );
          await rejected(
            voteSql,
            [
              '30000000-0000-4000-8000-000000000004',
              ids.projectA,
              ids.otherSeries,
              ids.otherImage,
              'normal',
            ],
            {
              code: '23503',
              constraint: 'project_image_review_votes_membership_fk',
            }
          );
          await rejected(
            voteSql,
            [
              '30000000-0000-4000-8000-000000000005',
              ids.projectA,
              ids.sharedSeries,
              ids.otherImage,
              'normal',
            ],
            { code: '23503', constraint: 'project_image_review_votes_image_fk' }
          );

          const eventId = '31000000-0000-4000-8000-000000000001';
          await run(
            `INSERT INTO project_image_review_vote_events
             (id, "projectId", "seriesId", "patientImageId", "reviewerId",
              "reviewerName", action, "newVote", "createdAt")
             VALUES ($1, $2, $3, $4, 'same-reviewer', 'Tester', 'cast', 'normal', now())`,
            [eventId, ids.projectA, ids.sharedSeries, ids.sharedImage]
          );
          await rejected(
            'UPDATE project_image_review_vote_events SET "newVote" = $2 WHERE id = $1',
            [eventId, 'abnormal'],
            { code: 'P0001', message: 'Project review history is append-only' }
          );
          await rejected(
            'DELETE FROM project_image_review_vote_events WHERE id = $1',
            [eventId],
            { code: 'P0001', message: 'Project review history is append-only' }
          );
          await rejected('TRUNCATE project_image_review_vote_events', [], {
            code: 'P0001',
            message: 'Project review history is append-only',
          });

          const completionSql = `INSERT INTO project_series_review_completions
        (id, "projectId", "seriesId", "reviewerId", "reviewerName", "imageIds", "imageCount", "imageSetHash", "completedAt")
        VALUES ($1, $2, $3, 'same-reviewer', 'Tester', $4::uuid[], $5, $6, now())`;
          const hash = createHash('sha256')
            .update(ids.sharedImage)
            .digest('hex');
          await run(completionSql, [
            '40000000-0000-4000-8000-000000000001',
            ids.projectA,
            ids.sharedSeries,
            [ids.sharedImage],
            1,
            hash,
          ]);
          await run(completionSql, [
            '40000000-0000-4000-8000-000000000002',
            ids.projectB,
            ids.sharedSeries,
            [ids.sharedImage],
            1,
            hash,
          ]);
          await rejected(
            completionSql,
            [
              '40000000-0000-4000-8000-000000000005',
              ids.projectA,
              ids.sharedSeries,
              [],
              0,
              hash,
            ],
            {
              code: '23514',
              constraint: 'project_series_review_completions_nonempty',
            }
          );
          await rejected(
            completionSql,
            [
              '40000000-0000-4000-8000-000000000003',
              ids.projectA,
              ids.sharedSeries,
              [ids.otherImage],
              1,
              hash,
            ],
            {
              code: 'P0001',
              message:
                'Completion imageIds must be distinct images of the Series',
            }
          );
          await rejected(
            completionSql,
            [
              '40000000-0000-4000-8000-000000000004',
              ids.projectA,
              ids.sharedSeries,
              [ids.sharedImage, ids.sharedImage],
              2,
              hash,
            ],
            {
              code: 'P0001',
              message:
                'Completion imageIds must be distinct images of the Series',
            }
          );
          await rejected(
            'UPDATE project_series_review_completions SET "completedAt" = now() WHERE id = $1',
            ['40000000-0000-4000-8000-000000000001'],
            { code: 'P0001', message: 'Project review history is append-only' }
          );
          await rejected(
            'DELETE FROM project_series_review_completions WHERE id = $1',
            ['40000000-0000-4000-8000-000000000001'],
            { code: 'P0001', message: 'Project review history is append-only' }
          );

          const completionOnlyId = '40000000-0000-4000-8000-000000000006';
          const completionOnlyHash = createHash('sha256')
            .update(ids.completionOnlyImage)
            .digest('hex');
          await run(completionSql, [
            completionOnlyId,
            ids.projectA,
            ids.sharedSeries,
            [ids.completionOnlyImage],
            1,
            completionOnlyHash,
          ]);
          const [referenceCount] = await db.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM project_series_completion_images WHERE "completionId" = $1',
            { bind: [completionOnlyId], type: QueryTypes.SELECT, transaction }
          );
          expect(referenceCount.count).toBe(1);
          await rejected(
            'DELETE FROM patients_images WHERE id = $1',
            [ids.completionOnlyImage],
            {
              code: '23503',
              constraint: 'project_series_completion_images_image_fk',
            }
          );
          await rejected(
            'UPDATE patients_images SET "seriesId" = $2 WHERE id = $1',
            [ids.completionOnlyImage, ids.otherSeries],
            {
              code: '23503',
              constraint: 'project_series_completion_images_image_fk',
            }
          );
          await rejected(
            'DELETE FROM project_series_completion_images WHERE "completionId" = $1',
            [completionOnlyId],
            { code: 'P0001', message: 'Project review history is append-only' }
          );
          await rejected(
            `UPDATE project_series_completion_images SET "patientImageId" = $2
             WHERE "completionId" = $1`,
            [completionOnlyId, ids.sharedImage],
            { code: 'P0001', message: 'Project review history is append-only' }
          );
          await rejected('TRUNCATE project_series_completion_images', [], {
            code: 'P0001',
            message: 'Project review history is append-only',
          });
          await rejected(
            `INSERT INTO project_series_completion_images
             ("completionId", "projectId", "seriesId", "patientImageId")
             VALUES ($1, $2, $3, $4)`,
            [
              '40000000-0000-4000-8000-000000000001',
              ids.projectA,
              ids.sharedSeries,
              ids.completionOnlyImage,
            ],
            {
              code: '23514',
              constraint: 'project_series_completion_images_array_membership',
            }
          );

          const legacyCompletionId = '41000000-0000-4000-8000-000000000001';
          await run(
            `INSERT INTO project_image_review_completions
             (id, "projectId", "seriesId", "patientImageId", "runId",
              "scopeSeriesId", "completedById", "completedByName", "createdAt")
             VALUES ($1, $2, $3, $4, $5, $3, 'tester', 'Tester', now())`,
            [
              legacyCompletionId,
              ids.projectA,
              ids.sharedSeries,
              ids.sharedImage,
              '42000000-0000-4000-8000-000000000001',
            ]
          );
          await rejected(
            'UPDATE project_image_review_completions SET "completedByName" = $2 WHERE id = $1',
            [legacyCompletionId, 'Changed'],
            { code: 'P0001', message: 'Project review history is append-only' }
          );
          await rejected(
            'DELETE FROM project_image_review_completions WHERE id = $1',
            [legacyCompletionId],
            { code: 'P0001', message: 'Project review history is append-only' }
          );
          await rejected('TRUNCATE project_image_review_completions', [], {
            code: 'P0001',
            message: 'Project review history is append-only',
          });

          const resolutionSql = `INSERT INTO project_image_review_resolutions
        (id, "projectId", "seriesId", "patientImageId", label, "resolverId", "resolverName", "createdAt")
        VALUES ($1, $2, $3, $4, 'NORMAL', 'admin', 'Admin', now())`;
          await run(resolutionSql, [
            '50000000-0000-4000-8000-000000000001',
            ids.projectA,
            ids.sharedSeries,
            ids.sharedImage,
          ]);
          await run(resolutionSql, [
            '50000000-0000-4000-8000-000000000002',
            ids.projectB,
            ids.sharedSeries,
            ids.sharedImage,
          ]);
          await rejected(
            resolutionSql,
            [
              '50000000-0000-4000-8000-000000000003',
              ids.projectA,
              ids.sharedSeries,
              ids.sharedImage,
            ],
            {
              code: '23505',
              constraint: 'project_image_review_resolutions_one_active',
            }
          );
          const oldResolutionId = '50000000-0000-4000-8000-000000000001';
          await run(
            `UPDATE project_image_review_resolutions
             SET "supersededAt" = now(), "supersededById" = 'admin',
                 "supersededByName" = 'Admin'
             WHERE id = $1`,
            [oldResolutionId]
          );
          await rejected(
            `UPDATE project_image_review_resolutions
             SET "supersededAt" = now() WHERE id = $1`,
            [oldResolutionId],
            {
              code: 'P0001',
              message: 'Resolution history may only be superseded once',
            }
          );
          await rejected(
            'DELETE FROM project_image_review_resolutions WHERE id = $1',
            [oldResolutionId],
            { code: 'P0001', message: 'Project review history is append-only' }
          );
          await run(resolutionSql, [
            '50000000-0000-4000-8000-000000000003',
            ids.projectA,
            ids.sharedSeries,
            ids.sharedImage,
          ]);

          const stateSql = `INSERT INTO project_image_review_states
        ("projectId", "seriesId", "patientImageId", "updatedAt")
        VALUES ($1, $2, $3, now())`;
          await run(stateSql, [
            ids.projectA,
            ids.sharedSeries,
            ids.sharedImage,
          ]);
          await run(stateSql, [
            ids.projectB,
            ids.sharedSeries,
            ids.sharedImage,
          ]);
          await rejected(
            stateSql,
            [ids.projectA, ids.sharedSeries, ids.sharedImage],
            { code: '23505', constraint: 'project_image_review_states_pkey' }
          );
          await rejected(
            stateSql,
            [ids.projectA, ids.sharedSeries, ids.otherImage],
            {
              code: '23503',
              constraint: 'project_image_review_states_image_fk',
            }
          );

          await run(
            `UPDATE project_image_review_states
             SET "reviewState" = 'NORMAL', "reviewStateSource" = 'VOTES',
                 "votesCount" = 1, "normalVotes" = 1
             WHERE "projectId" = $1 AND "patientImageId" = $2`,
            [ids.projectA, ids.sharedImage]
          );
          await run(
            `UPDATE project_image_review_states
             SET "reviewState" = 'ABNORMAL', "reviewStateSource" = 'VOTES',
                 "votesCount" = 1, "abnormalVotes" = 1
             WHERE "projectId" = $1 AND "patientImageId" = $2`,
            [ids.projectB, ids.sharedImage]
          );
          const states = await db.query<{
            projectId: string;
            reviewState: string;
            normalVotes: number;
            abnormalVotes: number;
          }>(
            `SELECT "projectId", "reviewState", "normalVotes", "abnormalVotes"
             FROM project_image_review_states
             WHERE "patientImageId" = $1 ORDER BY "projectId"`,
            { bind: [ids.sharedImage], type: QueryTypes.SELECT, transaction }
          );
          expect(states).toEqual([
            {
              projectId: ids.projectA,
              reviewState: 'NORMAL',
              normalVotes: 1,
              abnormalVotes: 0,
            },
            {
              projectId: ids.projectB,
              reviewState: 'ABNORMAL',
              normalVotes: 0,
              abnormalVotes: 1,
            },
          ]);

          const [counts] = await db.query<{ votes: number; images: number }>(
            `SELECT (SELECT count(*)::int FROM project_image_review_votes) AS votes,
                (SELECT count(*)::int FROM patients_images) AS images`,
            { type: QueryTypes.SELECT, transaction }
          );
          expect(counts).toEqual({ votes: 2, images: 4 });
          throw new Error('synthetic fixture rollback');
        })
      ).rejects.toThrow('synthetic fixture rollback');
    });

    it('serializes completion inserts with concurrent image deletion and Series reassignment', async () => {
      const race = {
        patient: '60000000-0000-4000-8000-000000000001',
        study: '60000000-0000-4000-8000-000000000002',
        firstSeries: '60000000-0000-4000-8000-000000000003',
        secondSeries: '60000000-0000-4000-8000-000000000004',
        firstImage: '60000000-0000-4000-8000-000000000005',
        secondImage: '60000000-0000-4000-8000-000000000006',
        project: '60000000-0000-4000-8000-000000000007',
      };
      // A committed synthetic archive is needed for two independent database
      // sessions to see and lock the same image. This disposable DB is never
      // reused as a working/test database.
      await db.transaction(async (transaction) => {
        const run = (sql: string, bind: unknown[]) =>
          db.query(sql, { bind, transaction });
        await run(
          `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
           VALUES ($1, 'Synthetic Race', 'synthetic-race', 'tester', 'Tester', now(), now())`,
          [race.patient]
        );
        await run(
          `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
           VALUES ($1, $2, '2.25.98601', now(), now())`,
          [race.study, race.patient]
        );
        for (const [seriesId, uid] of [
          [race.firstSeries, '2.25.98602'],
          [race.secondSeries, '2.25.98603'],
        ]) {
          await run(
            `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, now(), now())`,
            [seriesId, race.study, uid]
          );
        }
        for (const [imageId, source] of [
          [race.firstImage, 'synthetic-race-first'],
          [race.secondImage, 'synthetic-race-second'],
        ]) {
          await run(
            `INSERT INTO patients_images (id, source, "seriesId", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, now(), now())`,
            [imageId, source, race.firstSeries]
          );
        }
        await run(
          `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
           VALUES ($1, 'synthetic-race', 'Synthetic Race', now(), now())`,
          [race.project]
        );
        await run(
          `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
           VALUES ($1, $2, 'tester', 'Tester', now(), 'initial')`,
          [race.project, race.firstSeries]
        );
      });

      const completionSql = `INSERT INTO project_series_review_completions
        (id, "projectId", "seriesId", "reviewerId", "reviewerName", "imageIds",
         "imageCount", "imageSetHash", "completedAt")
        VALUES ($1, $2, $3, 'same-reviewer', 'Tester', $4::uuid[], 1, $5, now())`;
      const completionBind = (id: string, imageId: string) => [
        id,
        race.project,
        race.firstSeries,
        [imageId],
        createHash('sha256').update(imageId).digest('hex'),
      ];

      // Completion wins: its child FK acquires a KEY SHARE lock; deletion
      // waits, then fails against the committed historical reference.
      const completing = await db.transaction();
      const deleting = await db.transaction();
      let deleteWork: Promise<unknown> | undefined;
      let completingCommitted = false;
      try {
        await db.query(completionSql, {
          bind: completionBind(
            '61000000-0000-4000-8000-000000000001',
            race.firstImage
          ),
          transaction: completing,
        });
        const holderPid = await backendPid(completing);
        const waiterPid = await backendPid(deleting);
        await db.query("SET LOCAL statement_timeout = '10s'", {
          transaction: deleting,
        });
        deleteWork = db.query('DELETE FROM patients_images WHERE id = $1', {
          bind: [race.firstImage],
          transaction: deleting,
        });
        void deleteWork.catch(() => undefined);
        await waitUntilBlocked(waiterPid, holderPid);
        await completing.commit();
        completingCommitted = true;
        await expectPgError(deleteWork, {
          code: '23503',
          constraint: 'project_series_completion_images_image_fk',
        });
      } finally {
        if (!completingCommitted) await completing.rollback();
        if (deleteWork) await deleteWork.catch(() => undefined);
        await deleting.rollback();
      }

      // Archive reassignment wins: its row lock makes the completion wait.
      // After commit, the completion's composite image FK has no target.
      const reassigning = await db.transaction();
      const lateCompletion = await db.transaction();
      let completionWork: Promise<unknown> | undefined;
      let reassignmentCommitted = false;
      try {
        await db.query(
          'UPDATE patients_images SET "seriesId" = $2 WHERE id = $1',
          {
            bind: [race.secondImage, race.secondSeries],
            transaction: reassigning,
          }
        );
        const holderPid = await backendPid(reassigning);
        const waiterPid = await backendPid(lateCompletion);
        await db.query("SET LOCAL statement_timeout = '10s'", {
          transaction: lateCompletion,
        });
        completionWork = db.query(completionSql, {
          bind: completionBind(
            '61000000-0000-4000-8000-000000000002',
            race.secondImage
          ),
          transaction: lateCompletion,
        });
        void completionWork.catch(() => undefined);
        await waitUntilBlocked(waiterPid, holderPid);
        await reassigning.commit();
        reassignmentCommitted = true;
        await expectPgError(completionWork, {
          code: '23503',
          constraint: 'project_series_completion_images_image_fk',
        });
      } finally {
        if (!reassignmentCommitted) await reassigning.rollback();
        if (completionWork) await completionWork.catch(() => undefined);
        await lateCompletion.rollback();
      }
    });
  }
);
