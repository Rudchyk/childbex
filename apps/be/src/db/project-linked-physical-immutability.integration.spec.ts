/** #101.3E.3C direct-writer and lock tests, synthetic scratch schema only. */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { QueryTypes, Sequelize, Transaction } from 'sequelize';
import { migrateUp } from './migrator';
import {
  assertCanonicalSuiteReady,
  createOperationOwnedScratch,
  dropOperationOwnedScratch,
  verifyOperationWorker,
} from './test/legacy-scratch-schema';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const name = () => `childbex_scratch_physical_${randomBytes(8).toString('hex')}`;
const quote = (value: string) => {
  if (!/^childbex_scratch_physical_[0-9a-f]{16}$/.test(value))
    throw Error('Unsafe schema');
  return `"${value}"`;
};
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
  const hosts = ['localhost', '127.0.0.1', '[::1]'];
  const host = gateway();
  if (host && process.env.CHILDBEX_TEST_WSL_HOST === host) hosts.push(host);
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    parsed.pathname !== '/childbex_test' ||
    !hosts.includes(parsed.hostname) ||
    (parsed.port && parsed.port !== '5432') ||
    parsed.search ||
    parsed.hash
  )
    throw Error('Unsafe test database');
};

jest.setTimeout(120_000);
suite('linked physical DICOM immutability (isolated PostgreSQL)', () => {
  let admin: Sequelize, first: Sequelize, second: Sequelize, schema: string;
  let created = false;
  const run = (
    db: Sequelize,
    statement: string,
    bind: unknown[] = [],
    transaction?: Transaction
  ) => db.query(statement, { bind, transaction });
  const rows = <T extends object>(
    db: Sequelize,
    statement: string,
    bind: unknown[] = [],
    transaction?: Transaction
  ) => db.query<T>(statement, { bind, transaction, type: QueryTypes.SELECT });
  const errorCode = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'NO_ERROR';
    } catch (error) {
      return (
        (error as { parent?: { code?: string } }).parent?.code ?? 'UNKNOWN'
      );
    }
  };
  const pid = async (db: Sequelize, transaction: Transaction) =>
    (
      await rows<{ pid: number }>(
        db,
        'SELECT pg_backend_pid() AS pid',
        [],
        transaction
      )
    )[0].pid;
  const blockedBy = async (waiter: number, holder: number) => {
    for (let i = 0; i < 100; i++) {
      const [row] = await rows<{ blockers: number[] }>(
        admin,
        'SELECT pg_blocking_pids($1::integer) AS blockers',
        [waiter]
      );
      if (row.blockers.includes(holder)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw Error('Expected PostgreSQL blocking was not observed');
  };
  const seed = async (linked = true) => {
    const projectId = randomUUID(),
      otherProjectId = randomUUID(),
      patientId = randomUUID();
    const studyId = randomUUID(),
      linkedSeriesId = randomUUID(),
      siblingId = randomUUID();
    const imageId = randomUUID(),
      siblingImageId = randomUUID();
    await run(
      first,
      `INSERT INTO research_projects (id,slug,name,"createdAt","updatedAt")
      VALUES ($1,'physical-project','Physical Project',now(),now()),
             ($2,'physical-other','Physical Other',now(),now())`,
      [projectId, otherProjectId]
    );
    await run(
      first,
      `INSERT INTO patients (id,name,slug,"creatorId","creatorName","createdAt","updatedAt")
      VALUES ($1,'Synthetic','physical-patient','tester','Tester',now(),now())`,
      [patientId]
    );
    await run(
      first,
      `INSERT INTO studies (id,"patientId","studyInstanceUid","createdAt","updatedAt")
      VALUES ($1,$2,'2.25.913201',now(),now())`,
      [studyId, patientId]
    );
    await run(
      first,
      `INSERT INTO series (id,"studyId","seriesInstanceUid","createdAt","updatedAt")
      VALUES ($1,$3,'2.25.913202',now(),now()),($2,$3,'2.25.913203',now(),now())`,
      [linkedSeriesId, siblingId, studyId]
    );
    await run(
      first,
      `INSERT INTO patients_images (id,source,"seriesId","sopInstanceUid","fileSha256","fileSize","createdAt","updatedAt")
      VALUES ($1,'/uploads/synthetic/linked.dcm',$3,'2.25.913204',$5,32,now(),now()),
             ($2,'/uploads/synthetic/sibling.dcm',$4,'2.25.913205',$5,32,now(),now())`,
      [imageId, siblingImageId, linkedSeriesId, siblingId, 'a'.repeat(64)]
    );
    if (linked)
      await run(
        first,
        `INSERT INTO project_series
      ("projectId","seriesId","addedById","addedByName","addedAt",provenance)
      VALUES ($1,$2,'tester','Tester',now(),'initial')`,
        [projectId, linkedSeriesId]
      );
    return {
      projectId,
      otherProjectId,
      patientId,
      studyId,
      linkedSeriesId,
      siblingId,
      imageId,
      siblingImageId,
    };
  };

  beforeAll(async () => {
    assertCanonicalSuiteReady();
    assertUrl(url as string);
    admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    const [identity] = await rows<{
      db: string;
      version: string;
      port: number;
    }>(
      admin,
      `SELECT current_database() AS db,current_setting('server_version') AS version,
       inet_server_port()::int AS port`
    );
    if (
      identity.db !== 'childbex_test' ||
      identity.version !== '17.4' ||
      identity.port !== 5432
    )
      throw Error('Unexpected PostgreSQL target');
  });
  beforeEach(async () => {
    schema = name();
    await createOperationOwnedScratch(admin, schema);
    created = true;
    const options = {
      logging: false as const,
      dialectOptions: {
        options: `-c search_path=${schema} -c application_name=${schema}`,
      },
      pool: { max: 1, min: 0 },
    };
    first = new Sequelize(url as string, options);
    second = new Sequelize(url as string, options);
    await verifyOperationWorker(first, schema);
    await verifyOperationWorker(second, schema);
    const [active] = await rows<{ name: string }>(
      first,
      'SELECT current_schema() AS name'
    );
    if (active.name !== schema) throw Error('Scratch schema not active');
    await run(
      first,
      'CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)'
    );
    await migrateUp(first);
  });
  afterEach(async () => {
    const closed = await Promise.allSettled([second?.close(), first?.close()]);
    const failed = closed.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
    if (created) {
      await dropOperationOwnedScratch(admin, schema);
      created = false;
      const [row] = await rows<{ present: boolean }>(
        admin,
        'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS present',
        [schema]
      );
      expect(row.present).toBe(false);
    }
  });
  afterAll(async () => {
    if (admin) await admin.close();
  });

  it('rejects direct linked Image append and preserves unlinked sibling insertion', async () => {
    const f = await seed();
    expect(
      await errorCode(
        run(
          second,
          `INSERT INTO patients_images
      (id,source,"seriesId","sopInstanceUid","createdAt","updatedAt")
      VALUES ($1,'/uploads/synthetic/new-linked.dcm',$2,'2.25.913206',now(),now())`,
          [randomUUID(), f.linkedSeriesId]
        )
      )
    ).toBe('23514');
    await run(
      second,
      `INSERT INTO patients_images
      (id,source,"seriesId","sopInstanceUid","createdAt","updatedAt")
      VALUES ($1,'/uploads/synthetic/new-unlinked.dcm',$2,'2.25.913207',now(),now())`,
      [randomUUID(), f.siblingId]
    );
    expect(
      (
        await rows<{ n: number }>(
          first,
          'SELECT count(*)::int AS n FROM patients_images WHERE "seriesId"=$1',
          [f.linkedSeriesId]
        )
      )[0].n
    ).toBe(1);
  });

  it('rejects linked Image deletion, protected updates and reparenting both directions', async () => {
    const f = await seed();
    expect(
      await errorCode(
        run(second, 'DELETE FROM patients_images WHERE id=$1', [f.imageId])
      )
    ).toBe('23514');
    for (const statement of [
      'UPDATE patients_images SET source=$2 WHERE id=$1',
      'UPDATE patients_images SET "fileSha256"=$2 WHERE id=$1',
      'UPDATE patients_images SET "fileSize"=$2 WHERE id=$1',
      'UPDATE patients_images SET "sopInstanceUid"=$2 WHERE id=$1',
    ])
      expect(
        await errorCode(
          run(second, statement, [
            f.imageId,
            statement.includes('fileSize') ? 64 : 'changed',
          ])
        )
      ).toBe('23514');
    expect(
      await errorCode(
        run(second, 'UPDATE patients_images SET "seriesId"=$2 WHERE id=$1', [
          f.imageId,
          f.siblingId,
        ])
      )
    ).toBe('23514');
    expect(
      await errorCode(
        run(second, 'UPDATE patients_images SET "seriesId"=$2 WHERE id=$1', [
          f.siblingImageId,
          f.linkedSeriesId,
        ])
      )
    ).toBe('23514');
    const [row] = await rows<{ source: string; seriesId: string }>(
      first,
      'SELECT source,"seriesId" FROM patients_images WHERE id=$1',
      [f.imageId]
    );
    expect(row).toEqual({
      source: '/uploads/synthetic/linked.dcm',
      seriesId: f.linkedSeriesId,
    });
  });

  it('rolls back a bulk protected update but allows cache, notes and no-op bookkeeping', async () => {
    const f = await seed();
    expect(
      await errorCode(
        run(
          second,
          `UPDATE patients_images SET source=source || '.changed' WHERE id IN ($1,$2)`,
          [f.imageId, f.siblingImageId]
        )
      )
    ).toBe('23514');
    await run(
      second,
      `UPDATE patients_images SET "votesCount"=2, notes='synthetic',
      "updatedAt"=clock_timestamp() WHERE id=$1`,
      [f.imageId]
    );
    await run(second, 'UPDATE patients_images SET source=source WHERE id=$1', [
      f.imageId,
    ]);
    const [row] = await rows<{
      source: string;
      votesCount: number;
      notes: string;
    }>(
      first,
      'SELECT source,"votesCount",notes FROM patients_images WHERE id=$1',
      [f.imageId]
    );
    expect(row).toEqual({
      source: '/uploads/synthetic/linked.dcm',
      votesCount: 2,
      notes: 'synthetic',
    });
    const [sibling] = await rows<{ source: string }>(
      first,
      'SELECT source FROM patients_images WHERE id=$1',
      [f.siblingImageId]
    );
    expect(sibling.source).toBe('/uploads/synthetic/sibling.dcm');
  });

  it('protects Series and shared Study physical metadata but permits an unlinked sibling edit', async () => {
    const f = await seed();
    const otherStudyId = randomUUID();
    await run(
      first,
      `INSERT INTO studies (id,"patientId","studyInstanceUid","createdAt","updatedAt")
      VALUES ($1,$2,'2.25.913209',now(),now())`,
      [otherStudyId, f.patientId]
    );
    for (const statement of [
      'UPDATE series SET "seriesInstanceUid"=\'2.25.913299\' WHERE id=$1',
      'UPDATE series SET "studyId"=$2 WHERE id=$1',
      'UPDATE series SET "seriesDescription"=\'changed\' WHERE id=$1',
    ]) {
      const bind = statement.includes('$2')
        ? [f.linkedSeriesId, otherStudyId]
        : [f.linkedSeriesId];
      expect(await errorCode(run(second, statement, bind))).toBe('23514');
    }
    expect(
      await errorCode(
        run(
          second,
          `UPDATE studies SET "studyInstanceUid"='2.25.913298' WHERE id=$1`,
          [f.studyId]
        )
      )
    ).toBe('23514');
    expect(
      await errorCode(
        run(second, `UPDATE studies SET "studyDate"='2020-01-01' WHERE id=$1`, [
          f.studyId,
        ])
      )
    ).toBe('23514');
    await run(
      second,
      `UPDATE series SET "seriesDescription"='unlinked' WHERE id=$1`,
      [f.siblingId]
    );
    await run(second, 'UPDATE series SET "updatedAt"="updatedAt" WHERE id=$1', [
      f.linkedSeriesId,
    ]);
  });

  it('preserves patient ownership while allowing demographic edits', async () => {
    const f = await seed();
    expect(
      await errorCode(
        run(second, 'UPDATE patients SET id=$2 WHERE id=$1', [
          f.patientId,
          randomUUID(),
        ])
      )
    ).toBe('23514');
    await run(
      second,
      `UPDATE patients SET name='Synthetic Changed' WHERE id=$1`,
      [f.patientId]
    );
    expect(
      (
        await rows<{ name: string }>(
          first,
          'SELECT name FROM patients WHERE id=$1',
          [f.patientId]
        )
      )[0].name
    ).toBe('Synthetic Changed');
  });

  it('keeps archived and multi-Project membership immutable', async () => {
    const f = await seed();
    await run(
      first,
      `INSERT INTO project_series ("projectId","seriesId","addedById","addedByName","addedAt",provenance)
      VALUES ($1,$2,'tester','Tester',now(),'archive_add')`,
      [f.otherProjectId, f.linkedSeriesId]
    );
    await run(
      first,
      `UPDATE research_projects SET status='ARCHIVED' WHERE id IN ($1,$2)`,
      [f.projectId, f.otherProjectId]
    );
    expect(
      await errorCode(
        run(second, `UPDATE patients_images SET source='changed' WHERE id=$1`, [
          f.imageId,
        ])
      )
    ).toBe('23514');
    expect(
      await errorCode(
        run(second, `DELETE FROM series WHERE id=$1`, [f.linkedSeriesId])
      )
    ).toBe('23514');
  });

  it('rejects linked individual and cascade deletion, retains unlinked deletion', async () => {
    const f = await seed();
    expect(
      await errorCode(
        run(second, 'DELETE FROM patients_images WHERE id=$1', [f.imageId])
      )
    ).toBe('23514');
    expect(
      await errorCode(
        run(second, 'DELETE FROM studies WHERE id=$1', [f.studyId])
      )
    ).toBe('23514');
    expect(
      await errorCode(
        run(second, 'DELETE FROM patients WHERE id=$1', [f.patientId])
      )
    ).toBe('23514');
    await run(second, 'DELETE FROM patients_images WHERE id=$1', [
      f.siblingImageId,
    ]);
    await run(second, 'DELETE FROM series WHERE id=$1', [f.siblingId]);
  });

  it('guards runtime-role TRUNCATE when physical membership exists', async () => {
    const f = await seed();
    const [priv] = await rows<{ allowed: boolean }>(
      first,
      `SELECT has_table_privilege(current_user, 'patients_images', 'TRUNCATE') AS allowed`
    );
    expect(priv.allowed).toBe(true);
    expect(
      await errorCode(second.query('TRUNCATE patients_images CASCADE'))
    ).toBe('23514');
    expect(
      await errorCode(second.query('TRUNCATE project_series CASCADE'))
    ).toBe('P0001');
    for (const table of ['series', 'studies', 'patients']) {
      expect(['23514', 'P0001']).toContain(
        await errorCode(second.query(`TRUNCATE ${table} CASCADE`))
      );
    }
    expect(
      (
        await rows<{ n: number }>(
          first,
          'SELECT count(*)::int AS n FROM patients_images WHERE id=$1',
          [f.imageId]
        )
      )[0].n
    ).toBe(1);
  });

  it('preserves the existing append-only review-history TRUNCATE barrier without membership', async () => {
    await seed(false);
    expect(
      await errorCode(second.query('TRUNCATE patients_images CASCADE'))
    ).toBe('P0001');
    expect(
      (
        await rows<{ n: number }>(
          first,
          'SELECT count(*)::int AS n FROM patients_images'
        )
      )[0].n
    ).toBe(2);
  });

  it('does not resolve guard tables through a temporary-table shadow', async () => {
    const f = await seed();
    await second.query('CREATE TEMP TABLE project_series ("seriesId" uuid)');
    expect(
      await errorCode(
        run(
          second,
          `INSERT INTO patients_images
      (id,source,"seriesId","createdAt","updatedAt")
      VALUES ($1,'/uploads/synthetic/shadow.dcm',$2,now(),now())`,
          [randomUUID(), f.linkedSeriesId]
        )
      )
    ).toBe('23514');
  });

  it('serializes membership-first against a direct append without waiting after an Image lock', async () => {
    const f = await seed(false);
    const member = await first.transaction();
    try {
      await run(
        first,
        `INSERT INTO project_series ("projectId","seriesId","addedById","addedByName","addedAt",provenance)
        VALUES ($1,$2,'tester','Tester',now(),'initial')`,
        [f.projectId, f.linkedSeriesId],
        member
      );
      const memberPid = await pid(first, member);
      const observer = await second.transaction();
      try {
        const observerPid = await pid(second, observer);
        const pending = run(
          second,
          'SELECT id FROM series WHERE id=$1 FOR SHARE',
          [f.linkedSeriesId],
          observer
        );
        await blockedBy(observerPid, memberPid);
        // A direct append uses a statement-level try-lock and fails promptly.
        expect(
          await errorCode(
            run(
              admin,
              `INSERT INTO ${quote(schema)}.patients_images
          (id,source,"seriesId","createdAt","updatedAt")
          VALUES ($1,'/uploads/synthetic/race.dcm',$2,now(),now())`,
              [randomUUID(), f.linkedSeriesId]
            )
          )
        ).toBe('55P03');
        expect(
          await errorCode(
            run(
              admin,
              `UPDATE ${quote(
                schema
              )}.patients_images SET source='changed' WHERE id=$1`,
              [f.imageId]
            )
          )
        ).toBe('55P03');
        expect(
          await errorCode(
            run(
              admin,
              `DELETE FROM ${quote(schema)}.patients_images WHERE id=$1`,
              [f.imageId]
            )
          )
        ).toBe('55P03');
        expect(
          await errorCode(
            run(
              admin,
              `UPDATE ${quote(
                schema
              )}.studies SET "studyInstanceUid"='2.25.913299' WHERE id=$1`,
              [f.studyId]
            )
          )
        ).toBe('55P03');
        await member.commit();
        await pending;
        await observer.commit();
      } finally {
        if (!(observer as Transaction & { finished?: string }).finished)
          await observer.rollback();
      }
      expect(
        await errorCode(
          run(
            second,
            `INSERT INTO patients_images
        (id,source,"seriesId","createdAt","updatedAt")
        VALUES ($1,'/uploads/synthetic/late.dcm',$2,now(),now())`,
            [randomUUID(), f.linkedSeriesId]
          )
        )
      ).toBe('23514');
      expect(
        await errorCode(
          run(second, 'UPDATE patients_images SET source=$2 WHERE id=$1', [
            f.imageId,
            'changed',
          ])
        )
      ).toBe('23514');
      expect(
        await errorCode(
          run(second, 'DELETE FROM patients_images WHERE id=$1', [f.imageId])
        )
      ).toBe('23514');
      expect(
        await errorCode(
          run(second, 'UPDATE studies SET "studyInstanceUid"=$2 WHERE id=$1', [
            f.studyId,
            '2.25.913299',
          ])
        )
      ).toBe('23514');
    } finally {
      if (!(member as Transaction & { finished?: string }).finished)
        await member.rollback();
    }
  });

  it('serializes physical-first through the import key before membership planning', async () => {
    const f = await seed(false);
    const physical = await first.transaction();
    const member = await second.transaction();
    try {
      await run(
        first,
        `INSERT INTO patients_images
        (id,source,"seriesId","sopInstanceUid","createdAt","updatedAt")
        VALUES ($1,'/uploads/synthetic/first.dcm',$2,'2.25.913208',now(),now())`,
        [randomUUID(), f.linkedSeriesId],
        physical
      );
      const physicalPid = await pid(first, physical);
      const memberPid = await pid(second, member);
      const [tryLock] = await rows<{ locked: boolean }>(
        second,
        'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked',
        [4352001],
        member
      );
      expect(tryLock.locked).toBe(false);
      // The physical writer commits first. Publication revalidation is tested
      // through the E.3B service in its own integration suite.
      await physical.commit();
      await member.rollback();
      expect(physicalPid).not.toBe(memberPid);
      expect(
        (
          await rows<{ n: number }>(
            first,
            'SELECT count(*)::int AS n FROM patients_images WHERE "seriesId"=$1',
            [f.linkedSeriesId]
          )
        )[0].n
      ).toBe(2);
      expect(
        (
          await rows<{ n: number }>(
            first,
            'SELECT count(*)::int AS n FROM project_series WHERE "seriesId"=$1',
            [f.linkedSeriesId]
          )
        )[0].n
      ).toBe(0);
    } finally {
      if (!(physical as Transaction & { finished?: string }).finished)
        await physical.rollback();
      if (!(member as Transaction & { finished?: string }).finished)
        await member.rollback();
    }
  });

  it('rejects a stale REPEATABLE READ Image append after membership commits', async () => {
    const f = await seed(false);
    const oldSnapshot = await first.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
    });
    try {
      await rows(
        first,
        'SELECT id FROM series WHERE id=$1',
        [f.linkedSeriesId],
        oldSnapshot
      );
      await run(
        second,
        `INSERT INTO project_series
        ("projectId","seriesId","addedById","addedByName","addedAt",provenance)
        VALUES ($1,$2,'tester','Tester',now(),'initial')`,
        [f.projectId, f.linkedSeriesId]
      );
      expect(
        await errorCode(
          run(
            first,
            `INSERT INTO patients_images
        (id,source,"seriesId","createdAt","updatedAt")
        VALUES ($1,'/uploads/synthetic/stale.dcm',$2,now(),now())`,
            [randomUUID(), f.linkedSeriesId],
            oldSnapshot
          )
        )
      ).toBe('40001');
    } finally {
      if (!(oldSnapshot as Transaction & { finished?: string }).finished)
        await oldSnapshot.rollback();
    }
    expect(
      (
        await rows<{ n: number }>(
          second,
          'SELECT count(*)::int AS n FROM patients_images WHERE "seriesId"=$1',
          [f.linkedSeriesId]
        )
      )[0].n
    ).toBe(1);
  });
});
