/** Dedicated F.3.3C.1 launcher. The default invocation is DB-free. */
const os = require('node:os');
const path = require('node:path');
const { statfsSync, readFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const target = require('./postgres-test-target.cjs');
const capacity = require('./issue101-benchmark-capacity.cjs');
const safety = require('./issue101-benchmark-safety.cjs');

const AUTH = 'F33C1_DIAGNOSTIC_APPROVED';
const BUDGETS = Object.freeze({
  memoryMiB: 4096,
  diskMiB: 8192,
  walMiB: 16384,
});
const MEASUREMENT_MS = 15 * 60 * 1000;
const FINAL_MS = MEASUREMENT_MS + safety.LIMITS.cleanupMs;

const parseArgs = (argv) => {
  if (!argv.length) return { execute: false };
  const args = {};
  for (const arg of argv) {
    if (arg === '--execute' && !args.execute) args.execute = true;
    else {
      const match = /^--(capacity-evidence|capacity-sha256)=([^=]+)$/.exec(arg);
      if (!match || args[match[1]]) throw Error('Invalid diagnostic argument');
      args[match[1]] = match[2];
    }
  }
  if (!args.execute || !args['capacity-evidence'] || !args['capacity-sha256'])
    throw Error('Execution requires exact diagnostic capacity evidence');
  return args;
};

/** Called in both launcher and Jest before any database connection. */
const preflight = (input, dependencies = {}) => {
  if (input.authorization !== AUTH)
    throw Error('Dedicated F.3.3C.1 authorization is missing');
  if (input.scratchAuth !== '1')
    throw Error('Scratch-schema authorization is missing');
  if (input.capacityAuth !== 'OPERATOR_ATTESTED')
    throw Error('Diagnostic capacity attestation is missing');
  const gateway = target.approvedHost();
  const url = target.effectiveUrl(input.databaseUrl, gateway);
  const free = (dependencies.freemem ?? os.freemem)();
  if (free < BUDGETS.memoryMiB * safety.MiB)
    throw Error('Insufficient available diagnostic memory');
  const fs = (dependencies.statfs ?? statfsSync)(os.tmpdir());
  if (Number(fs.bavail) * Number(fs.bsize) < 256 * safety.MiB)
    throw Error('Insufficient local report workspace');
  const now = (dependencies.now ?? Date.now)();
  const evidence = capacity.load(
    input.capacityEvidencePath,
    input.capacityEvidenceSha256,
    dependencies.readFile ?? readFileSync,
    now
  );
  // A short interval between observation and connection is essential here.
  if (now - Date.parse(evidence.observedAt) > 5 * 60 * 1000)
    throw Error('Diagnostic physical-volume observation is not fresh');
  capacity.admit(evidence, {
    diskMiB: BUDGETS.diskMiB,
    walMiB: BUDGETS.walMiB,
  });
  return { url, gateway, evidence, budgetsMiB: BUDGETS };
};

const completeReport = (r) =>
  r?.status === 'MEASURED_PARTIAL_DIAGNOSTIC' &&
  r?.measurementCompleted === true &&
  r?.outcomes?.measurement === 'PASS' &&
  r?.outcomes?.safety === 'PASS' &&
  r?.outcomes?.cleanup === 'PASS' &&
  r?.integrity?.status === 'PASS' &&
  r?.integrity?.binaryStatus === 'UNSUPPORTED_INSTALLED_DRIVER' &&
  r?.integrity?.singleText === 5 &&
  r?.integrity?.concurrentText === 24 &&
  r?.binaryCapability?.supported === false &&
  r?.singles?.text?.length === 5 &&
  r?.singles?.binary?.length === 0 &&
  r?.inserts?.length === 5 &&
  r?.concurrent?.text?.length === 3 &&
  r.concurrent.text.every((wave) => wave?.reads?.length === 8) &&
  r?.concurrent?.binary?.length === 0 &&
  !!r?.schemaEvidence?.name &&
  r?.preCatalog?.sha256 === r?.postCatalog?.sha256 &&
  r?.postCatalog?.operationSchemas === 0 &&
  r?.postCatalog?.operationSessions === 0 &&
  r?.cleanup?.status === 'CLEAN' &&
  Number.isFinite(r?.walAccounting?.globalConsumedBytes) &&
  r.walAccounting.globalConsumedBytes <= BUDGETS.walMiB * safety.MiB;

const runChild = (config, createChild = spawn) =>
  new Promise((resolve, reject) => {
    const root = path.resolve(__dirname, '..');
    const finalDeadlineMs = Date.now() + FINAL_MS;
    const child = createChild(
      process.execPath,
      [
        require.resolve('jest/bin/jest'),
        '--config',
        path.join(root, 'scripts/postgres-integration-jest.config.cjs'),
        '--runInBand',
        '--runTestsByPath',
        path.join(
          root,
          'scripts/issue101-f33c1-diagnostic.integration.spec.ts'
        ),
        '--passWithNoTests=false',
      ],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          TEST_DATABASE_URL: config.url,
          CHILDBEX_F33C1_CAPACITY_EVIDENCE: config.capacityEvidencePath,
          CHILDBEX_F33C1_CAPACITY_SHA256: config.capacityEvidenceSha256,
          CHILDBEX_F33C1_MEASUREMENT_DEADLINE_MS: String(
            finalDeadlineMs - safety.LIMITS.cleanupMs
          ),
          CHILDBEX_F33C1_FINAL_DEADLINE_MS: String(finalDeadlineMs),
        },
      }
    );
    let stdout = '';
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 30000).unref();
    }, FINAL_MS);
    timer.unref();
    child.stdout.on('data', (chunk) => {
      const string = chunk.toString();
      process.stdout.write(string);
      stdout = (stdout + string).slice(-8 * 1024 * 1024);
    });
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const matches = [
        ...stdout.matchAll(/F33C1_DIAGNOSTIC_REPORT (\{[^\n]+\})/g),
      ];
      let report;
      if (matches.length === 1) {
        try {
          report = JSON.parse(matches[0][1]);
        } catch {
          /* fail closed */
        }
      }
      if (forced)
        return reject(
          Error(
            'Diagnostic forced termination; retain exact scratch identity for reviewed recovery'
          )
        );
      if (code !== 0 || !completeReport(report))
        return reject(
          Error(
            `Diagnostic child exited ${code}; report incomplete or safety/cleanup failed`
          )
        );
      resolve(report);
    });
  });

