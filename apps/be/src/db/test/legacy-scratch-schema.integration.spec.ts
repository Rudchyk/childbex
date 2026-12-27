/** Real PostgreSQL cleanup proof using one authorized synthetic scratch schema. */
import { randomBytes } from 'node:crypto';
import { QueryTypes, Sequelize } from 'sequelize';
import {
  assertLegacyServerIdentity,
  dropOperationOwnedScratch,
  openLegacyScratch,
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

  it('refuses an external dependent in a second owned scratch schema before CASCADE', async () => {
    const source = await openLegacyScratch(url as string, 'dependency');
    const other = `issue101_e3d_external_${randomBytes(8).toString('hex')}`;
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
      await admin.query(`CREATE SCHEMA "${other}"`);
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
        /escaped owned scratch/
      );
    } finally {
      await worker?.close();
      await secondary?.close();
      await unsafe?.close();
      await scratch.close();
    }
  });
});
