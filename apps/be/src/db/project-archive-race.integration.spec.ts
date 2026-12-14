/** Issue #99: archive races in fresh schemas of the approved Windows database. */
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { QueryTypes, Sequelize, Transaction } from 'sequelize';
import { migrateUp } from './migrator';
// Plain CommonJS outside the Nx projects, like the #81 guard (scripts/).
const scratchTarget: typeof import('../../../../scripts/issue81-scratch-target') = require('../../../../scripts/issue81-scratch-target');
type ScratchTarget = import('../../../../scripts/issue81-scratch-target').ScratchTarget;

/**
 * Issue #81 Phase 81.2d: under scripts/issue81-postgres-runner.js this suite
 * runs in scratch schemas of the authorized #81 disposable database
 * (scripts/issue81-scratch-target.js); otherwise it is unchanged.
 */
const scratchMode = scratchTarget.enabled();
const enabled = process.env.CHILDBEX_99_DISPOSABLE === '1' || scratchMode;
const suite = enabled ? describe : describe.skip;
jest.setTimeout(180_000);

const levels = [
  Transaction.ISOLATION_LEVELS.READ_COMMITTED,
  Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
  Transaction.ISOLATION_LEVELS.SERIALIZABLE,
];
const pgError = (error: unknown) => {
  if (!error) return {};
  return (
    (error as { parent?: { code?: string; constraint?: string } }).parent ??
    (error as { code?: string; constraint?: string })
  );
};
const uid = () => `2.25.${randomBytes(8).readBigUInt64BE().toString()}`;

