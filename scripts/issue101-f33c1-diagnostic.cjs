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
const SHA = /^[0-9a-f]{64}$/;
const sha256 = (value) => typeof value === 'string' && SHA.test(value);
const positive = (value) => Number.isFinite(value) && value > 0;
// MiB values and GC durations are serialized floating-point sums.
const FLOAT_TOLERANCE = 1e-6;
const TIMING_TOLERANCE_MS = 0.05;
const close = (actual, expected) =>
  Math.abs(actual - expected) <= FLOAT_TOLERANCE;
const OPERATION_SCHEMA = /^issue101_e3d_f33c1_diag_[0-9a-f]{16}$/;
const FIXTURE_SHA =
  'ebe7ef0bb03cd03b724fa1ef3bc1092888b22a5fa8209da376e756519ddb1b41';
const FIXTURE_MANIFEST_SHA =
  'f226711fa2f46be89ba0778138bddfc0b5397e84fb88146314c34aa3d4bc283b';
const FIXTURE_PLAN_SHA =
  '513e9ca5a156fcdb5e54159610b74dee6142c99975f3b6f98b4395be0a2265f0';
const SEED = 'childbex-101-f33a-v1';
const BASELINE = '5164f79b4711fcddcc46a08c3cf4c58050dfcd1e';
const PHASES = [
  'retrievedHash',
  'parse',
  'canonicalValidation',
  'reconstruction',
  'identityAndDerivation',
  'phaseDProjection',
];
const MEMORY_FIELDS = ['rss', 'heapUsed', 'external', 'arrayBuffers'];
const object = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const number = (value) => Number.isFinite(value) && value >= 0;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const dense = (value, length, check) =>
  Array.isArray(value) &&
  value.length === length &&
  Array.from(
    { length },
    (_, index) => Object.hasOwn(value, index) && check(value[index], index)
  ).every(Boolean);
const memorySnapshot = (value) =>
  object(value) && MEMORY_FIELDS.every((field) => number(value[field]));
const memoryScope = (value) =>
  object(value) &&
  ['baselineMiB', 'peakMiB', 'incrementMiB'].every((key) =>
    memorySnapshot(value[key])
  ) &&
  number(value.simultaneousParentChildPeakMiB) &&
  number(value.simultaneousIncrementMiB) &&
  MEMORY_FIELDS.every(
    (field) =>
      value.peakMiB[field] >= value.baselineMiB[field] &&
      close(
        value.incrementMiB[field],
        value.peakMiB[field] - value.baselineMiB[field]
      )
  ) &&
  value.simultaneousParentChildPeakMiB + FLOAT_TOLERANCE >= value.peakMiB.rss &&
  close(
    value.simultaneousIncrementMiB,
    value.simultaneousParentChildPeakMiB - value.baselineMiB.rss
  );
const phaseEvidence = (value, withMemory) =>
  object(value?.phaseMs) &&
  PHASES.every((key) => number(value.phaseMs[key])) &&
  positive(PHASES.reduce((sum, key) => sum + value.phaseMs[key], 0)) &&
  PHASES.reduce((sum, key) => sum + value.phaseMs[key], 0) <=
    value.verificationMs + TIMING_TOLERANCE_MS &&
  (!withMemory ||
    (object(value.phaseMemoryMiB) &&
      PHASES.every((key) => memorySnapshot(value.phaseMemoryMiB[key]))));
const gcEvidence = (value) =>
  object(value) &&
  Number.isSafeInteger(value.count) &&
  value.count >= 0 &&
  number(value.totalDurationMs) &&
  dense(
    value.events,
    value.count,
    (event) =>
      object(event) &&
      positive(event.durationMs) &&
      Number.isSafeInteger(event.kind) &&
      event.kind >= 0
  ) &&
  close(
    value.totalDurationMs,
    value.events.reduce((sum, event) => sum + event.durationMs, 0)
  );
const observation = (value) =>
  object(value) &&
  memoryScope(value.memory) &&
  object(value.eventLoopDelayMs) &&
  (value.eventLoopDelayMs.mean === null ||
    number(value.eventLoopDelayMs.mean)) &&
  number(value.eventLoopDelayMs.max) &&
  gcEvidence(value.gc);
const verifiedResult = (value, baseFixture) =>
  object(value) &&
  value.count === 50000 &&
  value.newCount === 25000 &&
  value.borrowedCount === 25000 &&
  value.projectedSeries === 50000 &&
  sha256(value.manifestSha256) &&
  sha256(value.planSha256) &&
  (!baseFixture ||
    (value.manifestSha256 === FIXTURE_MANIFEST_SHA &&
      value.planSha256 === FIXTURE_PLAN_SHA));
const insertObservation = (value) =>
  object(value) &&
  positive(value.wallMs) &&
  memorySnapshot(value.before) &&
  memorySnapshot(value.after) &&
  observation(value.observation);
