const { test } = require('node:test');
const assert = require('node:assert/strict');
const launcher = require('./issue101-f33c1-diagnostic.cjs');
const codec = require('./issue101-f33c1-codec.cjs');
const compact = require('./issue101-inventory-compact.cjs');
const verify = require('./issue101-inventory-verify.cjs');
const fixture = require('./issue101-inventory-fixture.cjs');
const safety = require('./issue101-benchmark-safety.cjs');
const memoryEvidence = require('./issue101-benchmark-memory.cjs');

test('distinct authorization and exact diagnostic arguments gate execution', async () => {
  let spawned = false;
  const neverSpawn = () => {
    spawned = true;
    throw Error('unsafe spawn');
  };
  assert.deepEqual(launcher.parseArgs([]), { execute: false });
  assert.throws(() => launcher.parseArgs(['--execute']), /capacity evidence/);
  assert.throws(
    () => launcher.parseArgs(['--execute', '--mode=screen']),
    /Invalid diagnostic argument/
  );
  const args = [
    '--execute',
    '--capacity-evidence=/missing',
    `--capacity-sha256=${'0'.repeat(64)}`,
  ];
  const keys = [
    'CHILDBEX_F33C1_DIAG_AUTH',
    'CHILDBEX_TEST_SCRATCH_AUTH',
    'CHILDBEX_F33C1_CAPACITY_AUTH',
    'TEST_DATABASE_URL',
    'CHILDBEX_TEST_WSL_HOST',
  ];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    delete process.env.CHILDBEX_F33C1_DIAG_AUTH;
    await assert.rejects(
      launcher.main(args, neverSpawn),
      /Dedicated F.3.3C.1 authorization/
    );
    process.env.CHILDBEX_F33C1_DIAG_AUTH = 'F33B_SCREEN_APPROVED';
    await assert.rejects(
      launcher.main(args, neverSpawn),
      /Dedicated F.3.3C.1 authorization/
    );
    process.env.CHILDBEX_F33C1_DIAG_AUTH = launcher.AUTH;
    delete process.env.CHILDBEX_TEST_SCRATCH_AUTH;
    await assert.rejects(
      launcher.main(args, neverSpawn),
      /Scratch-schema authorization/
    );
    process.env.CHILDBEX_TEST_SCRATCH_AUTH = '1';
    delete process.env.CHILDBEX_F33C1_CAPACITY_AUTH;
    await assert.rejects(
      launcher.main(args, neverSpawn),
      /Diagnostic capacity attestation/
    );
    process.env.CHILDBEX_F33C1_CAPACITY_AUTH = 'OPERATOR_ATTESTED';
    const target = require('./postgres-test-target.cjs');
    const gateway = target.wslGateway();
    if (gateway) process.env.CHILDBEX_TEST_WSL_HOST = gateway;
    process.env.TEST_DATABASE_URL = 'postgres://u:p@localhost:5432/childbex';
    await assert.rejects(launcher.main(args, neverSpawn), /childbex_test/);
    assert.equal(spawned, false);
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});

test('installed binary DataRow path rejects non-UTF-8 bytea before database use', () => {
  const result = codec.binaryRowCapability();
  assert.equal(result.probeHex, '0080fffe5c');
  assert.equal(result.supported, false);
  assert.equal(result.observedType, 'string');
});

test('compact verifier still checks complete synthetic identity and rejects corruption', () => {
  const value = compact.generate({
    count: 24,
    shape: 'mixed',
    entropy: 'incompressible',
  });
  const { bytes, sha256 } = compact.serialize(value);
  const input = {
    bytes,
    storedDigest: Buffer.from(sha256, 'hex'),
    expectedDigest: sha256,
    representation: 'compact',
    expected: {
      count: 24,
      shape: 'mixed',
      entropy: 'incompressible',
      seed: fixture.SEED,
    },
  };
  const result = verify.verify(input);
  assert.equal(result.count, 24);
  assert.equal(result.sha256, sha256);
  assert.deepEqual(Object.keys(result.phaseMs), [
    'retrievedHash',
    'parse',
    'canonicalValidation',
    'reconstruction',
    'identityAndDerivation',
    'phaseDProjection',
  ]);
  const corrupted = Buffer.from(bytes);
  corrupted[10] ^= 1;
  assert.throws(
    () => verify.verify({ ...input, bytes: corrupted }),
    /digest mismatch/
  );
});

