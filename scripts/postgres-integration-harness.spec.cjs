'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const {
  mkdtempSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const os = require('node:os');
const policy = require('./postgres-test-target.cjs');
const {
  REQUIRED_SUITES,
  discoverSuites,
  inventoryProblems,
} = require('./postgres-integration-inventory.cjs');
const { evaluateRun } = require('./postgres-integration-verdict.cjs');
const { acquireRunLock } = require('./postgres-integration-lock.cjs');
const gate = require('./postgres-integration-gate.js');

const ROOT = path.resolve(__dirname, '..');
const URL = 'postgres://local_test_user:synthetic@127.0.0.1:5432/childbex_test';
const env = () => ({ CHILDBEX_TEST_RUN_AUTH: '1', TEST_DATABASE_URL: URL });
const identity = () => ({
  database: 'childbex_test',
  address: '127.0.0.1',
  port: 5432,
  version: '17.4',
  user: 'local_test_user',
  superuser: false,
  createdb: false,
  createrole: false,
  replication: false,
  bypassrls: false,
  memberOf: [],
  owner: 'postgres',
  canConnect: true,
  canCreateSchema: true,
  otherOwnedDatabases: [],
});
const suite = (file, statuses = ['passed']) => ({
  name: path.join(ROOT, file),
  status: 'passed',
  startTime: 0,
  endTime: 1000,
  assertionResults: statuses.map((status) => ({ status })),
});
const report = (results = REQUIRED_SUITES.map((file) => suite(file))) => ({
  success: true,
  testResults: results,
  numTotalTestSuites: results.length,
  numPassedTestSuites: results.length,
  numFailedTestSuites: 0,
  numPendingTestSuites: 0,
  numRuntimeErrorTestSuites: 0,
  numTotalTests: results.reduce((n, r) => n + r.assertionResults.length, 0),
  numPassedTests: results.reduce(
    (n, r) =>
      n + r.assertionResults.filter((t) => t.status === 'passed').length,
    0
  ),
  numFailedTests: 0,
  numPendingTests: results.reduce(
    (n, r) =>
      n + r.assertionResults.filter((t) => t.status === 'pending').length,
    0
  ),
  numTodoTests: 0,
});
const runEvidence = (changes = {}) => ({
  report: report(),
  root: ROOT,
  runner: { status: 0, signal: null, error: null },
  cleanup: { ok: true, schemas: [], sessions: [] },
  ...changes,
});

test('target and unsafe connection settings are refused before connection', async () => {
  assert.deepEqual(policy.checkAuthorizedEnvironment(env(), null), []);
  for (const [change, pattern] of [
    [
      { TEST_DATABASE_URL: URL.replace(/\/childbex_test$/, '/production') },
      /database/,
    ],
    [
      { TEST_DATABASE_URL: URL.replace('127.0.0.1', 'db.example.org') },
      /approved local/,
    ],
    [{ TEST_DATABASE_URL: URL.replace(':5432/', ':5433/') }, /port/],
    [{ TEST_DATABASE_URL: `${URL}?host=db.example.org` }, /query parameters/],
    [{ PGHOST: 'db.example.org' }, /PGHOST/],
    [{ DATABASE_URL: URL }, /DATABASE_URL/],
    [{ DB_USER: 'postgres' }, /DB_USER/],
    [{ NODE_OPTIONS: '--require unsafe.js' }, /NODE_OPTIONS/],
  ]) {
    assert.match(
      policy
        .checkAuthorizedEnvironment({ ...env(), ...change }, null)
        .join(' '),
      pattern
    );
  }
  assert.deepEqual(
    policy.checkAuthorizedEnvironment(
      {
        ...env(),
        TEST_DATABASE_URL: URL.replace('local_test_user', 'postgres'),
      },
      null
    ),
    []
  );
  const suiteEnv = policy.sanitizeSuiteEnv({}, URL, null, '0123456789abcdef');
  assert.deepEqual(policy.checkSuiteEnvironment(suiteEnv, null), []);
  assert.match(
    policy
      .checkSuiteEnvironment({ ...suiteEnv, DB_USER: 'postgres' }, null)
      .join(' '),
    /differs/
  );
  assert.match(
    policy
      .checkSuiteEnvironment({ ...suiteEnv, PGHOST: 'db.example.org' }, null)
      .join(' '),
    /PGHOST/
  );
  assert.match(
    policy
      .checkSuiteEnvironment(
        { ...suiteEnv, PGOPTIONS: '-c search_path=public' },
        null
      )
      .join(' '),
    /Unsafe PGOPTIONS/
  );
  let connected = false;
  await assert.rejects(
    gate.run(
      {
        ...env(),
        TEST_DATABASE_URL: URL.replace(/\/childbex_test$/, '/production'),
      },
      {
        gateway: null,
        connect: () => {
          connected = true;
        },
        discoverSuites: () => REQUIRED_SUITES,
      }
    ),
    /childbex_test/
  );
  assert.equal(connected, false);
});

