/**
 * Issue #81 Phase 81.2b: fail-closed guard for the one authorized
 * PostgreSQL test target (REPORT-81.2b.md, "Database safety controls").
 *
 * The owner authorized exactly one database for #81 tests:
 *   childbex_81_disposable on the local Windows PostgreSQL 17, 127.0.0.1:5432.
 * Everything here is pure (no I/O) except installConnectionGuard, which
 * patches the `pg` client and Node's `net` sockets of the current Jest test
 * file so that no connection can reach anything else, whatever a suite,
 * `.env.local` or an inherited variable says.
 *
 * Used by scripts/issue81-postgres-runner.js (the only supported way to run
 * database tests for #81) and by scripts/issue81-jest-db-guard.js (a Jest
 * setupFilesAfterEnv module the runner injects into every test file).
 */
'use strict';

const DATABASE = 'childbex_81_disposable';
const HOST = '127.0.0.1';
const PORT = 5432;
/** Unprivileged login role that owns only DATABASE (created by --create). */
const TEST_ROLE = 'childbex_81_tester';
/** COMMENT ON DATABASE marker: proves the database is the one --create made. */
const MARKER = 'ChildBEx #81 disposable synthetic test database (owner-authorized, Phase 81.2b)';
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1)$/;
const LOCAL_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Variables that could redirect a database connection or re-enable another
 * suite's database: removed from the environment of every test process.
 */
const REDIRECTING_VARIABLES = [
  'TEST_DATABASE_URL',
  'DATABASE_URL',
  'DB_USER',
  'DB_PASS',
  'DB_NAME',
  'DB_HOST',
  'DB_PORT',
  'CHILDBEX_99_DISPOSABLE',
  'CHILDBEX_98_DISPOSABLE',
];
// Also every other suite opt-in (CHILDBEX_98_BACKFILL_DISPOSABLE, …): only
// the #81 runner's own variables, set below, may enable a database suite,
// and the admin credentials of the runner never reach a test process.
const isRedirecting = (name) =>
  REDIRECTING_VARIABLES.includes(name.toUpperCase()) ||
  /^PG[A-Z_]+$/i.test(name) ||
  /^CHILDBEX_/i.test(name); // includes the runner's admin credentials

/** Problems with the opt-in (empty when the caller explicitly opted in). */
const checkOptIn = (env) =>
  env.CHILDBEX_81_DISPOSABLE === '1'
    ? []
    : ['CHILDBEX_81_DISPOSABLE=1 is required (explicit opt-in for the authorized #81 database).'];

/**
 * Problems with a requested connection target (empty when it is exactly the
 * authorized one). `target` = { host, port, database, user }.
 */
const checkTarget = (target, { user = TEST_ROLE } = {}) => {
  const problems = [];
  if (target.database !== DATABASE) problems.push(`Database "${target.database}" is not "${DATABASE}".`);
  if (target.host !== HOST) problems.push(`Host "${target.host}" is not ${HOST}.`);
  if (Number(target.port ?? PORT) !== PORT) problems.push(`Port ${target.port} is not ${PORT}.`);
  if (user !== null && target.user !== user) problems.push(`User "${target.user}" is not the test role "${user}".`);
  if (target.options) problems.push('Connection startup options are not allowed.');
  return problems;
};

/** Problems with a connection URL (only the authorized target, nothing that overrides it). */
const checkUrl = (value) => {
  if (!value) return ['Connection URL is not set.'];
  let url;
  try {
    url = new URL(value);
  } catch {
    return ['Connection URL is not a valid URL.'];
  }
  const problems = [];
  if (!/^postgres(ql)?:$/.test(url.protocol)) problems.push('Connection URL must use postgres://.');
  if (value.includes('?')) problems.push('Connection URL must not have query parameters.');
  if (value.includes('#')) problems.push('Connection URL must not have a fragment.');
  problems.push(
    ...checkTarget({
      host: url.hostname,
      port: url.port || PORT,
      database: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username),
    })
  );
  return problems;
};

/**
 * Problems with what the server reports about a connection (empty when it is
 * the authorized database, reached over loopback, as the unprivileged role).
 */
const checkServerIdentity = (identity) => {
  const problems = [];
  if (identity.database !== DATABASE) problems.push(`Connected to database "${identity.database}", not "${DATABASE}".`);
  if (!LOOPBACK.test(identity.address ?? '')) problems.push(`Connected to server address ${identity.address ?? '(socket)'}, not loopback.`);
  if (Number(identity.port) !== PORT) problems.push(`Connected to server port ${identity.port}, not ${PORT}.`);
  if (identity.user !== TEST_ROLE) problems.push(`Connected as "${identity.user}", not "${TEST_ROLE}".`);
  if (identity.superuser !== false) problems.push('The test role must not be a superuser.');
  if (identity.createdb !== false) problems.push('The test role must not be able to create databases.');
  if (identity.createrole !== false) problems.push('The test role must not be able to create roles.');
  if (identity.bypassrls !== false) problems.push('The test role must not bypass row security.');
  if (identity.memberOf && identity.memberOf.length) problems.push(`The test role must not inherit other roles (${identity.memberOf.join(', ')}).`);
  if (identity.owner !== TEST_ROLE) problems.push(`Database owner is "${identity.owner}", not "${TEST_ROLE}".`);
  if (identity.marker !== MARKER) problems.push('Database marker comment is missing or different (not the database --create made).');
  if (!/^17\./.test(identity.version ?? '')) problems.push(`Server version ${identity.version} is not PostgreSQL 17.`);
  return problems;
};

