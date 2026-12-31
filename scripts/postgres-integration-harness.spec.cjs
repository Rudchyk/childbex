'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const os = require('node:os');
const policy = require('./postgres-test-target.cjs');
const network = require('./issue81-postgres-guard.js');
const {
  REQUIRED_SUITES,
  DIAGNOSTIC_SUITES,
  discoverSuites,
  inventoryProblems,
} = require('./postgres-integration-inventory.cjs');
const { evaluateRun } = require('./postgres-integration-verdict.cjs');
const { acquireRunLock } = require('./postgres-integration-lock.cjs');
const gate = require('./postgres-integration-gate.js');

const ROOT = path.resolve(__dirname, '..');
const URL =
  'postgres://childbex_test_runner:synthetic@127.0.0.1:5432/childbex_test';
const validEnv = () => ({
  CHILDBEX_TEST_RUN_AUTH: '1',
  TEST_DATABASE_URL: URL,
});
const validIdentity = () => ({
  database: 'childbex_test',
  address: '127.0.0.1',
  port: 5432,
  version: '17.4',
  user: policy.TEST_ROLE,
  superuser: false,
  createdb: false,
  createrole: false,
  replication: false,
  bypassrls: false,
  inherit: false,
  memberOf: [],
  owner: 'postgres',
  marker: policy.DATABASE_MARKER,
  canConnect: true,
  canCreateSchema: true,
  publicAccess: false,
  otherAccessibleSchemas: [],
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
  numPendingTestSuites: 0,
  numTotalTests: results.reduce((n, r) => n + r.assertionResults.length, 0),
  numPassedTests: results.reduce(
    (n, r) =>
      n + r.assertionResults.filter((t) => t.status === 'passed').length,
    0
  ),
  numFailedTests: results.reduce(
    (n, r) =>
      n + r.assertionResults.filter((t) => t.status === 'failed').length,
    0
  ),
  numPendingTests: results.reduce(
    (n, r) =>
      n + r.assertionResults.filter((t) => t.status === 'pending').length,
    0
  ),
  numTodoTests: results.reduce(
    (n, r) => n + r.assertionResults.filter((t) => t.status === 'todo').length,
    0
  ),
  numFailedTestSuites: 0,
  numRuntimeErrorTestSuites: 0,
});
const goodRun = (overrides = {}) => ({
  report: report(),
  root: ROOT,
  runner: { status: 0, signal: null, error: null },
  guard: {
    installed: [...REQUIRED_SUITES],
    connected: [...REQUIRED_SUITES],
    problems: [],
  },
  cleanup: { ok: true, schemas: [], sessions: [] },
  ...overrides,
});

test('target policy accepts only the explicit role, database, host, port and authorization', () => {
  assert.deepEqual(policy.checkAuthorizedEnvironment(validEnv(), null), []);
  const ipv6 = URL.replace('127.0.0.1', '[::1]');
  assert.deepEqual(
    policy.checkAuthorizedEnvironment(
      {
        CHILDBEX_TEST_RUN_AUTH: '1',
        TEST_DATABASE_URL: ipv6,
      },
      null
    ),
    []
  );
  const childEnv = policy.sanitizeSuiteEnv({}, ipv6, null, '0123456789abcdef');
  assert.equal(childEnv.DB_HOST, '::1');
  assert.deepEqual(policy.checkSuiteEnvironment(childEnv, null), []);
  for (const [change, pattern] of [
    [{ CHILDBEX_TEST_RUN_AUTH: undefined }, /RUN_AUTH/],
    [
      {
        TEST_DATABASE_URL: URL.replace(
          ':5432/childbex_test',
          ':5432/production'
        ),
      },
      /database/,
    ],
    [
      { TEST_DATABASE_URL: URL.replace('127.0.0.1', 'db.example.org') },
      /local server/,
    ],
    [{ TEST_DATABASE_URL: URL.replace(':5432/', ':5433/') }, /port 5432/],
    [
      { TEST_DATABASE_URL: URL.replace(policy.TEST_ROLE, 'postgres') },
      /unprivileged role/,
    ],
    [{ TEST_DATABASE_URL: URL + '?host=db.example.org' }, /query parameters/],
    [{ PGHOST: 'db.example.org' }, /PGHOST/],
    [{ DATABASE_URL: URL }, /DATABASE_URL/],
    [{ DB_USER: 'postgres' }, /DB_USER/],
    [{ NODE_OPTIONS: '--require malicious.js' }, /NODE_OPTIONS/],
    [{ CHILDBEX_81_DISPOSABLE: '1' }, /CHILDBEX_81_DISPOSABLE/],
  ]) {
    const env = { ...validEnv(), ...change };
    assert.match(
      policy.checkAuthorizedEnvironment(env, null).join(' '),
      pattern
    );
  }
  assert.deepEqual(
    policy.checkAuthorizedEnvironment(
      {
        ...validEnv(),
        CHILDBEX_TEST_WSL_HOST: '172.24.128.1',
        TEST_DATABASE_URL: URL.replace('127.0.0.1', '172.24.128.1'),
      },
      '172.24.128.1'
    ),
    []
  );
  assert.match(
    policy.checkAuthorizedEnvironment(validEnv(), '172.24.128.1').join(' '),
    /WSL_HOST/
  );
  assert.match(
    policy
      .checkAuthorizedEnvironment(
        {
          ...validEnv(),
          CHILDBEX_TEST_WSL_HOST: '172.24.128.2',
        },
        '172.24.128.1'
      )
      .join(' '),
    /WSL_HOST/
  );
});

