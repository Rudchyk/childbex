/**
 * Issue #81 Phase 81.2b: the only supported way to run #81 database tests.
 *
 * Authorized target (owner, Phase 81.2b GO): the database
 * `childbex_81_disposable` on the local Windows PostgreSQL 17, 127.0.0.1:5432,
 * synthetic data only. Fail-closed:
 *
 *   1. requires CHILDBEX_81_DISPOSABLE=1;
 *   2. never takes a host, port, database or URL from the environment or
 *      from .env.local: the target is the constant in issue81-postgres-guard.js;
 *      only the local administrator's user name and password are read
 *      (CHILDBEX_81_ADMIN_USER / CHILDBEX_81_ADMIN_PASSWORD, otherwise DB_USER /
 *      DB_PASS parsed from apps/be/.env.local without loading it);
 *   3. connects and verifies what the server reports (database, loopback
 *      address, port 5432, PostgreSQL 17, owner and marker comment) before
 *      anything else;
 *   4. runs tests as the unprivileged role childbex_81_tester (no superuser,
 *      no CREATEDB/CREATEROLE, owner of this database only), with a random
 *      password valid for this run only (stored as a SCRAM verifier, never
 *      in plain text; the role is NOLOGIN again afterwards);
 *   5. starts Jest through Nx with an environment from which every variable
 *      that could redirect a connection is removed, with Nx's .env loading
 *      off, and with scripts/issue81-jest-db-guard.js in every test file:
 *      a connection to anything but the authorized database is refused
 *      before a byte is sent, and every decision is logged;
 *   6. fails if the guard refused or saw any connection to another target.
 *
 * Usage (credentials never on the command line):
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --create
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --check
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --cleanup   (after an interrupted run)
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run [--evidence <dir>] [-- <jest args>]
 *   node scripts/issue81-postgres-runner.js --self-test
 *
 * --create stops (exit 2) if the database or the role already exists: it
 * never overwrites. Nothing here drops a database or touches another one.
 */
'use strict';

const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const guard = require('./issue81-postgres-guard');

const ROOT = path.resolve(__dirname, '..');
const ENV_LOCAL = path.join(ROOT, 'apps', 'be', '.env.local');

class Stop extends Error {
  constructor(problems, exitCode = 1) {
    super(problems.join('\n'));
    this.problems = problems;
    this.exitCode = exitCode;
  }
}

/** The local administrator (only user and password; never a target). */
const adminCredentials = (env, readEnvLocal = () => fs.readFileSync(ENV_LOCAL, 'utf8')) => {
  if (env.CHILDBEX_81_ADMIN_USER && env.CHILDBEX_81_ADMIN_PASSWORD)
    return { user: env.CHILDBEX_81_ADMIN_USER, password: env.CHILDBEX_81_ADMIN_PASSWORD };
  let parsed = {};
  try {
    parsed = require('dotenv').parse(readEnvLocal());
  } catch {
    // no file: reported below
  }
  if (!parsed.DB_USER || !parsed.DB_PASS)
    throw new Stop(['No local administrator credentials (CHILDBEX_81_ADMIN_USER/PASSWORD or DB_USER/DB_PASS in apps/be/.env.local).']);
  return { user: parsed.DB_USER, password: parsed.DB_PASS };
};

/** SCRAM-SHA-256 verifier, so ALTER ROLE never carries a plain-text password. */
const scramVerifier = (password, salt = crypto.randomBytes(16), iterations = 4096) => {
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
  const storedKey = crypto.createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const serverKey = hmac(salted, 'Server Key');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
};

const connectClient = async (config) => {
  const { Client } = require('pg');
  const client = new Client({ ...config, host: guard.HOST, port: guard.PORT, connectionTimeoutMillis: 10_000 });
  await client.connect();
  return client;
};

const serverIdentity = async (client) => {
  const { rows } = await client.query(
    `SELECT current_database() AS database, host(inet_server_addr()) AS address,
            inet_server_port() AS port, current_user AS "user",
            current_setting('server_version') AS version,
            r.rolsuper AS superuser, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole,
            r.rolbypassrls AS bypassrls,
            ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                  WHERE m.member = r.oid) AS "memberOf",
            pg_get_userbyid(d.datdba) AS owner,
            shobj_description(d.oid, 'pg_database') AS marker
     FROM pg_roles r, pg_database d
     WHERE r.rolname = current_user AND d.datname = current_database()`
  );
  return rows[0];
};

