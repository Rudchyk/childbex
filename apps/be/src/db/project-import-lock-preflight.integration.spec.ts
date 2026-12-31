/** E.3A: proposed publication locks against actual migrated scratch tables. */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { QueryTypes, Sequelize, type Transaction } from 'sequelize';
import { migrateUp } from './migrator';
import {
  assertCanonicalSuiteReady,
  createOperationOwnedScratch,
  dropOperationOwnedScratch,
  verifyOperationWorker,
} from './test/legacy-scratch-schema';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const name = () => `childbex_scratch_lock_${randomBytes(8).toString('hex')}`;
const quote = (value: string) => {
  if (!/^childbex_scratch_lock_[0-9a-f]{16}$/.test(value)) throw Error('Unsafe schema');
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
suite('E.3A lock preflight (isolated PostgreSQL)', () => {
  let admin: Sequelize;
  let first: Sequelize;
  let second: Sequelize;
  let schema: string;
  let created = false;
  const projectId = randomUUID();
  const patientId = randomUUID();
  const studyId = randomUUID();
  const seriesId = randomUUID();
  const unlinkedSeriesId = randomUUID();
  const sql = (
    db: Sequelize,
    query: string,
    bind: unknown[] = [],
    transaction?: Transaction
  ) => db.query(query, { bind, transaction });
  const pid = async (db: Sequelize, transaction: Transaction) =>
    (
      await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid', {
        type: QueryTypes.SELECT,
        transaction,
      })
    )[0].pid;
  const blockedBy = async (waiter: number, holder: number) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [row] = await admin.query<{ blockers: number[] }>(
        'SELECT pg_blocking_pids($1::integer) AS blockers',
        { bind: [waiter], type: QueryTypes.SELECT }
      );
      if (row.blockers.includes(holder)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw Error('Expected lock wait was not observed');
  };
  const membership = (db: Sequelize, id: string, transaction: Transaction) =>
    sql(
      db,
      `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
      VALUES ($1,$2,'synthetic','Synthetic',now(),'initial')`,
      [projectId, id],
      transaction
    );

  beforeAll(async () => {
    assertCanonicalSuiteReady();
    assertUrl(url as string);
    schema = name();
    admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    const [identity] = await admin.query<{
      db: string;
      version: string;
      port: number;
    }>(
      `SELECT current_database() AS db, current_setting('server_version') AS version,
       inet_server_port()::int AS port`,
      { type: QueryTypes.SELECT }
    );
    if (
      identity.db !== 'childbex_test' ||
      identity.version !== '17.4' ||
      identity.port !== 5432
    )
      throw Error('Unexpected database identity');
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
    const [path] = await first.query<{ schema: string }>(
      'SELECT current_schema() AS schema',
      { type: QueryTypes.SELECT }
    );
    if (path.schema !== schema) throw Error('Scratch schema not active');
    await sql(
      first,
      'CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)'
    );
    await migrateUp(first);
    await sql(
      first,
      `INSERT INTO research_projects (id, slug, name, "createdAt", "updatedAt")
      VALUES ($1, 'synthetic-lock-preflight', 'Synthetic Lock Preflight', now(), now())`,
      [projectId]
    );
    await sql(
      first,
      `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
      VALUES ($1, 'Synthetic', 'synthetic-lock-patient', 'synthetic', 'Synthetic', now(), now())`,
      [patientId]
    );
    await sql(
      first,
      `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,'2.25.91301',now(),now())`,
      [studyId, patientId]
    );
    await sql(
      first,
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,'2.25.91302',now(),now())`,
      [seriesId, studyId]
    );
    await sql(
      first,
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,'2.25.91310',now(),now())`,
      [unlinkedSeriesId, studyId]
    );
  });
  afterAll(async () => {
    try {
      const closed = await Promise.allSettled([
        second?.close(),
        first?.close(),
      ]);
      const failed = closed.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      if (admin && created) {
        await dropOperationOwnedScratch(admin, schema);
        created = false;
        const [row] = await admin.query<{ present: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname = $1) AS present',
          { bind: [schema], type: QueryTypes.SELECT }
        );
        expect(row.present).toBe(false);
      }
    } finally {
      if (admin) await admin.close();
    }
  });

  it('takes the parent lock before membership trigger bookkeeping', async () => {
    const newSeries = randomUUID();
    await sql(
      first,
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,'2.25.91303',now(),now())`,
      [newSeries, studyId]
    );
    const holder = await first.transaction();
    const waiter = await second.transaction();
    try {
      await sql(
        first,
        'SELECT id FROM patients WHERE id = $1 FOR NO KEY UPDATE',
        [patientId],
        holder
      );
      const holderPid = await pid(first, holder);
      const waiterPid = await pid(second, waiter);
      const pending = membership(second, newSeries, waiter);
      await blockedBy(waiterPid, holderPid);
      await holder.commit();
      await pending;
      await waiter.commit();
    } finally {
      if (!(holder as Transaction & { finished?: string }).finished)
        await holder.rollback();
      if (!(waiter as Transaction & { finished?: string }).finished)
        await waiter.rollback();
    }
  });

  it('waits at Patient before clinical Study and Series locks', async () => {
    const clinical = await first.transaction();
    const publication = await second.transaction();
    try {
      await sql(
        first,
        'SELECT id FROM patients WHERE id = $1 FOR SHARE',
        [patientId],
        clinical
      );
      await sql(
        first,
        'SELECT id FROM studies WHERE id = $1 FOR SHARE',
        [studyId],
        clinical
      );
      await sql(
        first,
        'SELECT id FROM series WHERE id = $1 FOR UPDATE',
        [seriesId],
        clinical
      );
      const clinicalPid = await pid(first, clinical);
      const publicationPid = await pid(second, publication);
      const pending = sql(
        second,
        'SELECT id FROM patients WHERE id = $1 FOR NO KEY UPDATE',
        [patientId],
        publication
      );
      await blockedBy(publicationPid, clinicalPid);
      await clinical.commit();
      await pending;
      await sql(
        second,
        'SELECT id FROM studies WHERE id = $1 FOR NO KEY UPDATE',
        [studyId],
        publication
      );
      await sql(
        second,
        'SELECT id FROM series WHERE id = $1 FOR UPDATE',
        [seriesId],
        publication
      );
      await publication.commit();
    } finally {
      if (!(clinical as Transaction & { finished?: string }).finished)
        await clinical.rollback();
      if (!(publication as Transaction & { finished?: string }).finished)
        await publication.rollback();
    }
  });

  it('serializes legacy persistence and rejects a linked append after membership commits', async () => {
    const publication = await first.transaction();
    const legacy = await second.transaction();
    try {
      await membership(first, seriesId, publication);
      await sql(
        first,
        'SELECT pg_advisory_xact_lock($1::bigint)',
        [4352001],
        publication
      );
      const publicationPid = await pid(first, publication);
      const legacyPid = await pid(second, legacy);
      const pending = sql(
        second,
        'SELECT pg_advisory_xact_lock($1::bigint)',
        [4352001],
        legacy
      );
      await blockedBy(legacyPid, publicationPid);
      await publication.commit();
      await pending;
      await expect(
        sql(
          second,
          `INSERT INTO patients_images (id, source, "seriesId", "sopInstanceUid", "createdAt", "updatedAt")
        VALUES ($1,$2,$3,'2.25.91304',now(),now())`,
          [randomUUID(), '/uploads/synthetic/lock-preflight.dcm', seriesId],
          legacy
        )
      ).rejects.toMatchObject({ parent: { code: '23514' } });
      await legacy.rollback();
      const [count] = await first.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM patients_images WHERE "seriesId" = $1',
        { bind: [seriesId], type: QueryTypes.SELECT }
      );
      expect(count.count).toBe(0);
    } finally {
      if (!(publication as Transaction & { finished?: string }).finished)
        await publication.rollback();
      if (!(legacy as Transaction & { finished?: string }).finished)
        await legacy.rollback();
    }
  });

  it('serializes an absent Study UID through the actual unique index', async () => {
    const one = await first.transaction();
    const two = await second.transaction();
    try {
      await sql(
        first,
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
        VALUES ($1,$2,'2.25.91305',now(),now())`,
        [randomUUID(), patientId],
        one
      );
      const onePid = await pid(first, one);
      const twoPid = await pid(second, two);
      const pending = second.query<{ id: string }>(
        `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
         VALUES ($1,$2,'2.25.91305',now(),now())
         ON CONFLICT ("studyInstanceUid") DO NOTHING RETURNING id`,
        {
          bind: [randomUUID(), patientId],
          type: QueryTypes.SELECT,
          transaction: two,
        }
      );
      await blockedBy(twoPid, onePid);
      await one.commit();
      expect(await pending).toHaveLength(0);
      await two.commit();
    } finally {
      if (!(one as Transaction & { finished?: string }).finished)
        await one.rollback();
      if (!(two as Transaction & { finished?: string }).finished)
        await two.rollback();
    }
  });

  it.each([
    {
      table: 'series',
      column: 'seriesInstanceUid',
      parent: '"studyId"',
      parentId: studyId,
      uid: '2.25.91306',
    },
    {
      table: 'patients_images',
      column: 'sopInstanceUid',
      parent: '"seriesId"',
      parentId: unlinkedSeriesId,
      uid: '2.25.91307',
    },
  ])(
    'serializes an absent $column through the actual unique index',
    async (item) => {
      const one = await first.transaction();
      const two = await second.transaction();
      const extra = item.table === 'patients_images' ? ', source' : '';
      const extraValue =
        item.table === 'patients_images'
          ? ", '/uploads/synthetic/uid-race.dcm'"
          : '';
      const insert = `INSERT INTO ${item.table} (id, ${item.parent}, "${item.column}"${extra}, "createdAt", "updatedAt")
      VALUES ($1,$2,$3${extraValue},now(),now())`;
      try {
        await sql(first, insert, [randomUUID(), item.parentId, item.uid], one);
        const onePid = await pid(first, one);
        const twoPid = await pid(second, two);
        const pending = second.query<{ id: string }>(
          `${insert} ON CONFLICT ("${item.column}") DO NOTHING RETURNING id`,
          {
            bind: [randomUUID(), item.parentId, item.uid],
            type: QueryTypes.SELECT,
            transaction: two,
          }
        );
        if (item.table === 'patients_images') {
          // E.3C's statement guard refuses the concurrent Image writer before
          // the unique index wait. The committed retry still proves the index.
          await expect(pending).rejects.toMatchObject({
            parent: { code: '55P03' },
          });
          await two.rollback();
          await one.commit();
          const duplicate = await second.query<{ id: string }>(
            `${insert} ON CONFLICT ("${item.column}") DO NOTHING RETURNING id`,
            {
              bind: [randomUUID(), item.parentId, item.uid],
              type: QueryTypes.SELECT,
            }
          );
          expect(duplicate).toHaveLength(0);
        } else {
          await blockedBy(twoPid, onePid);
          await one.commit();
          expect(await pending).toHaveLength(0);
          await two.commit();
        }
      } finally {
        if (!(one as Transaction & { finished?: string }).finished)
          await one.rollback();
        if (!(two as Transaction & { finished?: string }).finished)
          await two.rollback();
      }
    }
  );

  it('blocks deletion after a competing membership commits', async () => {
    const target = randomUUID();
    await sql(
      first,
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,$2,'2.25.91308',now(),now())`,
      [target, studyId]
    );
    const publication = await first.transaction();
    const deletion = await second.transaction();
    try {
      await membership(first, target, publication);
      const publicationPid = await pid(first, publication);
      const deletionPid = await pid(second, deletion);
      const pending = sql(
        second,
        'DELETE FROM series WHERE id = $1',
        [target],
        deletion
      ).then(
        () => 'deleted',
        (error: { parent?: { code?: string } }) => error.parent?.code
      );
      await blockedBy(deletionPid, publicationPid);
      await publication.commit();
      expect(await pending).toBe('23503');
      await deletion.rollback();
    } finally {
      if (!(publication as Transaction & { finished?: string }).finished)
        await publication.rollback();
      if (!(deletion as Transaction & { finished?: string }).finished)
        await deletion.rollback();
    }
  });

  it('serializes existing Image locks used by clinical review', async () => {
    const imageId = randomUUID();
    await sql(
      first,
      `INSERT INTO patients_images (id, source, "seriesId", "sopInstanceUid", "createdAt", "updatedAt")
      VALUES ($1,'/uploads/synthetic/image-lock.dcm',$2,'2.25.91309',now(),now())`,
      [imageId, unlinkedSeriesId]
    );
    const clinical = await first.transaction();
    const publication = await second.transaction();
    try {
      await sql(
        first,
        'SELECT id FROM patients_images WHERE id = $1 FOR NO KEY UPDATE',
        [imageId],
        clinical
      );
      const clinicalPid = await pid(first, clinical);
      const publicationPid = await pid(second, publication);
      const pending = sql(
        second,
        'SELECT id FROM patients_images WHERE id = $1 FOR NO KEY UPDATE',
        [imageId],
        publication
      );
      await blockedBy(publicationPid, clinicalPid);
      await clinical.commit();
      await pending;
      await publication.commit();
    } finally {
      if (!(clinical as Transaction & { finished?: string }).finished)
        await clinical.rollback();
      if (!(publication as Transaction & { finished?: string }).finished)
        await publication.rollback();
    }
  });

  it('uses clock_timestamp after the intent lock, and observes a competing close', async () => {
    const uploadId = randomUUID();
    await sql(
      first,
      `INSERT INTO project_imports
      ("uploadId", "storageId", "projectId", "actorId", "actorName", "targetKind",
       "patientId", "newPatientName", "declaredSize", "archiveExtension", state, "expiresAt")
      VALUES ($1,$2,$3,'synthetic','Synthetic','NEW',$4,'Synthetic',17,'.zip','PENDING',
              clock_timestamp() + interval '150 milliseconds')`,
      [uploadId, randomUUID(), projectId, randomUUID()]
    );
    const holder = await first.transaction();
    const waiter = await second.transaction();
    try {
      await sql(
        first,
        'SELECT state FROM project_imports WHERE "uploadId" = $1 FOR UPDATE',
        [uploadId],
        holder
      );
      const holderPid = await pid(first, holder);
      const waiterPid = await pid(second, waiter);
      const pending = second.query<{
        state: string;
        due: boolean;
        transactionDue: boolean;
      }>(
        `SELECT state, "expiresAt" <= clock_timestamp() AS due,
           "expiresAt" <= now() AS "transactionDue"
         FROM project_imports WHERE "uploadId" = $1 FOR UPDATE`,
        { bind: [uploadId], type: QueryTypes.SELECT, transaction: waiter }
      );
      await blockedBy(waiterPid, holderPid);
      for (;;) {
        const [clock] = await admin.query<{ due: boolean }>(
          `SELECT "expiresAt" <= clock_timestamp() AS due
           FROM ${quote(schema)}.project_imports WHERE "uploadId" = $1`,
          { bind: [uploadId], type: QueryTypes.SELECT }
        );
        if (clock.due) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await sql(
        first,
        `UPDATE project_imports SET state = 'CANCELLED' WHERE "uploadId" = $1`,
        [uploadId],
        holder
      );
      await holder.commit();
      const [observed] = await pending;
      expect(observed.state).toBe('CANCELLED');
      expect(observed.due).toBe(true);
      expect(observed.transactionDue).toBe(false);
      await waiter.commit();
    } finally {
      if (!(holder as Transaction & { finished?: string }).finished)
        await holder.rollback();
      if (!(waiter as Transaction & { finished?: string }).finished)
        await waiter.rollback();
    }
  });

  it('orders project archival and the freeze advisory guard', async () => {
    const publication = await first.transaction();
    const archive = await second.transaction();
    try {
      await sql(
        first,
        'SELECT pg_try_advisory_xact_lock_shared($1::bigint)',
        [4352002],
        publication
      );
      await sql(
        first,
        'SELECT id FROM research_projects WHERE id = $1 FOR SHARE',
        [projectId],
        publication
      );
      const publicationPid = await pid(first, publication);
      const archivePid = await pid(second, archive);
      const pending = sql(
        second,
        `UPDATE research_projects SET status = 'ARCHIVED' WHERE id = $1`,
        [projectId],
        archive
      );
      await blockedBy(archivePid, publicationPid);
      await publication.commit();
      await pending;
      await archive.rollback();
    } finally {
      if (!(publication as Transaction & { finished?: string }).finished)
        await publication.rollback();
      if (!(archive as Transaction & { finished?: string }).finished)
        await archive.rollback();
    }
    const freezer = await first.transaction();
    const contender = await second.transaction();
    try {
      await sql(
        first,
        'SELECT pg_advisory_xact_lock($1::bigint)',
        [4352002],
        freezer
      );
      const [result] = await second.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_xact_lock_shared($1::bigint) AS locked',
        { bind: [4352002], type: QueryTypes.SELECT, transaction: contender }
      );
      expect(result.locked).toBe(false);
    } finally {
      await freezer.rollback();
      await contender.rollback();
    }
  });
});