test('server identity requires exact 17.4, protected marker and least-privilege role', () => {
  assert.deepEqual(policy.checkServerAuthorization(validIdentity(), null), []);
  for (const [change, pattern] of [
    [{ database: 'childbex' }, /database/],
    [{ address: '192.0.2.1' }, /approved host/],
    [{ port: 5433 }, /port/],
    [{ version: '17.5' }, /exactly 17.4/],
    [{ marker: null }, /marker/],
    [{ user: 'postgres' }, /wrong test role/],
    [{ superuser: true }, /superuser/],
    [{ createdb: true }, /createdb/],
    [{ createrole: true }, /createrole/],
    [{ replication: true }, /replication/],
    [{ bypassrls: true }, /bypassrls/],
    [{ inherit: true }, /inherit/],
    [{ memberOf: ['admin'] }, /membership/],
    [{ owner: policy.TEST_ROLE }, /separate administrator/],
    [{ publicAccess: true }, /public schema/],
    [{ otherAccessibleSchemas: ['clinical'] }, /unauthorized existing schema/],
  ])
    assert.match(
      policy
        .checkServerAuthorization({ ...validIdentity(), ...change }, null)
        .join(' '),
      pattern
    );
});

test('refusal happens before an injected connector can open a socket', async () => {
  let connected = 0;
  const connector = () => {
    connected += 1;
    throw Error('network reached');
  };
  await assert.rejects(
    gate.run(
      {
        ...validEnv(),
        TEST_DATABASE_URL: URL.replace(
          ':5432/childbex_test',
          ':5432/production'
        ),
      },
      {
        gateway: null,
        connect: connector,
        discoverSuites: () => [...REQUIRED_SUITES, ...DIAGNOSTIC_SUITES],
      }
    ),
    /childbex_test/
  );
  assert.equal(connected, 0);
  const client = {
    query: async (sql) => {
      assert.equal(sql, policy.IDENTITY_SQL);
      return { rows: [{ ...validIdentity(), marker: 'wrong' }] };
    },
    end: async () => undefined,
  };
  await assert.rejects(
    gate.run(validEnv(), {
      gateway: null,
      connect: async () => client,
      discoverSuites: () => [...REQUIRED_SUITES, ...DIAGNOSTIC_SUITES],
      launchJest: () => assert.fail('must not launch'),
    }),
    /marker/
  );
});

