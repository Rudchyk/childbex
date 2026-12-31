/** DB-free, isolated-process compact verifier comparison. Requires --expose-gc. */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { performance, PerformanceObserver } = require('node:perf_hooks');

const MiB = 1024 * 1024;
const fields = ['rss', 'heapUsed', 'external', 'arrayBuffers'];
const snapshot = () => {
  const usage = process.memoryUsage();
  return Object.fromEntries(fields.map((key) => [key, usage[key] / MiB]));
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[2], min: sorted[0], max: sorted[4] };
};
const sourceProvenance = (moduleRoot) => {
  const root = path.resolve(moduleRoot);
  const names = {
    verifier: 'issue101-inventory-verify.cjs',
    compact: 'issue101-inventory-compact.cjs',
    fixture: 'issue101-inventory-fixture.cjs',
  };
  const verifierPath = require.resolve(path.join(root, names.verifier));
  const verify = require(verifierPath).verify;
  const sourceFiles = Object.fromEntries(
    Object.entries(names).map(([key, name]) => {
      const loadedPath = require.resolve(path.join(root, name));
      if (
        !require.cache[loadedPath] ||
        (key !== 'verifier' &&
          !require.cache[verifierPath].children.some(
            (child) => child.filename === loadedPath
          ))
      )
        throw Error(`Measurement module was not loaded: ${name}`);
      return [
        key,
        { path: loadedPath, sha256: sha(fs.readFileSync(loadedPath)) },
      ];
    })
  );
  return { verify, sourceFiles };
};

const measure = async ({
  moduleRoot,
  fixturePath,
  fixtureSha256,
  shape,
  entropy,
}) => {
  if (!global.gc) throw Error('Use --expose-gc for matched memory baselines');
  if (
    !['new', 'borrowed', 'mixed'].includes(shape) ||
    !['compressible', 'incompressible'].includes(entropy) ||
    !/^[0-9a-f]{64}$/.test(fixtureSha256)
  )
    throw Error('Invalid verifier measurement configuration');
  const { verify, sourceFiles } = sourceProvenance(moduleRoot);
  const verifierSourceSha256 = sourceFiles.verifier.sha256;
  const loadStart = performance.now();
  const bytes = fs.readFileSync(fixturePath);
  const loadMs = performance.now() - loadStart;
  if (sha(bytes) !== fixtureSha256)
    throw Error('Fixture bytes changed from bound manifest');
  const input = {
    bytes,
    storedDigest: Buffer.from(fixtureSha256, 'hex'),
    expectedDigest: fixtureSha256,
    representation: 'compact',
    expected: { count: 50000, shape, entropy, seed: 'childbex-101-f33a-v1' },
  };
  const warmStart = performance.now();
  const warmed = verify(input);
  const warmupMs = performance.now() - warmStart;
  const results = [];
  let lastVerified;
  for (let i = 0; i < 5; i++) {
    global.gc();
    const before = snapshot();
    const peak = { ...before };
    const gc = [];
    const observer = new PerformanceObserver((list) => {
      for (const item of list.getEntries())
        gc.push({ durationMs: item.duration, kind: item.detail?.kind ?? null });
    });
    const sampler = setInterval(() => {
      const current = snapshot();
      for (const field of fields)
        peak[field] = Math.max(peak[field], current[field]);
    }, 10);
    observer.observe({ entryTypes: ['gc'] });
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    let verified;
    try {
      verified = verify(input);
      lastVerified = verified;
    } finally {
      const wallMs = performance.now() - start;
      const cpu = process.cpuUsage(cpuStart);
      clearInterval(sampler);
      await new Promise((resolve) => setTimeout(resolve, 20));
      observer.disconnect();
      const after = snapshot();
      for (const field of fields)
        peak[field] = Math.max(peak[field], after[field]);
      for (const stage of Object.values(verified?.phaseMemoryMiB ?? {}))
        for (const field of fields)
          peak[field] = Math.max(peak[field], stage[field]);
      results.push({
        wallMs,
        processCpuMs: (cpu.user + cpu.system) / 1000,
        phaseMs: verified?.phaseMs,
        memory: {
          baselineMiB: before,
          sampledPeakMiB: peak,
          sampledIncrementMiB: Object.fromEntries(
            fields.map((field) => [
              field,
              Math.max(0, peak[field] - before[field]),
            ])
          ),
          processLifetimeMaxRssMiB: process.resourceUsage().maxRSS / 1024,
          limitation:
            '10 ms timer cannot sample inside synchronous verification; phase-boundary snapshots may miss transient peaks; GC and allocator retention affect RSS',
        },
        gc: {
          count: gc.length,
          totalDurationMs: gc.reduce((n, x) => n + x.durationMs, 0),
        },
      });
    }
  }
  const comparable = (result) => ({
    sha256: result.sha256,
    count: result.count,
    newCount: result.newCount,
    borrowedCount: result.borrowedCount,
    manifestSha256: result.manifestSha256,
    planSha256: result.planSha256,
    projectedSeries: result.projectedSeries,
  });
  const output = {
    moduleRoot,
    verifierSourceSha256,
    sourceFiles,
    fixturePath,
    fixtureSha256,
    bytes: bytes.length,
    shape,
    entropy,
    count: 50000,
    node: process.version,
    pid: process.pid,
    loadMs,
    warmupMs,
    warmupResult: comparable(warmed),
    verified: comparable(lastVerified),
    observations: results,
    wallMs: summary(results.map((x) => x.wallMs)),
    processCpuMs: summary(results.map((x) => x.processCpuMs)),
  };
  return output;
};

if (require.main === module) {
  const [moduleRoot, fixturePath, fixtureSha256, shape, entropy] =
    process.argv.slice(2);
  measure({ moduleRoot, fixturePath, fixtureSha256, shape, entropy })
    .then((output) => process.stdout.write(JSON.stringify(output) + '\n'))
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}

module.exports = { measure, sourceProvenance };