test('independent seeds keep the image envelope without an equal byte length', () => {
  const a = compact.serialize(
    compact.generate({
      count: fixture.MAX_IMAGES,
      shape: 'mixed',
      entropy: 'incompressible',
      seed: fixture.SEED,
    })
  );
  const b = compact.serialize(
    compact.generate({
      count: fixture.MAX_IMAGES,
      shape: 'mixed',
      entropy: 'incompressible',
      seed: `${fixture.SEED}-worker-0`,
    })
  );
  assert.notEqual(a.bytes.length, b.bytes.length);
  assert.ok(a.bytes.length <= fixture.CANDIDATE_BYTES);
  assert.ok(b.bytes.length <= fixture.CANDIDATE_BYTES);
});

const reportFixture = () => {
  const digest =
    'ebe7ef0bb03cd03b724fa1ef3bc1092888b22a5fa8209da376e756519ddb1b41';
  const baseManifest =
    'f226711fa2f46be89ba0778138bddfc0b5397e84fb88146314c34aa3d4bc283b';
  const basePlan =
    '513e9ca5a156fcdb5e54159610b74dee6142c99975f3b6f98b4395be0a2265f0';
  const memory = () => ({
    rss: 200,
    heapUsed: 30,
    external: 20,
    arrayBuffers: 18,
  });
  const scope = () => ({
    baselineMiB: memory(),
    peakMiB: memory(),
    incrementMiB: { rss: 0, heapUsed: 0, external: 0, arrayBuffers: 0 },
    simultaneousParentChildPeakMiB: 200,
    simultaneousIncrementMiB: 0,
  });
  const observation = () => ({
    memory: scope(),
    eventLoopDelayMs: { mean: 1, max: 2 },
    gc: { count: 1, totalDurationMs: 1, events: [{ kind: 4, durationMs: 1 }] },
  });
  const phaseMs = () =>
    Object.fromEntries(
      [
        'retrievedHash',
        'parse',
        'canonicalValidation',
        'reconstruction',
        'identityAndDerivation',
        'phaseDProjection',
      ].map((key) => [key, 1])
    );
  const phaseMemoryMiB = () =>
    Object.fromEntries(Object.keys(phaseMs()).map((key) => [key, memory()]));
  const verifiedResult = (manifestSha256, planSha256) => ({
    count: 50000,
    newCount: 25000,
    borrowedCount: 25000,
    projectedSeries: 50000,
    manifestSha256,
    planSha256,
  });
  const inserts = Array.from({ length: 5 }, () => ({
    wallMs: 100,
    before: memory(),
    after: memory(),
    observation: observation(),
  }));
  const singles = Array.from({ length: 5 }, () => ({
    rawMs: 20,
    decodeMs: 2,
    verificationMs: 30,
    verificationCpuMs: 30,
    completeMs: 50,
    verifiedResult: verifiedResult(baseManifest, basePlan),
    phaseMs: phaseMs(),
    phaseMemoryMiB: phaseMemoryMiB(),
    before: memory(),
    after: memory(),
    sha256: digest,
    decodeScope: 'bytea parser callbacks only',
    observation: observation(),
  }));
  const fixtures = Array.from({ length: 8 }, (_, index) => ({
    seed: `${fixture.SEED}-worker-${index}`,
    bytes: 25570700 + index,
    sha256: (index + 1).toString(16).padStart(64, '0'),
  }));
  const waves = Array.from({ length: 3 }, () => ({
    wallMs: 100,
    reads: fixtures.map((item, index) => ({
      rawMs: 20,
      decodeMs: 2,
      verificationMs: 30,
      verificationCpuMs: 30,
      completeMs: 50,
      verifiedResult: verifiedResult(
        (index + 10).toString(16).padStart(64, '0'),
        (index + 20).toString(16).padStart(64, '0')
      ),
      phaseMs: phaseMs(),
      sha256: item.sha256,
    })),
    observation: observation(),
  }));
  const catalogSha = 'a'.repeat(64);
  return {
    phase: 'F.3.3C.1',
    mode: 'diagnostic',
    baseline: '5164f79b4711fcddcc46a08c3cf4c58050dfcd1e',
    status: 'MEASURED_PARTIAL_DIAGNOSTIC',
    measurementsCompleted: true,
    seed: fixture.SEED,
    representation: 'compact-v2',
    maxImages: 50000,
    candidateBytes: fixture.CANDIDATE_BYTES,
    budgetsMiB: launcher.BUDGETS,
    capacityEvidence: {
      sha256: 'b'.repeat(64),
      budgetsMiB: { disk: 8192, wal: 16384 },
      volumes: [{ freeMiB: 200000, reserveMiB: 2048 }],
    },
    outcomes: { measurement: 'PASS', safety: 'PASS', cleanup: 'PASS' },
    cleanup: { status: 'CLEAN', errors: [] },
    fixture: {
      bytes: 25570692,
      sha256: digest,
      childPeakRssMiB: 350,
      childMemory: {
        generationMiB: memory(),
        validationMiB: memory(),
        serializationMiB: memory(),
        hashingMiB: memory(),
      },
      parentGenerationMemory: scope(),
    },
    binaryCapability: {
      supported: false,
      probeHex: '0080fffe5c',
      observedType: 'string',
    },
    integrity: {
      status: 'PASS',
      binaryStatus: 'UNSUPPORTED_INSTALLED_DRIVER',
      singleText: 5,
      singleBinary: 0,
      concurrentText: 24,
      concurrentBinary: 0,
      verifiedSha256: digest,
    },
    sequelizeTextReference: { verified: true, sha256: digest },
    protocolEncodingMs: [1, 2, 3, 4, 5],
    inserts,
    singles: { text: singles, binary: [] },
    concurrent: { imports: 8, text: waves, binary: [], fixtures },
    explainInsert: {
      actualWrite: true,
      measuredCount: 1,
      executionMs: 90,
      planningMs: 1,
      clientWallMs: 100,
    },
    memory: { sampledProcessMaxRssMiB: 350, current: memory() },
    lastResourceCheck: {
      walConsumedBytes: 100,
      walRemainingBytes: 100,
      ownedDiskBytes: 100,
      diskRemainingBytes: 100,
      rssBytes: 100,
    },
    schemaEvidence: {
      name: 'issue101_e3d_f33c1_diag_0000000000000000',
      oid: 100,
      owner: 10,
    },
    preCatalog: {
      sha256: catalogSha,
      operationSchemas: 0,
      operationSessions: 0,
    },
    postCatalog: {
      sha256: catalogSha,
      operationSchemas: 0,
      operationSessions: 0,
    },
    walAccounting: {
      globalConsumedBytes: 123,
      remainingBudgetBytes: launcher.BUDGETS.walMiB * safety.MiB - 123,
    },
  };
};

