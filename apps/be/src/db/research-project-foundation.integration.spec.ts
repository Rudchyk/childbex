/**
 * Phase 98.1 PostgreSQL constraints. Opt in only with a newly created, empty,
 * isolated local database named childbex_98_disposable_<suffix> and both
 * TEST_PROJECT_SCHEMA_DISPOSABLE_URL and CHILDBEX_98_DISPOSABLE=1. Never point
 * this at a working or persistent test database. This spec does not drop a
 * schema or database; the synthetic rows are rolled back after assertions.
 */
import { createHash } from 'node:crypto';
import { QueryTypes, Sequelize } from 'sequelize';
import { migrateUp } from './migrator';

const databaseUrl = process.env.TEST_PROJECT_SCHEMA_DISPOSABLE_URL;
const enabled = databaseUrl && process.env.CHILDBEX_98_DISPOSABLE === '1';
const describeWithDatabase = enabled ? describe : describe.skip;

const ids = {
  patient: '10000000-0000-4000-8000-000000000001',
  study: '10000000-0000-4000-8000-000000000002',
  sharedSeries: '10000000-0000-4000-8000-000000000003',
  otherSeries: '10000000-0000-4000-8000-000000000004',
  sharedImage: '10000000-0000-4000-8000-000000000005',
  otherImage: '10000000-0000-4000-8000-000000000006',
  projectA: '20000000-0000-4000-8000-000000000001',
  projectB: '20000000-0000-4000-8000-000000000002',
};

jest.setTimeout(120_000);

describeWithDatabase(
  'research project foundation (isolated PostgreSQL)',
  () => {
    let db: Sequelize;

    beforeAll(async () => {
      const url = new URL(databaseUrl as string);
      const name = url.pathname.slice(1);
      if (
        !/^postgres(ql)?:$/.test(url.protocol) ||
        !['localhost', '127.0.0.1', '::1'].includes(url.hostname) ||
        !url.port ||
        Number(url.port) < 1024 ||
        Number(url.port) > 65535 ||
        !/^childbex_98_disposable_[a-z0-9_]+$/.test(name) ||
        url.search ||
        url.hash
      ) {
        throw new Error(
          'Project schema test requires an isolated local disposable PostgreSQL URL.'
        );
      }
      db = new Sequelize(databaseUrl as string, { logging: false });
      const [identity] = await db.query<{ name: string; tables: number }>(
      `SELECT current_database() AS name,
              (SELECT count(*)::int FROM pg_tables
               WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
                 AND schemaname NOT LIKE 'pg_toast%') AS tables`,
        { type: QueryTypes.SELECT }
      );
      if (identity.name !== name || identity.tables !== 0) {
        throw new Error(
          'Project schema test refuses a database that is not fresh and empty.'
        );
      }
      await migrateUp(db);
    });

    afterAll(async () => {
      if (db) await db.close();
    });

    it('allows independent reviews of one physical Series and rejects cross-project references', async () => {
      await expect(
        db.transaction(async (transaction) => {
          const run = (sql: string, bind: unknown[]) =>
            db.query(sql, { bind, transaction });
          const rejected = async (sql: string, bind: unknown[]) => {
            await expect(
              db.transaction({ transaction }, (savepoint) =>
                db.query(sql, { bind, transaction: savepoint })
              )
            ).rejects.toThrow();
          };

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
            `INSERT INTO project_series ("projectId", "seriesId", "addedAt", provenance)
         VALUES ($1, $2, now(), 'archive_add')`,
            [ids.projectA, ids.sharedSeries]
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
          await rejected(voteSql, [
            '30000000-0000-4000-8000-000000000003',
            ids.projectA,
            ids.sharedSeries,
            ids.sharedImage,
            'uncertain',
          ]);
          await rejected(voteSql, [
            '30000000-0000-4000-8000-000000000004',
            ids.projectA,
            ids.otherSeries,
            ids.otherImage,
            'normal',
          ]);
          await rejected(voteSql, [
            '30000000-0000-4000-8000-000000000005',
            ids.projectA,
            ids.sharedSeries,
            ids.otherImage,
            'normal',
          ]);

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
          await rejected(completionSql, [
            '40000000-0000-4000-8000-000000000003',
            ids.projectA,
            ids.sharedSeries,
            [ids.otherImage],
            1,
            hash,
          ]);
          await rejected(completionSql, [
            '40000000-0000-4000-8000-000000000004',
            ids.projectA,
            ids.sharedSeries,
            [ids.sharedImage, ids.sharedImage],
            2,
            hash,
          ]);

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
          await rejected(resolutionSql, [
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
          await rejected(stateSql, [
            ids.projectA,
            ids.sharedSeries,
            ids.sharedImage,
          ]);
          await rejected(stateSql, [
            ids.projectA,
            ids.sharedSeries,
            ids.otherImage,
          ]);

          const [counts] = await db.query<{ votes: number; images: number }>(
            `SELECT (SELECT count(*)::int FROM project_image_review_votes) AS votes,
                (SELECT count(*)::int FROM patients_images) AS images`,
            { type: QueryTypes.SELECT, transaction }
          );
          expect(counts).toEqual({ votes: 2, images: 2 });
          throw new Error('synthetic fixture rollback');
        })
      ).rejects.toThrow('synthetic fixture rollback');
    });
  }
);
