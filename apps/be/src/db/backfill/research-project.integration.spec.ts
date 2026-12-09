/**
 * One-shot synthetic rehearsal in the already authorized Issue #98 disposable
 * database. It never resets a schema or touches a working database. Opt in
 * only after verifying the exact database identity and known synthetic rows.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { release } from 'node:os';
import { QueryTypes, Sequelize } from 'sequelize';
import { migrateUp } from '../migrator';
import {
  applyProjectBackfill,
  PEDIATRIC_BRONCHIECTASIS_ID,
  ProjectBackfillPreconditionError,
  readProjectBackfillPreflight,
  type ProjectBackfillManifest,
} from './research-project.backfill';
const imageSetRevision = (imageIds: readonly string[]) =>
  createHash('sha256')
    .update([...imageIds].sort().join('\n'))
    .digest('hex');

const databaseUrl = process.env.TEST_PROJECT_BACKFILL_DISPOSABLE_URL;
const enabled =
  !!databaseUrl && process.env.CHILDBEX_98_BACKFILL_DISPOSABLE === '1';
const describeWithDatabase = enabled ? describe : describe.skip;
const wslWindowsGateway = (): string | undefined => {
  if (!/microsoft/i.test(release())) return undefined;
  try {
    const route = readFileSync('/proc/net/route', 'utf8')
      .trim()
      .split('\n')
      .slice(1)
      .find((line) => {
        const fields = line.trim().split(/\s+/);
        return (
          fields[1] === '00000000' &&
          (Number.parseInt(fields[3], 16) & 0x2) !== 0
        );
      });
    const gateway = route?.trim().split(/\s+/)[2];
    if (!gateway || !/^[0-9a-f]{8}$/i.test(gateway)) return undefined;
    return [6, 4, 2, 0]
      .map((offset) => Number.parseInt(gateway.slice(offset, offset + 2), 16))
      .join('.');
  } catch {
    return undefined;
  }
};
const fixture = {
  patient: '88000000-0000-4000-8000-000000000001',
  study: '88000000-0000-4000-8000-000000000002',
  series: '88000000-0000-4000-8000-000000000003',
  image1: '88000000-0000-4000-8000-000000000004',
  image2: '88000000-0000-4000-8000-000000000005',
  image3: '88000000-0000-4000-8000-000000000006',
  image4: '88000000-0000-4000-8000-000000000007',
  priorImage: '70000000-0000-4000-8000-000000000004',
  priorSeries: '70000000-0000-4000-8000-000000000003',
  freeze: '88000000-0000-4000-8000-000000000008',
  snapshot1: '88000000-0000-4000-8000-000000000009',
  snapshot2: '88000000-0000-4000-8000-000000000010',
};
const manifest: ProjectBackfillManifest = {
  projectSlug: 'pediatric-bronchiectasis',
  series: [
    {
      seriesId: fixture.series,
      studyInstanceUid: '2.25.98801',
      seriesInstanceUid: '2.25.98802',
    },
  ],
};

jest.setTimeout(120_000);

describeWithDatabase(
  'historical Research Project backfill (isolated PostgreSQL)',
  () => {
    let db: Sequelize;

    beforeAll(async () => {
      const url = new URL(databaseUrl as string);
      if (
        !/^postgres(ql)?:$/.test(url.protocol) ||
        url.pathname !== '/childbex_98_disposable_schema' ||
        url.hostname !== wslWindowsGateway() ||
        url.port !== '5432' ||
        url.search ||
        url.hash
      )
        throw new Error(
          'Refusing an unapproved Issue #98 disposable database URL.'
        );
      db = new Sequelize(databaseUrl as string, { logging: false });
      const [identity] = await db.query<{
        name: string;
        address: string;
        port: number;
        unknownPatients: number;
      }>(
        `SELECT current_database() AS name, host(inet_server_addr()) AS address,
        inet_server_port()::int AS port,
        (SELECT count(*)::int FROM patients WHERE id NOT IN
          ('60000000-0000-4000-8000-000000000001',
           '70000000-0000-4000-8000-000000000001',
           '88000000-0000-4000-8000-000000000001')) AS "unknownPatients"`,
        { type: QueryTypes.SELECT }
      );
      if (
        identity.name !== 'childbex_98_disposable_schema' ||
        identity.address !== url.hostname ||
        identity.port !== 5432 ||
        identity.unknownPatients !== 0
      )
        throw new Error(
          'Disposable database identity or synthetic-data check failed.'
        );
      await migrateUp(db);
      const [migration] = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM migrations_meta
         WHERE name = '202612040100-project-snapshot-attribution'`,
        { type: QueryTypes.SELECT }
      );
      expect(migration.count).toBe(1);
    });
    afterAll(async () => {
      if (db) await db.close();
    });

    it('rejects inconsistent legacy state and rolls the whole attempt back', async () => {
      const priorSeriesManifest: ProjectBackfillManifest = {
        projectSlug: 'pediatric-bronchiectasis',
        series: [
          {
            seriesId: fixture.priorSeries,
            studyInstanceUid: '2.25.98701',
            seriesInstanceUid: '2.25.98702',
          },
        ],
      };
      let caught: unknown;
      try {
        await db.transaction(async (transaction) => {
          await db.query(
            `INSERT INTO patient_image_review_votes
             (id, "patientImageId", "reviewerId", "reviewerName", vote,
              revision, "createdAt", "updatedAt")
           VALUES ('89000000-0000-4000-8000-000000000001', $1,
             'synthetic-reviewer', 'Synthetic Reviewer', 'abnormal', 1, now(), now())`,
            { bind: [fixture.priorImage], transaction }
          );
          await applyProjectBackfill(db, priorSeriesManifest, { transaction });
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProjectBackfillPreconditionError);
      expect(
        (caught as ProjectBackfillPreconditionError).report.exceptions
          .legacy_review_cache_mismatch
      ).toBeGreaterThan(0);
      const [rows] = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM patient_image_review_votes
       WHERE id = '89000000-0000-4000-8000-000000000001'`,
        { type: QueryTypes.SELECT }
      );
      expect(rows.count).toBe(0);
      const [projects] = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM research_projects
       WHERE id = $1`,
        { bind: [PEDIATRIC_BRONCHIECTASIS_ID], type: QueryTypes.SELECT }
      );
      expect(projects.count).toBe(0);
    });

    it('reports unproven Series identity and invalid historical completion digests', async () => {
      const wrongManifest: ProjectBackfillManifest = {
        projectSlug: 'pediatric-bronchiectasis',
        series: [
          {
            seriesId: fixture.priorSeries,
            studyInstanceUid: '2.25.98701',
            seriesInstanceUid: '2.25.wrong',
          },
        ],
      };
      const wrong = await readProjectBackfillPreflight(db, wrongManifest);
      expect(wrong.mode).toBe('rejected');
      expect(wrong.exceptions.manifest_uid_mismatch).toBe(1);

      await expect(
        db.transaction(async (transaction) => {
          await db.query(
            `INSERT INTO series_review_completions
             (id, "seriesId", "reviewerId", "reviewerName", "imageIds",
              "imageCount", "imageSetHash", "completedAt")
           VALUES ('89000000-0000-4000-8000-000000000002', $1,
             'synthetic-reviewer', 'Synthetic Reviewer', $2::uuid[], 1,
             $3, now())`,
            {
              bind: [fixture.priorSeries, [fixture.priorImage], '0'.repeat(64)],
              transaction,
            }
          );
          const report = await readProjectBackfillPreflight(
            db,
            {
              ...wrongManifest,
              series: [
                { ...wrongManifest.series[0], seriesInstanceUid: '2.25.98702' },
              ],
            },
            { transaction }
          );
          expect(report.mode).toBe('rejected');
          expect(report.exceptions.series_completion_hash_mismatch).toBe(1);
          throw new Error('synthetic invalid completion rollback');
        })
      ).rejects.toThrow('synthetic invalid completion rollback');
    });

    it('includes the zero UUID in paged archive and review-state fingerprints', async () => {
      const priorSeriesManifest: ProjectBackfillManifest = {
        projectSlug: 'pediatric-bronchiectasis',
        series: [
          {
            seriesId: fixture.priorSeries,
            studyInstanceUid: '2.25.98701',
            seriesInstanceUid: '2.25.98702',
          },
        ],
      };
      await expect(
        db.transaction(async (transaction) => {
          const before = await readProjectBackfillPreflight(
            db,
            priorSeriesManifest,
            { transaction }
          );
          await db.query(
            `INSERT INTO patients_images (id, source, "seriesId", "createdAt", "updatedAt")
           VALUES ('00000000-0000-0000-0000-000000000000', 'synthetic-zero-uuid', $1, now(), now())`,
            { bind: [fixture.priorSeries], transaction }
          );
          const after = await readProjectBackfillPreflight(
            db,
            priorSeriesManifest,
            { transaction }
          );
          expect(after.source.unchanged_images.count).toBe(
            before.source.unchanged_images.count + 1
          );
          expect(after.source.review_states.count).toBe(
            before.source.review_states.count + 1
          );
          throw new Error('synthetic zero UUID rollback');
        })
      ).rejects.toThrow('synthetic zero UUID rollback');
    });

    it('rolls back a failure after the project insert', async () => {
      const priorSeriesManifest: ProjectBackfillManifest = {
        projectSlug: 'pediatric-bronchiectasis',
        series: [
          {
            seriesId: fixture.priorSeries,
            studyInstanceUid: '2.25.98701',
            seriesInstanceUid: '2.25.98702',
          },
        ],
      };
      let caught: unknown;
      try {
        await db.transaction(async (transaction) => {
          await db.query(
            `CREATE FUNCTION synthetic_98_backfill_failure() RETURNS trigger
             LANGUAGE plpgsql AS $$ BEGIN
               RAISE EXCEPTION 'synthetic membership failure'
                 USING ERRCODE = 'P0001';
             END $$`,
            { transaction }
          );
          await db.query(
            `CREATE TRIGGER synthetic_98_backfill_failure
             BEFORE INSERT ON project_series FOR EACH ROW
             EXECUTE FUNCTION synthetic_98_backfill_failure()`,
            { transaction }
          );
          await applyProjectBackfill(db, priorSeriesManifest, { transaction });
        });
      } catch (error) {
        caught = error;
      }
      expect((caught as { parent?: { code?: string } })?.parent?.code).toBe(
        'P0001'
      );
      const [project] = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM research_projects WHERE id = $1`,
        { bind: [PEDIATRIC_BRONCHIECTASIS_ID], type: QueryTypes.SELECT }
      );
      expect(project.count).toBe(0);
      const [trigger] = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_trigger
         WHERE tgname = 'synthetic_98_backfill_failure'`,
        { type: QueryTypes.SELECT }
      );
      expect(trigger.count).toBe(0);
    });

    it('attributes included snapshot items only when the full archive and patient group agree', async () => {
      const id = (n: number) =>
        `99000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      const patient = id(1);
      const study = id(2);
      const series = id(3);
      const image = id(4);
      const otherPatient = id(5);
      const otherStudy = id(6);
      const otherSeries = id(7);
      const freeze = id(9);
      const scoped: ProjectBackfillManifest = {
        projectSlug: 'pediatric-bronchiectasis',
        series: [
          {
            seriesId: series,
            studyInstanceUid: '2.25.98901',
            seriesInstanceUid: '2.25.98902',
          },
        ],
      };
      await expect(
        db.transaction(async (transaction) => {
          const run = (sql: string, bind: unknown[] = []) =>
            db.query(sql, { bind, transaction });
          for (const [patientId, name] of [
            [patient, 'primary'],
            [otherPatient, 'other'],
          ]) {
            await run(
              `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
               VALUES ($1, 'Synthetic', $2, 'tester', 'Tester', now(), now())`,
              [patientId, `synthetic-98-snapshot-${name}`]
            );
          }
          for (const [studyId, patientId, studyUid] of [
            [study, patient, '2.25.98901'],
            [otherStudy, otherPatient, '2.25.98903'],
          ]) {
            await run(
              `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
               VALUES ($1, $2, $3, now(), now())`,
              [studyId, patientId, studyUid]
            );
          }
          for (const [seriesId, studyId, seriesUid] of [
            [series, study, '2.25.98902'],
            [otherSeries, otherStudy, '2.25.98904'],
          ]) {
            await run(
              `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
               VALUES ($1, $2, $3, now(), now())`,
              [seriesId, studyId, seriesUid]
            );
          }
          await run(
            `INSERT INTO patients_images (id, source, "seriesId", "createdAt", "updatedAt")
             VALUES ($1, 'synthetic-snapshot-item', $2, now(), now())`,
            [image, series]
          );
          await run(
            `INSERT INTO review_freezes
             (id, scope, reason, "frozenById", "frozenByName", "frozenAt")
             VALUES ($1, 'global', 'synthetic', 'tester', 'Tester', now())`,
            [freeze]
          );
          const cases = [
            {
              snapshot: id(10),
              group: patient,
              patientId: patient,
              studyId: study,
              groupPatient: patient,
            },
            {
              snapshot: id(11),
              group: patient,
              patientId: otherPatient,
              studyId: study,
              groupPatient: patient,
            },
            {
              snapshot: id(12),
              group: patient,
              patientId: patient,
              studyId: otherStudy,
              groupPatient: patient,
            },
            {
              snapshot: id(13),
              group: patient,
              patientId: patient,
              studyId: study,
              groupPatient: otherPatient,
            },
            {
              snapshot: id(14),
              group: otherPatient,
              patientId: patient,
              studyId: study,
              groupPatient: otherPatient,
            },
          ];
          for (const entry of cases) {
            await run(
              `INSERT INTO dataset_snapshots
               (id, name, status, "datasetSchemaVersion", configuration,
                "splitSeed", "createdById", "createdByName", "createdAt", "updatedAt")
               VALUES ($1, 'Synthetic Snapshot', 'DRAFT', 1, '{}'::jsonb,
                'synthetic', 'tester', 'Tester', now(), now())`,
              [entry.snapshot]
            );
            await run(
              `INSERT INTO dataset_snapshot_patients
               ("snapshotId", "patientGroupKey", "patientId", split, stratum,
                "splitRank", "imageCount", "normalImages", "abnormalImages")
               VALUES ($1, $2, $3, 'TRAIN', 'NORMAL_ONLY', $4, 1, 1, 0)`,
              [entry.snapshot, entry.group, entry.groupPatient, 'a'.repeat(64)]
            );
            await run(
              `INSERT INTO dataset_snapshot_items
               (id, "snapshotId", "patientGroupKey", split, "patientImageId",
                "patientId", "studyId", "seriesId", label,
                "reviewStateAtSnapshot", "reviewStateSourceAtSnapshot",
                "normalVotes", "abnormalVotes", "uncertainVotes",
                "seriesOrderIndex", "fileSha256", "fileSize", "createdAt")
               VALUES ($1, $2, $3, 'TRAIN', $4, $5, $6, $7,
                 'NORMAL', 'NORMAL', 'VOTES', 1, 0, 0, 0, $8, 1, now())`,
              [
                id(100 + Number(entry.snapshot.slice(-2))),
                entry.snapshot,
                entry.group,
                image,
                entry.patientId,
                entry.studyId,
                series,
                'b'.repeat(64),
              ]
            );
            await run(
              `UPDATE dataset_snapshots SET status = 'FINALIZED',
               "finalizedAt" = now(), "finalizedById" = 'tester',
               "finalizedByName" = 'Tester', "reviewFreezeId" = $2,
               "fileVerification" = 'SHA256_REHASHED', "totalPatients" = 1,
               "totalImages" = 1, "normalImages" = 1, "abnormalImages" = 0,
               "excludedImages" = 0, "exclusionSummary" = '{}'::jsonb
               WHERE id = $1`,
              [entry.snapshot, freeze]
            );
          }
          for (const [number, imageId, group] of [
            [15, image, otherPatient],
            [16, id(999), patient],
          ] as const) {
            const snapshot = id(number);
            await run(
              `INSERT INTO dataset_snapshots
               (id, name, status, "datasetSchemaVersion", configuration,
                "splitSeed", "createdById", "createdByName", "createdAt", "updatedAt")
               VALUES ($1, 'Synthetic Snapshot', 'DRAFT', 1, '{}'::jsonb,
                'synthetic', 'tester', 'Tester', now(), now())`,
              [snapshot]
            );
            await run(
              `INSERT INTO dataset_snapshot_exclusions
               (id, "snapshotId", "patientImageId", "seriesId",
                "patientGroupKey", reason, "createdAt")
               VALUES ($1, $2, $3, $4, $5, 'NOT_REVIEWED', now())`,
              [id(200 + number), snapshot, imageId, series, group]
            );
            await run(
              `UPDATE dataset_snapshots SET status = 'FINALIZED',
               "finalizedAt" = now(), "finalizedById" = 'tester',
               "finalizedByName" = 'Tester', "reviewFreezeId" = $2,
               "fileVerification" = 'SHA256_REHASHED', "totalPatients" = 0,
               "totalImages" = 0, "normalImages" = 0, "abnormalImages" = 0,
               "excludedImages" = 1,
               "exclusionSummary" = '{"NOT_REVIEWED":1}'::jsonb WHERE id = $1`,
              [snapshot, freeze]
            );
          }
          const before = await readProjectBackfillPreflight(db, scoped, {
            transaction,
          });
          expect(before.mode).toBe('ready');
          expect(before.snapshots).toEqual({
            attributed: 1,
            unattributedLegacy: 6,
          });
          await applyProjectBackfill(db, scoped, { transaction });
          const attributions = await db.query<{
            snapshotId: string;
            disposition: string;
            reason: string;
          }>(
            `SELECT "snapshotId", disposition, reason
             FROM legacy_dataset_snapshot_attributions ORDER BY "snapshotId"`,
            { type: QueryTypes.SELECT, transaction }
          );
          expect(attributions).toHaveLength(7);
          expect(attributions[0]).toMatchObject({
            snapshotId: id(10),
            disposition: 'ATTRIBUTED',
            reason: 'PROVEN_SERIES',
          });
          for (const row of attributions.slice(1)) {
            expect(row).toMatchObject({
              disposition: 'UNATTRIBUTED_LEGACY',
              reason: 'INCONSISTENT_SERIES',
            });
          }
          throw new Error('synthetic hierarchy snapshot rollback');
        })
      ).rejects.toThrow('synthetic hierarchy snapshot rollback');
    });

    it('preflights, copies all historical review forms, attributes snapshots, and reruns as a no-op', async () => {
      const run = (
        sql: string,
        bind: unknown[],
        transaction: import('sequelize').Transaction
      ) => db.query(sql, { bind, transaction });
      await expect(
        db.transaction(async (transaction) => {
          await run(
            `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
         VALUES ($1, 'Synthetic Backfill', 'synthetic-backfill', 'tester', 'Tester', now(), now())`,
            [fixture.patient],
            transaction
          );
          await run(
            `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
         VALUES ($1, $2, '2.25.98801', now(), now())`,
            [fixture.study, fixture.patient],
            transaction
          );
          await run(
            `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
         VALUES ($1, $2, '2.25.98802', now(), now())`,
            [fixture.series, fixture.study],
            transaction
          );
          for (const [id, source] of [
            [fixture.image1, 'synthetic-backfill-1'],
            [fixture.image2, 'synthetic-backfill-2'],
            [fixture.image3, 'synthetic-backfill-3'],
            [fixture.image4, 'synthetic-backfill-4'],
          ]) {
            await run(
              `INSERT INTO patients_images
             (id, source, "seriesId", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, now(), now())`,
              [id, source, fixture.series],
              transaction
            );
          }
          await run(
            `INSERT INTO patient_image_review_votes
           (id, "patientImageId", "reviewerId", "reviewerName", vote,
            comment, revision, "createdAt", "updatedAt")
         VALUES ('88000000-0000-4000-8000-000000000011', $1,
           'reviewer-a', 'Synthetic A', 'abnormal', 'synthetic finding', 2,
           '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z')`,
            [fixture.image1],
            transaction
          );
          for (const [id, action, previousVote, newVote, createdAt] of [
            [
              '88000000-0000-4000-8000-000000000012',
              'cast',
              null,
              'normal',
              '2026-12-01T09:00:00Z',
            ],
            [
              '88000000-0000-4000-8000-000000000013',
              'changed',
              'normal',
              'abnormal',
              '2026-12-01T10:00:00Z',
            ],
          ]) {
            await run(
              `INSERT INTO patient_image_review_vote_events
             (id, "patientImageId", "reviewerId", "reviewerName", action,
              "previousVote", "newVote", "newComment", "createdAt")
           VALUES ($1, $2, 'reviewer-a', 'Synthetic A', $3, $4, $5,
             'synthetic finding', $6)`,
              [id, fixture.image1, action, previousVote, newVote, createdAt],
              transaction
            );
          }
          const imageIds = [fixture.image1, fixture.image2];
          await run(
            `INSERT INTO series_review_completions
           (id, "seriesId", "reviewerId", "reviewerName", "imageIds",
            "imageCount", "imageSetHash", "completedAt")
         VALUES ('88000000-0000-4000-8000-000000000014', $1,
           'reviewer-b', 'Synthetic B', $2::uuid[], 2, $3,
           '2026-12-01T11:00:00Z')`,
            [fixture.series, imageIds, imageSetRevision(imageIds)],
            transaction
          );
          await run(
            `INSERT INTO patient_image_review_completions
           (id, "patientImageId", "runId", "scopeSeriesId",
            "completedById", "completedByName", "createdAt")
         VALUES ('88000000-0000-4000-8000-000000000015', $1,
           '88000000-0000-4000-8000-000000000016', $2,
           'reviewer-c', 'Synthetic C', '2026-12-01T12:00:00Z')`,
            [fixture.image3, fixture.series],
            transaction
          );
          await run(
            `INSERT INTO patient_image_review_resolutions
           (id, "patientImageId", label, origin, "resolverId",
            "resolverName", comment, "createdAt")
         VALUES ('88000000-0000-4000-8000-000000000017', $1,
           'NORMAL', 'admin', 'admin', 'Synthetic Admin',
           'synthetic decision', '2026-12-01T13:00:00Z')`,
            [fixture.image1],
            transaction
          );
          await run(
            `UPDATE patients_images SET status = 'admin_resolved',
           "reviewState" = 'NORMAL', "reviewStateSource" = 'RESOLUTION',
           "votesCount" = 1, "abnormalVotes" = 1,
           "adminResolutionId" = 'admin', "adminResolutionName" = 'Synthetic Admin',
           "resolutionComment" = 'synthetic decision',
           "resolvedAt" = '2026-12-01T13:00:00Z'
         WHERE id = $1`,
            [fixture.image1],
            transaction
          );
          await run(
            `UPDATE patients_images SET status = 'normal', "reviewState" = 'NORMAL',
           "reviewStateSource" = 'FINISH_REVIEW' WHERE id IN ($1, $2)`,
            [fixture.image2, fixture.image3],
            transaction
          );
          await run(
            `INSERT INTO review_freezes
           (id, scope, reason, "frozenById", "frozenByName", "frozenAt")
         VALUES ($1, 'global', 'synthetic snapshot', 'tester', 'Tester',
           '2026-12-01T14:00:00Z')`,
            [fixture.freeze],
            transaction
          );
          for (const [snapshotId, imageId, seriesId, exclusionId] of [
            [
              fixture.snapshot1,
              fixture.image4,
              fixture.series,
              '88000000-0000-4000-8000-000000000018',
            ],
            [
              fixture.snapshot2,
              fixture.priorImage,
              fixture.priorSeries,
              '88000000-0000-4000-8000-000000000019',
            ],
          ]) {
            await run(
              `INSERT INTO dataset_snapshots
             (id, name, status, "datasetSchemaVersion", configuration,
              "splitSeed", "createdById", "createdByName", "createdAt", "updatedAt")
           VALUES ($1, 'Synthetic Snapshot', 'DRAFT', 1, '{}'::jsonb,
             'synthetic', 'tester', 'Tester', now(), now())`,
              [snapshotId],
              transaction
            );
            await run(
              `INSERT INTO dataset_snapshot_exclusions
             (id, "snapshotId", "patientImageId", "seriesId",
              "patientGroupKey", reason, "createdAt")
           VALUES ($1, $2, $3, $4, $5, 'NOT_REVIEWED', now())`,
              [
                exclusionId,
                snapshotId,
                imageId,
                seriesId,
                snapshotId === fixture.snapshot1
                  ? fixture.patient
                  : '70000000-0000-4000-8000-000000000001',
              ],
              transaction
            );
            await run(
              `UPDATE dataset_snapshots SET status = 'FINALIZED',
             "finalizedAt" = '2026-12-01T15:00:00Z',
             "finalizedById" = 'tester', "finalizedByName" = 'Tester',
             "reviewFreezeId" = $2, "fileVerification" = 'SHA256_REHASHED',
             "totalPatients" = 0, "totalImages" = 0, "normalImages" = 0,
             "abnormalImages" = 0, "excludedImages" = 1,
             "exclusionSummary" = '{"NOT_REVIEWED":1}'::jsonb
           WHERE id = $1`,
              [snapshotId, fixture.freeze],
              transaction
            );
          }
          const before = await readProjectBackfillPreflight(db, manifest, {
            transaction,
          });
          expect(before.mode).toBe('ready');
          expect(
            Object.values(before.exceptions).every((count) => count === 0)
          ).toBe(true);
          expect(before.source.votes.count).toBe(1);
          expect(before.source.vote_events.count).toBe(2);
          expect(before.source.series_completions.count).toBe(1);
          expect(before.source.image_completions.count).toBe(1);
          expect(before.source.resolutions.count).toBe(1);
          expect(before.snapshots).toEqual({
            attributed: 1,
            unattributedLegacy: 1,
          });
          expect(
            await readProjectBackfillPreflight(db, manifest, { transaction })
          ).toEqual(before);

          const result = await applyProjectBackfill(db, manifest, {
            transaction,
          });
          expect(result.inserted).toBe(true);
          expect(result.after.mode).toBe('applied');
          for (const key of [
            'votes',
            'vote_events',
            'series_completions',
            'image_completions',
            'resolutions',
            'review_states',
            'snapshot_attributions',
          ]) {
            expect(result.after.target[key]).toEqual(result.after.source[key]);
          }
          const rerun = await applyProjectBackfill(db, manifest, {
            transaction,
          });
          expect(rerun.inserted).toBe(false);
          expect(rerun.before.mode).toBe('already_applied');
          const [attributed] = await db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM legacy_dataset_snapshot_attributions
       WHERE disposition = 'ATTRIBUTED' AND "projectId" = $1`,
            {
              bind: [PEDIATRIC_BRONCHIECTASIS_ID],
              type: QueryTypes.SELECT,
              transaction,
            }
          );
          const [unattributed] = await db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM legacy_dataset_snapshot_attributions
       WHERE disposition = 'UNATTRIBUTED_LEGACY' AND "projectId" IS NULL`,
            { type: QueryTypes.SELECT, transaction }
          );
          expect(attributed.count).toBe(1);
          expect(unattributed.count).toBe(1);
          const [reason] = await db.query<{ reason: string }>(
            `SELECT reason FROM legacy_dataset_snapshot_attributions
         WHERE "snapshotId" = $1`,
            { bind: [fixture.snapshot2], type: QueryTypes.SELECT, transaction }
          );
          expect(reason.reason).toBe('UNPROVEN_SERIES');
          for (const key of Object.keys(result.before.source).filter((name) =>
            name.startsWith('unchanged_')
          )) {
            expect(result.after.source[key]).toEqual(result.before.source[key]);
          }
          throw new Error('synthetic backfill rehearsal rollback');
        })
      ).rejects.toThrow('synthetic backfill rehearsal rollback');
      const [project] = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM research_projects WHERE id = $1`,
        { bind: [PEDIATRIC_BRONCHIECTASIS_ID], type: QueryTypes.SELECT }
      );
      expect(project.count).toBe(0);
    });

    it('commits a top-level serializable backfill and reruns across independent connections', async () => {
      // The scratch schema is newly created inside the approved disposable DB.
      // Its cleanup never resets or changes the pre-existing public schema.
      const schema = `issue98_tx_${process.pid}_${Date.now()}`;
      const projectPatient = '98000000-0000-4000-8000-000000000001';
      const projectStudy = '98000000-0000-4000-8000-000000000002';
      const projectSeries = '98000000-0000-4000-8000-000000000003';
      const projectImage = '98000000-0000-4000-8000-000000000004';
      const scoped: ProjectBackfillManifest = {
        projectSlug: 'pediatric-bronchiectasis',
        series: [
          {
            seriesId: projectSeries,
            studyInstanceUid: '2.25.98981',
            seriesInstanceUid: '2.25.98982',
          },
        ],
      };
      let created = false;
      let first: Sequelize | undefined;
      let second: Sequelize | undefined;
      try {
        await db.query(`CREATE SCHEMA "${schema}"`);
        created = true;
        const options = {
          logging: false,
          dialectOptions: { options: `-c search_path=${schema}` },
        };
        first = new Sequelize(databaseUrl as string, options);
        second = new Sequelize(databaseUrl as string, options);
        const [identity] = await first.query<{ name: string }>(
          'SELECT current_schema() AS name',
          { type: QueryTypes.SELECT }
        );
        expect(identity.name).toBe(schema);
        // Umzug's SequelizeStorage probes the public ledger by table name;
        // seed an empty ledger inside this isolated search path instead.
        await first.query(
          'CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)'
        );
        try {
          await migrateUp(first);
        } catch (error) {
          const pg = error as {
            parent?: { code?: string; message?: string };
          };
          throw new Error(
            `Scratch schema migration failed: SQLSTATE=${
              pg.parent?.code ?? 'unknown'
            } ` + `message=${pg.parent?.message ?? 'unknown'}`
          );
        }
        const [ledger] = await first.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM migrations_meta',
          { type: QueryTypes.SELECT }
        );
        expect(ledger.count).toBeGreaterThan(0);
        await first.query(
          `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
           VALUES ($1, 'Synthetic', 'synthetic-top-level', 'tester', 'Tester', now(), now())`,
          { bind: [projectPatient] }
        );
        await first.query(
          `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
           VALUES ($1, $2, '2.25.98981', now(), now())`,
          { bind: [projectStudy, projectPatient] }
        );
        await first.query(
          `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
           VALUES ($1, $2, '2.25.98982', now(), now())`,
          { bind: [projectSeries, projectStudy] }
        );
        await first.query(
          `INSERT INTO patients_images (id, source, "seriesId", "createdAt", "updatedAt")
           VALUES ($1, 'synthetic-top-level-image', $2, now(), now())`,
          { bind: [projectImage, projectSeries] }
        );
        expect((await readProjectBackfillPreflight(first, scoped)).mode).toBe(
          'ready'
        );
        await first.query(
          `CREATE FUNCTION synthetic_98_top_level_failure() RETURNS trigger
           LANGUAGE plpgsql AS $$ BEGIN
             RAISE EXCEPTION 'synthetic top-level failure' USING ERRCODE = 'P0001';
           END $$`
        );
        await first.query(
          `CREATE TRIGGER synthetic_98_top_level_failure
           BEFORE INSERT ON project_series FOR EACH ROW
           EXECUTE FUNCTION synthetic_98_top_level_failure()`
        );
        let failed: unknown;
        try {
          await applyProjectBackfill(first, scoped);
        } catch (error) {
          failed = error;
        }
        expect((failed as { parent?: { code?: string } })?.parent?.code).toBe(
          'P0001'
        );
        const [rolledBack] = await second.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM research_projects',
          { type: QueryTypes.SELECT }
        );
        expect(rolledBack.count).toBe(0);
        await first.query(
          'DROP TRIGGER synthetic_98_top_level_failure ON project_series'
        );
        await first.query('DROP FUNCTION synthetic_98_top_level_failure()');
        const committed = await applyProjectBackfill(first, scoped);
        expect(committed.inserted).toBe(true);
        expect(committed.after.mode).toBe('applied');
        const [visible] = await second.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM research_projects
           WHERE id = $1 AND slug = 'pediatric-bronchiectasis'`,
          { bind: [PEDIATRIC_BRONCHIECTASIS_ID], type: QueryTypes.SELECT }
        );
        expect(visible.count).toBe(1);
        const repeated = await applyProjectBackfill(second, scoped);
        expect(repeated.inserted).toBe(false);
        expect(repeated.before.mode).toBe('already_applied');
        const [memberships] = await first.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM project_series
           WHERE "projectId" = $1 AND "seriesId" = $2`,
          {
            bind: [PEDIATRIC_BRONCHIECTASIS_ID, projectSeries],
            type: QueryTypes.SELECT,
          }
        );
        expect(memberships.count).toBe(1);
      } finally {
        if (first) await first.close();
        if (second) await second.close();
        if (created) await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
    });
  }
);