test('complete realistic text-only diagnostic is distinct from Screen acceptance', () => {
  const report = reportFixture();
  assert.equal(launcher.completeReport(report), true);
  assert.equal(safety.completeReport(report), false);
});

test('worker fixture, manifest and plan digests stay distinct from each other and the base', () => {
  const mutations = [
    [
      'shared fixture SHA',
      (r) => {
        const digest = r.concurrent.fixtures[0].sha256;
        for (let index = 1; index < 8; index++) {
          r.concurrent.fixtures[index].sha256 = digest;
          for (const wave of r.concurrent.text)
            wave.reads[index].sha256 = digest;
        }
      },
    ],
    [
      'base fixture SHA',
      (r) => {
        r.concurrent.fixtures[0].sha256 = r.fixture.sha256;
        for (const wave of r.concurrent.text)
          wave.reads[0].sha256 = r.fixture.sha256;
      },
    ],
    [
      'shared manifest SHA',
      (r) => {
        const digest =
          r.concurrent.text[0].reads[0].verifiedResult.manifestSha256;
        for (const wave of r.concurrent.text)
          for (const read of wave.reads)
            read.verifiedResult.manifestSha256 = digest;
      },
    ],
    [
      'base manifest SHA',
      (r) => {
        const digest = r.singles.text[0].verifiedResult.manifestSha256;
        for (const wave of r.concurrent.text)
          wave.reads[0].verifiedResult.manifestSha256 = digest;
      },
    ],
    [
      'shared plan SHA',
      (r) => {
        const digest = r.concurrent.text[0].reads[0].verifiedResult.planSha256;
        for (const wave of r.concurrent.text)
          for (const read of wave.reads)
            read.verifiedResult.planSha256 = digest;
      },
    ],
    [
      'base plan SHA',
      (r) => {
        const digest = r.singles.text[0].verifiedResult.planSha256;
        for (const wave of r.concurrent.text)
          wave.reads[0].verifiedResult.planSha256 = digest;
      },
    ],
    [
      'cross-wave manifest change',
      (r) => {
        r.concurrent.text[1].reads[0].verifiedResult.manifestSha256 =
          'e'.repeat(64);
      },
    ],
    [
      'cross-wave plan change',
      (r) => {
        r.concurrent.text[1].reads[0].verifiedResult.planSha256 = 'e'.repeat(
          64
        );
      },
    ],
    [
      'cross-wave fixture change',
      (r) => {
        r.concurrent.text[1].reads[0].sha256 = 'e'.repeat(64);
      },
    ],
  ];
  for (const [label, mutate] of mutations) {
    const report = reportFixture();
    mutate(report);
    assert.equal(launcher.completeReport(report), false, label);
  }
});