test('pg reads scratch startup options before a connection is opened', () => {
  const previous = process.env.PGOPTIONS;
  const schema = 'childbex_scratch_app_0123456789abcdef';
  try {
    process.env.PGOPTIONS = `-c search_path=${schema} -c application_name=${schema}`;
    const { Client } = require('pg');
    const client = new Client({ connectionString: URL });
    assert.equal(client.connectionParameters.options, process.env.PGOPTIONS);
  } finally {
    if (previous === undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS = previous;
  }
});

test('server identity enforces explicit local role and privilege boundaries', () => {
  assert.deepEqual(
    policy.checkServerAuthorization(identity(), null, 'local_test_user'),
    []
  );
  for (const [change, pattern] of [
    [{ database: 'production' }, /database/],
    [{ address: '192.0.2.1' }, /approved host/],
    [{ version: '17.5' }, /17.4/],
    [{ superuser: true }, /superuser/],
    [{ createdb: true }, /createdb/],
    [{ memberOf: ['admin'] }, /membership/],
    [{ owner: 'local_test_user' }, /separate administrator/],
    [{ otherOwnedDatabases: ['production'] }, /another database/],
  ])
    assert.match(
      policy
        .checkServerAuthorization(
          { ...identity(), ...change },
          null,
          'local_test_user'
        )
        .join(' '),
      pattern
    );
  assert.match(
    policy
      .checkServerAuthorization(
        { ...identity(), user: 'postgres', superuser: true },
        null,
        'postgres'
      )
      .join(' '),
    /superuser/
  );
});

test('the mandatory inventory contains exactly 23 suites and refuses omissions', () => {
  const found = discoverSuites(ROOT);
  assert.equal(REQUIRED_SUITES.length, 23);
  assert.deepEqual(inventoryProblems(found), []);
  assert.match(inventoryProblems(found.slice(1)).join(' '), /missing/);
  assert.match(inventoryProblems([...found, found[0]]).join(' '), /duplicated/);
  assert.match(
    inventoryProblems([...found, 'apps/be/src/extra.integration.spec.ts']).join(
      ' '
    ),
    /not classified/
  );
});

test('strict verdict refuses missing, skipped, zero-test, interrupted and incomplete cleanup', () => {
  assert.deepEqual(evaluateRun(runEvidence()).problems, []);
  assert.match(
    evaluateRun(
      runEvidence({
        report: report(REQUIRED_SUITES.slice(1).map((f) => suite(f))),
      })
    ).problems.join(' '),
    /did not run/
  );
  assert.match(
    evaluateRun(
      runEvidence({
        report: report(REQUIRED_SUITES.map((f) => suite(f, ['pending']))),
      })
    ).problems.join(' '),
    /skipped/
  );
  assert.match(
    evaluateRun(
      runEvidence({ report: report(REQUIRED_SUITES.map((f) => suite(f, []))) })
    ).problems.join(' '),
    /zero tests/
  );
  assert.match(
    evaluateRun(
      runEvidence({ runner: { status: null, signal: 'SIGKILL' } })
    ).problems.join(' '),
    /interrupted/
  );
  assert.match(
    evaluateRun(
      runEvidence({ cleanup: { ok: false, schemas: [], sessions: [] } })
    ).problems.join(' '),
    /cleanup/
  );
  assert.match(
    evaluateRun(runEvidence({ cleanup: { ok: true } })).problems.join(' '),
    /cleanup/
  );
  assert.match(
    evaluateRun(
      runEvidence({
        cleanup: { ok: true, schemas: [{ name: 'leftover' }], sessions: [] },
      })
    ).problems.join(' '),
    /remain/
  );
});

test('a local campaign lock refuses overlap and requires its owner to release', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'childbex-lock-test-'));
  try {
    const lock = acquireRunLock(root);
    assert.throws(() => acquireRunLock(root), /Campaign lock exists/);
    lock.release();
    const second = acquireRunLock(root);
    second.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('successful and failed JSON evidence is retained', async () => {
  const client = {
    query: async (sql) => {
      if (sql === policy.IDENTITY_SQL) return { rows: [identity()] };
      if (sql.includes('pg_try_advisory_lock'))
        return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock'))
        return { rows: [{ unlocked: true }] };
      if (sql.includes('pg_namespace') || sql.includes('pg_stat_activity'))
        return { rows: [] };
      throw Error(`Unexpected query: ${sql}`);
    },
    end: async () => undefined,
  };
  for (const status of [0, 1]) {
    const result = await gate.run(env(), {
      gateway: null,
      connect: async () => client,
      discoverSuites: () => REQUIRED_SUITES,
      acquireRunLock: () => ({ release: () => undefined }),
      launchJest: async (file, _env, fileName) => {
        writeFileSync(file, JSON.stringify(report([suite(fileName)])));
        return { status, signal: null, error: null };
      },
    });
    try {
      assert.equal(result.problems.length === 0, status === 0);
      assert.equal(result.rows.length, status === 0 ? 23 : 1);
      assert.ok(existsSync(path.join(result.outDir, 'jest-report.json')));
      assert.equal(
        JSON.parse(readFileSync(path.join(result.outDir, 'jest-report.json')))
          .success,
        true
      );
    } finally {
      rmSync(result.outDir, { recursive: true, force: true });
    }
  }
});

test('lock-client loss lets Jest settle, retains evidence and skips unsafe verification', async () => {
  let onError;
  let launches = 0;
  let unsafeQueries = 0;
  let stateReads = 0;
  const client = {
    query: async (sql) => {
      if (sql === policy.IDENTITY_SQL) return { rows: [identity()] };
      if (sql.includes('pg_try_advisory_lock'))
        return { rows: [{ locked: true }] };
      if (sql.includes('pg_namespace') || sql.includes('pg_stat_activity')) {
        stateReads += 1;
        return { rows: [] };
      }
      unsafeQueries += 1;
      throw Error(`Unexpected query after loss: ${sql}`);
    },
    end: async () => undefined,
  };
  const result = await gate.run(env(), {
    gateway: null,
    connect: async (_url, listener) => {
      onError = listener;
      return client;
    },
    discoverSuites: () => REQUIRED_SUITES,
    acquireRunLock: () => ({ release: () => assert.fail('lock must remain') }),
    launchJest: async (file, _env, fileName) => {
      launches += 1;
      onError(Error('synthetic socket loss'));
      writeFileSync(file, JSON.stringify(report([suite(fileName)])));
      return { status: 0, signal: null, error: null };
    },
  });
  try {
    assert.equal(launches, 1);
    assert.equal(stateReads, 2); // pre-run schema and session checks only
    assert.equal(unsafeQueries, 0); // no post-loss query or advisory unlock
    assert.equal(result.rows.length, 1);
    assert.match(result.problems.join(' '), /Gate connection lost/);
    assert.match(result.problems.join(' '), /cleanup did not complete/);
    assert.ok(existsSync(path.join(result.outDir, 'jest-report.json')));
  } finally {
    rmSync(result.outDir, { recursive: true, force: true });
  }
});
