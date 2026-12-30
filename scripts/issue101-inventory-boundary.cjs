/** Representation-specific, deterministic candidate search; no database access. */
const fixture = require('./issue101-inventory-fixture.cjs');
const compact = require('./issue101-inventory-compact.cjs');

const boundaryCounts = ({
  representation,
  shape = 'mixed',
  entropy = 'incompressible',
  seed = fixture.SEED,
  candidateBytes = fixture.CANDIDATE_BYTES,
  maxImages = fixture.MAX_IMAGES,
} = {}) => {
  if (!['legacy', 'compact'].includes(representation))
    throw Error('Boundary representation is required');
  if (!Number.isSafeInteger(candidateBytes) || candidateBytes < 1)
    throw Error('Invalid candidate byte bound');
  if (
    !Number.isSafeInteger(maxImages) ||
    maxImages < 1 ||
    maxImages > fixture.MAX_IMAGES
  )
    throw Error('Invalid boundary image envelope');
  const measure = (count) => {
    const options = { count, shape, entropy, seed };
    const { bytes, sha256 } =
      representation === 'compact'
        ? compact.serialize(compact.generate(options))
        : fixture.serialize(fixture.inventory(options));
    return { count, bytes: bytes.length, sha256 };
  };
  const first = measure(1);
  const maximum = measure(maxImages);
  if (first.bytes > candidateBytes)
    return {
      representation,
      shape,
      entropy,
      seed,
      candidateBytes,
      maxImages,
      below: null,
      above: first,
      crossing: 'BELOW_UNAVAILABLE',
    };
  if (maximum.bytes <= candidateBytes)
    return {
      representation,
      shape,
      entropy,
      seed,
      candidateBytes,
      maxImages,
      below: maximum,
      above: null,
      crossing: 'NO_NATURAL_CROSSING',
    };
  let low = 1;
  let high = maxImages;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (measure(middle).bytes <= candidateBytes) low = middle;
    else high = middle;
  }
  return {
    representation,
    shape,
    entropy,
    seed,
    candidateBytes,
    maxImages,
    below: measure(low),
    above: measure(high),
    crossing: 'BRACKETED',
  };
};
module.exports = { boundaryCounts };
