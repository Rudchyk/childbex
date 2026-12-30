/** F.3.3A benchmark launcher. Default path never loads a DB driver or connects. */
const os = require('node:os');
const path = require('node:path');
const { statfsSync, readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const target = require('./postgres-test-target.cjs');
const fixture = require('./issue101-inventory-fixture.cjs');
const compact = require('./issue101-inventory-compact.cjs');
const safety = require('./issue101-benchmark-safety.cjs');
const capacity = require('./issue101-benchmark-capacity.cjs');
const tail = require('./issue101-benchmark-tail.cjs');

const AUTH = Object.freeze({
  screen: 'F33B_SCREEN_APPROVED',
  tail: 'F33B_TAIL_APPROVED',
});
const MIB = 1024 * 1024;
const SCREEN_ITERATIONS = 30;
const TAIL_ITERATIONS = 1000;
const CONCURRENT_IMPORTS = 8;

const integer = (value, label) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw Error(`Invalid ${label}`);
  return n;
};

/** Pure preflight: all failures occur before Jest, Sequelize or pg can connect. */
const assertExecutionPreflight = (input, dependencies = {}) => {
  if (
    !['screen', 'tail'].includes(input.mode) ||
    input.benchmarkAuth !== AUTH[input.mode]
  )
    throw Error(
      'Mode-specific F.3.3B benchmark authorization is missing or invalid'
    );
  if (input.scratchAuth !== '1')
    throw Error('Scratch-schema authorization is missing');
  if (input.capacityAuth !== 'OPERATOR_ATTESTED')
    throw Error('PostgreSQL capacity attestation is missing');
  const gateway = target.approvedHost();
  const url = target.effectiveUrl(input.databaseUrl, gateway);
  const memoryMiB = integer(input.memoryMiB, 'memory budget');
  const diskMiB = integer(input.diskMiB, 'disk budget');
  const walMiB = integer(input.walMiB, 'WAL budget');
  const mode = input.mode;
  const representation = input.representation;
  if (!['legacy', 'compact'].includes(representation))
    throw Error('Explicit benchmark representation is missing');
  const iterations = mode === 'screen' ? SCREEN_ITERATIONS : TAIL_ITERATIONS;
  const minimumMemory = 512 + CONCURRENT_IMPORTS * 256;
  const availableMemory = (dependencies.freemem ?? os.freemem)();
  if (memoryMiB < minimumMemory || availableMemory < memoryMiB * MIB)
    throw Error('Insufficient available memory for benchmark budget');
  const minimumWalMiB = mode === 'screen' ? 32768 : 131072;
  if (diskMiB < 8192 || walMiB < minimumWalMiB)
    throw Error('Insufficient PostgreSQL disk/WAL budget');
  const tempFs = (dependencies.statfs ?? statfsSync)(os.tmpdir());
  if (Number(tempFs.bavail) * Number(tempFs.bsize) < 256 * MIB)
    throw Error('Insufficient local report workspace');
  const capacityEvidence = capacity.load(
    input.capacityEvidencePath,
    input.capacityEvidenceSha256,
    dependencies.readFile ?? readFileSync,
    dependencies.now?.() ?? Date.now()
  );
  capacity.admit(capacityEvidence, { diskMiB, walMiB });
  const screenEvidence =
    mode === 'tail'
      ? (() => {
          if (
            !input.screenReportPath ||
            !/^[0-9a-f]{64}$/.test(input.screenReportSha256 ?? '')
          )
            throw Error('Tail requires a bound screen report');
          const bytes = (dependencies.readFile ?? readFileSync)(
            input.screenReportPath
          );
          const hash = createHash('sha256').update(bytes).digest('hex');
          if (hash !== input.screenReportSha256)
            throw Error('Screen report digest changed');
          const report = JSON.parse(bytes.toString('utf8'));
          const expected = {
            fixtureVersion: representation === 'compact' ? 2 : 1,
            representation,
            seed: fixture.SEED,
            candidateBytes: fixture.CANDIDATE_BYTES,
            maxImages: fixture.MAX_IMAGES,
            iterations: SCREEN_ITERATIONS,
            budgetsMiB: report.budgetsMiB,
          };
          return tail.select(
            report,
            expected,
            dependencies.now?.() ?? Date.now()
          );
        })()
      : null;
  return {
    url,
    gateway,
    mode,
    representation,
    iterations,
    memoryMiB,
    diskMiB,
    walMiB,
    capacityEvidence,
    capacityEvidencePath: input.capacityEvidencePath,
    capacityEvidenceSha256: input.capacityEvidenceSha256,
    screenEvidence,
    screenReportPath: input.screenReportPath,
    screenReportSha256: input.screenReportSha256,
  };
};

const parseArgs = (argv) => {
  const options = {};
  const allowed = new Set([
    'mode',
    'representation',
    'memory-mib',
    'disk-mib',
    'wal-mib',
    'capacity-evidence',
    'capacity-sha256',
    'screen-report',
    'screen-sha256',
  ]);
  for (const arg of argv) {
    if (arg === '--execute') {
      if (options.execute) throw Error('Duplicate benchmark execution flag');
      options.execute = true;
    } else {
      const match = /^--([a-z0-9-]+)=([^=]+)$/.exec(arg);
      if (!match || !allowed.has(match[1]) || Object.hasOwn(options, match[1]))
        throw Error('Invalid benchmark argument');
      options[match[1]] = match[2];
    }
  }
  return options;
};

