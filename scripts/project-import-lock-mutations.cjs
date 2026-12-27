/** #101.3E.4.2G: guarded mutations in a disposable source copy. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const dotenv = require('dotenv');
const target = require('./postgres-test-target.cjs');

const root = path.resolve(__dirname, '..');
const withoutCompletionKey = (text) => {
  const start = text.indexOf(
    '    const [{ locked }] = await sequelize.query',
    text.indexOf('export const completeSeriesReview')
  );
  const end = text.indexOf('    if (\n      !(await findOwnedSeries', start);
  if (start < 0 || end < 0 || start >= end)
    throw Error('Completion key mutation anchor missing');
  return text.slice(0, start) + text.slice(end);
};
const replaceCompletion = (text, from, to) => {
  const start = text.indexOf('export const completeSeriesReview');
  if (start < 0 || !text.slice(start).includes(from))
    throw Error('Completion mutation anchor missing');
  return text.slice(0, start) + text.slice(start).replace(from, to);
};
const mutations = [
  {
    id: 'early-hierarchy-and-key',
    spec: 'publication',
    test: 'serializes actual review-complete service against publication',
    file: 'services/review.service.ts',
    marker: 'E42_EARLY_LOCK_ROLLBACK: KNOWN_ROLLBACK',
    mutate: (text) =>
      replaceCompletion(
        withoutCompletionKey(text),
        'lockHierarchy: true,',
        'lockHierarchy: false,'
      ),
  },
  {
    id: 'patient-key-share',
    spec: 'review',
    test: 'keeps ownership valid when completion precedes Patient trash',
    file: 'services/hierarchy.service.ts',
    marker: 'E42_PATIENT_SHARE_BLOCK_MISSING',
    mutate: (text) => {
      const from = 'AND "deletedAt" IS NULL FOR SHARE';
      if (!text.includes(from))
        throw Error('Patient lock mutation anchor missing');
      return text.replace(from, 'AND "deletedAt" IS NULL FOR KEY SHARE');
    },
  },
  {
    id: 'key-only',
    spec: 'review',
    test: 'fails a mixed Image-first physical writer before it can invert',
    file: 'services/review.service.ts',
    marker: 'E42_MIXED_PHYSICAL_GUARD_MISSING',
    mutate: withoutCompletionKey,
  },
  {
    id: 'shared-to-exclusive',
    spec: 'review',
    test: 'allows parallel completions for different patients under shared import locks',
    file: 'services/review.service.ts',
    marker: 'E42_PARALLEL_SHARED_HOLDERS_MISSING',
    mutate: (text) =>
      replaceCompletion(
        text,
        'pg_try_advisory_xact_lock_shared(:key)',
        'pg_try_advisory_xact_lock(:key)'
      ),
  },
];

const selectMutations = (ids) => {
  if (!ids.length) return mutations;
  if (
    ids.some((id) => !id || !mutations.some((item) => item.id === id)) ||
    new Set(ids).size !== ids.length
  )
    throw Error('Unknown, empty or repeated mutation ID');
  const selected = mutations.filter((item) => ids.includes(item.id));
  if (!selected.length) throw Error('Empty mutation inventory');
  return selected;
};

const analyze = (report, execution, mutation, phase) => {
  if (execution.error || execution.signal || execution.status === null)
    throw Error(
      `${mutation.id} ${phase}: process timeout or abnormal termination`
    );
  if (
    report.numRuntimeErrorTestSuites ||
    report.testResults?.some((suite) => suite.testExecError)
  )
    throw Error(`${mutation.id} ${phase}: setup or compilation failure`);
  const selected = (report.testResults ?? [])
    .flatMap((suite) => suite.assertionResults ?? [])
    .filter((test) => test.fullName.includes(mutation.test));
  if (selected.length !== 1)
    throw Error(
      `${mutation.id} ${phase}: expected one selected assertion, got ${selected.length}`
    );
  const test = selected[0];
  if (phase === 'baseline') {
    if (
      execution.status !== 0 ||
      report.numFailedTests ||
      test.status !== 'passed'
    )
      throw Error(`${mutation.id}: baseline assertion failed`);
    return;
  }
  const firstLine = (test.failureMessages?.[0] ?? '')
    .trimStart()
    .split('\n')[0];
  if (
    execution.status === 0 ||
    report.numFailedTests !== 1 ||
    test.status !== 'failed' ||
    firstLine !== `Error: ${mutation.marker}`
  )
    throw Error(
      `${mutation.id}: mutant survived or failed outside intended assertion`
    );
};

const selfTest = () => {
  assert.equal(selectMutations([]).length, 4);
  for (const ids of [['unknown'], [''], ['key-only', 'key-only']])
    assert.throws(() => selectMutations(ids));
  const mutation = mutations[2];
  const result = (status, line) => ({
    numRuntimeErrorTestSuites: 0,
    numFailedTests: status === 'failed' ? 1 : 0,
    testResults: [
      {
        assertionResults: [
          {
            fullName: mutation.test,
            status,
            failureMessages: line ? [line] : [],
          },
        ],
      },
    ],
  });
  analyze(result('passed'), { status: 0 }, mutation, 'baseline');
  analyze(
    result('failed', `Error: ${mutation.marker}\n at intended test`),
    { status: 1 },
    mutation,
    'mutated'
  );
  assert.throws(() =>
    analyze(
      result('failed', 'Error: unrelated'),
      { status: 1 },
      mutation,
      'mutated'
    )
  );
  assert.throws(() =>
    analyze(
      result('failed', `Error: ${mutation.marker}`),
      { status: null, signal: 'SIGTERM' },
      mutation,
      'mutated'
    )
  );
  assert.throws(() =>
    analyze(
      { numRuntimeErrorTestSuites: 1, testResults: [] },
      { status: 1 },
      mutation,
      'mutated'
    )
  );
  console.log('project-import-lock-mutations self-test: OK');
};

const getUrl = () => {
  const local = dotenv.parse(
    fs.readFileSync(path.join(root, 'apps/be/.env.local'))
  );
  return target.effectiveUrl(
    process.env.TEST_DATABASE_URL || local.TEST_DATABASE_URL
  );
};
const inventory = async (connection) => {
  const schemas = (
    await connection.query(
      "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'issue101_%' ORDER BY nspname"
    )
  ).rows.map((row) => row.nspname);
  const sessions = (
    await connection.query(
      "SELECT pid, application_name FROM pg_stat_activity WHERE application_name LIKE 'issue101_%' ORDER BY pid"
    )
  ).rows;
  return { schemas, sessions };
};
const prepare = (temp) => {
  const source = path.join(temp, 'apps/be/src');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.cpSync(path.join(root, 'apps/be/src'), source, { recursive: true });
  fs.symlinkSync(
    path.join(root, 'node_modules'),
    path.join(temp, 'node_modules'),
    'dir'
  );
  fs.symlinkSync(path.join(root, 'libs'), path.join(temp, 'libs'), 'dir');
  fs.mkdirSync(path.join(temp, 'scripts'));
  fs.copyFileSync(
    path.join(__dirname, 'postgres-test-target.cjs'),
    path.join(temp, 'scripts/postgres-test-target.cjs')
  );
  const swc = JSON.parse(
    fs.readFileSync(path.join(root, 'apps/be/.spec.swcrc'), 'utf8')
  );
  swc.swcrc = false;
  swc.module = { type: 'commonjs' };
  return {
    rootDir: temp,
    testEnvironment: 'node',
    transform: { '^.+\\.[jt]sx?$': ['@swc/jest', swc] },
    transformIgnorePatterns: ['/node_modules/(?!slug/)'],
    moduleNameMapper: {
      '^@libs/helpers$': '<rootDir>/libs/helpers/src/index.ts',
      '^@libs/constants$': '<rootDir>/libs/constants/src/index.ts',
      '^@libs/schemas$': '<rootDir>/libs/schemas/src/index.ts',
      '^(\\.{1,2}/.*)\\.js$': '$1',
    },
  };
};
const run = (temp, config, mutation, phase, databaseUrl) => {
  const reportFile = path.join(temp, `${mutation.id}-${phase}.json`);
  const spec = path.join(
    temp,
    'apps/be/src/services',
    mutation.spec === 'review'
      ? 'review.integration.spec.ts'
      : 'project-import-publication.integration.spec.ts'
  );
  const execution = spawnSync(
    process.execPath,
    [
      require.resolve('jest/bin/jest'),
      '--config',
      JSON.stringify(config),
      '--runInBand',
      '--silent',
      '--json',
      `--outputFile=${reportFile}`,
      '--runTestsByPath',
      spec,
      '-t',
      mutation.test,
    ],
    {
      cwd: temp,
      env: {
        ...process.env,
        TEST_DATABASE_URL: databaseUrl,
        CHILDBEX_TEST_SCRATCH_AUTH: '1',
      },
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
    }
  );
  if (execution.error || execution.signal || !fs.existsSync(reportFile))
    throw Error(
      `${mutation.id} ${phase}: timeout, abnormal termination or missing report`
    );
  analyze(
    JSON.parse(fs.readFileSync(reportFile, 'utf8')),
    execution,
    mutation,
    phase
  );
};

const main = async () => {
  const selected = selectMutations(process.argv.slice(2));
  const databaseUrl = getUrl();
  const connection = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 10_000,
  });
  await connection.connect();
  let temp;
  let initial;
  let failure;
  let safeCleanup = false;
  try {
    const identity = (
      await connection.query(
        "SELECT current_database() AS database, host(inet_server_addr()) AS address, inet_server_port() AS port, current_setting('server_version') AS version"
      )
    ).rows[0];
    if (target.checkConnection(identity).length || identity.version !== '17.4')
      throw Error('Unauthorized PostgreSQL mutation target');
    initial = await inventory(connection);
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'childbex-e4-mut-'));
    const config = prepare(temp);
    for (const mutation of selected) {
      const file = path.join(temp, 'apps/be/src', mutation.file);
      const original = fs.readFileSync(file);
      try {
        run(temp, config, mutation, 'baseline', databaseUrl);
        const changed = mutation.mutate(original.toString('utf8'));
        if (changed === original.toString('utf8'))
          throw Error(`${mutation.id}: mutation did not change source`);
        fs.writeFileSync(file, changed);
        run(temp, config, mutation, 'mutated', databaseUrl);
      } finally {
        fs.writeFileSync(file, original);
        if (!fs.readFileSync(file).equals(original))
          throw Error(`${mutation.id}: source restoration failed`);
        const afterCase = await inventory(connection);
        if (JSON.stringify(afterCase) !== JSON.stringify(initial))
          throw Error(`${mutation.id}: operation-owned inventory drift`);
      }
      console.log(
        `${mutation.id}: baseline PASS; mutant DETECTED by exact assertion; inventory PASS`
      );
    }
  } catch (error) {
    failure = error;
  } finally {
    try {
      const finalInventory = await inventory(connection);
      safeCleanup =
        initial !== undefined &&
        JSON.stringify(finalInventory) === JSON.stringify(initial);
      if (!safeCleanup && temp)
        fs.writeFileSync(
          path.join(temp, 'unsafe-cleanup-manifest.json'),
          JSON.stringify(
            {
              selected: selected.map((item) => item.id),
              initial,
              finalInventory,
              error: failure?.message,
            },
            null,
            2
          )
        );
    } catch (error) {
      failure ??= error;
      if (temp)
        fs.writeFileSync(
          path.join(temp, 'unsafe-cleanup-manifest.json'),
          JSON.stringify(
            {
              selected: selected.map((item) => item.id),
              initial,
              inventoryError: error.message,
              priorError: failure?.message,
            },
            null,
            2
          )
        );
    }
    await connection.end().catch((error) => {
      failure ??= error;
    });
    if (temp && safeCleanup) fs.rmSync(temp, { recursive: true, force: true });
  }
  if (!safeCleanup)
    throw Error(
      `Mutation cleanup could not be proven; diagnostic workspace retained at ${
        temp ?? '(none)'
      }`
    );
  if (failure) throw failure;
};

if (process.argv[2] === '--self-test' && process.argv.length === 3) selfTest();
else
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
