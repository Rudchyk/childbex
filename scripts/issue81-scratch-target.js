/**
 * Issue #81 Phase 81.2d: scratch-schema target for the legacy and #98/#99
 * PostgreSQL integration suites, when (and only when) they run under
 * scripts/issue81-postgres-runner.js.
 *
 * The owner authorized one database for these runs: childbex_81_disposable
 * (scripts/issue81-postgres-guard.js). Those suites originally create
 * databases of their own (TEST_DATABASE_URL) or use childbex_98_disposable_schema,
 * neither of which is authorized here. Under the runner they instead get:
 *
 * - the runner's verified target only (DB_* exactly the authorized database,
 *   host, port and test role; TEST_DATABASE_URL and the #98/#99 opt-ins
 *   absent), checked again against what the server reports (same identity
 *   checks as the runner and the annotation suite) before any DDL;
 * - fresh scratch schemas named issue81_<16 hex>: the runner drops any
 *   leftover with that name and fails the run if one was left behind;
 * - connections pinned to their scratch schema by `SET search_path` right
 *   after connecting (no startup options: the guard refuses those; unlike
 *   Sequelize's prependSearchPath it also works with bind parameters). The
 *   search path holds only the scratch schema, so nothing outside it
 *   (another suite's schema or public) can be read or written by name;
 * - a reset that drops and recreates only that scratch schema (where the
 *   suites drop and recreate `public` of their own database).
 *
 * Outside the runner every suite keeps its original behavior unchanged.
 */
'use strict';

const { randomBytes } = require('node:crypto');
const guard = require('./issue81-postgres-guard');

const SCRATCH = /^issue81_[0-9a-f]{16}$/;

const IDENTITY_SQL = `SELECT current_database() AS database, host(inet_server_addr()) AS address,
        inet_server_port() AS port, current_user AS "user",
        current_setting('server_version') AS version,
        r.rolsuper AS superuser, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole,
        r.rolbypassrls AS bypassrls,
        ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
              WHERE m.member = r.oid) AS "memberOf",
        pg_get_userbyid(d.datdba) AS owner, shobj_description(d.oid, 'pg_database') AS marker
 FROM pg_roles r, pg_database d
 WHERE r.rolname = current_user AND d.datname = current_database()`;

/** True only inside a test process started by the #81 runner. */
const enabled = (env = process.env) => env.CHILDBEX_81_DISPOSABLE === '1' && env.CHILDBEX_81_RUNNER === 'verified';

/** Problems with the environment (empty when it is exactly the runner's verified target). */
const checkEnvironment = (env = process.env) => {
  const problems = [];
  if (!enabled(env)) problems.push('Not started by scripts/issue81-postgres-runner.js.');
  problems.push(
    ...guard.checkTarget({ host: env.DB_HOST, port: guard.PORT, database: env.DB_NAME, user: env.DB_USER })
  );
  if (!env.DB_PASS) problems.push('DB_PASS is not set.');
  for (const name of ['TEST_DATABASE_URL', 'DATABASE_URL', 'CHILDBEX_98_DISPOSABLE', 'CHILDBEX_99_DISPOSABLE'])
    if (env[name] !== undefined) problems.push(`${name} must not be set under the #81 runner.`);
  return problems;
};

const quoted = (schema) => {
  if (!SCRATCH.test(schema)) throw new Error(`Not an #81 scratch schema name: ${JSON.stringify(schema)}.`);
  return `"${schema}"`;
};

const newSchemaName = () => `issue81_${randomBytes(8).toString('hex')}`;

/** SQL that empties a scratch schema the way the suites empty `public`. */
const resetSql = (schema) => `DROP SCHEMA ${quoted(schema)} CASCADE; CREATE SCHEMA ${quoted(schema)};`;

/**
 * Pins every future connection of a Sequelize instance to `schema`. Call it
 * before the instance's first query. Also makes Sequelize's own catalog
 * queries (describeTable for sync({ alter }), …) default to that schema
 * instead of `public`.
 */
const pin = (sequelize, schema) => {
  const name = quoted(schema);
  sequelize.addHook('afterConnect', async (connection) => {
    await connection.query(`SET search_path TO ${name}`);
  });
  sequelize.options.schema = schema;
};

/** Connection options for a new Sequelize instance on the verified target. */
const connectionOptions = () => ({ host: guard.HOST, port: guard.PORT, dialect: 'postgres', logging: false });

/**
 * Verifies the target and returns a handle that creates, resets and drops
 * scratch schemas. `close()` drops every schema it created and closes its
 * own connection; call it after closing the suite's connections.
 */
const createTarget = async (env = process.env) => {
  const envProblems = checkEnvironment(env);
  if (envProblems.length) throw new Error(`Issue #81 scratch target refused: ${envProblems.join(' ')}`);
  const { Sequelize, QueryTypes } = require('sequelize');
  const admin = new Sequelize(guard.DATABASE, env.DB_USER, env.DB_PASS, connectionOptions());
  const schemas = [];
  try {
    const [identity] = await admin.query(IDENTITY_SQL, { type: QueryTypes.SELECT });
    const problems = guard.checkServerIdentity(identity);
    if (problems.length) throw new Error(`Issue #81 database identity refused: ${problems.join(' ')}`);
  } catch (error) {
    await admin.close();
    throw error;
  }
  const target = {
    admin,
    schemas,
    /** A new, empty scratch schema (recorded for close()). */
    async createSchema() {
      const schema = newSchemaName();
      await admin.query(`CREATE SCHEMA ${quoted(schema)}`);
      schemas.push(schema);
      return schema;
    },
    pin,
    resetSql,
    /** A new Sequelize instance on the verified target, pinned to `schema`. */
    connect(schema, options = {}) {
      const sequelize = new Sequelize(guard.DATABASE, env.DB_USER, env.DB_PASS, { ...connectionOptions(), ...options });
      pin(sequelize, schema);
      return sequelize;
    },
    /** Proves that `sequelize` works in `schema` (and only there). */
    async assertPinned(sequelize, schema) {
      const [row] = await sequelize.query('SELECT current_schema() AS name, current_schemas(false)::text[] AS path', {
        type: QueryTypes.SELECT,
      });
      if (row.name !== schema || row.path.length !== 1) throw new Error('Scratch schema isolation failed.');
    },
    async dropSchema(schema) {
      await admin.query(`DROP SCHEMA IF EXISTS ${quoted(schema)} CASCADE`);
      const at = schemas.indexOf(schema);
      if (at !== -1) schemas.splice(at, 1);
    },
    async close() {
      try {
        for (const schema of [...schemas]) await target.dropSchema(schema);
      } finally {
        await admin.close();
      }
    },
  };
  return target;
};

module.exports = { SCRATCH, IDENTITY_SQL, enabled, checkEnvironment, newSchemaName, resetSql, pin, createTarget };
