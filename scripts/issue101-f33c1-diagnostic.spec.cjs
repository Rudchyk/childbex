const { test } = require('node:test');
const assert = require('node:assert/strict');
const launcher = require('./issue101-f33c1-diagnostic.cjs');
const codec = require('./issue101-f33c1-codec.cjs');
const compact = require('./issue101-inventory-compact.cjs');
const verify = require('./issue101-inventory-verify.cjs');
const fixture = require('./issue101-inventory-fixture.cjs');
const safety = require('./issue101-benchmark-safety.cjs');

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

test('partial diagnostic completeness never becomes Screen performance acceptance', () => {
  const r = {
    status: 'MEASURED_PARTIAL_DIAGNOSTIC',
    measurementCompleted: true,
    outcomes: { measurement: 'PASS', safety: 'PASS', cleanup: 'PASS' },
    integrity: { status: 'PASS', binaryStatus: 'UNSUPPORTED_INSTALLED_DRIVER' },
    binaryCapability: { supported: false },
    singles: { text: Array(5), binary: [] },
    inserts: Array(5),
    concurrent: {
      text: Array.from({ length: 3 }, () => ({ reads: Array(8) })),
      binary: [],
    },
    schemaEvidence: { name: 'issue101_e3d_f33c1_diag_0000000000000000' },
    preCatalog: { sha256: 'x' },
    postCatalog: { sha256: 'x', operationSchemas: 0, operationSessions: 0 },
    cleanup: { status: 'CLEAN' },
    walAccounting: { globalConsumedBytes: 0 },
  };
  r.integrity.singleText = 5;
  r.integrity.concurrentText = 24;
  assert.equal(launcher.completeReport(r), true);
  assert.equal(safety.completeReport(r), false);
  assert.equal(
    launcher.completeReport({ ...r, integrity: { status: 'FAIL' } }),
    false
  );
});