const runChild = (args, options, createChild = spawn, now = Date.now) =>
  new Promise((resolve, reject) => {
    const child = createChild(process.execPath, args, options);
    let stdout = '',
      report;
    let forced = false;
    const forceTimer = setTimeout(() => {
      forced = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 30_000).unref();
    }, Math.max(1, Number(options.env.CHILDBEX_F33B_FINAL_DEADLINE_MS) - now()));
    forceTimer.unref();
    child.stdout.on('data', (chunk) => {
      const string = chunk.toString();
      process.stdout.write(string);
      stdout += string;
      if (stdout.length > 8 * 1024 * 1024)
        stdout = stdout.slice(-8 * 1024 * 1024);
    });
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    child.on('error', (error) => {
      clearTimeout(forceTimer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(forceTimer);
      const matches = [
        ...stdout.matchAll(/F33B_BENCHMARK_REPORT (\{[^\n]+\})/g),
      ];
      if (matches.length === 1) {
        try {
          report = JSON.parse(matches[0][1]);
        } catch {
          /* incomplete is failure */
        }
      }
      if (forced)
        return reject(
          Error(
            'Benchmark forced termination; retain exact scratch-schema evidence for reviewed recovery'
          )
        );
      if (code !== 0)
        return reject(
          Error(`Benchmark child exited ${code}; report is incomplete`)
        );
      if (!safety.completeReport(report))
        return reject(Error('Incomplete benchmark report or cleanup evidence'));
      if (report.outcomes.performance === 'FAIL')
        return reject(
          Error(
            'Complete benchmark report failed a provisional performance target'
          )
        );
      resolve(report);
    });
  });

const main = async (argv = process.argv.slice(2), createChild = spawn) => {
  const args = parseArgs(argv);
  if (!args.execute) {
    if (argv.length) throw Error('Default invocation takes no arguments');
    const small = fixture.fixture({
      count: 16,
      shape: 'mixed',
      entropy: 'incompressible',
    });
    const smallCompact = compact.serialize(
      compact.generate({
        count: 16,
        shape: 'mixed',
        entropy: 'incompressible',
      })
    );
    process.stdout.write(
      JSON.stringify({
        mode: 'DB_FREE_PLAN',
        seed: fixture.SEED,
        fixtureVersion: 1,
        defaultMaxImages: fixture.MAX_IMAGES,
        candidateBytes: fixture.CANDIDATE_BYTES,
        sampleCount: 16,
        sampleBytes: small.bytes.length,
        sampleSha256: small.sha256,
        compactSampleBytes: smallCompact.bytes.length,
        compactSampleSha256: smallCompact.sha256,
        representations: ['legacy', 'compact'],
        execution: 'Requires separate F.3.3B approval',
      }) + '\n'
    );
    return 0;
  }
  const config = assertExecutionPreflight({
    benchmarkAuth: process.env.CHILDBEX_F33B_BENCH_AUTH,
    scratchAuth: process.env.CHILDBEX_TEST_SCRATCH_AUTH,
    capacityAuth: process.env.CHILDBEX_F33B_CAPACITY_AUTH,
    databaseUrl: process.env.TEST_DATABASE_URL,
    memoryMiB: args['memory-mib'],
    diskMiB: args['disk-mib'],
    walMiB: args['wal-mib'],
    capacityEvidencePath: args['capacity-evidence'],
    capacityEvidenceSha256: args['capacity-sha256'],
    screenReportPath: args['screen-report'],
    screenReportSha256: args['screen-sha256'],
    mode: args.mode,
    representation: args.representation,
  });
  const root = path.resolve(__dirname, '..');
  const finalDeadlineMs = Date.now() + 60 * 60 * 1000;
  const measurementDeadlineMs = finalDeadlineMs - safety.LIMITS.cleanupMs;
  await runChild(
    [
      require.resolve('jest/bin/jest'),
      '--config',
      path.join(root, 'scripts/postgres-integration-jest.config.cjs'),
      '--runInBand',
      '--runTestsByPath',
      path.join(
        root,
        'scripts/issue101-inventory-benchmark.integration.spec.ts'
      ),
      '--passWithNoTests=false',
    ],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        TEST_DATABASE_URL: config.url,
        CHILDBEX_F33B_MODE: config.mode,
        CHILDBEX_F33B_REPRESENTATION: config.representation,
        CHILDBEX_F33B_MEMORY_MIB: String(config.memoryMiB),
        CHILDBEX_F33B_DISK_MIB: String(config.diskMiB),
        CHILDBEX_F33B_WAL_MIB: String(config.walMiB),
        CHILDBEX_F33B_CAPACITY_EVIDENCE_PATH: config.capacityEvidencePath,
        CHILDBEX_F33B_CAPACITY_EVIDENCE_SHA256: config.capacityEvidenceSha256,
        CHILDBEX_F33B_SCREEN_REPORT_PATH: config.screenReportPath ?? '',
        CHILDBEX_F33B_SCREEN_REPORT_SHA256: config.screenReportSha256 ?? '',
        CHILDBEX_F33B_MEASUREMENT_DEADLINE_MS: String(measurementDeadlineMs),
        CHILDBEX_F33B_FINAL_DEADLINE_MS: String(finalDeadlineMs),
      },
    },
    createChild
  );
  return 0;
};

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}

module.exports = {
  AUTH,
  SCREEN_ITERATIONS,
  TAIL_ITERATIONS,
  CONCURRENT_IMPORTS,
  assertExecutionPreflight,
  parseArgs,
  runChild,
  main,
};