/**
 * The environment for test processes: the caller's environment without any
 * variable that could redirect a connection, with Nx's .env loading off, and
 * with only the verified target. Never logs or returns the password elsewhere.
 */
const sanitizedEnv = (env, { password, guardLog }) => {
  const clean = {};
  for (const [name, value] of Object.entries(env)) if (!isRedirecting(name)) clean[name] = value;
  return {
    ...clean,
    // Nx otherwise loads apps/be/.env.local (TEST_DATABASE_URL=childbex_test).
    NX_LOAD_DOT_ENV_FILES: 'false',
    NX_DAEMON: 'false',
    CHILDBEX_81_DISPOSABLE: '1',
    CHILDBEX_81_RUNNER: 'verified',
    CHILDBEX_81_GUARD_LOG: guardLog,
    DB_HOST: HOST,
    DB_NAME: DATABASE,
    DB_USER: TEST_ROLE,
    DB_PASS: password,
  };
};

/** Problems with an outgoing TCP connection (`net.Socket#connect`). */
const checkSocket = ({ host, port }) => {
  const h = host ?? 'localhost';
  if (Number(port) === PORT) return h === HOST ? [] : [`PostgreSQL port reached on "${h}", not ${HOST}.`];
  return LOCAL_HTTP_HOSTS.has(h) ? [] : [`Outgoing connection to "${h}:${port}" is not local.`];
};

class GuardRefusal extends Error {
  constructor(problems) {
    super(`Issue #81 database guard refused the connection: ${problems.join(' ')}`);
    this.name = 'GuardRefusal';
    this.code = 'CHILDBEX_81_GUARD';
  }
}

/** net.connect argument forms → { host, port } (paths and sockets have no host). */
const socketTarget = (args) => {
  const [first, second] = args;
  if (Array.isArray(first)) return socketTarget(first);
  if (first && typeof first === 'object') return first.path ? null : { host: first.host, port: first.port };
  if (typeof first === 'number' || /^\d+$/.test(String(first))) return { host: typeof second === 'string' ? second : undefined, port: Number(first) };
  return null; // a named pipe / Unix socket path
};

/**
 * Patches `pg.Client#connect` and `net.Socket#connect` of this test file so
 * that every database connection is checked before any byte is sent. Each
 * decision is appended to `log` (JSON lines, no credentials).
 */
const installConnectionGuard = ({
  pg, net, fs, log, suite,
  targetCheck = checkTarget,
  socketCheck = checkSocket,
  refuseSocketPath = false,
  installationKind = 'installed',
}) => {
  const record = (entry) => {
    if (log) fs.appendFileSync(log, `${JSON.stringify({ suite, ...entry })}\n`);
  };
  const Client = pg.Client;
  Object.defineProperty(Client.prototype, '__issue81Record', { value: record, configurable: true, writable: true });
  if (!Client.prototype.__issue81Guarded) {
    const connect = Client.prototype.connect;
    Client.prototype.connect = function guardedConnect(...args) {
      const target = {
        host: this.host, port: this.port, database: this.database, user: this.user,
        options: this.connectionParameters?.options ?? this.options,
      };
      const problems = targetCheck(target);
      Client.prototype.__issue81Record({ kind: 'pg', host: target.host, port: target.port, database: target.database, user: target.user, allowed: !problems.length });
      if (problems.length) {
        const error = new GuardRefusal(problems);
        const callback = args.find((a) => typeof a === 'function');
        if (callback) return void process.nextTick(callback, error);
        return Promise.reject(error);
      }
      return connect.apply(this, args);
    };
    Object.defineProperty(Client.prototype, '__issue81Guarded', { value: true });
  }
  // node:net is shared by every test file of the process (Jest does not
  // sandbox core modules): patch it once, and point its recorder at the
  // test file that is running now.
  const Socket = net.Socket;
  Object.defineProperty(Socket.prototype, '__issue81Record', { value: record, configurable: true, writable: true });
  if (!Socket.prototype.__issue81Guarded) {
    const connect = Socket.prototype.connect;
    Socket.prototype.connect = function guardedSocketConnect(...args) {
      const target = socketTarget(args);
      if (!target && refuseSocketPath) throw new GuardRefusal(['Unix sockets and named pipes are not authorized.']);
      if (target) {
        const problems = socketCheck(target);
        if (Number(target.port) === PORT || problems.length)
          Socket.prototype.__issue81Record({ kind: 'tcp', host: target.host ?? 'localhost', port: Number(target.port), allowed: !problems.length });
        if (problems.length) throw new GuardRefusal(problems);
      }
      return connect.apply(this, args);
    };
    Object.defineProperty(Socket.prototype, '__issue81Guarded', { value: true });
  }
  record({ kind: installationKind, allowed: true });
};

module.exports = {
  DATABASE,
  HOST,
  PORT,
  TEST_ROLE,
  MARKER,
  REDIRECTING_VARIABLES,
  GuardRefusal,
  checkOptIn,
  checkTarget,
  checkUrl,
  checkServerIdentity,
  checkSocket,
  sanitizedEnv,
  socketTarget,
  installConnectionGuard,
};