/**
 * Server checks for an administrator connection: the expected database on
 * the local server; for the authorized database also its owner and marker.
 */
const checkAdminServer = (identity, database) => {
  const problems = [];
  if (identity.database !== database) problems.push(`Connected to database "${identity.database}", not "${database}".`);
  if (!/^(127\.\d+\.\d+\.\d+|::1)$/.test(identity.address ?? '')) problems.push(`Connected to server address ${identity.address ?? '(socket)'}, not loopback.`);
  if (Number(identity.port) !== guard.PORT) problems.push(`Connected to server port ${identity.port}, not ${guard.PORT}.`);
  if (!/^17\./.test(identity.version ?? '')) problems.push(`Server version ${identity.version} is not PostgreSQL 17.`);
  if (database === guard.DATABASE) {
    if (identity.owner !== guard.TEST_ROLE) problems.push(`Database owner is "${identity.owner}", not "${guard.TEST_ROLE}".`);
    if (identity.marker !== guard.MARKER) problems.push('Database marker comment is missing or different (not the database --create made).');
  }
  return problems;
};

const create = async (env, deps = {}) => {
  const optIn = guard.checkOptIn(env);
  if (optIn.length) throw new Stop(optIn);
  const connect = deps.connect ?? connectClient;
  const admin = adminCredentials(env, deps.readEnvLocal);
  const client = await connect({ ...admin, database: 'postgres' });
  try {
    const problems = checkAdminServer(await serverIdentity(client), 'postgres');
    if (problems.length) throw new Stop(problems);
    const { rows: dbs } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [guard.DATABASE]);
    if (dbs.length) throw new Stop([`Database "${guard.DATABASE}" already exists: stopping, nothing was changed.`], 2);
    const { rows: roles } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [guard.TEST_ROLE]);
    if (roles.length) throw new Stop([`Role "${guard.TEST_ROLE}" already exists: stopping, nothing was changed.`], 2);
    await client.query(
      `CREATE ROLE ${guard.TEST_ROLE} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
         NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 30`
    );
    await client.query(
      `CREATE DATABASE ${guard.DATABASE} OWNER ${guard.TEST_ROLE} TEMPLATE template0 ENCODING 'UTF8'`
    );
    await client.query(`COMMENT ON DATABASE ${guard.DATABASE} IS ${client.escapeLiteral(guard.MARKER)}`);
    // Only the owner (and the local superuser) may connect to it.
    await client.query(`REVOKE ALL ON DATABASE ${guard.DATABASE} FROM PUBLIC`);
    console.log(`Created role ${guard.TEST_ROLE} (NOLOGIN) and database ${guard.DATABASE} on ${guard.HOST}:${guard.PORT}.`);
  } finally {
    await client.end().catch(() => undefined);
  }
};

/** Verifies the target as administrator, enables the test role for this run, verifies it as the test role. */
const prepare = async (env, deps = {}) => {
  const optIn = guard.checkOptIn(env);
  if (optIn.length) throw new Stop(optIn);
  const connect = deps.connect ?? connectClient;
  const admin = adminCredentials(env, deps.readEnvLocal);
  const client = await connect({ ...admin, database: guard.DATABASE });
  const password = crypto.randomBytes(32).toString('hex');
  try {
    const identity = await serverIdentity(client);
    const problems = checkAdminServer(identity, guard.DATABASE);
    if (problems.length) throw new Stop(problems);
    await client.query(
      `ALTER ROLE ${guard.TEST_ROLE} LOGIN PASSWORD ${client.escapeLiteral(scramVerifier(password))}
         VALID UNTIL ${client.escapeLiteral(new Date(Date.now() + 6 * 3600_000).toISOString())}`
    );
  } finally {
    await client.end().catch(() => undefined);
  }
  const tester = await connect({ user: guard.TEST_ROLE, password, database: guard.DATABASE });
  try {
    const identity = await serverIdentity(tester);
    const problems = guard.checkServerIdentity(identity);
    if (problems.length) throw new Stop(problems);
    return { password, identity };
  } finally {
    await tester.end().catch(() => undefined);
  }
};