suite('Issue #99 archive protection under PostgreSQL isolation', () => {
  const database = 'childbex_98_disposable_schema';
  const ownedSchemas = new Set<string>();
  let admin: Sequelize;
  let gateway: string;
  let target: ScratchTarget | undefined;

  beforeAll(async () => {
    if (scratchMode) {
      target = await scratchTarget.createTarget();
      admin = target.admin;
      return;
    }
    require('dotenv').config({ path: 'apps/be/.env.local', quiet: true });
    gateway =
      execFileSync('ip', ['route', 'show', 'default'], {
        encoding: 'utf8',
      }).match(/\bvia\s+(\S+)/)?.[1] ?? '';
    if (
      !gateway ||
      process.env.DB_HOST !== gateway ||
      !process.env.DB_USER ||
      !process.env.DB_PASS
    )
      throw new Error(
        'Archive race test requires the approved Windows gateway.'
      );
    admin = new Sequelize(database, process.env.DB_USER, process.env.DB_PASS, {
      host: gateway,
      dialect: 'postgres',
      logging: false,
    });
    const [identity] = await admin.query<{
      name: string;
      address: string;
      port: number;
      version: string;
    }>(
      `SELECT current_database() AS name, host(inet_server_addr()) AS address,
       inet_server_port()::int AS port, current_setting('server_version') AS version`,
      { type: QueryTypes.SELECT }
    );
    if (
      identity.name !== database ||
      identity.address !== gateway ||
      identity.port !== 5432 ||
      !identity.version.startsWith('17.4')
    )
      throw new Error(
        'Archive race test database identity or version mismatch.'
      );
  });

  const scratch = async (to?: string) => {
    let schema: string;
    let db: Sequelize;
    if (target) {
      schema = await target.createSchema();
      ownedSchemas.add(schema);
      db = target.connect(schema);
    } else {
      schema = `issue99_race_${randomBytes(8).toString('hex')}`;
      await admin.query(`CREATE SCHEMA "${schema}"`);
      ownedSchemas.add(schema);
      db = new Sequelize(
        database,
        process.env.DB_USER as string,
        process.env.DB_PASS as string,
        {
          host: gateway,
          dialect: 'postgres',
          logging: false,
          dialectOptions: { options: `-c search_path=${schema}` },
        }
      );
    }
    const [identity] = await db.query<{ name: string }>(
      'SELECT current_schema() AS name',
      { type: QueryTypes.SELECT }
    );
    if (identity.name !== schema)
      throw new Error('Scratch search path mismatch.');
    await db.query(
      'CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)'
    );
    await migrateUp(db, undefined, to ? { to } : {});
    return { db, schema };
  };

  afterAll(async () => {
    for (const schema of ownedSchemas) {
      if (!/^issue99_race_[0-9a-f]{16}$/.test(schema) && !(target && scratchTarget.SCRATCH.test(schema)))
        throw new Error('Refusing to drop an unowned scratch schema.');
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      const [row] = await admin.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = :schema) AS "exists"`,
        { replacements: { schema }, type: QueryTypes.SELECT }
      );
      expect(row.exists).toBe(false);
    }
    if (target) await target.close();
    else if (admin) await admin.close();
  });

  const fixture = async (db: Sequelize, withAlternate = false) => {
    const patient = randomUUID();
    const study = randomUUID();
    const series = randomUUID();
    const project = randomUUID();
    const alternatePatient = randomUUID();
    const alternateStudy = randomUUID();
    const patientRow = (id: string) =>
      db.query(
        `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
       VALUES (:id, 'Synthetic', :slug, 'tester', 'Tester', now(), now())`,
        { replacements: { id, slug: `synthetic-${id}` } }
      );
    await patientRow(patient);
    if (withAlternate) await patientRow(alternatePatient);
    await db.query(
      `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
       VALUES (:id, :patient, :uid, now(), now())`,
      { replacements: { id: study, patient, uid: uid() } }
    );
    if (withAlternate)
      await db.query(
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
       VALUES (:id, :patient, :uid, now(), now())`,
        {
          replacements: {
            id: alternateStudy,
            patient: alternatePatient,
            uid: uid(),
          },
        }
      );
    await db.query(
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
       VALUES (:id, :study, :uid, now(), now())`,
      { replacements: { id: series, study, uid: uid() } }
    );
    await db.query(
      `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
       VALUES (:id, :slug, :name, now(), now())`,
      {
        replacements: {
          id: project,
          slug: `project-${project}`,
          name: `Project ${project}`,
        },
      }
    );
    return {
      patient,
      study,
      series,
      project,
      alternatePatient,
      alternateStudy,
    };
  };

  const member = (
    db: Sequelize,
    ids: Awaited<ReturnType<typeof fixture>>,
    transaction: Transaction
  ) =>
    db.query(
      `INSERT INTO project_series ("projectId", "seriesId", "addedById",
       "addedByName", "addedAt", provenance)
       VALUES (:project, :series, 'tester', 'Tester', now(), 'archive_add')`,
      { replacements: ids, transaction }
    );

  const pid = async (db: Sequelize, transaction: Transaction) => {
    const [row] = await db.query<{ pid: number }>(
      'SELECT pg_backend_pid()::int AS pid',
      { transaction, type: QueryTypes.SELECT }
    );
    return row.pid;
  };
  const waitBlocked = async (waiter: number, holder: number) => {
    for (let n = 0; n < 100; n++) {
      const [row] = await admin.query<{ blockers: number[] }>(
        'SELECT pg_blocking_pids(:pid) AS blockers',
        { replacements: { pid: waiter }, type: QueryTypes.SELECT }
      );
      if (row.blockers.includes(holder)) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Expected lock contention was not observed.');
  };

  it('reproduces the old REPEATABLE READ stale-snapshot trash race', async () => {
    const { db } = await scratch('202612110100-project-patient-protection');
    try {
      const ids = await fixture(db);
      const deleting = await db.transaction({
        isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
      });
      const inserting = await db.transaction({
        isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
      });
      let deletingCommitted = false;
      let insertingCommitted = false;
      try {
        await db.query('SELECT id FROM patients WHERE id = :patient', {
          replacements: ids,
          transaction: deleting,
        });
        await member(db, ids, inserting);
        await inserting.commit();
        insertingCommitted = true;
        await db.query(
          'UPDATE patients SET "deletedAt" = now() WHERE id = :patient',
          {
            replacements: ids,
            transaction: deleting,
          }
        );
        await deleting.commit();
        deletingCommitted = true;
        const [unsafe] = await db.query<{
          deleted: boolean;
          memberships: number;
        }>(
          `SELECT p."deletedAt" IS NOT NULL AS deleted,
           (SELECT count(*)::int FROM project_series WHERE "seriesId" = :series) AS memberships
           FROM patients p WHERE p.id = :patient`,
          { replacements: ids, type: QueryTypes.SELECT }
        );
        expect(unsafe).toEqual({ deleted: true, memberships: 1 });
      } finally {
        if (!insertingCommitted) await inserting.rollback();
        if (!deletingCommitted) await deleting.rollback();
      }
    } finally {
      await db.close();
    }
  });

  it.each(levels)(
    '%s prevents trash/delete and membership from both committing',
    async (isolation) => {
      const { db } = await scratch();
      try {
        for (const permanent of [false, true])
          for (const membershipFirst of [true, false]) {
            const ids = await fixture(db);
            const first = await db.transaction({ isolationLevel: isolation });
            const second = await db.transaction({ isolationLevel: isolation });
            let firstDone = false;
            try {
              // Force the second transaction's snapshot to predate the first commit.
              await db.query('SELECT id FROM patients WHERE id = :patient', {
                replacements: ids,
                transaction: second,
              });
              const remove = (transaction: Transaction) =>
                db.query(
                  permanent
                    ? 'DELETE FROM patients WHERE id = :patient'
                    : 'UPDATE patients SET "deletedAt" = now() WHERE id = :patient',
                  { replacements: ids, transaction }
                );
              await (membershipFirst ? member(db, ids, first) : remove(first));
              const waiter = await pid(db, second);
              const holder = await pid(db, first);
              const pending = (
                membershipFirst ? remove(second) : member(db, ids, second)
              ).then(
                () => null,
                (error: unknown) => error
              );
              await waitBlocked(waiter, holder);
              await first.commit();
              firstDone = true;
              const error = pgError(await pending);
              expect(['23514', '23503', '40001']).toContain(error?.code);
              const [state] = await db.query<{
                patientCount: number;
                deleted: boolean | null;
                memberships: number;
              }>(
                `SELECT (SELECT count(*)::int FROM patients WHERE id = :patient) AS "patientCount",
             (SELECT "deletedAt" IS NOT NULL FROM patients WHERE id = :patient) AS deleted,
             (SELECT count(*)::int FROM project_series WHERE "seriesId" = :series) AS memberships`,
                { replacements: ids, type: QueryTypes.SELECT }
              );
              if (membershipFirst)
                expect(state).toMatchObject({
                  patientCount: 1,
                  deleted: false,
                  memberships: 1,
                });
              else if (permanent)
                expect(state).toMatchObject({
                  patientCount: 0,
                  memberships: 0,
                });
              else
                expect(state).toMatchObject({
                  patientCount: 1,
                  deleted: true,
                  memberships: 0,
                });
            } finally {
              if (!firstDone) await first.rollback();
              await second.rollback();
            }
          }
      } finally {
        await db.close();
      }
    }
  );

  it.each(levels)(
    '%s prevents project hierarchy reassignment in both race orders',
    async (isolation) => {
      const { db } = await scratch();
      try {
        for (const kind of ['study', 'series'] as const)
          for (const membershipFirst of [true, false]) {
            const ids = await fixture(db, true);
            const first = await db.transaction({ isolationLevel: isolation });
            const second = await db.transaction({ isolationLevel: isolation });
            let firstDone = false;
            try {
              await db.query('SELECT id FROM patients WHERE id = :patient', {
                replacements: ids,
                transaction: second,
              });
              const move = (transaction: Transaction) =>
                db.query(
                  kind === 'study'
                    ? 'UPDATE studies SET "patientId" = :alternatePatient WHERE id = :study'
                    : 'UPDATE series SET "studyId" = :alternateStudy WHERE id = :series',
                  { replacements: ids, transaction }
                );
              await (membershipFirst ? member(db, ids, first) : move(first));
              const waiter = await pid(db, second);
              const holder = await pid(db, first);
              const pending = (
                membershipFirst ? move(second) : member(db, ids, second)
              ).then(
                () => null,
                (error: unknown) => error
              );
              await waitBlocked(waiter, holder);
              await first.commit();
              firstDone = true;
              const error = pgError(await pending);
              expect(['23514', '40001']).toContain(error?.code);
              const [state] = await db.query<{
                patientId: string;
                studyId: string;
                memberships: number;
              }>(
                `SELECT st."patientId", s."studyId",
             (SELECT count(*)::int FROM project_series WHERE "seriesId" = :series) AS memberships
             FROM series s JOIN studies st ON st.id = s."studyId" WHERE s.id = :series`,
                { replacements: ids, type: QueryTypes.SELECT }
              );
              if (membershipFirst)
                expect(state).toMatchObject({
                  patientId: ids.patient,
                  studyId: ids.study,
                  memberships: 1,
                });
              else
                expect(state).toMatchObject({
                  patientId: ids.alternatePatient,
                  studyId: kind === 'series' ? ids.alternateStudy : ids.study,
                  memberships: 0,
                });
            } finally {
              if (!firstDone) await first.rollback();
              await second.rollback();
            }
          }
      } finally {
        await db.close();
      }
    }
  );

  it('allows unrelated metadata edits while project hierarchy links stay fixed', async () => {
    const { db } = await scratch();
    try {
      const ids = await fixture(db, true);
      await db.transaction((transaction) => member(db, ids, transaction));
      await db.query(
        `UPDATE patients SET notes = 'synthetic note' WHERE id = :patient`,
        { replacements: ids }
      );
      await db.query(
        `UPDATE studies SET "studyDate" = DATE '2026-01-01' WHERE id = :study`,
        { replacements: ids }
      );
      await db.query(
        `UPDATE series SET "seriesDescription" = 'synthetic' WHERE id = :series`,
        { replacements: ids }
      );
      for (const [sql, constraint] of [
        [
          'UPDATE studies SET "patientId" = :alternatePatient WHERE id = :study',
          'study_project_membership_immutable',
        ],
        [
          'UPDATE series SET "studyId" = :alternateStudy WHERE id = :series',
          'series_project_membership_immutable',
        ],
      ]) {
        let caught: unknown;
        try {
          await db.query(sql, { replacements: ids });
        } catch (error) {
          caught = error;
        }
        expect(pgError(caught)).toMatchObject({ code: '23514', constraint });
      }
    } finally {
      await db.close();
    }
  });

  it('allows legacy hierarchy changes and deletion for patients without membership', async () => {
    const { db } = await scratch();
    try {
      const moved = await fixture(db, true);
      await db.query(
        'UPDATE studies SET "patientId" = :alternatePatient WHERE id = :study',
        { replacements: moved }
      );
      await db.query(
        'UPDATE series SET "studyId" = :alternateStudy WHERE id = :series',
        { replacements: moved }
      );
      const trashed = await fixture(db);
      await db.query(
        'UPDATE patients SET "deletedAt" = now() WHERE id = :patient',
        {
          replacements: trashed,
        }
      );
      const [row] = await db.query<{ deleted: boolean }>(
        'SELECT "deletedAt" IS NOT NULL AS deleted FROM patients WHERE id = :patient',
        { replacements: trashed, type: QueryTypes.SELECT }
      );
      expect(row.deleted).toBe(true);
      const removed = await fixture(db);
      await db.query('DELETE FROM patients WHERE id = :patient', {
        replacements: removed,
      });
      const [count] = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM patients WHERE id = :patient',
        { replacements: removed, type: QueryTypes.SELECT }
      );
      expect(count.count).toBe(0);
    } finally {
      await db.close();
    }
  });
});