const main = async (argv = process.argv.slice(2), createChild = spawn) => {
  const args = parseArgs(argv);
  if (!args.execute) {
    process.stdout.write(
      JSON.stringify({
        mode: 'DB_FREE_PLAN',
        phase: 'F.3.3C.1',
        fixture: 'compact-v2/mixed/incompressible/50000',
        budgetsMiB: BUDGETS,
        execution:
          'Requires dedicated diagnostic, scratch and fresh capacity authorization',
      }) + '\n'
    );
    return 0;
  }
  const input = {
    authorization: process.env.CHILDBEX_F33C1_DIAG_AUTH,
    scratchAuth: process.env.CHILDBEX_TEST_SCRATCH_AUTH,
    capacityAuth: process.env.CHILDBEX_F33C1_CAPACITY_AUTH,
    databaseUrl: process.env.TEST_DATABASE_URL,
    capacityEvidencePath: args['capacity-evidence'],
    capacityEvidenceSha256: args['capacity-sha256'],
  };
  const config = preflight(input);
  await runChild(
    {
      ...config,
      capacityEvidencePath: input.capacityEvidencePath,
      capacityEvidenceSha256: input.capacityEvidenceSha256,
    },
    createChild
  );
  return 0;
};

if (require.main === module)
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });

module.exports = { AUTH, BUDGETS, parseArgs, preflight, completeReport, main };
