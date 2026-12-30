/** Validates operator-supplied Windows filesystem observations, not live capacity. */
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const MiB = 1024 * 1024;
const load = (path, expectedDigest, read = readFileSync, now = Date.now()) => {
  if (
    typeof path !== 'string' ||
    !path ||
    !expectedDigest ||
    !/^[0-9a-f]{64}$/.test(expectedDigest)
  )
    throw Error('Capacity evidence file and digest are required');
  const bytes = read(path);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== expectedDigest)
    throw Error('Capacity evidence digest changed');
  let evidence;
  try {
    evidence = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw Error('Malformed capacity evidence');
  }
  const age = now - Date.parse(evidence?.observedAt);
  if (
    !evidence ||
    evidence.version !== 1 ||
    evidence.platform !== 'windows' ||
    typeof evidence.operator !== 'string' ||
    !evidence.operator.trim() ||
    typeof evidence.host !== 'string' ||
    !evidence.host.trim() ||
    evidence.instance?.version !== '17.4' ||
    evidence.instance?.database !== 'childbex_test' ||
    evidence.instance?.port !== 5432 ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > 30 * 60 * 1000 ||
    !Number.isSafeInteger(evidence.budgetsMiB?.disk) ||
    !Number.isSafeInteger(evidence.budgetsMiB?.wal) ||
    !Array.isArray(evidence.volumes) ||
    !evidence.volumes.length ||
    !['data', 'wal', 'tablespace'].every((role) =>
      evidence.volumes.some((x) => x.roles?.includes(role))
    )
  )
    throw Error('Incomplete or stale Windows capacity evidence');
  const seen = new Set();
  for (const volume of evidence.volumes) {
    if (
      typeof volume.identity !== 'string' ||
      !volume.identity.trim() ||
      seen.has(volume.identity) ||
      typeof volume.path !== 'string' ||
      !volume.path.trim() ||
      !Array.isArray(volume.roles) ||
      !volume.roles.length ||
      volume.roles.some((x) => !['data', 'wal', 'tablespace'].includes(x)) ||
      !Number.isSafeInteger(volume.freeMiB) ||
      volume.freeMiB < 1 ||
      !Number.isSafeInteger(volume.reserveMiB) ||
      volume.reserveMiB < 2048
    )
      throw Error('Invalid capacity volume observation');
    seen.add(volume.identity);
  }
  return {
    ...evidence,
    sha256: digest,
    kind: 'operator-supplied; not independently measured by harness',
  };
};
const admit = (evidence, budgets) => {
  if (
    !evidence?.volumes ||
    !Number.isSafeInteger(budgets?.diskMiB) ||
    !Number.isSafeInteger(budgets?.walMiB)
  )
    throw Error('Invalid capacity budget');
  if (
    evidence.budgetsMiB.disk !== budgets.diskMiB ||
    evidence.budgetsMiB.wal !== budgets.walMiB
  )
    throw Error('Operator capacity evidence budget mismatch');
  for (const volume of evidence.volumes) {
    const required =
      volume.reserveMiB +
      (volume.roles.some((x) => x === 'data' || x === 'tablespace')
        ? budgets.diskMiB
        : 0) +
      (volume.roles.includes('wal') ? budgets.walMiB : 0);
    if (volume.freeMiB < required)
      throw Error(
        `Insufficient operator-observed capacity on ${volume.identity}`
      );
  }
  return true;
};
module.exports = { load, admit, MiB };
