/** Full synthetic inventory verification shared by single and concurrent reads. */
const { createHash } = require('node:crypto');
const fixture = require('./issue101-inventory-fixture.cjs');
const compact = require('./issue101-inventory-compact.cjs');
const { performance } = require('node:perf_hooks');
const MiB = 1024 * 1024;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const verify = ({
  bytes,
  storedDigest,
  expectedDigest,
  representation,
  expected,
}) => {
  const phaseMs = {};
  const phaseMemoryMiB = {};
  let last = performance.now();
  const mark = (phase) => {
    const now = performance.now();
    phaseMs[phase] = now - last;
    last = now;
    const x = process.memoryUsage();
    phaseMemoryMiB[phase] = Object.fromEntries(
      ['rss', 'heapUsed', 'external', 'arrayBuffers'].map((key) => [
        key,
        x[key] / MiB,
      ])
    );
  };
  if (
    !Buffer.isBuffer(bytes) ||
    !Buffer.isBuffer(storedDigest) ||
    storedDigest.length !== 32
  )
    throw Error('Missing inventory bytes or stored digest');
  const actualDigest = sha(bytes);
  mark('retrievedHash');
  if (
    actualDigest !== expectedDigest ||
    actualDigest !== storedDigest.toString('hex')
  )
    throw Error('Inventory digest mismatch');
  if (
    !['legacy', 'compact'].includes(representation) ||
    !expected ||
    !Number.isSafeInteger(expected.count) ||
    expected.count < 1 ||
    expected.count > fixture.MAX_IMAGES ||
    !['new', 'borrowed', 'mixed'].includes(expected.shape) ||
    !['compressible', 'incompressible'].includes(expected.entropy) ||
    typeof expected.seed !== 'string' ||
    !/^[a-z0-9-]{1,64}$/.test(expected.seed)
  )
    throw Error('Invalid verification contract');
  let value, reconstructed;
  if (representation === 'compact')
    ({ value, reconstructed } = compact.parse(bytes, {
      onPhase: mark,
      skipHash: true,
      materialize: false,
    }));
  else {
    reconstructed = JSON.parse(bytes.toString('utf8'));
    mark('parse');
    if (!bytes.equals(Buffer.from(JSON.stringify(reconstructed))))
      throw Error('Noncanonical legacy bytes');
    mark('canonicalValidation');
    value = compact.fromLegacy(reconstructed);
    const canonical = compact.reconstruct(value);
    if (!equal(canonical, reconstructed))
      throw Error('Invalid legacy reconstruction');
    mark('reconstruction');
  }
  if (
    value.images.length !== expected.count ||
    (representation === 'compact'
      ? reconstructed.manifestCount
      : reconstructed.canonicalManifest.length) !== expected.count ||
    reconstructed.uploadId !== fixture.uuid('upload', expected.seed) ||
    reconstructed.operationId !== fixture.uuid('operation', expected.seed) ||
    reconstructed.generation !== (expected.generation ?? fixture.GENERATION) ||
    reconstructed.archive.sha256 !==
      fixture.derive('archive:sha', 32, expected.seed) ||
    reconstructed.archive.kind !== 'TAR_BZ2' ||
    reconstructed.archive.length !== String(fixture.MAX_ARCHIVE_BYTES) ||
    reconstructed.archive.objectToken !==
      fixture.derive('archive:object', 32, expected.seed) ||
    reconstructed.marker.image.token !==
      fixture.derive('marker:image', 32, expected.seed) ||
    reconstructed.marker.archive.token !==
      fixture.derive('marker:archive', 32, expected.seed)
  )
    throw Error('Inventory identity, count or archive binding mismatch');
  const used = new Set();
  let newCount = 0;
  const compressible = expected.entropy === 'compressible';
  const imageLength = String(
    Math.min(
      fixture.MAX_ENTRY_BYTES,
      Math.floor(fixture.MAX_EXTRACTED_BYTES / expected.count)
    )
  );
  const compressibleImageHash = 'a'.repeat(64);
  const compressibleBorrowedHash = 'b'.repeat(64);
  for (const image of value.images) {
    const index = Number(image.sopUid.slice(-6));
    if (
      !Number.isSafeInteger(index) ||
      index >= expected.count ||
      used.has(index)
    )
      throw Error('Ambiguous image index');
    used.add(index);
    const isNew =
      expected.shape === 'new' ||
      (expected.shape === 'mixed' && index % 2 === 0);
    if (
      image.studyUid !==
        fixture.uid('study', index, compressible, expected.seed) ||
      image.seriesUid !==
        fixture.uid('series', index, compressible, expected.seed) ||
      image.sopUid !== fixture.uid('sop', index, false, expected.seed) ||
      image.sha256 !==
        (compressible
          ? compressibleImageHash
          : fixture.derive(`image:${index}:sha`, 32, expected.seed)) ||
      image.length !== imageLength ||
      image.classification !== 'USABLE' ||
      image.ownership !== (isNew ? 'NEW' : 'BORROWED')
    )
      throw Error('Deterministic image derivation mismatch');
    if (isNew) {
      newCount++;
      if (
        image.objectToken !==
        fixture.derive(`image:${index}:object`, 32, expected.seed)
      )
        throw Error('Deterministic NEW ownership mismatch');
    } else {
      const id = fixture.fileIdentity(
        `borrowed:${index}:identity`,
        expected.seed
      );
      if (
        image.imageId !==
          fixture.uuid(`borrowed:${index}:image`, expected.seed) ||
        image.sourceSha256 !==
          (compressible
            ? compressibleBorrowedHash
            : fixture.derive(`borrowed:${index}:source`, 32, expected.seed)) ||
        image.device !== id.device ||
        image.inode !== id.inode
      )
        throw Error('Deterministic BORROWED reference mismatch');
    }
  }
  mark('identityAndDerivation');
  const projected =
    representation === 'compact'
      ? compact.phaseDProjection(value, true, true)
      : compact.phaseDProjection(value, true);
  mark('phaseDProjection');
  if (
    (representation === 'compact'
      ? projected.instanceCount
      : projected.reduce((n, x) => n + x.manifest.instances.length, 0)) !==
      expected.count ||
    (representation === 'compact'
      ? reconstructed.newCount
      : reconstructed.newImages.length) !== newCount ||
    (representation === 'compact'
      ? reconstructed.borrowedCount
      : reconstructed.borrowedImages.length) !==
      expected.count - newCount ||
    value.manifestSha256 !== reconstructed.manifestSha256 ||
    value.planSha256 !== reconstructed.planSha256
  )
    throw Error('Phase D/F manifest or strict plan mismatch');
  return {
    sha256: actualDigest,
    count: used.size,
    newCount,
    borrowedCount: expected.count - newCount,
    manifestSha256: value.manifestSha256,
    planSha256: value.planSha256,
    projectedSeries:
      representation === 'compact'
        ? projected.projectedSeries
        : projected.length,
    phaseMs,
    phaseMemoryMiB,
  };
};
module.exports = { verify };
