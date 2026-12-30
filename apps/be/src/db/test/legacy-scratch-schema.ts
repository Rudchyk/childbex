/** Isolated PostgreSQL harness for legacy integration suites. Test code only. */
import { randomBytes } from 'node:crypto';
import { QueryTypes, Sequelize } from 'sequelize';

// The gate and the legacy helper must authorize and normalize the same target.
const target: {
  wslGateway(): string | undefined;
  checkConnection(
    identity: { database: string; address: string; port: number },
    gateway?: string
  ): string[];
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
const ownedSchemas = new Map<
  string,
  { oid: number; owner: number; address: string }
>();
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
const quoteObject = (name: string) => `"${name.replace(/"/g, '""')}"`;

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
  expectedHost: string,
  exactAddress = false,
  gateway = target.wslGateway()
) => {
  if (
    identity.version !== '17.4' ||
    target.checkConnection(
      { database: identity.db, address: identity.host, port: identity.port },
      gateway
    ).length ||
    (exactAddress && identity.host !== expectedHost)
  )
    throw Error('Unexpected PostgreSQL server identity');
};

const assertOwned = async (
  admin: Sequelize,
  schema: string,
  transaction?: import('sequelize').Transaction
) => {
  assertOperationScratchName(schema);
  const recorded = ownedSchemas.get(schema);
  if (!recorded)
    throw Error('Scratch schema was not created by this operation');
  const [row] = await admin.query<{ oid: number; owner: number }>(
    `SELECT oid::int AS oid, nspowner::int AS owner FROM pg_catalog.pg_namespace
      WHERE nspname=$1 AND nspowner=current_user::regrole`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );
  if (!row || row.oid !== recorded.oid || row.owner !== recorded.owner)
    throw Error('Scratch schema ownership or identity changed');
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

const assertCleanupServer = async (
  admin: Sequelize,
  transaction?: import('sequelize').Transaction
) => {
  if (process.env.CHILDBEX_TEST_SCRATCH_AUTH !== '1')
    throw Error('Scratch test authorization is missing');
  const gateway = target.wslGateway();
  if (gateway && process.env.CHILDBEX_TEST_WSL_HOST !== gateway)
    throw Error(
      'Windows gateway authorization does not match this WSL instance'
    );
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
  if (
    identity.version !== '17.4' ||
    target.checkConnection(identity, gateway).length
  )
    throw Error('Unexpected scratch cleanup server identity');
  return identity.address;
};

const rememberCreated = async (
  admin: Sequelize,
  schema: string,
  transaction?: import('sequelize').Transaction
) => {
  const [row] = await admin.query<{ oid: number; owner: number }>(
    `SELECT oid::int AS oid, nspowner::int AS owner FROM pg_catalog.pg_namespace
     WHERE nspname=$1 AND nspowner=current_user::regrole`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );
  if (!row)
    throw Error('Created scratch schema ownership could not be verified');
  return row;
};

/** Creation records the exact schema OID; cleanup cannot adopt a matching name. */
export const createOperationOwnedScratch = async (
  admin: Sequelize,
  schema: string
) => {
  assertOperationScratchName(schema);
  if (ownedSchemas.has(schema))
    throw Error('Scratch schema is already registered');
  const ownership = await admin.transaction(async (transaction) => {
    const address = await assertCleanupServer(admin, transaction);
    await admin.query(`CREATE SCHEMA ${quoteObject(schema)}`, { transaction });
    return { ...(await rememberCreated(admin, schema, transaction)), address };
  });
  ownedSchemas.set(schema, ownership);
};

const operationSessions = (
  admin: Sequelize,
  schema: string,
  transaction?: import('sequelize').Transaction
) =>
  admin.query<{ pid: number; state: string }>(
    `SELECT pid, state FROM pg_catalog.pg_stat_activity
     WHERE application_name=$1 AND pid<>pg_backend_pid() ORDER BY pid`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );

/** PostgreSQL RESTRICT checks dependencies at each destructive statement. */
const dropOwnedRestrict = async (
  admin: Sequelize,
  schema: string,
  transaction: import('sequelize').Transaction
) => {
  await assertOwned(admin, schema, transaction);
  await assertNoExternalDependents(admin, schema, transaction);
  const dropRelations = async (kind: string, command: string) => {
    const rows = await admin.query<{ name: string }>(
      `SELECT relname AS name FROM pg_catalog.pg_class
       WHERE relnamespace=(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=$1)
         AND relkind=$2 ORDER BY relname`,
      { bind: [schema, kind], type: QueryTypes.SELECT, transaction }
    );
    if (rows.length)
      await admin.query(
        `DROP ${command} ${rows
          .map(({ name }) => `${quoteObject(schema)}.${quoteObject(name)}`)
          .join(', ')} RESTRICT`,
        { transaction }
      );
  };
  // A single multi-object DROP lets PostgreSQL resolve internal FK cycles,
  // triggers, rules, defaults, indexes, owned sequences and TOAST atomically.
  await dropRelations('v', 'VIEW');
  await dropRelations('m', 'MATERIALIZED VIEW');
  const tables = await admin.query<{ name: string }>(
    `SELECT relname AS name FROM pg_catalog.pg_class
     WHERE relnamespace=(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=$1)
       AND relkind IN ('r','p') ORDER BY relname`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );
  if (tables.length)
    await admin.query(
      `DROP TABLE ${tables
        .map(({ name }) => `${quoteObject(schema)}.${quoteObject(name)}`)
        .join(', ')} RESTRICT`,
      { transaction }
    );
  await dropRelations('S', 'SEQUENCE');
  const routines = await admin.query<{ name: string; kind: string }>(
    `SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname,
       pg_catalog.pg_get_function_identity_arguments(p.oid)) AS name,
       p.prokind AS kind
     FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname=$1 ORDER BY p.oid`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );
  for (const routine of routines) {
    if (routine.kind !== 'f' && routine.kind !== 'p')
      throw Error('Unsupported scratch routine kind');
    await admin.query(
      `DROP ${routine.kind === 'p' ? 'PROCEDURE' : 'FUNCTION'} ${
        routine.name
      } RESTRICT`,
      { transaction }
    );
  }
  const types = await admin.query<{ name: string; kind: string }>(
    `SELECT typname AS name, typtype AS kind FROM pg_catalog.pg_type
     WHERE typnamespace=(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=$1)
       AND typtype IN ('e','d') ORDER BY typname`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );
  for (const type of types)
    await admin.query(
      `DROP ${type.kind === 'd' ? 'DOMAIN' : 'TYPE'} ${quoteObject(
        schema
      )}.${quoteObject(type.name)} RESTRICT`,
      { transaction }
    );
  // Any unsupported object or concurrent new dependent makes this fail and
  // rolls back every earlier DROP in the transaction.
  await admin.query(`DROP SCHEMA ${quoteObject(schema)} RESTRICT`, {
    transaction,
  });
};

/** Shared fail-closed cleanup gate for the required #101 scratch suites. */
export const dropOperationOwnedScratch = async (
  admin: Sequelize,
  schema: string
) => {
  assertOperationScratchName(schema);
  await admin.transaction(async (transaction) => {
    const address = await assertCleanupServer(admin, transaction);
    await assertOwned(admin, schema, transaction);
    if (ownedSchemas.get(schema)?.address !== address)
      throw Error('Scratch server changed since creation');
    if ((await operationSessions(admin, schema, transaction)).length)
      throw Error('Scratch schema still has active connections');
    await dropOwnedRestrict(admin, schema, transaction);
  });
  ownedSchemas.delete(schema);
};

const guardedWorkers = new WeakSet<Sequelize>();
/** Bind and inspect each physical worker connection, including reconnects. */
export const verifyOperationWorker = async (
  worker: Sequelize,
  schema: string
) => {
  const ownership = ownedSchemas.get(schema);
  if (!ownership)
    throw Error('Scratch schema was not created by this operation');
  const check = async (connection: {
    query(sql: string): Promise<{ rows: Record<string, unknown>[] }>;
    end(): Promise<void>;
  }) => {
    const { rows } = await connection.query(
      `SELECT current_database() AS db, current_schema() AS schema,
       current_setting('search_path') AS path,
       current_setting('application_name') AS app,
       current_setting('server_version') AS version,
       inet_server_port()::int AS port, host(inet_server_addr()) AS host`
    );
    const row = rows[0];
    if (
      rows.length !== 1 ||
      row.db !== database ||
      row.schema !== schema ||
      row.path !== schema ||
      row.app !== schema ||
      row.version !== '17.4' ||
      row.port !== 5432 ||
      row.host !== ownership.address
    )
      throw Error('Worker connection escaped owned scratch schema');
  };
  if (!guardedWorkers.has(worker)) {
    worker.addHook('afterConnect', async (connection) => {
      try {
        await check(connection as Parameters<typeof check>[0]);
      } catch (error) {
        await (connection as Parameters<typeof check>[0])
          .end()
          .catch(() => undefined);
        throw error;
      }
    });
    guardedWorkers.add(worker);
  }
  const manager = worker.connectionManager;
  const max =
    (worker as unknown as { options?: { pool?: { max?: number } } }).options
      ?.pool?.max ?? 5;
  if (!Number.isInteger(max) || max < 1 || max > 20)
    throw Error('Unsupported scratch worker pool size');
  const connections: Awaited<ReturnType<typeof manager.getConnection>>[] = [];
  try {
    for (let i = 0; i < max; i++)
      connections.push(await manager.getConnection({ type: 'write' }));
    for (const connection of connections)
      await check(connection as Parameters<typeof check>[0]);
  } finally {
    await Promise.all(
      connections.map((connection) => manager.releaseConnection(connection))
    );
  }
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
  const safeReadCalls = new Set([
    'as',
    'where',
    'and',
    'or',
    'on',
    'in',
    'not',
    'exists',
    'any',
    'all',
    'array_agg',
    'pg_get_indexdef',
    'pg_catalog.pg_get_constraintdef',
  ]);
  const assertSafeReadCalls = () => {
    for (const match of single.matchAll(/\b([a-z_][a-z0-9_.]*)\s*\(/gi))
      if (!safeReadCalls.has(match[1].toLowerCase())) escaped();
  };
  // Sequelize refreshes PostgreSQL type OIDs with this one fixed read-only CTE.
  if (/^WITH ranges AS \(\s*SELECT pg_range\.rngtypid\b/i.test(single)) {
    assertSafeReadCalls();
    if (
      !/WHERE \(pg_type\.typtype IN\('b', 'e'\)\)\s*$/i.test(single) ||
      /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|EXECUTE|CALL)\b/i.test(
        single
      )
    )
      escaped();
    return;
  }
  if (/^SHOW\b/i.test(single)) {
    if (!/^SHOW SERVER_VERSION$/i.test(single)) escaped();
    return;
  }
  if (/^SELECT\b/i.test(single)) {
    assertSafeReadCalls();
    const observedReads = [
      /^SELECT table_name FROM information_schema\.tables WHERE table_schema = /i,
      /^SELECT pk\.constraint_type as "Constraint",c\.column_name /i,
      /^SELECT i\.relname AS name, ix\.indisprimary /i,
      /^SELECT t\.typname enum_name, array_agg\(e\.enumlabel /i,
      /^SELECT constraint_catalog AS "constraintCatalog",/i,
      /^SELECT conname as constraint_name, pg_catalog\.pg_get_constraintdef\(/i,
    ];
    if (
      !observedReads.some((pattern) => pattern.test(single)) ||
      !single.includes(schema) ||
      /\b(?:set_config|pg_advisory_\w+|lo_import|dblink_\w+)\s*\(/i.test(
        single
      ) ||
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
  if (/\b(?:SET\s+SCHEMA|SET\s+TABLESPACE|OWNER\s+TO)\b/i.test(single))
    escaped();
  if (
    /\bAS\s+SELECT\b|\b(?:set_config|pg_notify|dblink_exec|lo_import|lo_unlink)\s*\(/i.test(
      single
    )
  )
    escaped();
  const boundTarget = new RegExp(
    `^(?:CREATE (?:UNIQUE )?(?:TABLE|INDEX)(?: IF NOT EXISTS)?|ALTER TABLE|DROP (?:TABLE|INDEX|TYPE)|COMMENT ON (?:TABLE|COLUMN))\\s+(?:IF EXISTS\\s+)?"${schema}"\\.`,
    'i'
  );
  if (!boundTarget.test(single) && !/^CREATE (?:UNIQUE )?INDEX\b/i.test(single))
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
  label: string,
  options: {
    connectionTimeoutMillis?: number;
    statementTimeoutMillis?: number;
    lockTimeoutMillis?: number;
  } = {}
): Promise<LegacyScratch> => {
  const url = assertLegacyScratchTarget(
    value,
    process.env.CHILDBEX_TEST_SCRATCH_AUTH,
    process.env.CHILDBEX_TEST_WSL_HOST
  );
  if (!/^[a-z0-9_]{1,24}$/.test(label)) throw Error('Invalid scratch label');
  if (
    options.connectionTimeoutMillis !== undefined &&
    (!Number.isSafeInteger(options.connectionTimeoutMillis) ||
      options.connectionTimeoutMillis < 1000 ||
      options.connectionTimeoutMillis > 15000)
  )
    throw Error('Invalid scratch connection timeout');
  for (const [name, milliseconds] of [
    ['statement', options.statementTimeoutMillis],
    ['lock', options.lockTimeoutMillis],
  ] as const) {
    if (
      milliseconds !== undefined &&
      (!Number.isSafeInteger(milliseconds) ||
        milliseconds < 1000 ||
        milliseconds > 60000)
    )
      throw Error(`Invalid scratch ${name} timeout`);
  }
  const schema = `issue101_e3d_${label}_${randomBytes(8).toString('hex')}`;
  const quoted = quoteScratch(schema);
  const effective = url.href;
  const previous = Object.fromEntries(
    environmentKeys.map((key) => [key, process.env[key]])
  );
  const admin = new Sequelize(effective, {
    logging: false,
    dialectOptions: {
      options: [
        '-c search_path=pg_catalog',
        options.statementTimeoutMillis !== undefined
          ? `-c statement_timeout=${options.statementTimeoutMillis}`
          : '',
        options.lockTimeoutMillis !== undefined
          ? `-c lock_timeout=${options.lockTimeoutMillis}`
          : '',
      ]
        .filter(Boolean)
        .join(' '),
      connectionTimeoutMillis: options.connectionTimeoutMillis,
    },
    pool: { max: 1, min: 0 },
  });
  let created = false;
  let serverAddress = '';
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
    serverAddress = identity.host;
    await createOperationOwnedScratch(admin, schema);
    created = true;
    await assertOwned(admin, schema);
    process.env.DB_USER = decodeURIComponent(url.username);
    process.env.DB_PASS = decodeURIComponent(url.password);
    process.env.DB_HOST = serverAddress;
    process.env.DB_NAME = database;
    process.env.PGOPTIONS = `-c search_path=${schema} -c application_name=${schema}`;
  } catch (error) {
    try {
      if (created) await dropOperationOwnedScratch(admin, schema);
    } finally {
      await admin.close();
    }
    throw error;
  }
  let closed = false;
  const verifiedWorkers = new WeakSet<Sequelize>();
  const verifiedPids = new WeakMap<Sequelize, Set<number>>();
  type Client = {
    query(sql: string): Promise<{
      rows: Array<{
        pid: number;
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
  const bindingSql = `SELECT pg_backend_pid()::int AS pid,
    current_database() AS db, current_schema() AS schema,
    current_setting('search_path') AS path,
    current_setting('application_name') AS app,
    current_setting('server_version') AS version,
    inet_server_port()::int AS port, host(inet_server_addr()) AS host`;
  const verifyConnection = async (client: Client) => {
    const { rows } = await client.query(bindingSql);
    if (rows.length !== 1) throw Error('Worker connection has no identity');
    assertLegacyWorkerBinding(rows[0], schema);
    assertLegacyServerIdentity(rows[0], serverAddress, true);
    return rows[0].pid;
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
      const pids = new Set<number>();
      for (const connection of connections)
        pids.add(await verifyConnection(connection as Client));
      if (pids.size !== connections.length)
        throw Error(
          'Scratch pool did not provide distinct physical connections'
        );
      verifiedPids.set(worker, pids);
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
      const expected = verifiedPids.get(worker);
      if (!expected) throw Error('Scratch worker was not verified');
      const ownership = await admin.transaction(async (transaction) => {
        const address = await assertCleanupServer(admin, transaction);
        await assertOwned(admin, schema, transaction);
        const sessions = await operationSessions(admin, schema, transaction);
        if (
          sessions.length !== expected.size ||
          sessions.some(
            ({ pid, state }) => !expected.has(pid) || state !== 'idle'
          )
        )
          throw Error(
            'Scratch reset requires only verified idle worker sessions'
          );
        await dropOwnedRestrict(admin, schema, transaction);
        await admin.query(`CREATE SCHEMA ${quoted}`, { transaction });
        return {
          ...(await rememberCreated(admin, schema, transaction)),
          address,
        };
      });
      ownedSchemas.set(schema, ownership);
      await verifyWorker(worker);
    },
    async close() {
      if (closed) return;
      try {
        await dropOperationOwnedScratch(admin, schema);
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