const SCRATCH = /^issue81_[0-9a-f]{16}$/;

/**
 * End of every run, success or not (and `--cleanup` after an interrupted
 * run): the test role can no longer log in, its sessions in the authorized
 * database end, and scratch schemas a failed suite left behind are reported
 * and dropped. Only in the verified authorized database; only schemas named
 * issue81_<16 hex> (the suites' own); nothing else is touched.
 */
const disableTestRole = async (env, deps = {}) => {
  const connect = deps.connect ?? connectClient;
  const client = await connect({ ...adminCredentials(env, deps.readEnvLocal), database: guard.DATABASE });
  try {
    const problems = checkAdminServer(await serverIdentity(client), guard.DATABASE);
    if (problems.length) throw new Stop(problems);
    await client.query(`ALTER ROLE ${guard.TEST_ROLE} NOLOGIN PASSWORD NULL`);
    await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = $1 AND usename = $2 AND pid <> pg_backend_pid()`,
      [guard.DATABASE, guard.TEST_ROLE]
    );
    const { rows } = await client.query(
      `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'issue81\\_%' ORDER BY 1`
    );
    const leftovers = rows.map((r) => r.nspname);
    for (const name of leftovers.filter((n) => SCRATCH.test(n))) await client.query(`DROP SCHEMA "${name}" CASCADE`);
    return leftovers;
  } finally {
    await client.end().catch(() => undefined);
  }
};

/** Every connection decision the guard logged; problems if any was refused or not the target. */
const evaluateGuardLog = (text) => {
  const entries = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const problems = [];
  for (const e of entries) {
    if (!e.allowed) problems.push(`Guard refused a ${e.kind} connection from ${e.suite} to ${e.host}:${e.port}${e.database ? `/${e.database}` : ''}.`);
    else if (e.kind === 'pg' && (e.database !== guard.DATABASE || e.host !== guard.HOST || e.user !== guard.TEST_ROLE))
      problems.push(`Unexpected allowed connection from ${e.suite}.`);
  }
  const bySuite = {};
  for (const e of entries.filter((x) => x.kind === 'pg')) {
    const s = (bySuite[e.suite] ??= { connections: 0, targets: new Set() });
    s.connections += 1;
    s.targets.add(`${e.user}@${e.host}:${e.port}/${e.database}`);
  }
  return { entries, problems, bySuite };
};

const summarizeReport = (report) =>
  (report.testResults ?? []).map((r) => {
    const tests = r.assertionResults ?? [];
    const count = (...s) => tests.filter((t) => s.includes(t.status)).length;
    return {
      file: path.relative(ROOT, r.name).split(path.sep).join('/'),
      status: r.status,
      passed: count('passed'),
      failed: count('failed'),
      skipped: count('pending', 'skipped', 'todo', 'disabled'),
      message: r.status === 'failed' && !tests.length ? (r.message ?? '').split('\n').find((l) => l.trim()) ?? '' : '',
    };
  });

const runTests = async (env, jestArgs, evidenceDir) => {
  const { password, identity } = await prepare(env);
  console.log(
    `Verified target: ${identity.database} at ${identity.address}:${identity.port}, PostgreSQL ${identity.version}, ` +
      `as ${identity.user} (superuser=${identity.superuser}, createdb=${identity.createdb}, createrole=${identity.createrole}), owner=${identity.owner}.`
  );
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'childbex-81-'));
  const reportFile = path.join(outDir, 'jest-report.json');
  const guardLog = path.join(outDir, 'guard.jsonl');
  fs.writeFileSync(guardLog, '');
  let jest;
  let leftovers = [];
  try {
    jest = spawnSync(
      process.execPath,
      [
        require.resolve('nx/bin/nx'),
        'run',
        'be:test',
        '--skip-nx-cache',
        '--outputStyle=stream',
        '--ci',
        '--runInBand',
        '--json',
        `--outputFile=${reportFile}`,
        // Absolute: the inferred Nx Jest target runs from apps/be.
        `--setupFilesAfterEnv=${path.join(ROOT, 'scripts', 'issue81-jest-db-guard.js')}`,
        ...jestArgs,
      ],
      {
        cwd: ROOT,
        stdio: 'inherit',
        env: guard.sanitizedEnv(process.env, { password, guardLog }),
        // A hung suite must never keep the test role enabled: hard stop.
        timeout: 45 * 60_000,
        killSignal: 'SIGKILL',
      }
    );
  } finally {
    leftovers = await disableTestRole(env);
  }
  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  } catch {
    // reported below
  }
  const guardResult = evaluateGuardLog(fs.readFileSync(guardLog, 'utf8'));
  const suites = report ? summarizeReport(report) : [];
  const problems = [...guardResult.problems];
  if (!report) problems.push(`Jest produced no report (exit code ${jest?.status}).`);
  if (jest?.error) problems.push(`Jest did not finish: ${jest.error.message}.`);
  const guarded = new Set(guardResult.entries.filter((e) => e.kind === 'installed').map((e) => e.suite));
  for (const suite of suites)
    if (!guarded.has(suite.file)) problems.push(`The connection guard was not installed in ${suite.file}.`);
  if (leftovers.length) problems.push(`Scratch schemas left behind by a suite (dropped by the runner): ${leftovers.join(', ')}.`);
  const summary = {
    target: { database: identity.database, address: identity.address, port: identity.port, version: identity.version, role: identity.user },
    jestExitCode: jest?.status ?? null,
    totals: report && {
      suites: report.numTotalTestSuites,
      passedTests: report.numPassedTests,
      failedTests: report.numFailedTests,
      skippedTests: report.numPendingTests + (report.numTodoTests ?? 0),
      runtimeErrorSuites: report.numRuntimeErrorTestSuites,
    },
    guard: {
      installedInSuites: guardResult.entries.filter((e) => e.kind === 'installed').length,
      decisions: guardResult.entries.filter((e) => e.kind !== 'installed').length,
      refused: guardResult.entries.filter((e) => !e.allowed).length,
      databaseSuites: Object.fromEntries(
        Object.entries(guardResult.bySuite).map(([s, v]) => [s, { connections: v.connections, targets: [...v.targets] }])
      ),
    },
    leftoverScratchSchemas: leftovers,
    suites,
    problems,
  };
  if (evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    fs.copyFileSync(guardLog, path.join(evidenceDir, 'guard.jsonl'));
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  console.log(JSON.stringify({ ...summary, suites: undefined }, null, 2));
  if (problems.length) throw new Stop(problems);
  return summary;
};

const selfTest = async () => {
  const assert = require('node:assert/strict');
  const ok = (problems) => assert.deepEqual(problems, []);
  // Opt-in.
  assert.match(guard.checkOptIn({}).join(), /CHILDBEX_81_DISPOSABLE=1/);
  for (const v of ['0', 'true', 'yes', ' 1', '']) assert.equal(guard.checkOptIn({ CHILDBEX_81_DISPOSABLE: v }).length, 1, v);
  ok(guard.checkOptIn({ CHILDBEX_81_DISPOSABLE: '1' }));
  // Targets: only the authorized database, host, port and role.
  const good = { host: '127.0.0.1', port: 5432, database: 'childbex_81_disposable', user: 'childbex_81_tester' };
  ok(guard.checkTarget(good));
  for (const database of [
    'childbex_test', 'childbex_98_disposable_schema', 'devchildbex', 'childbex', 'postgres',
    'childbex_81_disposable_review', 'CHILDBEX_81_DISPOSABLE', 'childbex_81_disposable ', '', undefined,
  ])
    assert.match(guard.checkTarget({ ...good, database }).join(), /is not "childbex_81_disposable"/, String(database));
  for (const host of ['localhost', '::1', '172.20.0.1', 'db.example.org', '0.0.0.0', '', undefined])
    assert.match(guard.checkTarget({ ...good, host }).join(), /is not 127\.0\.0\.1/, String(host));
  for (const port of [5433, 0, 15432, '5431']) assert.match(guard.checkTarget({ ...good, port }).join(), /Port/, String(port));
  for (const user of ['postgres', 'admin', undefined]) assert.match(guard.checkTarget({ ...good, user }).join(), /test role/, String(user));
  assert.match(guard.checkTarget({ ...good, options: '-c role=postgres' }).join(), /startup options/);
  // URLs (e.g. an inherited TEST_DATABASE_URL) are never accepted unless exactly the target.
  ok(guard.checkUrl('postgres://childbex_81_tester:x@127.0.0.1:5432/childbex_81_disposable'));
  for (const url of [
    'postgres://u:p@127.0.0.1:5432/childbex_test',
    'postgres://u:p@127.0.0.1:5432/childbex_98_disposable_schema',
    'postgres://childbex_81_tester:x@localhost:5432/childbex_81_disposable',
    'postgres://childbex_81_tester:x@127.0.0.1:5433/childbex_81_disposable',
    'postgres://childbex_81_tester:x@127.0.0.1:5432/childbex_81_disposable?host=db.example.org',
    'postgres://childbex_81_tester:x@127.0.0.1:5432/childbex_81_disposable?options=-csearch_path%3Dpublic',
    'postgres://childbex_81_tester:x@127.0.0.1:5432/childbex_81_disposable#x',
    'postgres://childbex_81_tester:x@127.0.0.1:5432/childbex%5F81%5Fdisposable_x',
    'mysql://childbex_81_tester:x@127.0.0.1:5432/childbex_81_disposable',
    'not a url',
    '',
  ])
    assert.notDeepEqual(guard.checkUrl(url), [], url);
  // What the server reports.
  const server = {
    database: 'childbex_81_disposable', address: '127.0.0.1', port: 5432, user: 'childbex_81_tester',
    superuser: false, createdb: false, createrole: false, bypassrls: false, memberOf: [],
    owner: 'childbex_81_tester', marker: guard.MARKER, version: '17.4',
  };
  ok(guard.checkServerIdentity(server));
  ok(guard.checkServerIdentity({ ...server, address: '::1' }));
  for (const [patch, pattern] of [
    [{ database: 'childbex_test' }, /database "childbex_test"/],
    [{ address: '10.0.0.5' }, /not loopback/],
    [{ address: null }, /\(socket\)/],
    [{ port: 5433 }, /port 5433/],
    [{ user: 'postgres' }, /Connected as "postgres"/],
    [{ superuser: true }, /superuser/],
    [{ createdb: true }, /create databases/],
    [{ createrole: true }, /create roles/],
    [{ bypassrls: true }, /row security/],
    [{ memberOf: ['pg_write_all_data'] }, /inherit other roles/],
    [{ owner: 'postgres' }, /owner is "postgres"/],
    [{ marker: null }, /marker/],
    [{ marker: 'something else' }, /marker/],
    [{ version: '16.2' }, /PostgreSQL 17/],
  ])
    assert.match(guard.checkServerIdentity({ ...server, ...patch }).join(), pattern, JSON.stringify(patch));
  // The test environment: nothing inherited can redirect a connection.
  const inherited = {
    PATH: 'x', HOME: 'h',
    TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/childbex_test',
    DATABASE_URL: 'postgres://prod', DB_HOST: 'prod', DB_NAME: 'devchildbex', DB_USER: 'u', DB_PASS: 'p', DB_PORT: '1',
    PGHOST: 'prod', PGDATABASE: 'childbex_test', PGOPTIONS: '-c role=postgres', PGPASSWORD: 'p', PGSERVICE: 's',
    pghost: 'lower', CHILDBEX_99_DISPOSABLE: '1', CHILDBEX_98_BACKFILL_DISPOSABLE: '1', childbex_future_disposable: '1', CHILDBEX_81_RUNNER: 'x', CHILDBEX_81_ADMIN_USER: 'a', CHILDBEX_81_ADMIN_PASSWORD: 'p', NX_LOAD_DOT_ENV_FILES: 'true', CHILDBEX_81_DISPOSABLE: '0',
  };
  const env = guard.sanitizedEnv(inherited, { password: 'secret', guardLog: '/tmp/g' });
  assert.equal(env.PATH, 'x');
  for (const name of ['TEST_DATABASE_URL', 'DATABASE_URL', 'DB_PORT', 'PGHOST', 'PGDATABASE', 'PGOPTIONS', 'PGPASSWORD', 'PGSERVICE', 'pghost', 'CHILDBEX_99_DISPOSABLE', 'CHILDBEX_98_BACKFILL_DISPOSABLE', 'childbex_future_disposable', 'CHILDBEX_81_ADMIN_USER', 'CHILDBEX_81_ADMIN_PASSWORD'])
    assert.equal(env[name], undefined, name);
  assert.deepEqual(
    [env.DB_HOST, env.DB_NAME, env.DB_USER, env.DB_PASS, env.NX_LOAD_DOT_ENV_FILES, env.CHILDBEX_81_DISPOSABLE, env.CHILDBEX_81_RUNNER],
    ['127.0.0.1', 'childbex_81_disposable', 'childbex_81_tester', 'secret', 'false', '1', 'verified']
  );
  // Sockets: PostgreSQL only on 127.0.0.1; nothing non-local.
  ok(guard.checkSocket({ host: '127.0.0.1', port: 5432 }));
  ok(guard.checkSocket({ host: '127.0.0.1', port: 40123 }));
  ok(guard.checkSocket({ host: 'localhost', port: 40123 }));
  for (const t of [{ host: 'localhost', port: 5432 }, { host: '172.20.0.1', port: 5432 }, { host: 'db.example.org', port: 443 }, { port: 5432 }])
    assert.notDeepEqual(guard.checkSocket(t), [], JSON.stringify(t));
  assert.deepEqual(guard.socketTarget([5432, '10.0.0.1']), { host: '10.0.0.1', port: 5432 });
  assert.deepEqual(guard.socketTarget([{ host: 'h', port: 1 }]), { host: 'h', port: 1 });
  assert.equal(guard.socketTarget(['\\\\.\\pipe\\x']), null);
  // The installed guard refuses real pg clients before any network activity.
  const pg = require('pg');
  const net = require('node:net');
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'childbex-81-selftest-')), 'g.jsonl');
  guard.installConnectionGuard({ pg, net, fs, log, suite: 'self-test' });
  for (const config of [
    { host: '127.0.0.1', port: 5432, database: 'childbex_test', user: 'childbex_81_tester', password: 'x' },
    { host: '127.0.0.1', port: 5432, database: 'childbex_98_disposable_schema', user: 'childbex_81_tester', password: 'x' },
    { host: '127.0.0.1', port: 5432, database: 'childbex_81_disposable', user: 'postgres', password: 'x' },
    { host: 'localhost', port: 5432, database: 'childbex_81_disposable', user: 'childbex_81_tester', password: 'x' },
    { connectionString: 'postgres://childbex_81_tester:x@127.0.0.1:5432/childbex_test' },
  ]) {
    const client = new pg.Client(config);
    await assert.rejects(client.connect(), (e) => e.code === 'CHILDBEX_81_GUARD', JSON.stringify({ ...config, password: undefined }));
    await new Promise((resolve) => new pg.Client(config).connect((e) => { assert.equal(e?.code, 'CHILDBEX_81_GUARD'); resolve(); }));
  }
  assert.throws(() => net.connect(5432, '172.20.0.1'), (e) => e.code === 'CHILDBEX_81_GUARD');
  assert.throws(() => net.connect({ host: 'db.example.org', port: 443 }), (e) => e.code === 'CHILDBEX_81_GUARD');
  const logged = evaluateGuardLog(fs.readFileSync(log, 'utf8'));
  assert.equal(logged.entries.filter((e) => !e.allowed).length, 12);
  assert.ok(logged.entries.every((e) => JSON.stringify(e).indexOf('"x"') === -1), 'no password in the guard log');
  assert.ok(logged.problems.length >= 12);
  // A log with only authorized connections has no problems.
  ok(evaluateGuardLog(`${JSON.stringify({ suite: 's', kind: 'pg', host: '127.0.0.1', port: 5432, database: 'childbex_81_disposable', user: 'childbex_81_tester', allowed: true })}\n`).problems);
  // The runner refuses before any connection: no opt-in, or no credentials.
  const neverConnect = async () => assert.fail('must not connect');
  await assert.rejects(prepare({}, { connect: neverConnect }), /CHILDBEX_81_DISPOSABLE=1/);
  await assert.rejects(create({ CHILDBEX_81_DISPOSABLE: 'true' }, { connect: neverConnect }), /CHILDBEX_81_DISPOSABLE=1/);
  await assert.rejects(prepare({ CHILDBEX_81_DISPOSABLE: '1' }, { connect: neverConnect, readEnvLocal: () => 'PORT=1\n' }), /No local administrator/);
  // The runner connects only to the constant target, whatever the environment says.
  const seen = [];
  const fakeServer = (identity) => async (config) => {
    seen.push({ database: config.database, user: config.user });
    return {
      query: async (sql) => (/current_database\(\)/.test(sql) ? { rows: [identity(config)] } : { rows: [] }),
      escapeLiteral: (s) => `'${s.replace(/'/g, "''")}'`,
      end: async () => undefined,
    };
  };
  const hostile = {
    CHILDBEX_81_DISPOSABLE: '1', CHILDBEX_81_ADMIN_USER: 'admin', CHILDBEX_81_ADMIN_PASSWORD: 'pw',
    TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/childbex_test', PGDATABASE: 'childbex_test', DB_NAME: 'devchildbex',
  };
  // The server says it is another database: refused before the role is enabled.
  await assert.rejects(
    prepare(hostile, { connect: fakeServer(() => ({ ...server, database: 'childbex_test', user: 'admin', superuser: true })) }),
    /Connected to database "childbex_test"/
  );
  assert.deepEqual(seen, [{ database: 'childbex_81_disposable', user: 'admin' }]);
  // The database exists without the marker (not ours): refused.
  await assert.rejects(prepare(hostile, { connect: fakeServer(() => ({ ...server, user: 'admin', marker: null })) }), /marker/);
  // --create never overwrites an existing database.
  const existing = async (config) => ({
    query: async (sql) =>
      /current_database\(\)/.test(sql)
        ? { rows: [{ ...server, database: config.database, user: 'admin', superuser: true }] }
        : /FROM pg_database WHERE datname/.test(sql)
          ? { rows: [{ '?column?': 1 }] }
          : assert.fail(`unexpected statement after the existence check: ${sql}`),
    escapeLiteral: (s) => `'${s}'`,
    end: async () => undefined,
  });
  await assert.rejects(create(hostile, { connect: existing }), (e) => e.exitCode === 2 && /already exists/.test(e.message));
  // SCRAM verifier format (RFC 7677 test vector shape; the password never appears).
  const verifier = scramVerifier('pencil', Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'));
  assert.equal(verifier, 'SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=');
  console.log('issue81-postgres-runner self-test: OK');
};