test('measurement consistency accepts legitimate zero metrics and small rounding differences', () => {
  const report = reportFixture();
  report.singles.text[0].decodeMs = 0;
  report.singles.text[0].verificationCpuMs = 0;
  report.singles.text[0].phaseMs.parse = 0;
  report.singles.text[0].observation.eventLoopDelayMs.mean = null;
  report.singles.text[0].observation.gc = {
    count: 0,
    totalDurationMs: 0,
    events: [],
  };
  report.singles.text[0].completeMs = 49.98;
  report.concurrent.text[0].wallMs = 49.98;
  const MiB = safety.MiB;
  const readings = [
    {
      rss: 200 * MiB,
      heapUsed: 30 * MiB,
      external: 20 * MiB,
      arrayBuffers: 18 * MiB,
    },
    {
      rss: 210 * MiB,
      heapUsed: 32 * MiB,
      external: 21 * MiB,
      arrayBuffers: 19 * MiB,
    },
    {
      rss: 205 * MiB,
      heapUsed: 31 * MiB,
      external: 20 * MiB,
      arrayBuffers: 18 * MiB,
    },
  ];
  let index = 0;
  const scope = memoryEvidence.scope(() => readings[Math.min(index++, 2)]);
  scope.sample();
  report.singles.text[0].observation.memory = scope.result();
  assert.equal(launcher.completeReport(report), true);
});

test('GC entry uses Node performance detail without reading the deprecated kind accessor', () => {
  const entry = {
    detail: { kind: 4 },
    duration: 1.25,
    get kind() {
      throw Error('deprecated kind accessor used');
    },
  };
  assert.deepEqual(launcher.gcEntry(entry), { kind: 4, durationMs: 1.25 });
});