test('the actual #81 pre-socket guard rejects wrong pg and socket targets', async () => {
  let pgCalls = 0;
  let socketCalls = 0;
  class Client {
    constructor(config) {
      Object.assign(this, config);
      this.connectionParameters = { options: config.options };
      delete this.options;
    }
    connect() {
      pgCalls += 1;
      return Promise.resolve();
    }
  }
  class Socket {
    connect() {
      socketCalls += 1;
      return this;
    }
  }
  network.installConnectionGuard({
    pg: { Client },
    net: { Socket },
    fs: {},
    log: null,
    suite: REQUIRED_SUITES[0],
    targetCheck: (config) => policy.checkSuiteConnection(config, '127.0.0.1'),
    socketCheck: (config) => policy.checkSuiteSocket(config, '127.0.0.1'),
    refuseSocketPath: true,
  });
  const schema = 'childbex_scratch_review_0123456789abcdef';
  const good = {
    host: '127.0.0.1',
    port: 5432,
    database: 'childbex_test',
    user: policy.TEST_ROLE,
    options: `-c search_path=${schema} -c application_name=${schema}`,
  };
  await new Client(good).connect();
  assert.equal(pgCalls, 1);
  await assert.rejects(
    new Client({ ...good, database: 'production' }).connect(),
    /guard refused/
  );
  await assert.rejects(
    new Client({ ...good, options: '-c search_path=public' }).connect(),
    /guard refused/
  );
  assert.equal(pgCalls, 1);
  assert.throws(
    () => new Socket().connect({ host: 'db.example.org', port: 5432 }),
    /guard refused/
  );
  assert.throws(
    () => new Socket().connect('/var/run/postgresql/.s.PGSQL.5432'),
    /guard refused/
  );
  assert.equal(socketCalls, 0);
  class ReloadedClient {
    constructor(config) {
      Object.assign(this, config);
      this.connectionParameters = { options: config.options };
    }
    connect() {
      pgCalls += 1;
      return Promise.resolve();
    }
  }
  network.installConnectionGuard({
    pg: { Client: ReloadedClient },
    net: { Socket },
    fs: {},
    log: null,
    suite: REQUIRED_SUITES[0],
    installationKind: 'reinstalled',
    targetCheck: (config) => policy.checkSuiteConnection(config, '127.0.0.1'),
    socketCheck: (config) => policy.checkSuiteSocket(config, '127.0.0.1'),
    refuseSocketPath: true,
  });
  await assert.rejects(
    new ReloadedClient({ ...good, database: 'production' }).connect(),
    /guard refused/
  );
  await new ReloadedClient(good).connect();
  assert.equal(pgCalls, 2);
});

test('one canonical inventory contains #81, all #98/#99 and the resolved specs', () => {
  assert.equal(REQUIRED_SUITES.length, 23);
  assert.equal(discoverSuites(ROOT).length, 25);
  assert.deepEqual(inventoryProblems(discoverSuites(ROOT)), []);
  for (const file of REQUIRED_SUITES) {
    assert.ok(REQUIRED_SUITES.includes(file));
    assert.match(
      inventoryProblems([
        ...DIAGNOSTIC_SUITES,
        ...REQUIRED_SUITES.filter((item) => item !== file),
      ]).join(' '),
      /missing/
    );
  }
  assert.match(
    inventoryProblems([
      ...DIAGNOSTIC_SUITES,
      ...REQUIRED_SUITES,
      REQUIRED_SUITES[0],
    ]).join(' '),
    /duplicated/
  );
  assert.match(
    inventoryProblems([
      ...REQUIRED_SUITES,
      ...DIAGNOSTIC_SUITES,
      'apps/be/src/unknown.integration.spec.ts',
    ]).join(' '),
    /not classified/
  );
});

