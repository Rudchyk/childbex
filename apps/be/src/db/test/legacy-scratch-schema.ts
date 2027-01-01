/** Isolated PostgreSQL harness for legacy integration suites. Test code only. */
import { randomBytes } from 'node:crypto';
import { QueryTypes, Sequelize } from 'sequelize';
import {
  selectTestMigrations,
  type TestMigrationSelection,
} from './migration-registry';

// The gate and the legacy helper must authorize and normalize the same target.
const target: {
  IDENTITY_SQL: string;
  SCRATCH_SCHEMA: RegExp;
  wslGateway(): string | undefined;
  checkSuiteEnvironment(
    env: NodeJS.ProcessEnv,
    gateway: string | undefined
  ): string[];
  checkServerAuthorization(
    identity: Record<string, unknown>,
    gateway: string | undefined,
    expectedUser: string | undefined
  ): string[];
  checkConnection(
    identity: { database: string; address: string; port: number },
    gateway?: string
  ): string[];
  checkDatabaseUrl(
    value: string | undefined,
    gateway: string | undefined
  ): string[];
  effectiveUrl(value: string, gateway: string | undefined): string;
  transportHost(hostname: string): string;
} = require('../../../../../scripts/postgres-test-target.cjs');

const database = 'childbex_test';
const scratchPattern = target.SCRATCH_SCHEMA;
const operationScratchPattern = target.SCRATCH_SCHEMA;
const ownedSchemas = new Map<
  string,
  { oid: number; owner: number; address: string; runId: string }