const main = async () => {
  const args = process.argv.slice(2);
  const split = args.indexOf('--');
  const own = split === -1 ? args : args.slice(0, split);
  const jestArgs = split === -1 ? [] : args.slice(split + 1);
  const evidenceAt = own.indexOf('--evidence');
  const evidenceDir = evidenceAt === -1 ? null : path.resolve(own[evidenceAt + 1]);
  if (own.includes('--self-test')) return selfTest();
  if (own.includes('--create')) return create(process.env);
  if (own.includes('--check')) {
    const { identity } = await prepare(process.env);
    const leftovers = await disableTestRole(process.env);
    console.log(JSON.stringify({ verified: { ...identity }, leftoverScratchSchemas: leftovers }, null, 2));
    return;
  }
  if (own.includes('--run')) return runTests(process.env, jestArgs, evidenceDir);
  if (own.includes('--cleanup')) {
    const optIn = guard.checkOptIn(process.env);
    if (optIn.length) throw new Stop(optIn);
    const leftovers = await disableTestRole(process.env);
    console.log(JSON.stringify({ testRole: 'NOLOGIN', droppedScratchSchemas: leftovers }, null, 2));
    return;
  }
  throw new Stop(['Usage: --self-test | --create | --check | --cleanup | --run [--evidence <dir>] [-- <jest args>]']);
};

if (require.main === module) {
  main().catch((error) => {
    const problems = error instanceof Stop ? error.problems : [error.code ?? '', error.message].filter(Boolean);
    console.error(['### Issue #81 PostgreSQL runner: REFUSED/FAILED', ...problems.map((p) => `- ${p}`)].join('\n'));
    process.exit(error instanceof Stop ? error.exitCode : 1);
  });
}

module.exports = { adminCredentials, scramVerifier, evaluateGuardLog, prepare, create };
