const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const candidate = require('./issue101-inventory-compact.cjs');
const candidateVerify = require('./issue101-inventory-verify.cjs').verify;
const fixture = require('./issue101-inventory-fixture.cjs');

const BASE = 'e57767802ece493b88d34343ea08155f41148e9f';
const BASE_HASHES = {
  'issue101-inventory-fixture.cjs':
    '3161bf2c9c7a765a1c418e1db296661293c19ea092fe666ebab58f774ab06ef1',
  'issue101-inventory-compact.cjs':
    '4357a5a69a322084293edeee98475015bbdc4d0ed97cc2479b7b13f1a9618d42',
  'issue101-inventory-verify.cjs':
    '68cc095589b2e24d906e43ce29b0c1cd5480bd9ed14c36a4c43f8ebda685c341',
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stable = ({
  sha256,
  count,
  newCount,
  borrowedCount,
  manifestSha256,
  planSha256,
  projectedSeries,
}) => ({
  sha256,
  count,
  newCount,
  borrowedCount,
  manifestSha256,
  planSha256,
  projectedSeries,
});
const loadBaseline = () => {
  const dir = mkdtempSync(join(tmpdir(), 'childbex-f33d1-baseline-'));
  for (const [name, digest] of Object.entries(BASE_HASHES)) {
    const bytes = execFileSync('git', ['show', `${BASE}:scripts/${name}`], {
      cwd: join(__dirname, '..'),
    });
    assert.equal(sha(bytes), digest, `exact baseline ${name}`);
    writeFileSync(join(dir, name), bytes);
  }
  return {
    dir,
    compact: require(join(dir, 'issue101-inventory-compact.cjs')),
    verify: require(join(dir, 'issue101-inventory-verify.cjs')).verify,
  };
};
const inputFor = (bytes, shape, entropy, count) => {
  const digest = sha(bytes);
  return {
    bytes,
    storedDigest: Buffer.from(digest, 'hex'),
    expectedDigest: digest,
    representation: 'compact',
    expected: { count, shape, entropy, seed: fixture.SEED },
  };
};
const retie = (value) => {
  const manifest = value.images.map((item) => ({
    studyUid: item.studyUid,
    seriesUid: item.seriesUid,
    sopUid: item.sopUid,
    sha256: item.sha256,
    length: item.length,
    classification: item.ownership,
  }));
  value.manifestSha256 = sha(JSON.stringify(manifest));
  const newCount = value.images.filter(
    (item) => item.ownership === 'NEW'
  ).length;
  value.planSha256 = sha(
    JSON.stringify({
      manifestSha256: value.manifestSha256,
      newCount,
      borrowedCount: value.images.length - newCount,
      archiveSha256: value.archive.sha256,
    })
  );
  return Buffer.from(JSON.stringify(value));
};

test('exact baseline and candidate agree on all six 50k compact inventories', () => {
  const baseline = loadBaseline();
  try {
    for (const shape of ['new', 'borrowed', 'mixed']) {
      for (const entropy of ['compressible', 'incompressible']) {
        const options = {
          count: fixture.MAX_IMAGES,
          shape,
          entropy,
          seed: fixture.SEED,
        };
        const oldBytes = baseline.compact.serialize(
          baseline.compact.generate(options)
        );
        const newBytes = candidate.serialize(candidate.generate(options));
        assert.equal(
          oldBytes.sha256,
          newBytes.sha256,
          `${shape}/${entropy} SHA`
        );
        assert.deepEqual(
          oldBytes.bytes,
          newBytes.bytes,
          `${shape}/${entropy} bytes`
        );
        const oldParsed = baseline.compact.parse(oldBytes.bytes);
        const newParsed = candidate.parse(newBytes.bytes);
        assert.deepEqual(
          newParsed.reconstructed,
          oldParsed.reconstructed,
          `${shape}/${entropy} v1 reconstruction and ownership`
        );
        assert.deepEqual(
          candidate.phaseDProjection(newParsed.value, true),
          baseline.compact.phaseDProjection(oldParsed.value, true),
          `${shape}/${entropy} Phase D manifests and hashes`
        );
        const input = inputFor(oldBytes.bytes, shape, entropy, options.count);
        assert.deepEqual(
          stable(candidateVerify(input)),
          stable(baseline.verify(input)),
          `${shape}/${entropy} complete verifier result`
        );
      }
    }
  } finally {
    rmSync(baseline.dir, { recursive: true, force: true });
  }
});

test('removed materialization and validation pass preserve rejection semantics', () => {
  const baseline = loadBaseline();
  try {
    const newValue = candidate.generate({ count: 6, shape: 'new' });
    const borrowedValue = candidate.generate({ count: 6, shape: 'borrowed' });
    const grouped = structuredClone(newValue);
    grouped.images[1].studyUid = grouped.images[0].studyUid;
    grouped.images[1].seriesUid = grouped.images[0].seriesUid;
    retie(grouped);
    assert.deepEqual(
      candidate.reconstruct(grouped),
      baseline.compact.reconstruct(grouped)
    );
    assert.deepEqual(
      candidate.phaseDProjection(grouped),
      baseline.compact.phaseDProjection(grouped),
      'multi-image Series digest and order'
    );
    assert.deepEqual(candidate.phaseDProjection(grouped, true, true), {
      projectedSeries: 5,
      instanceCount: 6,
    });
    const cases = [
      [
        'corrupted bytes',
        (v) => {
          v.images[0].sha256 = 'z'.repeat(64);
        },
        newValue,
      ],
      [
        'schema version',
        (v) => {
          v.version = 3;
        },
        newValue,
      ],
      [
        'missing image',
        (v) => {
          v.images.pop();
        },
        newValue,
      ],
      [
        'duplicate SOP',
        (v) => {
          v.images[1].sopUid = v.images[0].sopUid;
        },
        newValue,
      ],
      [
        'conflicting hierarchy',
        (v) => {
          v.images[1].seriesUid = v.images[0].seriesUid;
        },
        newValue,
      ],
      [
        'NEW token',
        (v) => {
          v.images[1].objectToken = v.images[0].objectToken;
        },
        newValue,
      ],
      [
        'NEW derived token',
        (v) => {
          v.images[1].objectToken = 'd'.repeat(64);
        },
        newValue,
      ],
      [
        'BORROWED image identity',
        (v) => {
          v.images[1].imageId = v.images[0].imageId;
        },
        borrowedValue,
      ],
      [
        'BORROWED source',
        (v) => {
          v.images[1].sourceSha256 = 'c'.repeat(64);
        },
        borrowedValue,
      ],
      [
        'archive binding',
        (v) => {
          v.archive.sha256 = 'c'.repeat(64);
        },
        newValue,
      ],
      [
        'generation binding',
        (v) => {
          v.generation = '2';
        },
        newValue,
      ],
      [
        'invalid length',
        (v) => {
          v.images[0].length = '0';
        },
        newValue,
      ],
      [
        'incorrect length',
        (v) => {
          v.images[0].length = '1';
        },
        newValue,
      ],
      [
        'invalid hash',
        (v) => {
          v.images[0].sha256 = 'x'.repeat(64);
        },
        newValue,
      ],
      [
        'incorrect image hash',
        (v) => {
          v.images[0].sha256 = 'c'.repeat(64);
        },
        newValue,
      ],
      [
        'manifest mismatch',
        (v) => {
          v.manifestSha256 = 'f'.repeat(64);
        },
        newValue,
        false,
      ],
      [
        'plan mismatch',
        (v) => {
          v.planSha256 = 'f'.repeat(64);
        },
        newValue,
        false,
      ],
      [
        'projection ambiguity',
        (v) => {
          v.images[0].classification = 'TRACKABLE_BROKEN';
        },
        newValue,
      ],
      [
        'extra field',
        (v) => {
          v.images[0].unexpected = true;
        },
        newValue,
      ],
      [
        'boundary overflow',
        (v) => {
          v.images[0].length = String(fixture.MAX_ENTRY_BYTES + 1);
        },
        newValue,
      ],
    ];
    for (const [label, mutate, source, tie = true] of cases) {
      const value = structuredClone(source);
      mutate(value);
      const bytes = tie ? retie(value) : Buffer.from(JSON.stringify(value));
      const input = inputFor(
        bytes,
        source === borrowedValue ? 'borrowed' : 'new',
        'incompressible',
        6
      );
      assert.throws(
        () => baseline.verify(input),
        undefined,
        `baseline ${label}`
      );
      assert.throws(
        () => candidateVerify(input),
        undefined,
        `candidate ${label}`
      );
    }
    const good = candidate.serialize(newValue).bytes;
    const digestInput = inputFor(good, 'new', 'incompressible', 6);
    const damaged = Buffer.from(good);
    damaged[10] ^= 1;
    for (const verify of [baseline.verify, candidateVerify]) {
      assert.throws(
        () => verify({ ...digestInput, bytes: damaged }),
        /digest mismatch/
      );
      assert.throws(
        () =>
          verify({
            ...digestInput,
            bytes: Buffer.from(` ${good.toString()}`),
            ...inputFor(
              Buffer.from(` ${good.toString()}`),
              'new',
              'incompressible',
              6
            ),
          }),
        /Noncanonical/
      );
      assert.throws(
        () =>
          verify({
            ...digestInput,
            expected: {
              ...digestInput.expected,
              count: fixture.MAX_IMAGES + 1,
            },
          }),
        /Invalid verification contract/
      );
    }
  } finally {
    rmSync(baseline.dir, { recursive: true, force: true });
  }
});
