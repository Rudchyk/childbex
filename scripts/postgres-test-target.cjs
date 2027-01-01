/** One explicit local PostgreSQL target for the integration campaign and scratch helper. */
'use strict';

const { readFileSync } = require('node:fs');
const os = require('node:os');

const TEST_DATABASE = 'childbex_test';
const TEST_ROLE = 'childbex_test_runner';
const SCRATCH_SCHEMA = /^childbex_scratch_[a-z0-9_]{1,24}_[0-9a-f]{16}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1)$/;

const IDENTITY_SQL = `SELECT current_database() AS database,
  host(inet_server_addr()) AS address, inet_server_port()::int AS port,
  current_setting('server_version') AS version, current_user AS "user",
  r.rolsuper AS superuser, r.rolcreatedb AS createdb,
  r.rolcreaterole AS createrole, r.rolreplication AS replication,
  r.rolbypassrls AS bypassrls,
  ARRAY(SELECT g.rolname::text FROM pg_catalog.pg_auth_members m
        JOIN pg_catalog.pg_roles g ON g.oid=m.roleid WHERE m.member=r.oid) AS "memberOf",
  pg_catalog.pg_get_userbyid(d.datdba) AS owner,
  pg_catalog.has_database_privilege(current_user,d.oid,'CONNECT') AS "canConnect",
  pg_catalog.has_database_privilege(current_user,d.oid,'CREATE') AS "canCreateSchema",
  ARRAY(SELECT other.datname::text FROM pg_catalog.pg_database other
        WHERE other.datdba=r.oid AND other.oid<>d.oid) AS "otherOwnedDatabases"
  FROM pg_catalog.pg_roles r, pg_catalog.pg_database d
  WHERE r.rolname=current_user AND d.datname=current_database()`;

const wslGateway = () => {
  if (!/microsoft/i.test(os.release())) return undefined;
  const row = readFileSync('/proc/net/route', 'utf8')
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .find(
      (fields) => fields[1] === '00000000' && /^[0-9a-f]{8}$/i.test(fields[2])
    );
  if (!row) throw Error('Cannot determine the WSL gateway');
  return row[2]
    .match(/../g)
    .reverse()
    .map((byte) => parseInt(byte, 16))
    .join('.');
};

const approvedHost = (gateway = wslGateway()) => {
  if (gateway && process.env.CHILDBEX_TEST_WSL_HOST !== gateway)
    throw Error('CHILDBEX_TEST_WSL_HOST must match the current WSL gateway.');
  return gateway;
};

const transportHost = (hostname) =>
  hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;

const checkDatabaseUrl = (value, gateway = approvedHost()) => {
  if (!value) return ['TEST_DATABASE_URL is not set.'];
  let url;
  try {
    url = new URL(value);
  } catch {
    return ['TEST_DATABASE_URL is not a valid URL.'];
  }
  const problems = [];
  if (!/^postgres(ql)?:$/.test(url.protocol))
    problems.push('TEST_DATABASE_URL must use postgres://.');
  if (url.pathname !== `/${TEST_DATABASE}`)
    problems.push(
      `TEST_DATABASE_URL must name the database "${TEST_DATABASE}".`
    );
  if (!LOCAL_HOSTS.has(url.hostname) && url.hostname !== gateway)
    problems.push(
      'TEST_DATABASE_URL must point at approved local loopback or WSL gateway.'
    );
  if (url.port && url.port !== '5432')
    problems.push('TEST_DATABASE_URL must use port 5432.');
  if (url.search || url.hash)
    problems.push(
      'TEST_DATABASE_URL must not have query parameters or a fragment.'
    );
  return problems;
};

const effectiveUrl = (value, gateway = approvedHost()) => {
  const problems = checkDatabaseUrl(value, gateway);
  if (problems.length) throw Error(problems.join(' '));
  const url = new URL(value);
  if (gateway && LOCAL_HOSTS.has(url.hostname)) url.hostname = gateway;
  return url.href;
};

const checkConnection = (
  { database, address, port },
  gateway = approvedHost()
) => {
  const problems = [];
  if (database !== TEST_DATABASE)
    problems.push(
      `Connected to database "${database}", not "${TEST_DATABASE}".`
    );
  if (!(gateway ? address === gateway : LOOPBACK.test(address ?? '')))
    problems.push(
      `Connected to server address ${
        address ?? '(socket)'
      }, not the approved host.`
    );
  if (Number(port) !== 5432)
    problems.push(`Connected to server port ${port}, not 5432.`);
  return problems;
};

const checkAuthorizedEnvironment = (env, gateway) => {
  const problems = [];
  if (env.CHILDBEX_TEST_RUN_AUTH !== '1')
    problems.push('CHILDBEX_TEST_RUN_AUTH=1 is required.');
  if (
    gateway
      ? env.CHILDBEX_TEST_WSL_HOST !== gateway
      : env.CHILDBEX_TEST_WSL_HOST !== undefined
  )
    problems.push(
      'CHILDBEX_TEST_WSL_HOST must match the explicit local target.'
    );
  problems.push(...checkDatabaseUrl(env.TEST_DATABASE_URL, gateway));
  if (env.TEST_DATABASE_URL) {
    try {
      const url = new URL(env.TEST_DATABASE_URL);
      if (decodeURIComponent(url.username) !== TEST_ROLE)
        problems.push(
          `TEST_DATABASE_URL must use the unprivileged role "${TEST_ROLE}".`
        );
      if (!url.password)
        problems.push('TEST_DATABASE_URL must supply a test-role password.');
    } catch {
      /* malformed URL already reported */
    }
  }
  for (const name of Object.keys(env))
    if (
      name === 'DATABASE_URL' ||
      /^DB_/i.test(name) ||
      /^PG[A-Z_]+$/i.test(name) ||
      /^CHILDBEX_(?:81|98|99)_/i.test(name) ||
      /^CHILDBEX_TEST_(?!RUN_AUTH$|WSL_HOST$)/i.test(name) ||
      name === 'NODE_OPTIONS' ||
      name === 'NODE_PATH'
    )
      problems.push(`Unexpected connection or runner override: ${name}.`);
  return problems;
};

