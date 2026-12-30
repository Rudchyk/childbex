/** Pure future-run budget, deadline and verdict logic. No DB driver. */
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const TARGETS = Object.freeze({
  incrementalRssMiB: 256,
  insertP95Ms: 500,
  readP95Ms: 500,
  updateP95Ms: 100,
  lockUpperP99Ms: 250,
  concurrentRatio: 2,
});
const LIMITS = Object.freeze({
  setupWalReserve: 2 * GiB,
  singleWalReserve: 1 * GiB,
  waveWalReserve: 8 * GiB,
  cleanupWalReserve: 1 * GiB,
  setupDiskReserve: 1 * GiB,
  singleDiskReserve: 1 * GiB,
  waveDiskReserve: 4 * GiB,
  cleanupDiskReserve: 1 * GiB,
  cleanupMs: 5 * 60 * 1000,
});
const SCENARIOS = new Set(
  ['new', 'borrowed', 'mixed'].flatMap((shape) =>
    ['compressible', 'incompressible'].map((entropy) => `${shape}/${entropy}`)
  )
);

class BenchmarkAbort extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'BenchmarkAbort';
    this.code = code;
  }
}

const snapshotCheck = (snapshot, config, unit, now = Date.now()) => {
  if (unit !== 'cleanup' && now >= config.measurementDeadlineMs)
    throw new BenchmarkAbort('MEASUREMENT_TIMEOUT', 'cleanup phase required');
  if (!['setup', 'single', 'wave', 'cleanup'].includes(unit))
    throw new BenchmarkAbort(
      'UNKNOWN_UNIT',
      'resource reservation is required'
    );
  const walNeed =
    (unit === 'wave'
      ? LIMITS.waveWalReserve
      : unit === 'setup'
      ? LIMITS.setupWalReserve
      : unit === 'cleanup'
      ? 0
      : LIMITS.singleWalReserve) + LIMITS.cleanupWalReserve;
  const diskNeed =
    (unit === 'wave'
      ? LIMITS.waveDiskReserve
      : unit === 'setup'
      ? LIMITS.setupDiskReserve
      : unit === 'cleanup'
      ? 0
      : LIMITS.singleDiskReserve) + LIMITS.cleanupDiskReserve;
  if (
    !Number.isFinite(snapshot.walBytes) ||
    snapshot.walBytes < 0 ||
    snapshot.walBytes + walNeed > config.walMiB * MiB
  )
    throw new BenchmarkAbort(
      'WAL_BUDGET',
      'insufficient reserve for next unit and cleanup'
    );
  if (
    !Number.isFinite(snapshot.diskBytes) ||
    snapshot.diskBytes < 0 ||
    snapshot.diskBytes + diskNeed > config.diskMiB * MiB
  )
    throw new BenchmarkAbort(
      'DISK_BUDGET',
      'insufficient operation-owned space reserve'
    );
  if (
    !Number.isFinite(snapshot.rssBytes) ||
    snapshot.rssBytes < 0 ||
    !Number.isFinite(snapshot.availableMemoryBytes) ||
    snapshot.rssBytes > config.memoryMiB * MiB ||
    snapshot.availableMemoryBytes <
      Math.max(512 * MiB, config.memoryMiB * MiB - snapshot.rssBytes)
  )
    throw new BenchmarkAbort(
      'MEMORY_BUDGET',
      'insufficient process or free-memory headroom'
    );
  return {
    walConsumedBytes: snapshot.walBytes,
    walRemainingBytes: config.walMiB * MiB - snapshot.walBytes,
    ownedDiskBytes: snapshot.diskBytes,
    diskRemainingBytes: config.diskMiB * MiB - snapshot.diskBytes,
    rssBytes: snapshot.rssBytes,
    capacityKind:
      'operator-supplied preflight; no live server filesystem reading',
    enforcement:
      'conservative admission on sampled resource state; transient overshoot remains possible',
  };
};

/** No new unit starts after failure; cleanup error never hides the primary error. */
const runUnits = async ({ units, before, after, cleanup, now = Date.now }) => {
  let primary, cleanupError;
  const completed = [];
  try {
    for (const unit of units) {
      await before(unit, now());
      await unit.run();
      await after(unit, now());
      completed.push(unit.name);
    }
  } catch (error) {
    primary = error;
  }
  try {
    await cleanup();
  } catch (error) {
    cleanupError = error;
  }
  return {
    completed,
    primaryError: primary?.message ?? null,
    cleanupError: cleanupError?.message ?? null,
    status: primary || cleanupError ? 'ABORTED' : 'MEASURED',
  };
};

