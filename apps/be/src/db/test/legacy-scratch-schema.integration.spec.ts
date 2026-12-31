/** Real PostgreSQL cleanup proof using one authorized synthetic scratch schema. */
import { randomBytes } from 'node:crypto';
import { QueryTypes, Sequelize } from 'sequelize';
import {
  assertLegacyServerIdentity,
  createOperationOwnedScratch,
  dropOperationOwnedScratch,
  openLegacyScratch,
  verifyOperationWorker,
  type LegacyScratch,
} from './legacy-scratch-schema';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('legacy scratch runner cleanup (PostgreSQL)', () => {
  it('removes only its owned schema after a failed test operation', async () => {
    let scratch: LegacyScratch | undefined;
    let worker: Sequelize | undefined;
    let schema: string | undefined;
    try {
      scratch = await openLegacyScratch(url as string, 'failure_cleanup');
      schema = scratch.schema;
      worker = new Sequelize(url as string, {
        logging: false,
        pool: { max: 1, min: 0 },
      });
      await scratch.verifyWorker(worker);
      const assignedWorker = worker;
      await expect(
        (async () => {
          await assignedWorker.query(
            'CREATE TABLE synthetic_failure_probe (id integer PRIMARY KEY)'
          );
          throw Error('synthetic test failure');
        })()
      ).rejects.toThrow('synthetic test failure');
    } finally {
      await worker?.close();
      await scratch?.close();
    }
    const admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    try {
      const [row] = await admin.query<{ present: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS present',
        { bind: [schema], type: QueryTypes.SELECT }
      );
      expect(row.present).toBe(false);
    } finally {
      await admin.close();
    }
  });

  it('refuses an existing external dependent in a second owned scratch schema', async () => {
    const source = await openLegacyScratch(url as string, 'dependency');
    const other = `childbex_scratch_external_${randomBytes(8).toString('hex')}`;
    const admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    let externalCreated = false;
    let rejected = false;
    try {
      const [identity] = await admin.query<{
        db: string;
        version: string;
        port: number;
        host: string;
      }>(
        `SELECT current_database() AS db, current_setting('server_version') AS version,
          inet_server_port()::int AS port, host(inet_server_addr()) AS host`,
        { type: QueryTypes.SELECT }
      );
      assertLegacyServerIdentity(identity, new URL(url as string).hostname);
      await admin.query(
        `CREATE TABLE "${source.schema}".source (id integer PRIMARY KEY)`
      );
      await createOperationOwnedScratch(admin, other);
      externalCreated = true;
      await admin.query(
        `CREATE VIEW "${other}".dependent AS SELECT id FROM "${source.schema}".source`
      );
      await expect(source.close()).rejects.toThrow(/external or unknown/);
      rejected = true;
      const [stillPresent] = await admin.query<{ present: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS present',
        { bind: [source.schema], type: QueryTypes.SELECT }
      );
      expect(stillPresent.present).toBe(true);
    } finally {
      try {
        if (externalCreated) await dropOperationOwnedScratch(admin, other);
        if (rejected) await dropOperationOwnedScratch(admin, source.schema);
        else await source.close();
      } finally {
        await admin.close();
      }
    }
  });

  it('keeps a dependent created after inspection intact when RESTRICT refuses cleanup', async () => {
    const source = await openLegacyScratch(url as string, 'race');
    const other = `childbex_scratch_external_${randomBytes(8).toString('hex')}`;
    const admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    const second = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    let otherCreated = false;
    let injected = false;
    const original = admin.query.bind(admin);
    try {
      await createOperationOwnedScratch(second, other);
      otherCreated = true;
      await admin.query(
        `CREATE TABLE "${source.schema}".source (id integer PRIMARY KEY)`
      );
      admin.query = (async (...args: Parameters<typeof admin.query>) => {
        const result = await original(...args);
        if (
          !injected &&
          typeof args[0] === 'string' &&
          args[0].includes('WITH RECURSIVE objects')
        ) {
          injected = true;
          await second.query(
            `CREATE VIEW "${other}".dependent AS SELECT id FROM "${source.schema}".source`
          );
        }
        return result;
      }) as typeof admin.query;
      await expect(
        dropOperationOwnedScratch(admin, source.schema)
      ).rejects.toMatchObject({ parent: { code: '2BP01' } });
      admin.query = original as typeof admin.query;
      expect(injected).toBe(true);
      const [view] = await second.query<{ present: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS present',
        { bind: [`${other}.dependent`], type: QueryTypes.SELECT }
      );
      expect(view.present).toBe(true);
      const [table] = await second.query<{ present: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS present',
        { bind: [`${source.schema}.source`], type: QueryTypes.SELECT }
      );
      expect(table.present).toBe(true);
    } finally {
      admin.query = original as typeof admin.query;
      try {
        if (otherCreated) await dropOperationOwnedScratch(second, other);
        await source.close();
      } finally {
        await Promise.all([admin.close(), second.close()]);
      }
    }
  });

  it('refuses unknown ownership and an operation with a live worker session', async () => {
    const scratch = await openLegacyScratch(url as string, 'sessions');
    const admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    const worker = new Sequelize(url as string, {
      logging: false,
      dialectOptions: {
        options: `-c search_path=${scratch.schema} -c application_name=${scratch.schema}`,
      },
      pool: { max: 1, min: 0 },
    });
    try {
      await expect(
        dropOperationOwnedScratch(
          admin,
          `childbex_scratch_unknown_${randomBytes(8).toString('hex')}`
        )
      ).rejects.toThrow(/not created by this operation/);
      await verifyOperationWorker(worker, scratch.schema);
      await expect(
        dropOperationOwnedScratch(admin, scratch.schema)
      ).rejects.toThrow(/active connections/);
    } finally {
      await worker.close();
      await scratch.close();
      await admin.close();
    }
  });

  it('verifies every pooled connection and a new secondary connection before use', async () => {
    const scratch = await openLegacyScratch(url as string, 'connections');
    let worker: Sequelize | undefined;
    let secondary: Sequelize | undefined;
    let unsafe: Sequelize | undefined;
    try {
      worker = new Sequelize(url as string, {
        logging: false,
        pool: { max: 2, min: 0 },
      });
      await scratch.verifyWorker(worker);
      const manager = worker.connectionManager;
      const first = await manager.getConnection({ type: 'write' });
      const second = await manager.getConnection({ type: 'write' });
      try {
        const [a, b] = await Promise.all(
          [first, second].map((connection) =>
            (
              connection as {
                query: (
                  sql: string
                ) => Promise<{ rows: { pid: number; schema: string }[] }>;
              }
            ).query(
              'SELECT pg_backend_pid() AS pid, current_schema() AS schema'
            )
          )
        );
        expect(a.rows[0].pid).not.toBe(b.rows[0].pid);
        expect([a.rows[0].schema, b.rows[0].schema]).toEqual([
          scratch.schema,
          scratch.schema,
        ]);
      } finally {
        await Promise.all(
          [first, second].map((connection) =>
            manager.releaseConnection(connection)
          )
        );
      }
      await worker.close();
      worker = undefined;
      secondary = new Sequelize(url as string, {
        logging: false,
        pool: { max: 2, min: 0 },
      });
      await scratch.verifyWorker(secondary);
      const [binding] = await secondary.query<{ schema: string }>(
        'SELECT current_schema() AS schema',
        { type: QueryTypes.SELECT }
      );
      expect(binding.schema).toBe(scratch.schema);
      unsafe = new Sequelize(url as string, {
        logging: false,
        dialectOptions: { options: '-c search_path=public' },
        pool: { max: 1, min: 0 },
      });
      await expect(scratch.verifyWorker(unsafe)).rejects.toThrow(
        /escaped owned scratch|guard refused|not bound/
      );
    } finally {
      await worker?.close();
      await secondary?.close();
      await unsafe?.close();
      await scratch.close();
    }
  });
});
