/** Canonical, fail-closed PostgreSQL integration campaign. No provisioning.
 * --self-test is DB-free; a real run requires separate owner authorization. */
'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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

const connect = async (url) => {
  const { Client } = require('pg');
  const client = new Client({
    connectionString: url,
    options: '-c search_path=pg_catalog',
    connectionTimeoutMillis: 10_000,
  });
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

const guardEvidence = (file, host) => {
  const result = { installed: [], connected: [], problems: [] };
  if (!existsSync(file)) {
    result.problems.push('Connection guard log is missing.');
    return result;
  }
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  if (!lines.length) result.problems.push('Connection guard log is empty.');
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      result.problems.push('Connection guard log is malformed.');
      continue;
    }
    if (
      !entry ||
      typeof entry.suite !== 'string' ||
      !REQUIRED_SUITES.includes(entry.suite) ||
      typeof entry.kind !== 'string' ||
      typeof entry.allowed !== 'boolean'
    ) {
      result.problems.push('Connection guard log contains an invalid entry.');
      continue;
    }
    if (entry.kind === 'installed' || entry.kind === 'reinstalled') {
      if (!entry.allowed)
        result.problems.push(
          `Connection guard installation failed in ${entry.suite}.`
        );
      if (entry.kind === 'installed') result.installed.push(entry.suite);
    } else if (entry.kind === 'pg') {
      if (
        entry.database !== policy.TEST_DATABASE ||
        entry.user !== policy.TEST_ROLE ||
        entry.host !== host ||
        Number(entry.port) !== 5432 ||
        !entry.allowed
      )
        result.problems.push(
          `Connection guard refused or saw an unexpected target in ${entry.suite}.`
        );
      else result.connected.push(entry.suite);
    } else if (entry.kind === 'tcp') {
      if (!entry.allowed || policy.checkSuiteSocket(entry, host).length)
        result.problems.push(
          `Connection guard refused a socket in ${entry.suite}.`
        );
    } else
      result.problems.push(
        `Connection guard logged an unknown event in ${entry.suite}.`
      );
  }
  for (const suite of REQUIRED_SUITES)
    if (result.installed.filter((name) => name === suite).length !== 1)
      result.problems.push(
        `Connection guard installation is missing or duplicated in ${suite}.`
      );
  return result;
};

const launchJest = (
  reportFile,
  env,
  lock,
  spawnProcess = spawn,
  monitorIntervalMs = 1000
) =>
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
          ...REQUIRED_SUITES,
          '--passWithNoTests=false',
        ],
        { cwd: ROOT, stdio: 'inherit', env }
      );
    } catch (error) {
      resolve({ status: null, signal: null, error });
      return;
    }
    let done = false;
    let checking = false;
    let error = null;
    let escalation;
    const stop = (reason) => {
      if (done || error) return;
      error = reason;
      child.kill('SIGTERM');
      escalation = setTimeout(() => {
        if (!done) child.kill('SIGKILL');
      }, 5000);
    };
    const monitor = setInterval(async () => {
      if (checking || done) return;
      checking = true;
      try {
        await lock.assertOwned();
      } catch (cause) {
        stop(Error(`Integration run lock lost during Jest: ${cause.message}`));
      } finally {
        checking = false;
      }
    }, monitorIntervalMs);
    const timeout = setTimeout(
      () => stop(Error('Jest campaign timed out.')),
      45 * 60_000
    );
    child.on('error', (cause) => stop(cause));
    child.on('close', (status, signal) => {
      done = true;
      clearInterval(monitor);
      clearTimeout(timeout);
      clearTimeout(escalation);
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
  const host = policy.transportHost(new URL(url).hostname);
  const client = await (deps.connect ?? connect)(url);
  let lock;
  let report = null;
  let runner = null;
  let guard = null;
  let cleanup = { ok: false, schemas: [], sessions: [] };
  const problems = [];
  let outDir;
  let verdictRows = [];
  try {
    const server = await identity(client);
    problems.push(...policy.checkServerAuthorization(server, gateway));
    if (problems.length) throw Error(problems.join(' '));
    lock = await (deps.acquireRunLock ?? acquireRunLock)(client);
    await lock.assertOwned();
    const before = await scratchState(client);
    if (before.schemas.length || before.sessions.length)
      throw Error(
        'Pre-existing scratch schemas or sessions require owner review; no cleanup was attempted.'
      );

    const base = path.join(ROOT, 'tmp/issue-101');
    mkdirSync(base, { recursive: true });
    outDir = mkdtempSync(path.join(base, 'postgres-gate-'));
    const reportFile = path.join(outDir, 'jest-report.json');
    const guardFile = path.join(outDir, 'guard.jsonl');
    writeFileSync(guardFile, '');
    const runId = randomBytes(8).toString('hex');
    const childEnv = policy.sanitizeSuiteEnv(env, url, gateway, runId);
    childEnv.CHILDBEX_TEST_GUARD_LOG = guardFile;
    runner = await (deps.launchJest ?? launchJest)(reportFile, childEnv, lock);
    try {
      report = JSON.parse(readFileSync(reportFile, 'utf8'));
    } catch {
      problems.push('Jest result artifact is missing or malformed.');
    }
    guard = guardEvidence(guardFile, host);
    try {
      await lock.assertOwned();
      const after = await scratchState(client);
      cleanup = { ok: true, ...after };
    } catch (error) {
      problems.push(`Post-run safety verification failed: ${error.message}`);
    }
    const verdict = evaluateRun({ report, runner, guard, cleanup, root: ROOT });
    verdictRows = verdict.rows;
    problems.push(...verdict.problems, ...(guard?.problems ?? []));
  } finally {
    if (lock) {
      try {
        await lock.release();
      } catch (error) {
        problems.push(`Run-lock release failed: ${error.message}`);
      }
    }
    try {
      await client.end();
    } catch (error) {
      problems.push(`Gate connection closure failed: ${error.message}`);
    }
  }
  if (!problems.length) rmSync(outDir, { recursive: true, force: true });
  return {
    problems,
    rows: verdictRows,
    outDir: problems.length ? outDir : null,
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
  guardEvidence,
  scratchState,
  identity,
  launchJest,
};
