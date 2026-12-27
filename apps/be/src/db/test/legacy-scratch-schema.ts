/** Isolated PostgreSQL harness for legacy integration suites. Test code only. */
import { randomBytes } from 'node:crypto';
import { QueryTypes, Sequelize } from 'sequelize';

// The gate and the legacy helper must authorize and normalize the same target.
const target: {
  wslGateway(): string | undefined;
  checkDatabaseUrl(
    value: string | undefined,
    gateway: string | undefined
  ): string[];
  effectiveUrl(value: string, gateway: string | undefined): string;
} = require('../../../../../scripts/postgres-test-target.cjs');

const database = 'childbex_test';
const scratchPattern = /^issue101_e3d_[a-z0-9_]+_[0-9a-f]{16}$/;
const operationScratchPattern =
  /^issue101_(?:e3d_[a-z0-9_]+|publish|lock|identity|intent|physical|upload)_[0-9a-f]{16}$/;
const assertOperationScratchName = (name: string) => {
  if (!operationScratchPattern.test(name) || name.length > 63)
    throw Error('Invalid operation-owned scratch schema');
};
export const assertLegacyCleanupTarget = (name: string, owned: boolean) => {
  if (!scratchPattern.test(name) || name.length > 63 || !owned)
    throw Error('Invalid owned scratch schema');
};
const quoteScratch = (name: string) => {
  assertLegacyCleanupTarget(name, true);
  return `"${name}"`;
};

