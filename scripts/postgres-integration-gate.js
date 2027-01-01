/** Canonical, fail-closed PostgreSQL integration campaign. No provisioning.
 * --self-test is DB-free; a real run requires separate owner authorization. */
'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} = require('node:fs');
const path = require('node:path');
const policy = require('./postgres-test-target.cjs');
const {
  REQUIRED_SUITES,
  discoverSuites,
  inventoryProblems,
} = require('./postgres-integration-inventory.cjs');
const {
  evaluateReport,
  evaluateRun,
} = require('./postgres-integration-verdict.cjs');
const { acquireRunLock } = require('./postgres-integration-lock.cjs');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_SQL = `SELECT nspname FROM pg_catalog.pg_namespace
  WHERE nspname ~ '^childbex_scratch_' ORDER BY nspname`;
const SESSION_SQL = `SELECT pid, application_name FROM pg_catalog.pg_stat_activity
  WHERE datname=current_database() AND application_name ~ '^childbex_scratch_'
    AND pid<>pg_backend_pid() ORDER BY pid`;

const connect = async (url, onError) => {
  const { Client } = require('pg');
  const client = new Client({
    connectionString: url,
    options: '-c search_path=pg_catalog',
    connectionTimeoutMillis: 10_000,
  });
  client.on('error', onError);
  await client.connect();
  return client;
};

const identity = async (client) => {
  const result = await client.query(policy.IDENTITY_SQL);
  if (result.rows?.length !== 1)
    throw Error('Server identity query returned no unique row.');
  return result.rows[0];
};

const scratchState = async (client) => {
  const schemas = await client.query(SCRATCH_SQL);
  const sessions = await client.query(SESSION_SQL);
  if (!Array.isArray(schemas.rows) || !Array.isArray(sessions.rows))
    throw Error('Scratch state could not be verified.');
  return { schemas: schemas.rows, sessions: sessions.rows };
};

const launchJest = (reportFile, env, suite, spawnProcess = spawn) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawnProcess(
        process.execPath,
        [
          require.resolve('jest/bin/jest'),
          '--config',
          path.join(ROOT, 'scripts/postgres-integration-jest.config.cjs'),
          '--setupFilesAfterEnv',
          path.join(ROOT, 'scripts/postgres-integration-jest-setup.cjs'),
          '--runInBand',
          '--ci',
          '--json',
          `--outputFile=${reportFile}`,
          '--runTestsByPath',
          suite,
          '--passWithNoTests=false',
        ],
        { cwd: ROOT, stdio: 'inherit', env }
      );
    } catch (error) {
      resolve({ status: null, signal: null, error });
      return;
    }
    let error = null;
    const timeout = setTimeout(() => {
      error = Error('Jest campaign timed out.');
      child.kill('SIGKILL');
    }, 45 * 60_000);
    child.on('error', (cause) => {
      error = cause;
    });
    child.on('close', (status, signal) => {
      clearTimeout(timeout);
      resolve({ status, signal, error });
    });
  });