const singleObservation = (value) =>
  object(value) &&
  [
    'rawMs',
    'decodeMs',
    'verificationMs',
    'verificationCpuMs',
    'completeMs',
  ].every((key) => number(value[key])) &&
  positive(value.rawMs) &&
  positive(value.verificationMs) &&
  positive(value.completeMs) &&
  value.decodeMs <= value.rawMs &&
  value.rawMs <= value.completeMs &&
  value.rawMs + value.verificationMs <=
    value.completeMs + TIMING_TOLERANCE_MS &&
  value.sha256 === FIXTURE_SHA &&
  typeof value.decodeScope === 'string' &&
  verifiedResult(value.verifiedResult, true) &&
  memorySnapshot(value.before) &&
  memorySnapshot(value.after) &&
  phaseEvidence(value, true) &&
  observation(value.observation);
const concurrentRead = (value, fixture) =>
  object(value) &&
  [
    'rawMs',
    'decodeMs',
    'verificationMs',
    'verificationCpuMs',
    'completeMs',
  ].every((key) => number(value[key])) &&
  positive(value.rawMs) &&
  positive(value.verificationMs) &&
  positive(value.completeMs) &&
  value.decodeMs <= value.rawMs &&
  value.rawMs <= value.completeMs &&
  value.rawMs + value.verificationMs <=
    value.completeMs + TIMING_TOLERANCE_MS &&
  value.sha256 === fixture.sha256 &&
  verifiedResult(value.verifiedResult, false) &&
  phaseEvidence(value, false);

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

