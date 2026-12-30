/** DB-free F.3.3A generator and authorization tests. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./issue101-inventory-fixture.cjs');
const compact = require('./issue101-inventory-compact.cjs');
const bounded = require('./issue101-inventory-bounded.cjs');
const launcher = require('./issue101-inventory-benchmark.cjs');
const safety = require('./issue101-benchmark-safety.cjs');
const catalog = require('./issue101-benchmark-catalog.cjs');
const boundary = require('./issue101-inventory-boundary.cjs');
const verification = require('./issue101-inventory-verify.cjs');
const memory = require('./issue101-benchmark-memory.cjs');
const capacity = require('./issue101-benchmark-capacity.cjs');
const tail = require('./issue101-benchmark-tail.cjs');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');

test('canonical generator is seeded, complete and uses legal maximum fields', () => {
  const options = { count: 32, shape: 'mixed', entropy: 'incompressible' };
  const first = fixture.fixture(options);
  const second = fixture.fixture(options);
  assert.equal(first.sha256, second.sha256);
  assert.ok(first.bytes.equals(second.bytes));
  assert.equal(first.value.canonicalManifest.length, 32);
  assert.equal(first.value.newImages.length, 16);
  assert.equal(first.value.borrowedImages.length, 16);
  assert.equal(
    new Set(first.value.canonicalManifest.map((x) => x.sopUid)).size,
    32
  );
  assert.ok(first.value.canonicalManifest.every((x) => x.sopUid.length === 64));
  assert.equal(first.value.newImages[0].finalKey.length, 181);
  assert.equal(first.value.newImages[0].tempKey.length, 250);
  assert.equal(first.value.marker.image.token.length, 64);
  assert.equal(first.value.borrowedImages[0].sourceSha256.length, 64);
  assert.ok(first.value.borrowedImages[0].device.length <= 20);
  assert.equal(first.value.manifestSha256.length, 64);
  assert.equal(first.value.planSha256.length, 64);
  assert.notEqual(
    first.sha256,
    fixture.fixture({ ...options, entropy: 'compressible' }).sha256
  );
});

test('default max count and bounded boundary search are deterministic', () => {
  const maximum = fixture.fixture({
    count: fixture.MAX_IMAGES,
    shape: 'mixed',
  });
  assert.equal(maximum.value.canonicalManifest.length, 50_000);
  assert.ok(maximum.bytes.length > fixture.CANDIDATE_BYTES);
  const first = fixture.boundaryCounts(
    'mixed',
    'incompressible',
    fixture.SEED,
    16_384,
    128
  );
  const second = fixture.boundaryCounts(
    'mixed',
    'incompressible',
    fixture.SEED,
    16_384,
    128
  );
  assert.deepEqual(first, second);
  assert.ok(first.below.bytes <= 16_384);
  assert.ok(first.above.bytes > 16_384);
  assert.equal(first.above.count, first.below.count + 1);
});

test('missing or invalid approval and unsafe target fail before runner invocation', async () => {
  let invoked = 0;
  const neverSpawn = () => {
    invoked++;
    throw Error('Runner must not start');
  };
  const args = [
    '--execute',
    '--mode=screen',
    '--representation=compact',
    '--memory-mib=4096',
    '--disk-mib=8192',
    '--wal-mib=32768',
    '--capacity-evidence=/does/not/exist',
    `--capacity-sha256=${'0'.repeat(64)}`,
  ];
  const previous = {
    auth: process.env.CHILDBEX_F33B_BENCH_AUTH,
    scratch: process.env.CHILDBEX_TEST_SCRATCH_AUTH,
    capacity: process.env.CHILDBEX_F33B_CAPACITY_AUTH,
    url: process.env.TEST_DATABASE_URL,
    gateway: process.env.CHILDBEX_TEST_WSL_HOST,
  };
  try {
    delete process.env.CHILDBEX_F33B_BENCH_AUTH;
    process.env.CHILDBEX_TEST_SCRATCH_AUTH = '1';
    process.env.CHILDBEX_F33B_CAPACITY_AUTH = 'OPERATOR_ATTESTED';
    process.env.TEST_DATABASE_URL =
      'postgres://u:p@localhost:5432/childbex_test';
    await assert.rejects(
      launcher.main(args, neverSpawn),
      /authorization is missing or invalid/
    );
    process.env.CHILDBEX_F33B_BENCH_AUTH = 'F33B_TAIL_APPROVED';
    await assert.rejects(
      launcher.main(args, neverSpawn),
      /authorization is missing or invalid/
    );
    process.env.CHILDBEX_F33B_BENCH_AUTH = launcher.AUTH.screen;
    delete process.env.CHILDBEX_TEST_SCRATCH_AUTH;
    await assert.rejects(
      launcher.main(args, neverSpawn),
      /Scratch-schema authorization is missing/
    );
    process.env.CHILDBEX_TEST_SCRATCH_AUTH = '1';
    delete process.env.CHILDBEX_F33B_CAPACITY_AUTH;
    await assert.rejects(
      launcher.main(args, neverSpawn),
      /capacity attestation is missing/
    );
    process.env.CHILDBEX_F33B_CAPACITY_AUTH = 'OPERATOR_ATTESTED';
    const gateway = require('./postgres-test-target.cjs').wslGateway();
    if (gateway) process.env.CHILDBEX_TEST_WSL_HOST = gateway;
    process.env.TEST_DATABASE_URL =
      'postgres://u:p@db.example.org:5432/childbex_test';
    await assert.rejects(launcher.main(args, neverSpawn), /local server/);
    process.env.TEST_DATABASE_URL = 'postgres://u:p@localhost:5432/childbex';
    await assert.rejects(launcher.main(args, neverSpawn), /childbex_test/);
    process.env.TEST_DATABASE_URL =
      'postgres://u:p@localhost:5433/childbex_test';
    await assert.rejects(launcher.main(args, neverSpawn), /5432/);
    process.env.TEST_DATABASE_URL =
      'postgres://u:p@localhost:5432/childbex_test';
    await assert.rejects(
      launcher.main(
        args.map((arg) =>
          arg.startsWith('--memory-mib=')
            ? '--memory-mib=9007199254740991'
            : arg
        ),
        neverSpawn
      ),
      /Insufficient available memory/
    );
    assert.equal(invoked, 0);
  } finally {
    for (const [key, value] of [
      ['CHILDBEX_F33B_BENCH_AUTH', previous.auth],
      ['CHILDBEX_TEST_SCRATCH_AUTH', previous.scratch],
      ['CHILDBEX_F33B_CAPACITY_AUTH', previous.capacity],
      ['TEST_DATABASE_URL', previous.url],
      ['CHILDBEX_TEST_WSL_HOST', previous.gateway],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('compact inventory round trips and rejects ambiguity before authority', () => {
  for (const shape of ['new', 'borrowed', 'mixed']) {
    const original = fixture.fixture({ count: 24, shape });
    const value = compact.fromLegacy(original.value);
    assert.deepEqual(compact.generate({ count: 24, shape }), value);
    const bytes = compact.serialize(value).bytes;
    assert.deepEqual(compact.parse(bytes).reconstructed, original.value);
    assert.ok(bytes.length < original.bytes.length);
    const extra = structuredClone(value);
    extra.images[0].unexpected = true;
    assert.throws(() => compact.serialize(extra), /Invalid or ambiguous/);
    const digest = structuredClone(value);
    digest.manifestSha256 = '0'.repeat(64);
    assert.throws(() => compact.serialize(digest), /digest mismatch/);
    const reversed = structuredClone(value);
    reversed.images.reverse();
    assert.throws(() => compact.serialize(reversed), /Invalid or ambiguous/);
    const brokenOnly = structuredClone(value);
    brokenOnly.images[0].classification = 'TRACKABLE_BROKEN';
    assert.throws(() => compact.serialize(brokenOnly), /Broken-only/);
    if (shape === 'new') {
      const duplicate = structuredClone(value);
      duplicate.images[1].objectToken = duplicate.images[0].objectToken;
      assert.throws(() => compact.serialize(duplicate), /Duplicate or invalid/);
    }
    if (shape === 'borrowed') {
      const duplicateReference = structuredClone(value);
      duplicateReference.images[1].imageId =
        duplicateReference.images[0].imageId;
      assert.throws(
        () => compact.serialize(duplicateReference),
        /Invalid borrowed reference/
      );
    }
    const noncanonical = Buffer.from(JSON.stringify(value, null, 2));
    assert.throws(() => compact.parse(noncanonical), /Noncanonical/);
  }
});

test('budget checks reserve next unit and cleanup; deadline stops scheduling', async () => {
  const config = {
    walMiB: 32768,
    diskMiB: 8192,
    memoryMiB: 4096,
    pgFreeMiB: 45056,
    measurementDeadlineMs: 2000,
  };
  const snapshot = {
    walBytes: 0,
    diskBytes: 0,
    rssBytes: 512 * safety.MiB,
    availableMemoryBytes: 4096 * safety.MiB,
  };
  assert.ok(safety.snapshotCheck(snapshot, config, 'setup', 1000));
  assert.throws(
    () =>
      safety.snapshotCheck(
        {
          ...snapshot,
          walBytes:
            config.walMiB * safety.MiB - safety.LIMITS.cleanupWalReserve,
        },
        config,
        'single',
        1000
      ),
    /WAL_BUDGET/
  );
  assert.throws(
    () =>
      safety.snapshotCheck(
        {
          ...snapshot,
          diskBytes:
            config.diskMiB * safety.MiB - safety.LIMITS.cleanupDiskReserve,
        },
        config,
        'wave',
        1000
      ),
    /DISK_BUDGET/
  );
  assert.throws(
    () =>
      safety.snapshotCheck(
        { ...snapshot, availableMemoryBytes: 1 },
        config,
        'single',
        1000
      ),
    /MEMORY_BUDGET/
  );
  assert.throws(
    () => safety.snapshotCheck(snapshot, config, 'single', 2000),
    /MEASUREMENT_TIMEOUT/
  );
  const scheduled = [];
  let consumedWal = 0;
  const outcome = await safety.runUnits({
    units: [
      {
        name: 'first',
        run: async () => {
          scheduled.push('first');
          consumedWal =
            config.walMiB * safety.MiB - safety.LIMITS.cleanupWalReserve;
        },
      },
      { name: 'second', run: async () => scheduled.push('second') },
    ],
    before: async () =>
      safety.snapshotCheck(
        { ...snapshot, walBytes: consumedWal },
        config,
        'single',
        1000
      ),
    after: async () => {},
    cleanup: async () => scheduled.push('cleanup'),
  });
  assert.deepEqual(scheduled, ['first', 'cleanup']);
  assert.equal(outcome.status, 'ABORTED');
  assert.match(outcome.primaryError, /WAL_BUDGET/);
});

test('in-flight failure, failed closure and failed cleanup remain separate', async () => {
  let scheduled = 0;
  const outcome = await safety.runUnits({
    units: [
      {
        name: 'first',
        run: async () => {
          scheduled++;
          throw Error('in-flight failure');
        },
      },
      {
        name: 'second',
        run: async () => {
          scheduled++;
        },
      },
    ],
    before: async () => {},
    after: async () => {},
    cleanup: async () => {
      throw Error('worker close failed; exact cleanup unverified');
    },
  });
  assert.equal(scheduled, 1);
  assert.match(outcome.primaryError, /in-flight failure/);
  assert.match(outcome.cleanupError, /worker close failed/);
  assert.equal(outcome.status, 'ABORTED');
  const cleanup = await safety.runUnits({
    units: [],
    before: async () => {},
    after: async () => {},
    cleanup: async () => {
      throw Error('exact schema cleanup failed');
    },
  });
  assert.equal(cleanup.primaryError, null);
  assert.match(cleanup.cleanupError, /cleanup failed/);
});

test('incomplete reports and insufficient or failed thresholds cannot pass', () => {
  const report = {
    status: 'MEASURED_REPRESENTATIVE_FIXTURE',
    mode: 'screen',
    representation: 'compact',
    maxImages: 50000,
    measurementsCompleted: true,
    schemaEvidence: { name: 'issue101_e3d_inventory_bench_1234567890abcdef' },
    walAccounting: { globalConsumedBytes: 100 },
    budgetsMiB: { memory: 4096, disk: 8192, wal: 32768 },
    preCatalog: { sha256: 'a' },
    postCatalog: {
      sha256: 'a',
      operationSchemas: 0,
      operationSessions: 0,
    },
    cleanup: { status: 'CLEAN' },
    shapes: tail.scenarios.map((scenario) => ({
      shape: scenario.split('/')[0],
      entropy: scenario.split('/')[1],
      rssIncrementMiB: 100,
      fullVerification: { count: 50000 },
      latencyMs: {
        insert: { n: 30, p95: 501 },
        rawRead: { n: 30, p95: 25 },
        readAndVerify: { n: 30, p95: 100 },
        stateUpdate: { n: 30, p95: 20 },
        lockHoldUpper: { n: 30, p99: null },
      },
    })),
    concurrent: {
      imports: 8,
      waves: 30,
      insertMs: { n: 240 },
      readMs: { n: 240 },
      rawReadMs: { n: 240 },
      p95VersusSingle: { insert: 1.2, read: 1.1 },
    },
  };
  report.screening = safety.verdict(report);
  report.outcomes = {
    measurement: 'PASS',
    safety: 'PASS',
    cleanup: 'PASS',
    performance: 'FAIL',
  };
  assert.equal(safety.verdict(report).thresholds.insertP95.status, 'FAIL');
  assert.equal(
    safety.verdict(report).thresholds.lockUpperP99.status,
    'NOT_EVALUATED'
  );
  assert.equal(safety.verdict(report).overall, 'FAIL');
  assert.equal(safety.completeReport(report), true);
  const passing = structuredClone(report);
  passing.shapes.forEach((x) => {
    x.latencyMs.insert.p95 = 100;
  });
  passing.status = 'MEASURED_REPRESENTATIVE_FIXTURE';
  passing.screening = safety.verdict(passing);
  passing.outcomes.performance = passing.screening.overall;
  assert.equal(safety.completeReport(passing), true);
  const missingRawRead = structuredClone(passing);
  delete missingRawRead.shapes[0].latencyMs.rawRead;
  assert.equal(safety.completeReport(missingRawRead), false);
  const duplicatedShape = structuredClone(passing);
  duplicatedShape.shapes[0].shape = duplicatedShape.shapes[1].shape;
  duplicatedShape.shapes[0].entropy = duplicatedShape.shapes[1].entropy;
  assert.equal(safety.completeReport(duplicatedShape), false);
  assert.equal(
    safety.completeReport({ ...report, cleanup: { status: 'FAILED' } }),
    false
  );
  assert.equal(
    safety.verdict({ ...report, status: 'ABORTED' }).overall,
    'NOT_EVALUATED'
  );
  const tailReport = {
    ...report,
    mode: 'tail',
    shapes: [
      {
        ...report.shapes[0],
        latencyMs: {
          ...report.shapes[0].latencyMs,
          insert: { n: 1000, p95: 100 },
          readAndVerify: { n: 1000, p95: 100 },
          stateUpdate: { n: 1000, p95: 20 },
          lockHoldUpper: { n: 999, p99: 100 },
        },
      },
    ],
  };
  assert.equal(
    safety.verdict(tailReport).thresholds.lockUpperP99.status,
    'NOT_EVALUATED'
  );
});

test('runner rejects missing report without a database child', async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  await assert.rejects(
    launcher.runChild(
      [],
      {
        env: {
          CHILDBEX_F33B_FINAL_DEADLINE_MS: String(Date.now() + 10000),
        },
      },
      fakeSpawn
    ),
    /Incomplete benchmark report/
  );
});

test('public catalog snapshot detects definition changes at identical counts', async () => {
  const sqls = Object.values(catalog.queries);
  assert.ok(sqls.every((sql) => /^SELECT\b/i.test(sql)));
  const read = (definition) => async (sql) =>
    sql === catalog.queries.operations
      ? [{ operationSchemas: 0, operationSessions: 0 }]
      : [{ oid: '42', definition }];
  const before = await catalog.snapshot(read('CREATE TYPE x AS ENUM (a)'));
  const after = await catalog.snapshot(read('CREATE TYPE x AS ENUM (b)'));
  assert.deepEqual(before.counts, after.counts);
  assert.notEqual(before.sha256, after.sha256);
});

test('compact projection matches Phase D manifest shape and rejects series conflicts', () => {
  const original = fixture.fixture({ count: 3, shape: 'new' });
  const value = compact.fromLegacy(original.value);
  const projected = compact.phaseDProjection(value);
  assert.equal(projected.length, 3);
  assert.deepEqual(Object.keys(projected[0].manifest), [
    'schemaVersion',
    'studyInstanceUid',
    'seriesInstanceUid',
    'instances',
  ]);
  assert.deepEqual(Object.keys(projected[0].manifest.instances[0]), [
    'sopInstanceUid',
    'fileSha256',
    'byteLength',
  ]);
  assert.equal(typeof projected[0].manifest.instances[0].byteLength, 'number');
  const ambiguous = structuredClone(value);
  ambiguous.images[1].seriesUid = ambiguous.images[0].seriesUid;
  assert.throws(
    () => compact.serialize(ambiguous),
    /Ambiguous strict-plan|digest mismatch/
  );
});

test('bounded fixture worker preserves bytes and aborts on aggregate memory loss', async () => {
  const sample = await bounded.generate(
    {
      count: 16,
      shape: 'mixed',
      representation: 'compact',
    },
    { memoryMiB: 4096 }
  );
  const expected = compact.serialize(
    compact.generate({ count: 16, shape: 'mixed' })
  );
  assert.equal(sample.sha256, expected.sha256);
  assert.ok(sample.bytes.equals(expected.bytes));
  await assert.rejects(
    bounded.generate(
      { count: 50_000, shape: 'new', representation: 'compact' },
      { memoryMiB: 1 }
    ),
    /Aggregate fixture generation memory budget exceeded/
  );
});

test('scoped memory high-water resets and includes simultaneous child RSS', () => {
  let current = { rss: 100, heapUsed: 20, external: 10, arrayBuffers: 5 };
  const first = memory.scope(() => current);
  current = { rss: 140, heapUsed: 25, external: 24, arrayBuffers: 20 };
  first.sample(70);
  current = { rss: 110, heapUsed: 21, external: 11, arrayBuffers: 6 };
  assert.equal(first.result().simultaneousParentChildPeakMiB * safety.MiB, 210);
  const second = memory.scope(() => current);
  current = { rss: 115, heapUsed: 22, external: 12, arrayBuffers: 7 };
  second.sample();
  assert.equal(second.result().incrementMiB.rss * safety.MiB, 5);
  assert.equal(second.result().incrementMiB.arrayBuffers * safety.MiB, 1);
});

test('boundary search propagates representation, canonical bytes and no natural crossing', async () => {
  for (const representation of ['legacy', 'compact']) {
    const result = boundary.boundaryCounts({
      representation,
      maxImages: 128,
      candidateBytes: 16384,
    });
    assert.equal(result.representation, representation);
    assert.ok(result.below.bytes <= 16384);
    assert.ok(result.above.bytes > 16384);
    assert.equal(result.above.count, result.below.count + 1);
    const x = await bounded.generate({
      count: result.below.count,
      shape: result.shape,
      entropy: result.entropy,
      seed: result.seed,
      representation,
    });
    assert.equal(x.bytes.length, result.below.bytes);
    assert.equal(x.sha256, result.below.sha256);
  }
  const noCross = boundary.boundaryCounts({ representation: 'compact' });
  assert.equal(noCross.crossing, 'NO_NATURAL_CROSSING');
  assert.equal(noCross.above, null);
  assert.equal(noCross.below.count, fixture.MAX_IMAGES);
});

test('full verification rejects corrupt bytes, digest, derivation and compact reconstruction', () => {
  const expected = {
    count: 8,
    shape: 'mixed',
    entropy: 'incompressible',
    seed: fixture.SEED,
  };
  const x = compact.serialize(compact.generate(expected));
  const input = {
    bytes: x.bytes,
    storedDigest: Buffer.from(x.sha256, 'hex'),
    expectedDigest: x.sha256,
    representation: 'compact',
    expected,
  };
  assert.equal(verification.verify(input).count, 8);
  assert.throws(
    () => verification.verify({ ...input, bytes: Buffer.from('bad') }),
    /digest mismatch/
  );
  assert.throws(
    () => verification.verify({ ...input, storedDigest: Buffer.alloc(32) }),
    /digest mismatch/
  );
  assert.throws(
    () =>
      verification.verify({
        ...input,
        expected: { ...expected, seed: 'wrong' },
      }),
    /identity|binding/
  );
  const invalid = structuredClone(compact.generate(expected));
  invalid.images[0].objectToken = '0'.repeat(64);
  const bytes = Buffer.from(JSON.stringify(invalid));
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.throws(
    () =>
      verification.verify({
        ...input,
        bytes,
        storedDigest: Buffer.from(digest, 'hex'),
        expectedDigest: digest,
      }),
    /digest mismatch|derivation mismatch|Invalid or ambiguous/
  );
  const wrongArchive = structuredClone(compact.generate(expected));
  wrongArchive.archive.objectToken = 'f'.repeat(64);
  const archiveBytes = Buffer.from(JSON.stringify(wrongArchive));
  const archiveDigest = createHash('sha256').update(archiveBytes).digest('hex');
  assert.throws(
    () =>
      verification.verify({
        ...input,
        bytes: archiveBytes,
        storedDigest: Buffer.from(archiveDigest, 'hex'),
        expectedDigest: archiveDigest,
      }),
    /archive binding/
  );
});

test('single and concurrent verification use the same integrity contract', () => {
  const e = {
    count: 5,
    shape: 'borrowed',
    entropy: 'compressible',
    seed: fixture.SEED,
  };
  const x = compact.serialize(compact.generate(e));
  const row = {
    bytes: x.bytes,
    storedDigest: Buffer.from(x.sha256, 'hex'),
    expectedDigest: x.sha256,
    representation: 'compact',
    expected: e,
  };
  const first = verification.verify(row);
  const second = verification.verify(row);
  assert.equal(first.sha256, second.sha256);
  assert.equal(first.planSha256, second.planSha256);
  assert.equal(first.count, second.count);
  assert.throws(
    () => verification.verify({ ...row, storedDigest: Buffer.alloc(32) }),
    /digest mismatch/
  );
});

test('capacity evidence requires identified Windows volumes, recency and budget', () => {
  const observedAt = new Date().toISOString();
  const evidence = {
    version: 1,
    platform: 'windows',
    operator: 'reviewer',
    host: 'local-pg17',
    instance: { version: '17.4', database: 'childbex_test', port: 5432 },
    observedAt,
    budgetsMiB: { disk: 8192, wal: 32768 },
    volumes: [
      {
        identity: 'serial-1',
        path: 'C:\\PG',
        roles: ['data', 'wal', 'tablespace'],
        freeMiB: 50000,
        reserveMiB: 2048,
      },
    ],
  };
  const bytes = Buffer.from(JSON.stringify(evidence));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const loaded = capacity.load('synthetic.json', digest, () => bytes);
  assert.equal(
    loaded.kind,
    'operator-supplied; not independently measured by harness'
  );
  assert.equal(capacity.admit(loaded, { diskMiB: 8192, walMiB: 32768 }), true);
  assert.throws(
    () => capacity.admit(loaded, { diskMiB: 8192, walMiB: 50000 }),
    /budget mismatch/
  );
  assert.throws(
    () => capacity.load('synthetic.json', '0'.repeat(64), () => bytes),
    /digest changed/
  );
  assert.throws(
    () =>
      capacity.load(
        'synthetic.json',
        digest,
        () => bytes,
        Date.parse(observedAt) + 31 * 60 * 1000
      ),
    /stale/
  );
  const empty = Buffer.from('null');
  assert.throws(
    () =>
      capacity.load(
        'synthetic.json',
        createHash('sha256').update(empty).digest('hex'),
        () => empty
      ),
    /Incomplete/
  );
});

test('final WAL violation fails safety independently of measurement and cleanup', () => {
  const r = {
    measurementsCompleted: true,
    mode: 'screen',
    status: 'MEASURED_REPRESENTATIVE_FIXTURE',
    budgetsMiB: { wal: 100 },
    walAccounting: { globalConsumedBytes: 101 * safety.MiB },
    cleanup: { status: 'CLEAN' },
    preCatalog: { sha256: 'a' },
    postCatalog: { sha256: 'a', operationSchemas: 0, operationSessions: 0 },
  };
  assert.deepEqual(safety.outcomes(r), {
    measurement: 'PASS',
    safety: 'FAIL',
    cleanup: 'PASS',
    performance: 'NOT_EVALUATED',
  });
  assert.equal(safety.completeReport(r), false);
});

const screenReport = () => {
  const r = {
    status: 'MEASURED_REPRESENTATIVE_FIXTURE',
    mode: 'screen',
    representation: 'compact',
    fixtureVersion: 2,
    seed: fixture.SEED,
    candidateBytes: fixture.CANDIDATE_BYTES,
    maxImages: fixture.MAX_IMAGES,
    iterations: 30,
    budgetsMiB: { memory: 4096, disk: 8192, wal: 32768 },
    completedAt: new Date().toISOString(),
    measurementsCompleted: true,
    schemaEvidence: { name: 'issue101_e3d_inventory_bench_1234567890abcdef' },
    walAccounting: { globalConsumedBytes: 10 },
    preCatalog: { sha256: 'a' },
    postCatalog: { sha256: 'a', operationSchemas: 0, operationSessions: 0 },
    cleanup: { status: 'CLEAN' },
    concurrent: {
      imports: 8,
      waves: 30,
      insertMs: { n: 240 },
      readMs: { n: 240 },
      rawReadMs: { n: 240 },
      p95VersusSingle: { insert: 1.1, read: 1.1 },
    },
    shapes: tail.scenarios.map((name, i) => {
      const [shape, entropy] = name.split('/');
      return {
        shape,
        entropy,
        fullVerification: { count: 50000 },
        bytes: 100 + i,
        storageBytes: { table_bytes: String(100 + i) },
        globalWalDeltaBytes: 100 + i,
        rssIncrementMiB: 100 + i,
        latencyMs: {
          insert: { n: 30, p95: 100 + i },
          rawRead: { n: 30, p95: 25 },
          readAndVerify: { n: 30, p95: 100 + i },
          stateUpdate: { n: 30, p95: 20 },
          lockHoldUpper: { n: 30, max: 100 + i },
        },
      };
    }),
  };
  r.candidateId = tail.identity(r);
  r.screening = safety.verdict(r);
  r.outcomes = safety.outcomes(r);
  return r;
};

test('tail selection is deterministic and rejects missing, stale, failed or incompatible screens', () => {
  const r = screenReport();
  assert.equal(tail.select(r, r).scenario, 'mixed/incompressible');
  assert.throws(() => tail.select(null, r), /Missing/);
  assert.throws(
    () => tail.select({ ...r, completedAt: '2000-01-01' }, r),
    /stale/
  );
  assert.throws(
    () => tail.select({ ...r, outcomes: { ...r.outcomes, safety: 'FAIL' } }, r),
    /failed/
  );
  assert.throws(
    () => tail.select(r, { ...r, seed: 'different' }),
    /incompatible/
  );
  const ambiguous = structuredClone(r);
  ambiguous.shapes[0].globalWalDeltaBytes = 10000;
  ambiguous.shapes[5].bytes = 10000;
  assert.throws(() => tail.select(ambiguous, r), /dominator/);
  const missingStorage = structuredClone(r);
  delete missingStorage.shapes[0].storageBytes;
  assert.throws(() => tail.select(missingStorage, r), /storage metric/);
});

test('malformed report and obsolete numeric capacity arguments reject before execution', () => {
  assert.equal(safety.completeReport(null), false);
  assert.equal(safety.completeReport({}), false);
  assert.throws(
    () => launcher.parseArgs(['--execute', '--pg-free-mib=99999']),
    /Invalid/
  );
});
