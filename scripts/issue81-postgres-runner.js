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
 *   6. fails if the guard refused or saw any connection to another target;
 *   7. (81.2c) fails on any Jest failure: a nonzero exit, a signal, a failed
 *      or unrunnable suite, a failed test, no report or no suite at all;
 *   8. (81.2c) holds a run lock for the whole run, so concurrent runners
 *      cannot change each other's credentials, sessions or scratch schemas;
 *   9. (81.2c) disables the test role after every failure once the lock is
 *      held (administrator checks, enabling, verification, launch, Jest);
 *  10. (81.2c) accepts only --testPathPatterns=… and --testNamePattern=… as
 *      forwarded Jest arguments, so nothing can replace the guard.
 *
 * Usage (credentials never on the command line):
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --create
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --check
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --cleanup   (after an interrupted run)
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run [--evidence <dir>] [-- --testPathPatterns=<p> --testNamePattern=<p>]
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

/**
 * Phase 81.2c (F15): one runner at a time. A session-level advisory lock in
 * the authorized database, held by an administrator connection for the whole
 * run (or check / cleanup). A second runner stops before it changes anything,
 * so it can neither reset the test role's password nor end another run's
 * sessions or drop its scratch schemas. The lock ends with the connection,
 * also when the runner dies.
 */
const RUN_LOCK_KEY = 81_081_081;

const acquireRunLock = async (env, deps = {}) => {
  const connect = deps.connect ?? connectClient;
  const client = await connect({ ...adminCredentials(env, deps.readEnvLocal), database: guard.DATABASE });
  try {
    const problems = checkAdminServer(await serverIdentity(client), guard.DATABASE);
    if (problems.length) throw new Stop(problems);
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [RUN_LOCK_KEY]);
    if (!rows[0] || rows[0].locked !== true)
      throw new Stop(['Another #81 runner is using the authorized database: stopping, nothing was changed.'], 3);
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
  return { release: () => client.end().catch(() => undefined) };
};

/**
 * Phase 81.2c (F15): forwarded Jest arguments are allow-listed. Only test
 * selection is accepted, in `--name=value` form, with a value that cannot be
 * split into another option by a shell. Anything else (setup files, config,
 * environment, runner, transform, module mapping, …) could disable or replace
 * the connection guard and is refused before the test role is enabled.
 */
const JEST_ARG = /^--(testPathPatterns|testNamePattern)=[A-Za-z0-9._/:-]+$/;
const checkJestArgs = (args) =>
  args.filter((arg) => !JEST_ARG.test(arg)).map((arg) => `Forwarded Jest argument not allowed: ${JSON.stringify(arg)}.`);

/**
 * Phase 81.2c (F15): every way the test process can fail is a runner failure;
 * passing guard checks never override it.
 */
const jestProblems = (jest, report) => {
  const problems = [];
  if (!jest) problems.push('Jest was not started.');
  else {
    if (jest.error) problems.push(`Jest did not finish: ${jest.error.message}.`);
    if (jest.signal) problems.push(`Jest was terminated by ${jest.signal}.`);
    if (jest.status !== 0) problems.push(`Jest exited with status ${jest.status}.`);
  }
  if (!report) problems.push('Jest produced no report.');
  else {
    if (report.success !== true) problems.push('Jest reported the run as unsuccessful.');
    if (report.numFailedTests) problems.push(`${report.numFailedTests} test(s) failed.`);
    if (report.numFailedTestSuites) problems.push(`${report.numFailedTestSuites} test suite(s) failed.`);
    if (report.numRuntimeErrorTestSuites) problems.push(`${report.numRuntimeErrorTestSuites} test suite(s) could not run.`);
    if (!report.numTotalTestSuites) problems.push('No test suite ran.');
  }
  return problems;
};

