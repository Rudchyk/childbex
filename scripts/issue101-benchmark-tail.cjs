/** Predetermined, fail-closed screen-to-tail decision. No database access. */
const { createHash } = require('node:crypto');
const safety = require('./issue101-benchmark-safety.cjs');
const shapeNames = ['new', 'borrowed', 'mixed'];
const entropies = ['compressible', 'incompressible'];
const scenarios = shapeNames.flatMap((shape) =>
  entropies.map((entropy) => `${shape}/${entropy}`)
);
const identity = (config) =>
  createHash('sha256')
    .update(
      JSON.stringify({
        fixtureVersion: config.fixtureVersion,
        representation: config.representation,
        seed: config.seed,
        candidateBytes: config.candidateBytes,
        maxImages: config.maxImages,
        iterations: config.iterations,
        budgetsMiB: config.budgetsMiB,
      })
    )
    .digest('hex');
const select = (report, expected, now = Date.now()) => {
  if (
    !report ||
    report.mode !== 'screen' ||
    !Number.isFinite(Date.parse(report.completedAt)) ||
    now - Date.parse(report.completedAt) < 0 ||
    now - Date.parse(report.completedAt) > 24 * 60 * 60 * 1000 ||
    report.candidateId !== identity(report) ||
    report.candidateId !== identity(expected) ||
    !safety.completeReport(report) ||
    report.outcomes?.measurement !== 'PASS' ||
    report.outcomes?.safety !== 'PASS' ||
    report.outcomes?.cleanup !== 'PASS' ||
    report.outcomes?.performance === 'FAIL' ||
    report.shapes.length !== 6 ||
    new Set(report.shapes.map((x) => `${x.shape}/${x.entropy}`)).size !== 6 ||
    report.shapes.some((x) => !scenarios.includes(`${x.shape}/${x.entropy}`))
  )
    throw Error('Missing, failed, stale or incompatible screen evidence');
  const metrics = [
    ['bytes', (x) => x.bytes],
    [
      'storage',
      (x) =>
        /^[1-9][0-9]*$/.test(x.storageBytes?.table_bytes ?? '')
          ? Number(x.storageBytes.table_bytes)
          : NaN,
    ],
    ['wal', (x) => x.globalWalDeltaBytes],
    ['rss', (x) => x.rssIncrementMiB],
    ['insert', (x) => x.latencyMs?.insert?.p95],
    ['readVerify', (x) => x.latencyMs?.readAndVerify?.p95],
    ['lock', (x) => x.latencyMs?.lockHoldUpper?.max],
  ];
  const winners = metrics.map(([name, get]) => {
    if (report.shapes.some((x) => !Number.isFinite(get(x)) || get(x) <= 0))
      throw Error(`Missing screen ${name} metric`);
    const sorted = [...report.shapes].sort(
      (a, b) =>
        get(b) - get(a) ||
        `${a.shape}/${a.entropy}`.localeCompare(`${b.shape}/${b.entropy}`)
    );
    return {
      name,
      scenario: `${sorted[0].shape}/${sorted[0].entropy}`,
      value: get(sorted[0]),
      runnerUp: get(sorted[1]),
    };
  });
  const material = winners.filter(
    (x) => x.value > 0 && x.value > x.runnerUp * 1.05
  );
  if (new Set(material.map((x) => x.scenario)).size > 1)
    throw Error(
      'Materially different screen metric dominators; owner decision required'
    );
  const selected = material[0]?.scenario ?? winners[0].scenario;
  return {
    scenario: selected,
    candidateId: report.candidateId,
    rule: 'unique >5% metric dominator, else largest serialized size; lexical tie break',
    winners,
  };
};
module.exports = { scenarios, identity, select };
