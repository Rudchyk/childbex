/** DB-free, one-shape-per-process comparison; never loads a database driver. */
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const legacy = require('./issue101-inventory-fixture.cjs');
const compact = require('./issue101-inventory-compact.cjs');

const measure = (shape) => {
  const start = performance.now();
  const original = legacy.fixture({ count: legacy.MAX_IMAGES, shape });
  const generatedMs = performance.now() - start;
  const firstParse = performance.now();
  const parsedOriginal = JSON.parse(original.bytes.toString('utf8'));
  const originalParseMs = performance.now() - firstParse;
  assert.deepEqual(parsedOriginal, original.value);
  const compactStart = performance.now();
  const value = compact.fromLegacy(original.value);
  const encoded = compact.serialize(value);
  const compactSerializeMs = performance.now() - compactStart;
  const compactParseStart = performance.now();
  const decoded = compact.parse(encoded.bytes);
  const compactParseAndReconstructMs = performance.now() - compactParseStart;
  assert.deepEqual(decoded.reconstructed, original.value);
  return {
    shape,
    count: legacy.MAX_IMAGES,
    original: { bytes: original.bytes.length, sha256: original.sha256 },
    compact: { bytes: encoded.bytes.length, sha256: encoded.sha256 },
    reductionPercent: Number(
      ((1 - encoded.bytes.length / original.bytes.length) * 100).toFixed(2)
    ),
    generatedMs,
    originalParseMs,
    compactSerializeMs,
    compactParseAndReconstructMs,
    maxRssMiB: process.resourceUsage().maxRSS / 1024,
    heapUsedMiB: process.memoryUsage().heapUsed / 1048576,
    note: 'Process high-water includes both retained representations and validation graphs',
  };
};
if (require.main === module) {
  if (process.argv[2] === '--child') {
    const shape = process.argv[3];
    if (!['new', 'borrowed', 'mixed'].includes(shape))
      throw Error('Invalid shape');
    process.stdout.write(JSON.stringify(measure(shape)) + '\n');
  } else {
    if (process.argv.length !== 2) throw Error('Invalid comparison argument');
    const results = [];
    for (const shape of ['new', 'borrowed', 'mixed']) {
      const child = spawnSync(
        process.execPath,
        ['--max-old-space-size=2048', __filename, '--child', shape],
        { encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 }
      );
      if (child.error || child.status !== 0)
        throw (
          child.error ?? Error(`Comparison ${shape} failed: ${child.stderr}`)
        );
      results.push(JSON.parse(child.stdout));
    }
    process.stdout.write(
      JSON.stringify({ mode: 'DB_FREE_COMPARISON', results }) + '\n'
    );
  }
}
module.exports = { measure };