/** All dependencies are injectable for DB-free refusal and failure tests. */
const run = async (env = process.env, deps = {}) => {
  const gateway =
    deps.gateway !== undefined ? deps.gateway : policy.approvedHost();
  const preflight = policy.checkAuthorizedEnvironment(env, gateway);
  if (preflight.length) throw Error(preflight.join(' '));
  const inventory = inventoryProblems(
    (deps.discoverSuites ?? discoverSuites)(ROOT)
  );
  if (inventory.length) throw Error(inventory.join(' '));
  const url = policy.effectiveUrl(env.TEST_DATABASE_URL, gateway);
  const lock = (deps.acquireRunLock ?? acquireRunLock)(ROOT);
  let client;
  let serverLocked = false;
  let report = null;
  let runner = null;
  let cleanup = { ok: false, schemas: [], sessions: [] };
  const problems = [];
  let connectionLost = false;
  const onClientError = (error) => {
    connectionLost = true;
    problems.push(`Gate connection lost: ${error.message}`);
  };
  let outDir;
  let verdictRows = [];
  try {
    client = await (deps.connect ?? connect)(url, onClientError);
    const server = await identity(client);
    const authorization = policy.checkServerAuthorization(
      server,
      gateway,
      decodeURIComponent(new URL(url).username)
    );
    if (authorization.length) throw Error(authorization.join(' '));
    const lockResult = await client.query(
      'SELECT pg_try_advisory_lock(1010033) AS locked'
    );
    if (lockResult.rows?.[0]?.locked !== true)
      throw Error('Another integration campaign holds the database run lock.');
    serverLocked = true;
    const before = await scratchState(client);
    if (before.schemas.length || before.sessions.length)
      throw Error(
        'Pre-existing scratch schemas or sessions require owner review; no cleanup was attempted.'
      );

    const base = path.join(ROOT, 'tmp/issue-101');
    mkdirSync(base, { recursive: true });
    outDir = mkdtempSync(path.join(base, 'postgres-gate-'));
    const reportFile = path.join(outDir, 'jest-report.json');
    const runId = randomBytes(8).toString('hex');
    const childEnv = policy.sanitizeSuiteEnv(env, url, gateway, runId);
    report = {
      success: true,
      testResults: [],
      numTotalTestSuites: 0,
      numPassedTestSuites: 0,
      numFailedTestSuites: 0,
      numPendingTestSuites: 0,
      numRuntimeErrorTestSuites: 0,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
    };
    for (const [index, suite] of REQUIRED_SUITES.entries()) {
      if (connectionLost) break;
      const suiteFile = path.join(outDir, `jest-suite-${index + 1}.json`);
      runner = await (deps.launchJest ?? launchJest)(
        suiteFile,
        childEnv,
        suite
      );
      try {
        const result = JSON.parse(readFileSync(suiteFile, 'utf8'));
        if (!Array.isArray(result.testResults)) throw Error('No suite results');
        const suiteProblems = evaluateReport(result, [suite], ROOT).problems;
        if (suiteProblems.length) problems.push(...suiteProblems);
        report.testResults.push(...result.testResults);
        for (const key of Object.keys(report))
          if (key.startsWith('num')) report[key] += result[key] ?? 0;
        report.success &&= result.success === true && !suiteProblems.length;
      } catch {
        problems.push(
          `Jest result artifact is missing or malformed for ${suite}.`
        );
        report.success = false;
        break;
      }
      writeFileSync(reportFile, JSON.stringify(report));
      if (
        problems.length ||
        runner.error ||
        runner.signal ||
        runner.status !== 0
      )
        break;
    }
    if (!connectionLost) {
      try {
        const after = await scratchState(client);
        if (!connectionLost) cleanup = { ok: true, ...after };
      } catch (error) {
        problems.push(`Post-run safety verification failed: ${error.message}`);
      }
    }
    const verdict = evaluateRun({ report, runner, cleanup, root: ROOT });
    verdictRows = verdict.rows;
    problems.push(...verdict.problems);
  } catch (error) {
    problems.push(error.message);
  } finally {
    if (serverLocked && !connectionLost) {
      try {
        const unlocked = await client.query(
          'SELECT pg_advisory_unlock(1010033) AS unlocked'
        );
        if (unlocked.rows?.[0]?.unlocked !== true)
          throw Error('Database run lock release was not confirmed.');
      } catch (error) {
        problems.push(`Database run-lock release failed: ${error.message}`);
      }
    }
    if (client) {
      try {
        await client.end();
      } catch (error) {
        problems.push(`Gate connection closure failed: ${error.message}`);
      }
    }
    if (!problems.length || (!runner && !serverLocked)) {
      try {
        lock.release();
      } catch (error) {
        problems.push(`Campaign lock release failed: ${error.message}`);
      }
    }
  }
  return {
    problems,
    rows: verdictRows,
    outDir,
  };
};

const selfTest = () => {
  const discovered = discoverSuites(ROOT);
  assert.deepEqual(inventoryProblems(discovered), []);
  assert.equal(REQUIRED_SUITES.length, 23);
  const root = ROOT;
  const suite = (file, statuses) => ({
    name: path.join(root, file),
    status: 'passed',
    startTime: 0,
    endTime: 1000,
    assertionResults: statuses.map((status) => ({ status })),
  });
  const files = [
    'apps/be/src/a.integration.spec.ts',
    'apps/be/src/b.integration.spec.ts',
  ];
  const report = (results) => ({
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
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    numFailedTestSuites: 0,
    numRuntimeErrorTestSuites: 0,
  });
  const good = report(files.map((file) => suite(file, ['passed'])));
  assert.deepEqual(evaluateReport(good, files, root).problems, []);
  assert.match(
    evaluateReport(
      report([suite(files[0], ['passed'])]),
      files,
      root
    ).problems.join(),
    /did not run/
  );
  assert.match(
    evaluateReport(
      report(files.map((file) => suite(file, ['pending']))),
      files,
      root
    ).problems.join(),
    /skipped/
  );
  assert.match(
    evaluateReport(report([]), files, root).problems.join(),
    /zero tests/
  );
  console.log('postgres-integration-gate self-test: OK');
};

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--self-test') selfTest();
  else if (args.length) {
    console.error(
      'Canonical PostgreSQL gate accepts only --self-test or no arguments.'
    );
    process.exitCode = 1;
  } else
    run()
      .then((result) => {
        for (const row of result.rows)
          console.log(
            `${row.file}: ${row.passed} passed, ${row.failed} failed, ${row.skipped} skipped (${row.seconds}s)`
          );
        if (result.outDir)
          console.log(`JSON evidence: ${result.outDir}/jest-report.json`);
        if (result.problems.length) {
          console.error(
            ['PostgreSQL integration gate: FAILED', ...result.problems].join(
              '\n'
            )
          );
          process.exitCode = 1;
        } else console.log('PostgreSQL integration gate: PASSED');
      })
      .catch((error) => {
        console.error(
          `PostgreSQL integration gate: REFUSED/FAILED: ${error.message}`
        );
        process.exitCode = 1;
      });
}

module.exports = {
  run,
  selfTest,
  scratchState,
  identity,
  launchJest,
};