const spawnJest = (jestArgs, { reportFile, password, guardLog }) =>
  spawnSync(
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

/**
 * Runs `work` under the run lock and always ends with the test role disabled
 * (NOLOGIN, sessions ended, scratch schemas dropped), whatever failed: the
 * administrator checks, enabling the role, verifying the test role's
 * connection, preparing the run, or Jest. A cleanup failure is reported
 * together with the original failure, never instead of it.
 */
const withTestRole = async (env, deps, work) => {
  const lock = await (deps.acquireRunLock ?? acquireRunLock)(env, deps);
  let outcome;
  let failure;
  let leftovers = [];
  let cleanupFailure;
  try {
    outcome = await work();
  } catch (error) {
    failure = error;
  } finally {
    try {
      leftovers = await (deps.disableTestRole ?? disableTestRole)(env, deps);
    } catch (error) {
      cleanupFailure = error;
    }
    await lock.release();
  }
  const cleanupProblems = cleanupFailure ? [`Cleanup failed: ${cleanupFailure.message}`] : [];
  if (failure) {
    const problems = failure instanceof Stop ? failure.problems : [failure.message];
    throw new Stop([...problems, ...cleanupProblems], failure instanceof Stop ? failure.exitCode : 1);
  }
  // The caller reports these with its own results (never instead of them).
  return { outcome, leftovers, cleanupProblems };
};

/** For --check and --cleanup: a cleanup failure is the result. */
const withTestRoleStrict = async (env, deps, work) => {
  const result = await withTestRole(env, deps, work);
  if (result.cleanupProblems.length) throw new Stop(result.cleanupProblems);
  return result;
};

const runTests = async (env, jestArgs, evidenceDir, deps = {}) => {
  const argProblems = checkJestArgs(jestArgs);
  if (argProblems.length) throw new Stop(argProblems);
  const optIn = guard.checkOptIn(env);
  if (optIn.length) throw new Stop(optIn);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'childbex-81-'));
  const reportFile = path.join(outDir, 'jest-report.json');
  const guardLog = path.join(outDir, 'guard.jsonl');
  try {
    const { outcome, leftovers, cleanupProblems } = await withTestRole(env, deps, async () => {
      const { password, identity } = await (deps.prepare ?? prepare)(env, deps);
      if (!deps.quiet) console.log(
        `Verified target: ${identity.database} at ${identity.address}:${identity.port}, PostgreSQL ${identity.version}, ` +
          `as ${identity.user} (superuser=${identity.superuser}, createdb=${identity.createdb}, createrole=${identity.createrole}), owner=${identity.owner}.`
      );
      fs.writeFileSync(guardLog, '');
      const jest = (deps.spawnJest ?? spawnJest)(jestArgs, { reportFile, password, guardLog });
      return { identity, jest };
    });
    const { identity, jest } = outcome;
    let report = null;
    try {
      report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    } catch {
      // reported by jestProblems
    }
    const guardResult = evaluateGuardLog(fs.readFileSync(guardLog, 'utf8'));
    const suites = report ? summarizeReport(report) : [];
    const problems = [...jestProblems(jest, report), ...guardResult.problems, ...cleanupProblems];
    const guarded = new Set(guardResult.entries.filter((e) => e.kind === 'installed').map((e) => e.suite));
    for (const suite of suites)
      if (!guarded.has(suite.file)) problems.push(`The connection guard was not installed in ${suite.file}.`);
    if (leftovers.length) problems.push(`Scratch schemas left behind by a suite (dropped by the runner): ${leftovers.join(', ')}.`);
    const summary = {
      target: { database: identity.database, address: identity.address, port: identity.port, version: identity.version, role: identity.user },
      jestExitCode: jest?.status ?? null,
      jestSignal: jest?.signal ?? null,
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
      result: problems.length ? 'FAIL' : 'PASS',
    };
    if (evidenceDir) {
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.writeFileSync(path.join(evidenceDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
      fs.copyFileSync(guardLog, path.join(evidenceDir, 'guard.jsonl'));
    }
    if (!deps.quiet) console.log(JSON.stringify({ ...summary, suites: undefined }, null, 2));
    if (problems.length) throw new Stop(problems);
    return summary;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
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
  // --- Phase 81.2c (F15) -------------------------------------------------
  // Forwarded Jest arguments: test selection only; nothing can replace the guard.
  ok(checkJestArgs(['--testPathPatterns=annotation.integration', '--testNamePattern=F14']));
  for (const arg of [
    '--setupFilesAfterEnv=x.js', '--setupFiles=x.js', '--config=other.js', '--testEnvironment=node',
    '--globalSetup=x.js', '--runner=x', '--testRunner=x', '--transform={}', '--moduleNameMapper={}',
    '--resetModules', '--injectGlobals=false', '--selectProjects=x', '--rootDir=/', '--testPathPatterns',
    '-t', 'annotation', '--testNamePattern=a b', '--testNamePattern=x --setupFiles=y',
    '--testPathPatterns=a;b', '--testPathPatterns=(a|b)', '--testPathPatterns=a&b',
  ])
    assert.equal(checkJestArgs([arg]).length, 1, arg);
  const runEnv = { CHILDBEX_81_DISPOSABLE: '1' };
  const fakeIdentity = { database: guard.DATABASE, address: '127.0.0.1', port: 5432, version: '17.4', user: guard.TEST_ROLE };
  const goodReport = {
    success: true, numTotalTestSuites: 1, numFailedTests: 0, numFailedTestSuites: 0, numRuntimeErrorTestSuites: 0,
    numPassedTests: 1, numPendingTests: 0,
    testResults: [{ name: path.join(ROOT, 'apps', 'be', 'src', 'x.spec.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] }],
  };
  const installedLine = JSON.stringify({ suite: 'apps/be/src/x.spec.ts', kind: 'installed', allowed: true });
  const writes = (status, report, { signal = null, error } = {}) => ({ reportFile, guardLog }) => {
    if (report) fs.writeFileSync(reportFile, JSON.stringify(report));
    fs.writeFileSync(guardLog, `${installedLine}\n`);
    return { status, signal, error };
  };
  const harness = (spawn, overrides = {}) => {
    const calls = [];
    return {
      calls,
      deps: {
        quiet: true,
        acquireRunLock: async () => {
          calls.push('lock');
          return { release: async () => calls.push('release') };
        },
        prepare: async () => {
          calls.push('enable');
          return { password: 'pw', identity: fakeIdentity };
        },
        disableTestRole: async () => {
          calls.push('disable');
          return [];
        },
        spawnJest: (args, files) => {
          calls.push('jest');
          return spawn(files);
        },
        ...overrides(calls),
      },
    };
  };
  const noOverrides = () => ({});
  // Control: a passing run passes, under the lock, and disables the role.
  {
    const h = harness(writes(0, goodReport), noOverrides);
    assert.equal((await runTests(runEnv, [], null, h.deps)).result, 'PASS');
    assert.deepEqual(h.calls, ['lock', 'enable', 'jest', 'disable', 'release']);
  }
  // Every Jest failure fails the run although the guard log is clean.
  for (const [label, spawn, pattern] of [
    ['nonzero exit', writes(1, goodReport), /exited with status 1/],
    ['failed test with exit 0', writes(0, { ...goodReport, success: false, numFailedTests: 1, numFailedTestSuites: 1 }), /1 test\(s\) failed/],
    ['unsuccessful report with exit 0', writes(0, { ...goodReport, success: false }), /unsuccessful/],
    ['suite that could not run', writes(0, { ...goodReport, success: false, numRuntimeErrorTestSuites: 1 }), /could not run/],
    ['killed by a signal', writes(null, null, { signal: 'SIGKILL' }), /terminated by SIGKILL/],
    ['timeout / spawn error', writes(null, null, { error: new Error('spawnSync node ETIMEDOUT') }), /did not finish/],
    ['no report', writes(0, null), /no report/],
    ['no suite ran', writes(0, { ...goodReport, numTotalTestSuites: 0, testResults: [] }), /No test suite ran/],
  ]) {
    const h = harness(spawn, noOverrides);
    await assert.rejects(runTests(runEnv, [], null, h.deps), (e) => e instanceof Stop && pattern.test(e.message), label);
    assert.deepEqual(h.calls, ['lock', 'enable', 'jest', 'disable', 'release'], label);
  }
  // Cleanup after every failure once the role may be enabled.
  for (const [label, overrides, pattern] of [
    ['verification of the test role fails', (calls) => ({ prepare: async () => { calls.push('enable'); throw new Stop(['Connected as "postgres"']); } }), /Connected as "postgres"/],
    ['pre-launch failure', () => ({ spawnJest: () => { throw new Error('spawn ENOENT'); } }), /spawn ENOENT/],
  ]) {
    const h = harness(writes(0, goodReport), overrides);
    await assert.rejects(runTests(runEnv, [], null, h.deps), pattern, label);
    assert.deepEqual(h.calls.slice(-2), ['disable', 'release'], label);
  }
  // A cleanup failure is reported together with the original failure.
  {
    const h = harness(writes(1, goodReport), () => ({ disableTestRole: async () => { throw new Error('server gone'); } }));
    await assert.rejects(runTests(runEnv, [], null, h.deps), (e) => /status 1/.test(e.message) && /Cleanup failed: server gone/.test(e.message));
    const ok2 = harness(writes(0, goodReport), () => ({ disableTestRole: async () => { throw new Error('server gone'); } }));
    await assert.rejects(runTests(runEnv, [], null, ok2.deps), /Cleanup failed: server gone/);
  }
  // A refused Jest argument stops before the lock: nothing is enabled.
  {
    const h = harness(writes(0, goodReport), noOverrides);
    await assert.rejects(runTests(runEnv, ['--setupFilesAfterEnv=noop.js'], null, h.deps), /not allowed/);
    assert.deepEqual(h.calls, []);
  }
  // The real flow against a fake server: role enabled, verification fails, role disabled again.
  const statements = [];
  const recordingServer = ({ locked = true, tester = {} } = {}) => async (config) => ({
    query: async (sql, params) => {
      statements.push(`${config.user}: ${sql.replace(/\s+/g, ' ').trim()}`);
      if (/current_database\(\)/.test(sql))
        return { rows: [config.user === guard.TEST_ROLE ? { ...server, ...tester } : { ...server, user: 'admin', superuser: true }] };
      if (/pg_try_advisory_lock/.test(sql)) {
        assert.deepEqual(params, [RUN_LOCK_KEY]);
        return { rows: [{ locked }] };
      }
      return { rows: [] };
    },
    escapeLiteral: (text) => `'${text.replace(/'/g, "''")}'`,
    end: async () => undefined,
  });
  const adminEnv = { CHILDBEX_81_DISPOSABLE: '1', CHILDBEX_81_ADMIN_USER: 'admin', CHILDBEX_81_ADMIN_PASSWORD: 'pw' };
  await assert.rejects(
    runTests(adminEnv, [], null, { quiet: true, connect: recordingServer({ tester: { superuser: true } }), spawnJest: () => assert.fail('must not launch') }),
    /superuser/
  );
  const enableAt = statements.findIndex((s) => /^admin: ALTER ROLE childbex_81_tester LOGIN/.test(s));
  const disableAt = statements.findIndex((s) => /^admin: ALTER ROLE childbex_81_tester NOLOGIN PASSWORD NULL/.test(s));
  assert.ok(enableAt >= 0 && disableAt > enableAt, 'the role is disabled after a failed verification');
  assert.ok(statements.findIndex((s) => /pg_try_advisory_lock/.test(s)) < enableAt, 'the run lock is taken first');
  // Another runner holds the lock: stop (exit 3) before any change, no cleanup of the other run.
  statements.length = 0;
  await assert.rejects(
    runTests(adminEnv, [], null, { quiet: true, connect: recordingServer({ locked: false }), spawnJest: () => assert.fail('must not launch') }),
    (e) => e instanceof Stop && e.exitCode === 3 && /Another #81 runner/.test(e.message)
  );
  assert.ok(!statements.some((s) => /ALTER ROLE|pg_terminate_backend|DROP SCHEMA/.test(s)), 'a refused runner changes nothing');
  statements.length = 0;
  await assert.rejects(withTestRole(adminEnv, { connect: recordingServer({ locked: false }) }, async () => assert.fail('must not run')), /Another #81 runner/);
  assert.ok(!statements.some((s) => /ALTER ROLE|pg_terminate_backend|DROP SCHEMA/.test(s)), '--cleanup/--check refuse during a run');
  // --- Phase 81.2d: scratch target of the legacy and #98/#99 suites -----
  const scratch = require('./issue81-scratch-target');
  const verified = { CHILDBEX_81_DISPOSABLE: '1', CHILDBEX_81_RUNNER: 'verified', DB_HOST: guard.HOST, DB_NAME: guard.DATABASE, DB_USER: guard.TEST_ROLE, DB_PASS: 'pw' };
  ok(scratch.checkEnvironment(verified));
  assert.equal(scratch.enabled({ CHILDBEX_81_DISPOSABLE: '1' }), false, 'not without the runner marker');
  for (const [label, env] of [
    ['no runner', { ...verified, CHILDBEX_81_RUNNER: undefined }],
    ['childbex_test', { ...verified, DB_NAME: 'childbex_test' }],
    ['#98 database', { ...verified, DB_NAME: 'childbex_98_disposable_schema' }],
    ['remote host', { ...verified, DB_HOST: '10.0.0.1' }],
    ['admin user', { ...verified, DB_USER: 'postgres' }],
    ['no password', { ...verified, DB_PASS: '' }],
    ['TEST_DATABASE_URL', { ...verified, TEST_DATABASE_URL: 'postgres://u:p@127.0.0.1/childbex_test' }],
    ['#98 opt-in', { ...verified, CHILDBEX_98_DISPOSABLE: '1' }],
    ['#99 opt-in', { ...verified, CHILDBEX_99_DISPOSABLE: '1' }],
  ]) {
    assert.ok(scratch.checkEnvironment(env).length > 0, label);
    await assert.rejects(scratch.createTarget(env), /scratch target refused/, label);
  }
  // Only #81 scratch schemas can be reset, pinned or dropped: never public or another suite's schema.
  assert.match(scratch.newSchemaName(), scratch.SCRATCH);
  for (const name of ['public', 'issue99_0123456789abcdef', 'issue81_0123456789ABCDEF', 'issue81_0123456789abcdef"; DROP SCHEMA public; --', ''])
    assert.throws(() => scratch.resetSql(name), /Not an #81 scratch schema/, name);
  assert.equal(scratch.resetSql('issue81_0123456789abcdef'), 'DROP SCHEMA "issue81_0123456789abcdef" CASCADE; CREATE SCHEMA "issue81_0123456789abcdef";');
  {
    const hooks = [];
    const fake = { options: {}, addHook: (name, fn) => hooks.push([name, fn]) };
    assert.throws(() => scratch.pin(fake, 'public'), /Not an #81 scratch schema/);
    scratch.pin(fake, 'issue81_0123456789abcdef');
    const sent = [];
    await hooks[0][1]({ query: async (sql) => sent.push(sql) });
    assert.deepEqual([hooks[0][0], sent, fake.options.schema], ['afterConnect', ['SET search_path TO "issue81_0123456789abcdef"'], 'issue81_0123456789abcdef']);
  }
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
    const optIn = guard.checkOptIn(process.env);
    if (optIn.length) throw new Stop(optIn);
    const { outcome, leftovers } = await withTestRoleStrict(process.env, {}, () => prepare(process.env));
    console.log(JSON.stringify({ verified: { ...outcome.identity }, leftoverScratchSchemas: leftovers }, null, 2));
    return;
  }
  if (own.includes('--run')) return runTests(process.env, jestArgs, evidenceDir);
  if (own.includes('--cleanup')) {
    const optIn = guard.checkOptIn(process.env);
    if (optIn.length) throw new Stop(optIn);
    // Under the run lock: never while another run is in progress.
    const { leftovers } = await withTestRoleStrict(process.env, {}, async () => undefined);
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

module.exports = {
  adminCredentials,
  scramVerifier,
  evaluateGuardLog,
  prepare,
  create,
  runTests,
  withTestRole,
  acquireRunLock,
  checkJestArgs,
  jestProblems,
};