test('diagnostic completeness rejects holes, missing samples and invalid measurements', () => {
  const mutations = [
    (r) => {
      delete r.inserts[2];
    },
    (r) => {
      r.singles.text[0] = null;
    },
    (r) => {
      r.singles.text[1].rawMs = undefined;
    },
    (r) => {
      r.singles.text[1].rawMs = NaN;
    },
    (r) => {
      r.singles.text[1].completeMs = Infinity;
    },
    (r) => {
      r.singles.text[1].observation.memory.peakMiB.rss = -1;
    },
    (r) => {
      r.inserts[0].wallMs = -1;
    },
    (r) => {
      r.protocolEncodingMs[4] = null;
    },
    (r) => {
      r.protocolEncodingMs[4] = 0;
    },
    (r) => {
      r.inserts[0].wallMs = 0;
    },
    (r) => {
      r.singles.text[0].rawMs = 0;
    },
    (r) => {
      r.singles.text[0].verificationMs = 0;
    },
    (r) => {
      r.singles.text[0].verificationMs = 51;
    },
    (r) => {
      for (const key of Object.keys(r.singles.text[0].phaseMs))
        r.singles.text[0].phaseMs[key] = 0;
    },
    (r) => {
      r.singles.text[0].phaseMs.parse = 31;
    },
    (r) => {
      r.concurrent.text[0].reads[0].verificationMs = 51;
    },
    (r) => {
      r.concurrent.text[0].wallMs = 40;
    },
    (r) => {
      r.concurrent.text[0].wallMs = 0;
    },
    (r) => {
      r.singles.text[0].observation.gc.totalDurationMs = 2;
    },
    (r) => {
      r.singles.text[0].observation.gc.count = 0;
    },
    (r) => {
      r.singles.text[0].observation.memory.incrementMiB.rss = 1;
    },
    (r) => {
      r.singles.text[0].observation.memory.simultaneousIncrementMiB = 1;
    },
    (r) => {
      r.singles.text[0].observation.memory.simultaneousParentChildPeakMiB = 199;
    },
    (r) => {
      r.capacityEvidence.sha256 = ['b'.repeat(64)];
    },
    (r) => {
      r.singles.text[0].verifiedResult.manifestSha256 = [
        r.singles.text[0].verifiedResult.manifestSha256,
      ];
    },
    (r) => {
      r.preCatalog.sha256 = ['a'.repeat(64)];
    },
    (r) => {
      r.concurrent.fixtures[0].sha256 = ['1'.padStart(64, '0')];
    },
    (r) => {
      r.concurrent.text[0].reads.pop();
    },
    (r) => {
      r.concurrent.text[0].reads[0].phaseMs.parse = NaN;
    },
    (r) => {
      r.concurrent.fixtures[0].bytes = -1;
    },
    (r) => {
      r.concurrent.text[0].reads[0].sha256 = '0'.repeat(64);
    },
    (r) => {
      r.integrity.concurrentText = 23;
    },
    (r) => {
      r.integrity.binaryStatus = 'PASS';
    },
    (r) => {
      r.binaryCapability.supported = true;
    },
    (r) => {
      r.singles.binary.push({});
    },
    (r) => {
      r.seed = 'wrong';
    },
    (r) => {
      r.preCatalog.sha256 = 'bad';
    },
    (r) => {
      r.postCatalog.sha256 = 'c'.repeat(64);
    },
    (r) => {
      r.schemaEvidence.name = 'issue101_other';
    },
    (r) => {
      r.walAccounting.globalConsumedBytes = -1;
    },
    (r) => {
      r.walAccounting.globalConsumedBytes = Infinity;
    },
    (r) => {
      r.walAccounting.globalConsumedBytes = 99;
    },
    (r) => {
      r.walAccounting.globalConsumedBytes =
        launcher.BUDGETS.walMiB * safety.MiB + 1;
    },
    (r) => {
      r.abortReason = 'aborted';
    },
    (r) => {
      r.capacityEvidence.volumes[0].freeMiB = 1;
    },
    (r) => {
      r.lastResourceCheck.ownedDiskBytes =
        (launcher.BUDGETS.diskMiB + 1) * safety.MiB;
    },
    (r) => {
      r.memory.sampledProcessMaxRssMiB = launcher.BUDGETS.memoryMiB + 1;
    },
    (r) => {
      r.status = 'ABORTED';
    },
    (r) => {
      r.measurementsCompleted = false;
    },
    (r) => {
      r.cleanup.errors.push('failure');
    },
  ];
  for (const mutate of mutations) {
    const report = reportFixture();
    mutate(report);
    assert.equal(launcher.completeReport(report), false, mutate.toString());
  }
});