>();
export const assertCanonicalSuiteReady = () => {
  const problems = target.checkSuiteEnvironment(
    process.env,
    target.wslGateway()
  );
  if (problems.length)
    throw Error(
      `Canonical PostgreSQL suite authorization failed: ${problems.join(' ')}`
    );
};
export const assertOperationScratchName = (name: string) => {
  if (!operationScratchPattern.test(name) || name.length > 63)
    throw Error('Invalid operation-owned scratch schema');
};
export const newCanonicalScratchName = (label: string) => {
  if (!/^[a-z0-9_]{1,24}$/.test(label)) throw Error('Invalid scratch label');
  return `childbex_scratch_${label}_${randomBytes(8).toString('hex')}`;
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

export const assertRecordedSchemaIdentity = (
  recorded: { oid: number; owner: number; runId: string } | undefined,
  observed: { oid: number; owner: number } | undefined,
  runId: string | undefined
) => {
  if (!recorded)
    throw Error('Scratch schema was not created by this operation');
  if (!runId || recorded.runId !== runId)
    throw Error('Scratch schema belongs to a different run');
  if (
    !observed ||
    observed.oid !== recorded.oid ||
    observed.owner !== recorded.owner
  )
    throw Error('Scratch schema ownership or identity changed');
};

export const assertNoScratchSessions = (sessions: readonly unknown[]) => {
  if (sessions.length)
    throw Error('Scratch schema still has active connections');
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
  const url = new URL(target.effectiveUrl(value, gateway));
  if (!url.username || !url.password)
    throw Error(
      'Scratch target must use explicit local credentials'
    );
  return url;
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
  const [row] = await admin.query<{ oid: number; owner: number }>(
    `SELECT oid::int AS oid, nspowner::int AS owner FROM pg_catalog.pg_namespace
      WHERE nspname=$1 AND nspowner=current_user::regrole`,
    { bind: [schema], type: QueryTypes.SELECT, transaction }
  );
  assertRecordedSchemaIdentity(recorded, row, process.env.CHILDBEX_TEST_RUN_ID);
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
  const [identity] = await admin.query<Record<string, unknown>>(
    target.IDENTITY_SQL,
    { type: QueryTypes.SELECT, transaction }
  );
  if (!identity || target.checkServerAuthorization(identity, gateway, process.env.DB_USER).length)
    throw Error('Unexpected scratch cleanup server identity or authorization');
  return identity.address as string;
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
  const runId = process.env.CHILDBEX_TEST_RUN_ID;
  if (!/^[0-9a-f]{16}$/.test(runId ?? ''))
    throw Error('Scratch run ownership is missing');
  const ownership = await admin.transaction(async (transaction) => {
    const address = await assertCleanupServer(admin, transaction);
    const [collision] = await admin.query<{ present: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1) AS present',
      { bind: [schema], type: QueryTypes.SELECT, transaction }
    );
    if (!collision || collision.present)
      throw Error('Scratch schema name already exists');
    await admin.query(`CREATE SCHEMA ${quoteObject(schema)}`, { transaction });
    return {
      ...(await rememberCreated(admin, schema, transaction)),
      address,
      runId: runId as string,
    };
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
    assertNoScratchSessions(
      await operationSessions(admin, schema, transaction)
    );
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
       inet_server_port()::int AS port, host(inet_server_addr()) AS host,
       (SELECT oid::int FROM pg_catalog.pg_namespace WHERE nspname=current_schema()) AS oid,
       (SELECT nspowner::int FROM pg_catalog.pg_namespace WHERE nspname=current_schema()) AS owner`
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
      row.host !== ownership.address ||
      row.oid !== ownership.oid ||
      row.owner !== ownership.owner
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
  assertCanonicalSuiteReady();
  const gateway = target.wslGateway();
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
  const schema = newCanonicalScratchName(label);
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
    const [identity] = await admin.query<Record<string, unknown>>(
      target.IDENTITY_SQL,
      { type: QueryTypes.SELECT }
    );
    if (!identity || target.checkServerAuthorization(identity, gateway, decodeURIComponent(url.username)).length)
      throw Error('Unexpected scratch server identity or authorization');
    serverAddress = identity.address as string;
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
        oid: number;
        owner: number;
      }>;
    }>;
    end(): Promise<void>;
  };
  const bindingSql = `SELECT pg_backend_pid()::int AS pid,
    current_database() AS db, current_schema() AS schema,
    current_setting('search_path') AS path,
    current_setting('application_name') AS app,
    current_setting('server_version') AS version,
    inet_server_port()::int AS port, host(inet_server_addr()) AS host,
    (SELECT oid::int FROM pg_catalog.pg_namespace WHERE nspname=current_schema()) AS oid,
    (SELECT nspowner::int FROM pg_catalog.pg_namespace WHERE nspname=current_schema()) AS owner`;
  const verifyConnection = async (client: Client) => {
    const { rows } = await client.query(bindingSql);
    if (rows.length !== 1) throw Error('Worker connection has no identity');
    assertLegacyWorkerBinding(rows[0], schema);
    assertLegacyServerIdentity(rows[0], serverAddress, true);
    const ownership = ownedSchemas.get(schema);
    if (
      !ownership ||
      rows[0].oid !== ownership.oid ||
      rows[0].owner !== ownership.owner
    )
      throw Error('Worker scratch schema OID or owner changed');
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
          runId: process.env.CHILDBEX_TEST_RUN_ID as string,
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

/** Multi-schema interface for the inherited #81/#98/#99 suites. It uses the
 * same OID-verified creation, worker binding and RESTRICT cleanup above. */
export const openCanonicalScratchTarget = async (
  value: string,
  label: string
) => {
  assertCanonicalSuiteReady();
  const gateway = target.wslGateway();
  const url = assertLegacyScratchTarget(
    value,
    process.env.CHILDBEX_TEST_SCRATCH_AUTH,
    process.env.CHILDBEX_TEST_WSL_HOST,
    gateway
  );
  if (!/^[a-z0-9_]{1,24}$/.test(label)) throw Error('Invalid scratch label');
  const admin = new Sequelize(url.href, {
    logging: false,
    dialectOptions: { options: '-c search_path=pg_catalog' },
    pool: { max: 1, min: 0 },
  });
  const schemas = new Set<string>();
  try {
    const [identity] = await admin.query<Record<string, unknown>>(
      target.IDENTITY_SQL,
      { type: QueryTypes.SELECT }
    );
    if (!identity || target.checkServerAuthorization(identity, gateway, decodeURIComponent(url.username)).length)
      throw Error('Unexpected scratch server identity or authorization');
  } catch (error) {
    await admin.close();
    throw error;
  }
  const boundOptions = (schema: string) =>
    `-c search_path=${schema} -c application_name=${schema}`;
  const assertKnown = (schema: string) => {
    assertOperationScratchName(schema);
    if (!schemas.has(schema))
      throw Error('Scratch schema is not owned by this target');
  };
  return {
    admin,
    schemas,
    configureApp(schema: string) {
      assertKnown(schema);
      const previous = Object.fromEntries(
        environmentKeys.map((key) => [key, process.env[key]])
      );
      process.env.DB_USER = decodeURIComponent(url.username);
      process.env.DB_PASS = decodeURIComponent(url.password);
      process.env.DB_HOST = target.transportHost(url.hostname);
      process.env.DB_NAME = database;
      process.env.PGOPTIONS = boundOptions(schema);
      return () => {
        for (const key of environmentKeys) {
          const prior = previous[key];
          if (prior === undefined) delete process.env[key];
          else process.env[key] = prior;
        }
      };
    },
    selectMigrations(selection: TestMigrationSelection) {
      return selectTestMigrations(selection);
    },
    async createSchema() {
      const schema = newCanonicalScratchName(label);
      await createOperationOwnedScratch(admin, schema);
      schemas.add(schema);
      return schema;
    },
    connect(
      schema: string,
      options: ConstructorParameters<typeof Sequelize>[1] = {}
    ) {
      assertKnown(schema);
      const worker = new Sequelize(url.href, {
        ...options,
        logging: false,
        dialectOptions: {
          ...options.dialectOptions,
          options: boundOptions(schema),
        },
      });
      worker.addHook('afterConnect', async (connection) => {
        try {
          const result = await (
            connection as {
              query(sql: string): Promise<{ rows: Record<string, unknown>[] }>;
            }
          ).query(`SELECT current_database() AS db, current_schema() AS schema,
              current_setting('search_path') AS path, current_setting('application_name') AS app,
              current_setting('server_version') AS version, inet_server_port()::int AS port,
              host(inet_server_addr()) AS host,
              (SELECT oid::int FROM pg_catalog.pg_namespace WHERE nspname=current_schema()) AS oid,
              (SELECT nspowner::int FROM pg_catalog.pg_namespace WHERE nspname=current_schema()) AS owner`);
          const row = result.rows[0];
          const ownership = ownedSchemas.get(schema);
          if (
            result.rows.length !== 1 ||
            !ownership ||
            row.db !== database ||
            row.schema !== schema ||
            row.path !== schema ||
            row.app !== schema ||
            row.version !== '17.4' ||
            row.port !== 5432 ||
            row.host !== ownership.address ||
            row.oid !== ownership.oid ||
            row.owner !== ownership.owner
          )
            throw Error('Worker connection escaped owned scratch schema');
        } catch (error) {
          await (connection as { end(): Promise<void> })
            .end()
            .catch(() => undefined);
          throw error;
        }
      });
      return worker;
    },
    async bind(worker: Sequelize, schema: string) {
      assertKnown(schema);
      if (process.env.PGOPTIONS !== boundOptions(schema))
        throw Error('App connection settings were not configured before construction');
      await verifyOperationWorker(worker, schema);
    },
    async assertPinned(worker: Sequelize, schema: string) {
      assertKnown(schema);
      await verifyOperationWorker(worker, schema);
    },
    async dropSchema(schema: string) {
      assertKnown(schema);
      await dropOperationOwnedScratch(admin, schema);
      const [row] = await admin.query<{ present: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1) AS present',
        { bind: [schema], type: QueryTypes.SELECT }
      );
      if (!row || row.present) throw Error('Scratch schema cleanup failed');
      schemas.delete(schema);
    },
    async close() {
      try {
        for (const schema of [...schemas]) await this.dropSchema(schema);
      } finally {
        await admin.close();
      }
    },
  };
};