const completeReport = (r) => {
  if (
    !object(r) ||
    r.phase !== 'F.3.3C.1' ||
    r.mode !== 'diagnostic' ||
    r.baseline !== BASELINE ||
    r.status !== 'MEASURED_PARTIAL_DIAGNOSTIC' ||
    r.measurementsCompleted !== true ||
    r.abortReason ||
    r.safetyError ||
    r.seed !== SEED ||
    r.representation !== 'compact-v2' ||
    r.maxImages !== 50000 ||
    r.candidateBytes !== 33554432 ||
    !object(r.budgetsMiB) ||
    r.budgetsMiB.memoryMiB !== BUDGETS.memoryMiB ||
    r.budgetsMiB.diskMiB !== BUDGETS.diskMiB ||
    r.budgetsMiB.walMiB !== BUDGETS.walMiB ||
    !object(r.outcomes) ||
    r.outcomes.measurement !== 'PASS' ||
    r.outcomes.safety !== 'PASS' ||
    r.outcomes.cleanup !== 'PASS' ||
    !object(r.cleanup) ||
    r.cleanup.status !== 'CLEAN' ||
    !dense(r.cleanup.errors, 0, () => false) ||
    !object(r.fixture) ||
    r.fixture.bytes !== 25570692 ||
    r.fixture.sha256 !== FIXTURE_SHA ||
    !number(r.fixture.childPeakRssMiB) ||
    !object(r.fixture.childMemory) ||
    !['generationMiB', 'validationMiB', 'serializationMiB', 'hashingMiB'].every(
      (key) => memorySnapshot(r.fixture.childMemory[key])
    ) ||
    !memoryScope(r.fixture.parentGenerationMemory) ||
    !object(r.capacityEvidence) ||
    !sha256(r.capacityEvidence.sha256) ||
    r.capacityEvidence.budgetsMiB?.disk !== BUDGETS.diskMiB ||
    r.capacityEvidence.budgetsMiB?.wal !== BUDGETS.walMiB ||
    !Array.isArray(r.capacityEvidence.volumes) ||
    r.capacityEvidence.volumes.length < 1 ||
    !dense(
      r.capacityEvidence.volumes,
      r.capacityEvidence.volumes.length,
      (volume) =>
        object(volume) &&
        positiveInteger(volume.freeMiB) &&
        positiveInteger(volume.reserveMiB) &&
        volume.reserveMiB >= 2048 &&
        volume.freeMiB >= BUDGETS.diskMiB + BUDGETS.walMiB + volume.reserveMiB
    ) ||
    !object(r.binaryCapability) ||
    r.binaryCapability.supported !== false ||
    r.binaryCapability.probeHex !== '0080fffe5c' ||
    r.binaryCapability.observedType !== 'string' ||
    !object(r.integrity) ||
    r.integrity.status !== 'PASS' ||
    r.integrity.binaryStatus !== 'UNSUPPORTED_INSTALLED_DRIVER' ||
    r.integrity.singleText !== 5 ||
    r.integrity.singleBinary !== 0 ||
    r.integrity.concurrentText !== 24 ||
    r.integrity.concurrentBinary !== 0 ||
    r.integrity.verifiedSha256 !== FIXTURE_SHA ||
    !object(r.sequelizeTextReference) ||
    r.sequelizeTextReference.verified !== true ||
    r.sequelizeTextReference.sha256 !== FIXTURE_SHA ||
    !dense(r.protocolEncodingMs, 5, positive) ||
    !dense(r.inserts, 5, insertObservation) ||
    !object(r.singles) ||
    !dense(r.singles.text, 5, singleObservation) ||
    !dense(r.singles.binary, 0, () => false) ||
    !object(r.concurrent) ||
    r.concurrent.imports !== 8 ||
    !dense(r.concurrent.binary, 0, () => false) ||
    !dense(
      r.concurrent.fixtures,
      8,
      (item, index) =>
        object(item) &&
        item.seed === `${SEED}-worker-${index}` &&
        positiveInteger(item.bytes) &&
        item.bytes <= r.candidateBytes &&
        sha256(item.sha256)
    ) ||
    !dense(
      r.concurrent.text,
      3,
      (wave) =>
        object(wave) &&
        positive(wave.wallMs) &&
        observation(wave.observation) &&
        dense(wave.reads, 8, (read, index) =>
          concurrentRead(read, r.concurrent.fixtures[index])
        ) &&
        wave.reads.every(
          (read) => read.completeMs <= wave.wallMs + TIMING_TOLERANCE_MS
        )
    ) ||
    !object(r.explainInsert) ||
    r.explainInsert.actualWrite !== true ||
    r.explainInsert.measuredCount !== 1 ||
    !positive(r.explainInsert.executionMs) ||
    !number(r.explainInsert.planningMs) ||
    !positive(r.explainInsert.clientWallMs) ||
    !object(r.memory) ||
    !number(r.memory.sampledProcessMaxRssMiB) ||
    r.memory.sampledProcessMaxRssMiB > BUDGETS.memoryMiB ||
    !memorySnapshot(r.memory.current) ||
    !object(r.lastResourceCheck) ||
    ![
      'walConsumedBytes',
      'walRemainingBytes',
      'ownedDiskBytes',
      'diskRemainingBytes',
      'rssBytes',
    ].every((key) => number(r.lastResourceCheck[key])) ||
    r.lastResourceCheck.walConsumedBytes > BUDGETS.walMiB * safety.MiB ||
    r.lastResourceCheck.ownedDiskBytes > BUDGETS.diskMiB * safety.MiB ||
    r.lastResourceCheck.rssBytes > BUDGETS.memoryMiB * safety.MiB ||
    !object(r.schemaEvidence) ||
    !OPERATION_SCHEMA.test(r.schemaEvidence.name) ||
    !positiveInteger(r.schemaEvidence.oid) ||
    !positiveInteger(r.schemaEvidence.owner) ||
    !object(r.preCatalog) ||
    !object(r.postCatalog) ||
    !sha256(r.preCatalog.sha256) ||
    r.postCatalog.sha256 !== r.preCatalog.sha256 ||
    r.preCatalog.operationSchemas !== 0 ||
    r.preCatalog.operationSessions !== 0 ||
    r.postCatalog.operationSchemas !== 0 ||
    r.postCatalog.operationSessions !== 0 ||
    !object(r.walAccounting) ||
    !number(r.walAccounting.globalConsumedBytes) ||
    r.walAccounting.globalConsumedBytes > BUDGETS.walMiB * safety.MiB ||
    r.walAccounting.globalConsumedBytes <
      r.lastResourceCheck.walConsumedBytes ||
    r.walAccounting.remainingBudgetBytes !==
      BUDGETS.walMiB * safety.MiB - r.walAccounting.globalConsumedBytes
  )
    return false;
  const workerFixtureDigests = new Set();
  const workerManifestDigests = new Set();
  const workerPlanDigests = new Set();
  for (let index = 0; index < 8; index++) {
    const first = r.concurrent.text[0].reads[index].verifiedResult;
    const fixtureDigest = r.concurrent.fixtures[index].sha256;
    if (
      fixtureDigest === FIXTURE_SHA ||
      first.manifestSha256 === FIXTURE_MANIFEST_SHA ||
      first.planSha256 === FIXTURE_PLAN_SHA ||
      workerFixtureDigests.has(fixtureDigest) ||
      workerManifestDigests.has(first.manifestSha256) ||
      workerPlanDigests.has(first.planSha256)
    )
      return false;
    workerFixtureDigests.add(fixtureDigest);
    workerManifestDigests.add(first.manifestSha256);
    workerPlanDigests.add(first.planSha256);
    if (
      r.concurrent.text.some(
        (wave) =>
          wave.reads[index].verifiedResult.manifestSha256 !==
            first.manifestSha256 ||
          wave.reads[index].verifiedResult.planSha256 !== first.planSha256
      )
    )
      return false;
  }
  return true;
};

const gcEntry = (item) => ({
  kind: item.detail.kind,
  durationMs: item.duration,
});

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

module.exports = {
  AUTH,
  BUDGETS,
  parseArgs,
  preflight,
  completeReport,
  gcEntry,
  main,
};