const checkServerAuthorization = (identity, gateway) => {
  const problems = [...checkConnection(identity, gateway)];
  if (identity.version !== '17.4')
    problems.push('PostgreSQL must be exactly 17.4.');
  if (identity.user !== TEST_ROLE)
    problems.push('Connected with the wrong test role.');
  for (const flag of [
    'superuser',
    'createdb',
    'createrole',
    'replication',
    'bypassrls',
  ])
    if (identity[flag] !== false)
      problems.push(`Test role must not have ${flag}.`);
  if (!Array.isArray(identity.memberOf) || identity.memberOf.length)
    problems.push('Test role must have no role memberships.');
  if (!identity.owner || identity.owner === TEST_ROLE)
    problems.push('Database owner must be a separate administrator.');
  if (identity.canConnect !== true || identity.canCreateSchema !== true)
    problems.push('Test role requires CONNECT and CREATE on childbex_test.');
  if (
    !Array.isArray(identity.otherOwnedDatabases) ||
    identity.otherOwnedDatabases.length
  )
    problems.push(
      'Test role owns another database or ownership could not be proved.'
    );
  return problems;
};

const sanitizeSuiteEnv = (env, url, gateway, runId) => {
  const clean = {};
  for (const [name, value] of Object.entries(env))
    if (
      !(
        name === 'DATABASE_URL' ||
        /^DB_/i.test(name) ||
        /^PG[A-Z_]+$/i.test(name) ||
        /^CHILDBEX_/i.test(name) ||
        name === 'NODE_OPTIONS' ||
        name === 'NODE_PATH'
      )
    )
      clean[name] = value;
  const parsed = new URL(url);
  return {
    ...clean,
    TEST_DATABASE_URL: url,
    CHILDBEX_TEST_SCRATCH_AUTH: '1',
    CHILDBEX_TEST_GATE_VERIFIED: '1',
    CHILDBEX_TEST_RUN_ID: runId,
    CHILDBEX_TEST_RUN_AUTH: '1',
    ...(gateway ? { CHILDBEX_TEST_WSL_HOST: gateway } : {}),
    DB_HOST: transportHost(parsed.hostname),
    DB_NAME: TEST_DATABASE,
    DB_USER: TEST_ROLE,
    DB_PASS: decodeURIComponent(parsed.password),
    NX_LOAD_DOT_ENV_FILES: 'false',
    NX_DAEMON: 'false',
  };
};

const checkSuiteEnvironment = (env, gateway) => {
  const problems = [];
  if (
    env.CHILDBEX_TEST_GATE_VERIFIED !== '1' ||
    env.CHILDBEX_TEST_SCRATCH_AUTH !== '1' ||
    !/^[0-9a-f]{16}$/.test(env.CHILDBEX_TEST_RUN_ID ?? '')
  )
    problems.push('Canonical gate verification is missing.');
  problems.push(...checkDatabaseUrl(env.TEST_DATABASE_URL, gateway));
  try {
    const url = new URL(env.TEST_DATABASE_URL);
    if (
      decodeURIComponent(url.username) !== TEST_ROLE ||
      decodeURIComponent(url.password) !== env.DB_PASS ||
      transportHost(url.hostname) !== env.DB_HOST ||
      env.DB_NAME !== TEST_DATABASE ||
      env.DB_USER !== TEST_ROLE
    )
      problems.push(
        'Suite connection configuration differs from the verified target.'
      );
  } catch {
    problems.push('Suite target URL is malformed.');
  }
  if (
    gateway
      ? env.CHILDBEX_TEST_WSL_HOST !== gateway
      : env.CHILDBEX_TEST_WSL_HOST !== undefined
  )
    problems.push('Suite gateway authorization changed.');
  for (const name of Object.keys(env))
    if (
      name === 'DATABASE_URL' ||
      /^CHILDBEX_(?:81|98|99)_/i.test(name) ||
      (/^PG[A-Z_]+$/i.test(name) && name !== 'PGOPTIONS') ||
      name === 'NODE_OPTIONS' ||
      name === 'NODE_PATH'
    )
      problems.push(`Unexpected suite override: ${name}.`);
  if (
    env.PGOPTIONS &&
    !/^-c search_path=(childbex_scratch_[a-z0-9_]{1,24}_[0-9a-f]{16}) -c application_name=\1$/.test(
      env.PGOPTIONS
    )
  )
    problems.push('Unsafe PGOPTIONS for a scratch schema.');
  return problems;
};

module.exports = {
  TEST_DATABASE,
  TEST_ROLE,
  SCRATCH_SCHEMA,
  IDENTITY_SQL,
  wslGateway,
  approvedHost,
  transportHost,
  checkDatabaseUrl,
  effectiveUrl,
  checkConnection,
  checkAuthorizedEnvironment,
  checkServerAuthorization,
  sanitizeSuiteEnv,
  checkSuiteEnvironment,
};