const verdict = (report) => {
  const absent = { status: 'NOT_EVALUATED', observed: null };
  const evaluate = (value, limit, adequate) =>
    !adequate || !Number.isFinite(value)
      ? { ...absent }
      : { status: value <= limit ? 'PASS' : 'FAIL', observed: value, limit };
  const complete = report?.status === 'MEASURED_REPRESENTATIVE_FIXTURE';
  const shapes = Array.isArray(report?.shapes) ? report.shapes : [];
  const all = (extract, required) => {
    if (
      !complete ||
      !required ||
      shapes.length < required ||
      shapes.some((shape) => !Number.isFinite(extract(shape)))
    )
      return NaN;
    return Math.max(...shapes.map(extract));
  };
  const n = report?.mode === 'screen' ? 30 : report?.mode === 'tail' ? 1000 : 0;
  const enough =
    complete &&
    shapes.length >= (report.mode === 'screen' ? 6 : 1) &&
    shapes.every(
      (x) =>
        x.latencyMs?.insert?.n >= n &&
        x.latencyMs?.readAndVerify?.n >= n &&
        x.latencyMs?.stateUpdate?.n >= n
    );
  const result = {
    incrementalRss: evaluate(
      all((x) => x.rssIncrementMiB, 1),
      TARGETS.incrementalRssMiB,
      enough
    ),
    insertP95: evaluate(
      all((x) => x.latencyMs?.insert?.p95, 1),
      TARGETS.insertP95Ms,
      enough
    ),
    readP95: evaluate(
      all((x) => x.latencyMs?.readAndVerify?.p95, 1),
      TARGETS.readP95Ms,
      enough
    ),
    updateP95: evaluate(
      all((x) => x.latencyMs?.stateUpdate?.p95, 1),
      TARGETS.updateP95Ms,
      enough
    ),
    lockUpperP99: evaluate(
      all((x) => x.latencyMs?.lockHoldUpper?.p99, 1),
      TARGETS.lockUpperP99Ms,
      enough &&
        report.mode === 'tail' &&
        shapes.every((x) => x.latencyMs?.lockHoldUpper?.n >= 1000)
    ),
    concurrentInsertRatio: evaluate(
      report?.concurrent?.p95VersusSingle?.insert,
      TARGETS.concurrentRatio,
      enough && report.concurrent?.insertMs?.n >= 240
    ),
    concurrentReadRatio: evaluate(
      report?.concurrent?.p95VersusSingle?.read,
      TARGETS.concurrentRatio,
      enough && report.concurrent?.readMs?.n >= 240
    ),
  };
  return {
    thresholds: result,
    overall: Object.values(result).some((x) => x.status === 'FAIL')
      ? 'FAIL'
      : Object.values(result).every((x) => x.status === 'PASS')
      ? 'PASS'
      : 'NOT_EVALUATED',
    note: 'Screen p99 is NOT_EVALUATED; process RSS and clock-based lock hold are estimates',
  };
};

const completeReport = (report) =>
  !!report &&
  report.status === 'MEASURED_REPRESENTATIVE_FIXTURE' &&
  ['legacy', 'compact'].includes(report.representation) &&
  report.measurementsCompleted === true &&
  !report.abortReason &&
  !!report.schemaEvidence?.name &&
  Number.isFinite(report.walAccounting?.globalConsumedBytes) &&
  report.walAccounting.globalConsumedBytes <= report.budgetsMiB?.wal * MiB &&
  report.outcomes?.measurement === 'PASS' &&
  report.outcomes?.safety === 'PASS' &&
  report.outcomes?.cleanup === 'PASS' &&
  !!report.preCatalog &&
  !!report.postCatalog &&
  report.preCatalog.sha256 === report.postCatalog.sha256 &&
  report.postCatalog.operationSchemas === 0 &&
  report.postCatalog.operationSessions === 0 &&
  Array.isArray(report.shapes) &&
  report.shapes.length ===
    (report.mode === 'screen' ? 6 : report.mode === 'tail' ? 1 : -1) &&
  report.shapes.every((x) => SCENARIOS.has(`${x.shape}/${x.entropy}`)) &&
  (report.mode !== 'screen' ||
    new Set(report.shapes.map((x) => `${x.shape}/${x.entropy}`)).size === 6) &&
  (report.mode !== 'tail' ||
    (report.tailSelection?.candidateId &&
      report.tailSelection.scenario ===
        `${report.shapes[0]?.shape}/${report.shapes[0]?.entropy}`)) &&
  report.shapes.every((shape) =>
    [
      'insert',
      'rawRead',
      'readAndVerify',
      'stateUpdate',
      'lockHoldUpper',
    ].every(
      (key) =>
        shape.latencyMs?.[key]?.n >= (report.mode === 'screen' ? 30 : 1000)
    )
  ) &&
  report.shapes.every(
    (shape) => shape.fullVerification?.count === report.maxImages
  ) &&
  report.concurrent?.imports === 8 &&
  report.concurrent?.waves === 30 &&
  report.concurrent?.insertMs?.n >= 240 &&
  report.concurrent?.readMs?.n >= 240 &&
  report.concurrent?.rawReadMs?.n >= 240 &&
  JSON.stringify(report.screening) === JSON.stringify(verdict(report)) &&
  JSON.stringify(report.outcomes) === JSON.stringify(outcomes(report)) &&
  report.cleanup?.status === 'CLEAN';

const outcomes = (report) => ({
  measurement:
    report.measurementsCompleted && !report.abortReason ? 'PASS' : 'FAIL',
  safety:
    Number.isFinite(report.walAccounting?.globalConsumedBytes) &&
    report.walAccounting.globalConsumedBytes <= report.budgetsMiB?.wal * MiB &&
    !report.safetyError
      ? 'PASS'
      : 'FAIL',
  cleanup:
    report.cleanup?.status === 'CLEAN' &&
    report.preCatalog?.sha256 === report.postCatalog?.sha256 &&
    report.postCatalog?.operationSchemas === 0 &&
    report.postCatalog?.operationSessions === 0
      ? 'PASS'
      : 'FAIL',
  performance: verdict(report).overall,
});

module.exports = {
  MiB,
  GiB,
  TARGETS,
  LIMITS,
  BenchmarkAbort,
  snapshotCheck,
  runUnits,
  verdict,
  completeReport,
  outcomes,
};
