/** Isolated PostgreSQL harness for legacy integration suites. Test code only. */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { QueryTypes, Sequelize } from 'sequelize';

const database = 'childbex_test';
const scratchPattern = /^issue101_e3d_[a-z0-9_]+_[0-9a-f]{16}$/;
export const assertLegacyCleanupTarget = (name: string, owned: boolean) => {
  if (!scratchPattern.test(name) || name.length > 63 || !owned)
    throw Error('Invalid owned scratch schema');
};
const quoteScratch = (name: string) => {
  assertLegacyCleanupTarget(name, true);
  return `"${name}"`;
};

const wslGateway = () => {
  if (!/microsoft/i.test(os.release())) return undefined;
  const fields = readFileSync('/proc/net/route', 'utf8')
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .find((row) => row[1] === '00000000');
  return fields?.[2]
    ?.match(/../g)
    ?.reverse()
    .map((byte) => parseInt(byte, 16))
    .join('.');
};

export const assertLegacyScratchTarget = (
  value: string | undefined,
  authorized: string | undefined,
  approvedHost: string | undefined,
  gateway = wslGateway()
) => {
  if (authorized !== '1') throw Error('Scratch test authorization is missing');
  if (!value) throw Error('TEST_DATABASE_URL is missing');
  const url = new URL(value);
  const host = gateway ?? '127.0.0.1';
  if (gateway && approvedHost !== gateway)
    throw Error(
      'Windows gateway authorization does not match this WSL instance'
    );
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.pathname !== `/${database}` ||
    url.hostname !== host ||
    (url.port && url.port !== '5432') ||
    url.search ||
    url.hash
  )
    throw Error('Unsafe PostgreSQL scratch target');
  return url;
};

export const assertLegacyServerIdentity = (
  identity: { db: string; version: string; port: number; host: string },
  expectedHost: string
) => {
  if (
    identity.db !== database ||
    identity.version !== '17.4' ||
    identity.port !== 5432 ||
    identity.host !== expectedHost
  )
    throw Error('Unexpected PostgreSQL server identity');
};

const assertOwned = async (admin: Sequelize, schema: string) => {
  const [row] = await admin.query<{ owned: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM pg_namespace
      WHERE nspname=$1 AND nspowner=current_user::regrole) AS owned`,
    { bind: [schema], type: QueryTypes.SELECT }
  );
  assertLegacyCleanupTarget(schema, row.owned);
};

export const assertLegacyWorkerBinding = (
  binding: { db: string; schema: string | null; path: string },
  schema: string
) => {
  assertLegacyCleanupTarget(schema, true);
  if (
    binding.db !== database ||
    binding.schema !== schema ||
    binding.path !== schema
  )
    throw Error('Worker connection escaped owned scratch schema');
};

/** Check generated DDL before Sequelize can send it to PostgreSQL. */
export const assertSchemaBoundSyncSql = (sql: string, schema: string) => {
  assertLegacyCleanupTarget(schema, true);
  const statement = sql.trim();
  if (
    !/^(?:CREATE|ALTER|DROP|TRUNCATE|DO|COMMENT|GRANT|REVOKE)\b/i.test(
      statement
    )
  )
    return;
  if (
    /(?:^|[^a-z0-9_])"?public"?\s*\./i.test(statement) ||
    !statement.includes(`"${schema}".`)
  )
    throw Error('Model sync DDL escaped the owned scratch schema');
};

const environmentKeys = [
  'DB_USER',
  'DB_PASS',
  'DB_HOST',
  'DB_NAME',
  'PGOPTIONS',
] as const;
export interface LegacyScratch {
  readonly schema: string;
  verifyWorker(worker: Sequelize): Promise<void>;
  reset(worker: Sequelize): Promise<void>;
  close(): Promise<void>;
}

export const openLegacyScratch = async (
  value: string,
  label: string
): Promise<LegacyScratch> => {
  const url = assertLegacyScratchTarget(
    value,
    process.env.CHILDBEX_TEST_SCRATCH_AUTH,
    process.env.CHILDBEX_TEST_WSL_HOST
  );
  if (!/^[a-z0-9_]{1,24}$/.test(label)) throw Error('Invalid scratch label');
  const schema = `issue101_e3d_${label}_${randomBytes(8).toString('hex')}`;
  const quoted = quoteScratch(schema);
  const previous = Object.fromEntries(
    environmentKeys.map((key) => [key, process.env[key]])
  );
  const admin = new Sequelize(value, {
    logging: false,
    dialectOptions: { options: '-c search_path=pg_catalog' },
    pool: { max: 1, min: 0 },
  });
  let created = false;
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
    assertLegacyServerIdentity(identity, url.hostname);
    await admin.query(`CREATE SCHEMA ${quoted}`);
    created = true;
    await assertOwned(admin, schema);
    process.env.DB_USER = decodeURIComponent(url.username);
    process.env.DB_PASS = decodeURIComponent(url.password);
    process.env.DB_HOST = url.hostname;
    process.env.DB_NAME = database;
    process.env.PGOPTIONS = `-c search_path=${schema} -c application_name=${schema}`;
  } catch (error) {
    if (created) await admin.query(`DROP SCHEMA ${quoted} CASCADE`);
    await admin.close();
    throw error;
  }
  let closed = false;
  const verifyWorker = async (worker: Sequelize) => {
    if (closed) throw Error('Scratch schema is closed');
    await assertOwned(admin, schema);
    const [binding] = await worker.query<{
      db: string;
      schema: string | null;
      path: string;
    }>(
      `SELECT current_database() AS db, current_schema() AS schema,
       current_setting('search_path') AS path`,
      { type: QueryTypes.SELECT }
    );
    assertLegacyWorkerBinding(binding, schema);
  };
  return {
    schema,
    verifyWorker,
    async reset(worker) {
      await verifyWorker(worker);
      await admin.transaction(async (transaction) => {
        await admin.query(`DROP SCHEMA ${quoted} CASCADE`, { transaction });
        await admin.query(`CREATE SCHEMA ${quoted}`, { transaction });
      });
      await verifyWorker(worker);
    },
    async close() {
      if (closed) return;
      try {
        await assertOwned(admin, schema);
        await admin.query(`DROP SCHEMA ${quoted} CASCADE`);
        const [row] = await admin.query<{ present: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS present',
          { bind: [schema], type: QueryTypes.SELECT }
        );
        if (row.present) throw Error('Scratch schema cleanup failed');
        closed = true;
      } finally {
        await admin.close();
        for (const key of environmentKeys) {
          const prior = previous[key];
          if (prior === undefined) delete process.env[key];
          else process.env[key] = prior;
        }
      }
    },
  };
};
