/** Isolated DB-free fixture process with bounded output, time and observed RSS. */
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const fixture = require('./issue101-inventory-fixture.cjs');
const compact = require('./issue101-inventory-compact.cjs');
const boundary = require('./issue101-inventory-boundary.cjs');
const memory = require('./issue101-benchmark-memory.cjs');
const { performance } = require('node:perf_hooks');
const MiB = 1024 * 1024;
const MAX_OUTPUT = 128 * MiB;
const MAX_CHILD_RSS = 1536 * MiB;
const CHILD_TIMEOUT_MS = 30_000;

const childRssBytes = (pid) => {
  try {
    const text = readFileSync(`/proc/${pid}/status`, 'utf8');
    return Number(/VmRSS:\s+(\d+) kB/.exec(text)?.[1] ?? 0) * 1024;
  } catch {
    return 0;
  }
};

const generate = (options, dependencies = {}) =>
  new Promise((resolve, reject) => {
    const spawnChild = dependencies.spawn ?? spawn;
    const child = spawnChild(
      process.execPath,
      [
        '--max-old-space-size=1024',
        __filename,
        '--child',
        JSON.stringify(options),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const buffers = [];
    const parentMemory = memory.scope();
    let length = 0,
      stderr = '',
      peakRssBytes = 0,
      abortReason;
    const fail = (reason) => {
      if (abortReason) return;
      abortReason = reason;
      child.kill('SIGKILL');
    };
    const timeout = setTimeout(
      () => fail('Fixture generation timeout'),
      CHILD_TIMEOUT_MS
    );
    const sampler = setInterval(() => {
      const currentChildRss = childRssBytes(child.pid);
      peakRssBytes = Math.max(peakRssBytes, currentChildRss);
      parentMemory.sample(currentChildRss);
      if (peakRssBytes > MAX_CHILD_RSS)
        fail('Fixture child RSS limit exceeded');
      if (
        dependencies.memoryMiB &&
        process.memoryUsage().rss + peakRssBytes > dependencies.memoryMiB * MiB
      )
        fail('Aggregate fixture generation memory budget exceeded');
    }, 25);
    child.stdout.on('data', (bytes) => {
      parentMemory.sample(childRssBytes(child.pid));
      length += bytes.length;
      if (length > MAX_OUTPUT) fail('Fixture output limit exceeded');
      else if (
        dependencies.memoryMiB &&
        process.memoryUsage().rss + peakRssBytes > dependencies.memoryMiB * MiB
      )
        fail('Aggregate fixture generation memory budget exceeded');
      else buffers.push(bytes);
    });
    child.stderr.on('data', (bytes) => {
      stderr += bytes.toString();
      if (stderr.length > 4096) fail('Fixture metadata limit exceeded');
    });
    child.on('error', (error) => fail(error.message));
    child.on('close', (code) => {
      clearTimeout(timeout);
      clearInterval(sampler);
      if (abortReason || code !== 0)
        return reject(Error(abortReason ?? `Fixture child failed: ${stderr}`));
      try {
        const bytes = Buffer.concat(buffers, length);
        const metadata = JSON.parse(stderr);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        parentMemory.sample();
        if (sha256 !== metadata.sha256 || bytes.length !== metadata.bytes)
          throw Error('Fixture child digest or length mismatch');
        resolve({
          bytes,
          sha256,
          value: {
            uploadId: metadata.uploadId,
            operationId: metadata.operationId,
            generation: metadata.generation,
          },
          childPeakRssMiB: Math.max(peakRssBytes / MiB, metadata.maxRssMiB),
          generationMs: metadata.generationMs,
          serializationMs: metadata.serializationMs,
          validationMs: metadata.validationMs,
          hashingMs: metadata.hashingMs,
          childBaselineRssMiB: metadata.baselineRssMiB,
          childMemory: metadata.memory,
          parentMemory: parentMemory.result(),
          aggregateIncrementMiB: parentMemory.result().simultaneousIncrementMiB,
        });
      } catch (error) {
        reject(error);
      }
    });
  });

if (require.main === module) {
  if (process.argv[2] !== '--child') throw Error('Child-only fixture worker');
  const options = JSON.parse(process.argv[3]);
  const baselineRssMiB = process.memoryUsage().rss / MiB;
  const start = performance.now();
  const original = options.boundary
    ? boundary.boundaryCounts(options)
    : options.representation === 'compact'
    ? compact.generate(options)
    : fixture.inventory(options);
  const generationMs = performance.now() - start;
  const afterGeneration = process.memoryUsage();
  const validationStart = performance.now();
  if (!options.boundary && options.representation === 'compact')
    compact.reconstruct(original, false);
  const validationMs = performance.now() - validationStart;
  const afterValidation = process.memoryUsage();
  const serialStart = performance.now();
  const value = original;
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  const serializationMs = performance.now() - serialStart;
  const afterSerialization = process.memoryUsage();
  const hashStart = performance.now();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const hashingMs = performance.now() - hashStart;
  const afterHashing = process.memoryUsage();
  process.stderr.write(
    JSON.stringify({
      bytes: bytes.length,
      sha256,
      uploadId: value.uploadId,
      operationId: value.operationId,
      generation: value.generation,
      representation: options.representation ?? 'legacy',
      generationMs,
      validationMs,
      serializationMs,
      hashingMs,
      baselineRssMiB,
      maxRssMiB: process.resourceUsage().maxRSS / 1024,
      memory: {
        generationMiB: Object.fromEntries(
          ['rss', 'heapUsed', 'external', 'arrayBuffers'].map((x) => [
            x,
            afterGeneration[x] / MiB,
          ])
        ),
        serializationMiB: Object.fromEntries(
          ['rss', 'heapUsed', 'external', 'arrayBuffers'].map((x) => [
            x,
            afterSerialization[x] / MiB,
          ])
        ),
        validationMiB: Object.fromEntries(
          ['rss', 'heapUsed', 'external', 'arrayBuffers'].map((x) => [
            x,
            afterValidation[x] / MiB,
          ])
        ),
        hashingMiB: Object.fromEntries(
          ['rss', 'heapUsed', 'external', 'arrayBuffers'].map((x) => [
            x,
            afterHashing[x] / MiB,
          ])
        ),
        kind: 'fresh child process; RSS high-water includes generation and serialization',
      },
    })
  );
  process.stdout.write(bytes);
}
module.exports = { generate, MAX_OUTPUT, MAX_CHILD_RSS, CHILD_TIMEOUT_MS };