test('guard evidence requires one install and a guarded connection per suite', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'childbex-guard-test-'));
  const file = path.join(dir, 'guard.jsonl');
  const lines = REQUIRED_SUITES.flatMap((suiteName) => [
    { suite: suiteName, kind: 'installed', allowed: true },
    {
      suite: suiteName,
      kind: 'pg',
      allowed: true,
      host: '127.0.0.1',
      port: 5432,
      database: policy.TEST_DATABASE,
      user: policy.TEST_ROLE,
    },
  ]);
  lines.push({ suite: REQUIRED_SUITES[0], kind: 'reinstalled', allowed: true });
  try {
    writeFileSync(
      file,
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
    );
    const good = gate.guardEvidence(file, '127.0.0.1');
    assert.deepEqual(good.problems, []);
    assert.equal(good.connected.length, 23);
    writeFileSync(
      file,
      `${[
        ...lines,
        {
          suite: REQUIRED_SUITES[0],
          kind: 'tcp',
          allowed: true,
          host: 'db.example.org',
          port: 5432,
        },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n')}\n`
    );
    assert.match(
      gate.guardEvidence(file, '127.0.0.1').problems.join(' '),
      /refused a socket/
    );
    writeFileSync(
      file,
      `${lines
        .slice(1)
        .map((line) => JSON.stringify(line))
        .join('\n')}\n`
    );
    assert.match(
      gate.guardEvidence(file, '127.0.0.1').problems.join(' '),
      /missing or duplicated/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('complete synthetic mandatory evidence passes and every F-1 failure fails', () => {
  assert.deepEqual(evaluateRun(goodRun()).problems, []);
  const missing = report(REQUIRED_SUITES.slice(1).map((file) => suite(file)));
  assert.match(
    evaluateRun(goodRun({ report: missing })).problems.join(' '),
    /did not run/
  );
  const skipped = report(
    REQUIRED_SUITES.map((file) => suite(file, ['pending']))
  );
  assert.match(
    evaluateRun(goodRun({ report: skipped })).problems.join(' '),
    /skipped/
  );
  const oneSkipped = report(
    REQUIRED_SUITES.map((file, i) =>
      suite(file, i ? ['passed'] : ['passed', 'todo'])
    )
  );
  assert.match(
    evaluateRun(goodRun({ report: oneSkipped })).problems.join(' '),
    /skipped/
  );
  const zero = report(REQUIRED_SUITES.map((file) => suite(file, [])));
  assert.match(
    evaluateRun(goodRun({ report: zero })).problems.join(' '),
    /zero tests/
  );
  const duplicate = report([
    ...REQUIRED_SUITES.map((file) => suite(file)),
    suite(REQUIRED_SUITES[0]),
  ]);
  assert.match(
    evaluateRun(goodRun({ report: duplicate })).problems.join(' '),
    /Duplicate/
  );
  const unexpected = report([
    ...REQUIRED_SUITES.map((file) => suite(file)),
    suite('apps/be/src/extra.integration.spec.ts'),
  ]);
  assert.match(
    evaluateRun(goodRun({ report: unexpected })).problems.join(' '),
    /Unexpected/
  );
  assert.match(
    evaluateRun(goodRun({ report: {} })).problems.join(' '),
    /no suite results/
  );
  const badCounters = report();
  badCounters.numTotalTests += 1;
  assert.match(
    evaluateRun(goodRun({ report: badCounters })).problems.join(' '),
    /inconsistent/
  );
  const failed = report();
  failed.testResults[0].status = 'failed';
  assert.match(
    evaluateRun(goodRun({ report: failed })).problems.join(' '),
    /suite status/
  );
  assert.match(
    evaluateRun(goodRun({ runner: { status: 1 } })).problems.join(' '),
    /process failed/
  );
  assert.match(
    evaluateRun(
      goodRun({ runner: { status: null, signal: 'SIGKILL' } })
    ).problems.join(' '),
    /interrupted/
  );
  assert.match(
    evaluateRun(
      goodRun({ cleanup: { ok: false, schemas: [], sessions: [] } })
    ).problems.join(' '),
    /cleanup/
  );
  assert.match(
    evaluateRun(
      goodRun({
        cleanup: { ok: true, schemas: [{ name: 'leftover' }], sessions: [] },
      })
    ).problems.join(' '),
    /remain/
  );
  assert.match(
    evaluateRun(
      goodRun({ cleanup: { ok: true, schemas: [], sessions: [{ pid: 3 }] } })
    ).problems.join(' '),
    /remain/
  );
  assert.match(
    evaluateRun(
      goodRun({ guard: { installed: [], connected: [], problems: [] } })
    ).problems.join(' '),
    /not installed/
  );
  assert.match(
    evaluateRun(
      goodRun({
        guard: {
          installed: [...REQUIRED_SUITES],
          connected: [],
          problems: [],
        },
      })
    ).problems.join(' '),
    /No guarded PostgreSQL connection/
  );
});

test('run lock refuses overlap, detects lost ownership and releases only its own lock', async () => {
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('pg_try_advisory_lock'))
        return { rows: [{ locked: true }] };
      if (sql.includes('pg_locks')) return { rows: [{ count: 1 }] };
      if (sql.includes('pg_advisory_unlock'))
        return { rows: [{ unlocked: true }] };
      assert.fail(sql);
    },
  };
  const lock = await acquireRunLock(client);
  await lock.assertOwned();
  await lock.release();
  await assert.rejects(lock.assertOwned(), /released/);
  await assert.rejects(lock.release(), /already released/);
  assert.equal(
    calls.filter((sql) => sql.includes('pg_advisory_unlock')).length,
    1
  );
  await assert.rejects(
    acquireRunLock({ query: async () => ({ rows: [{ locked: false }] }) }),
    /Another/
  );
  const lost = await acquireRunLock({
    query: async (sql) =>
      sql.includes('pg_try')
        ? { rows: [{ locked: true }] }
        : { rows: [{ count: 0 }] },
  });
  await assert.rejects(lost.assertOwned(), /ownership changed/);
});

test('the live Jest launcher interrupts a child when run-lock ownership is lost', async () => {
  const child = new EventEmitter();
  const signals = [];
  child.kill = (signal) => {
    signals.push(signal);
    queueMicrotask(() => child.emit('close', null, signal));
    return true;
  };
  const result = await gate.launchJest(
    '/tmp/synthetic-jest-result.json',
    {},
    {
      assertOwned: async () => {
        throw Error('connection closed');
      },
    },
    () => child,
    1
  );
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(result.status, null);
  assert.equal(result.signal, 'SIGTERM');
  assert.match(result.error.message, /run lock lost/);
});