export const assertLegacyScratchTarget = (
  value: string | undefined,
  authorized: string | undefined,
  approvedHost: string | undefined,
  gateway = target.wslGateway()
) => {
  if (authorized !== '1') throw Error('Scratch test authorization is missing');
  if (!value) throw Error('TEST_DATABASE_URL is missing');
  if (gateway && approvedHost !== gateway)
    throw Error(
      'Windows gateway authorization does not match this WSL instance'
    );
  if (target.checkDatabaseUrl(value, gateway).length)
    throw Error('Unsafe PostgreSQL scratch target');
  return new URL(target.effectiveUrl(value, gateway));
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

const assertOwned = async (
  admin: Sequelize,
  schema: string,
  transaction?: import('sequelize').Transaction
) => {
  const [row] = await admin.query<{ owned: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM pg_namespace
      WHERE nspname=$1 AND nspowner=current_user::regrole) AS owned`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );
  assertLegacyCleanupTarget(schema, row.owned);
};

export const assertLegacyDependents = (
  dependents: readonly {
    namespace: string | null;
    toastOwned: boolean;
    relationOwned: boolean;
  }[],
  schema: string
) => {
  assertOperationScratchName(schema);
  if (
    dependents.some(
      ({ namespace, toastOwned, relationOwned }) =>
        namespace !== schema &&
        !(namespace === 'pg_toast' && toastOwned) &&
        !(namespace === null && relationOwned)
    )
  )
    throw Error('Scratch schema has external or unknown dependent objects');
};

/** Follow PostgreSQL's catalog dependency graph from this exact schema. */
const assertNoExternalDependents = async (
  admin: Sequelize,
  schema: string,
  transaction?: import('sequelize').Transaction
) => {
  const dependents = await admin.query<{
    type: string;
    namespace: string | null;
    toastOwned: boolean;
    relationOwned: boolean;
  }>(
    `WITH RECURSIVE objects(classid, objid, objsubid) AS (
       SELECT 'pg_catalog.pg_namespace'::regclass::oid, oid, 0
       FROM pg_catalog.pg_namespace WHERE nspname = $1
       UNION
       SELECT d.classid, d.objid, d.objsubid
       FROM pg_catalog.pg_depend d JOIN objects o
         ON d.refclassid = o.classid AND d.refobjid = o.objid
        AND (d.refobjsubid = o.objsubid OR o.objsubid = 0)
     )
     SELECT ident.type, ident.schema AS namespace,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_class heap
         JOIN pg_catalog.pg_namespace owner_ns ON owner_ns.oid = heap.relnamespace
         JOIN pg_catalog.pg_class toast ON toast.oid = heap.reltoastrelid
         WHERE owner_ns.nspname = $1
           AND child.classid = 'pg_catalog.pg_class'::regclass::oid
           AND (child.objid = toast.oid OR EXISTS (
             SELECT 1 FROM pg_catalog.pg_index idx
             WHERE idx.indrelid = toast.oid AND idx.indexrelid = child.objid
           ))
       ) AS "toastOwned",
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_class relation
         JOIN pg_catalog.pg_namespace owner_ns ON owner_ns.oid = relation.relnamespace
         WHERE owner_ns.nspname = $1 AND (
           (child.classid = 'pg_catalog.pg_attrdef'::regclass::oid
             AND relation.oid = (SELECT adrelid FROM pg_catalog.pg_attrdef WHERE oid = child.objid))
           OR (child.classid = 'pg_catalog.pg_trigger'::regclass::oid
             AND relation.oid = (SELECT tgrelid FROM pg_catalog.pg_trigger WHERE oid = child.objid))
           OR (child.classid = 'pg_catalog.pg_rewrite'::regclass::oid
             AND relation.oid = (SELECT ev_class FROM pg_catalog.pg_rewrite WHERE oid = child.objid))
         )
       ) AS "relationOwned"
     FROM objects child
     CROSS JOIN LATERAL pg_catalog.pg_identify_object(
       child.classid, child.objid, child.objsubid
     ) ident
     WHERE NOT (child.classid = 'pg_catalog.pg_namespace'::regclass::oid
       AND ident.name = $1)`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );
  assertLegacyDependents(dependents, schema);
};

/** Shared cleanup gate for the other required #101 scratch suites. */
export const dropOperationOwnedScratch = async (
  admin: Sequelize,
  schema: string
) => {
  assertOperationScratchName(schema);
  await admin.transaction(async (transaction) => {
    const [identity] = await admin.query<{
      database: string;
      version: string;
      port: number;
      address: string;
    }>(
      `SELECT current_database() AS database,
        current_setting('server_version') AS version,
        inet_server_port()::int AS port, host(inet_server_addr()) AS address`,
      { type: QueryTypes.SELECT, transaction }
    );
    const gateway = target.wslGateway();
    const accepted = gateway
      ? process.env.CHILDBEX_TEST_WSL_HOST === gateway &&
        identity.address === gateway
      : /^(127\.\d+\.\d+\.\d+|::1)$/.test(identity.address);
    if (
      identity.database !== database ||
      identity.version !== '17.4' ||
      identity.port !== 5432 ||
      !accepted
    )
      throw Error('Unexpected scratch cleanup server identity');
    const [owner] = await admin.query<{ owned: boolean }>(
      `SELECT nspowner = current_user::regrole AS owned
       FROM pg_catalog.pg_namespace WHERE nspname = $1`,
      { bind: [schema], type: QueryTypes.SELECT, transaction }
    );
    if (!owner?.owned) throw Error('Scratch schema is absent or not owned');
    const [connections] = await admin.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM pg_catalog.pg_stat_activity
       WHERE application_name = $1 AND pid <> pg_backend_pid()`,
      { bind: [schema], type: QueryTypes.SELECT, transaction }
    );
    if (connections.total)
      throw Error('Scratch schema still has active connections');
    await assertNoExternalDependents(admin, schema, transaction);
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`, { transaction });
  });
};

export const assertLegacyWorkerBinding = (
  binding: { db: string; schema: string | null; path: string; app?: string },
  schema: string
) => {
  assertLegacyCleanupTarget(schema, true);
  if (
    binding.db !== database ||
    binding.schema !== schema ||
    binding.path !== schema ||
    (binding.app !== undefined && binding.app !== schema)
  )
    throw Error('Worker connection escaped owned scratch schema');
};

/** Check generated DDL before Sequelize can send it to PostgreSQL. */
export const assertSchemaBoundSyncSql = (sql: string, schema: string) => {
  assertLegacyCleanupTarget(schema, true);
  const statement = sql.trim();
  const escaped = () => {
    throw Error('Model sync SQL escaped or exceeded the owned scratch schema');
  };
  // Model.sync emits a fixed enum DO form. Reject all other procedural SQL.
  if (/^DO\b/i.test(statement)) {
    const enumStatement = new RegExp(
      `^DO 'BEGIN CREATE TYPE "${schema}"\\."enum_[a-zA-Z0-9_]+" AS ENUM\\((?:''[a-zA-Z0-9_ -]+''(?:, )?)+\\); EXCEPTION WHEN duplicate_object THEN null; END';?$`,
      'i'
    );
    if (!enumStatement.test(statement)) escaped();
    return;
  }
  // Supported generated statements have one command. Reject comments,
  // dollar-quoted bodies and additional commands before they reach the DB.
  if (/--|\/\*|\*\/|\$[a-z_]*\$/i.test(statement)) escaped();
  const commands = statement.replace(/;$/, '').split(';');
  if (commands.length !== 1) escaped();
  const single = commands[0];
  // Sequelize refreshes PostgreSQL type OIDs with this one fixed read-only CTE.
  if (/^WITH ranges AS \(\s*SELECT pg_range\.rngtypid\b/i.test(single)) {
    if (
      !/WHERE \(pg_type\.typtype IN\('b', 'e'\)\)\s*$/i.test(single) ||
      /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|EXECUTE|CALL)\b/i.test(
        single
      )
    )
      escaped();
    return;
  }
  if (/^(SELECT|SHOW)\b/i.test(single)) {
    if (
      /\b(CREATE|ALTER|DROP|TRUNCATE|INSERT|UPDATE|DELETE|COPY|DO|EXECUTE|CALL|GRANT|REVOKE)\b/i.test(
        single
      )
    )
      escaped();
    return;
  }
  if (
    !/^(?:CREATE (?:UNIQUE )?(?:TABLE|INDEX)|ALTER TABLE|DROP (?:TABLE|INDEX|TYPE)|COMMENT ON (?:TABLE|COLUMN))\b/i.test(
      single
    ) ||
    !single.includes(`"${schema}".`)
  )
    escaped();
  // A second qualified identifier cannot target another schema, including
  // an FK referenced by an otherwise schema-bound CREATE TABLE statement.
  for (const match of single.matchAll(
    /(?:^|[\s(,])(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))\s*\.\s*(?:"[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*)/gi
  )) {
    const qualifier = match[1] ?? match[2];
    if (qualifier !== schema && qualifier.toLowerCase() !== 'pg_catalog')
      escaped();
  }
  if (/(?:^|[^a-z0-9_])"?public"?\s*\./i.test(single)) escaped();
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
  const effective = url.href;
  const previous = Object.fromEntries(
    environmentKeys.map((key) => [key, process.env[key]])
  );
  const admin = new Sequelize(effective, {
    logging: false,
    dialectOptions: { options: '-c search_path=pg_catalog' },
    pool: { max: 1, min: 0 },
  });
  let created = false;
  const dropOwned = async (transaction?: import('sequelize').Transaction) => {
    await assertOwned(admin, schema, transaction);
    await assertNoExternalDependents(admin, schema, transaction);
    await admin.query(`DROP SCHEMA ${quoted} CASCADE`, { transaction });
  };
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
    try {
      if (created) await dropOwned();
    } finally {
      await admin.close();
    }
    throw error;
  }
  let closed = false;
  const verifiedWorkers = new WeakSet<Sequelize>();
  type Client = {
    query(sql: string): Promise<{
      rows: Array<{
        db: string;
        schema: string | null;
        path: string;
        app: string;
        version: string;
        port: number;
        host: string;
      }>;
    }>;
    end(): Promise<void>;
  };
  const bindingSql = `SELECT current_database() AS db, current_schema() AS schema,
    current_setting('search_path') AS path,
    current_setting('application_name') AS app,
    current_setting('server_version') AS version,
    inet_server_port()::int AS port, host(inet_server_addr()) AS host`;
  const verifyConnection = async (client: Client) => {
    const { rows } = await client.query(bindingSql);
    if (rows.length !== 1) throw Error('Worker connection has no identity');
    assertLegacyWorkerBinding(rows[0], schema);
    assertLegacyServerIdentity(rows[0], url.hostname);
  };
  const verifyWorker = async (worker: Sequelize) => {
    if (closed) throw Error('Scratch schema is closed');
    await assertOwned(admin, schema);
    // afterConnect protects reconnects; acquiring the full bounded pool below
    // also checks physical connections established before this hook existed.
    if (!verifiedWorkers.has(worker)) {
      worker.addHook('afterConnect', async (connection) => {
        try {
          await verifyConnection(connection as Client);
        } catch (error) {
          // Sequelize does not retain a client whose afterConnect hook rejects.
          // Close it here so a failed isolation check leaves no live session.
          await (connection as Client).end().catch(() => undefined);
          throw error;
        }
      });
      verifiedWorkers.add(worker);
    }
    const manager = worker.connectionManager;
    const connections: Awaited<ReturnType<typeof manager.getConnection>>[] = [];
    const max =
      (worker as unknown as { options?: { pool?: { max?: number } } }).options
        ?.pool?.max ?? 5;
    if (!Number.isInteger(max) || max < 1 || max > 20)
      throw Error('Unsupported scratch worker pool size');
    try {
      for (let n = 0; n < max; n++)
        connections.push(await manager.getConnection({ type: 'write' }));
      for (const connection of connections)
        await verifyConnection(connection as Client);
    } finally {
      await Promise.all(
        connections.map((connection) => manager.releaseConnection(connection))
      );
    }
  };
  return {
    schema,
    verifyWorker,
    async reset(worker) {
      await verifyWorker(worker);
      await admin.transaction(async (transaction) => {
        await dropOwned(transaction);
        await admin.query(`CREATE SCHEMA ${quoted}`, { transaction });
      });
      await verifyWorker(worker);
    },
    async close() {
      if (closed) return;
      try {
        await admin.transaction(async (transaction) => dropOwned(transaction));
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
