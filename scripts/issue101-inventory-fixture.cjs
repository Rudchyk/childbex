/** F.3.3A synthetic canonical inventory fixture. No database or patient data. */
const { createHash } = require('node:crypto');

const SEED = 'childbex-101-f33a-v1';
const CANDIDATE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGES = 50_000; // default archiveLimits.maxEntries, with zero directory entries
const MAX_EXTRACTED_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_ENTRY_BYTES = 1024 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
const GENERATION = '9223372036854775807'; // PostgreSQL signed bigint maximum
const EXTENSION = '.tar.bz2';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const derive = (label, bytes = 32, seed = SEED) => {
  let out = '';
  for (let counter = 0; out.length < bytes * 2; counter++)
    out += digest(`${seed}\0${label}\0${counter}`);
  return out.slice(0, bytes * 2);
};
const uuid = (label, seed = SEED) => {
  const hex = derive(label, 16, seed);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(
    13,
    16
  )}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
// Exactly 64 legal numeric UID characters; the final six digits make SOPs unique.
const uid = (kind, index, compressible = false, seed = SEED) => {
  // Series identity remains unique in mixed ownership: a Phase D series has
  // one disposition. Compressibility comes from repeated content digests.
  const n = index;
  const digits = BigInt(`0x${derive(`${kind}:${n}`, 24, seed)}`).toString(10);
  return `2.25.1${digits.padStart(52, '0').slice(0, 52)}${String(n).padStart(
    6,
    '0'
  )}`;
};
const root = (uploadId, operationId, generation = GENERATION) =>
  `project-imports/${uploadId}/${operationId}/${generation}`;
const fileIdentity = (label, seed) => {
  const hex = derive(label, 16, seed);
  return {
    device: BigInt(`0x${hex.slice(0, 16)}`).toString(10),
    inode: BigInt(`0x${hex.slice(16, 32)}`).toString(10),
  };
};

/**
 * Stable object-key order is part of the proposed canonical v1 contract.
 * @param {{count:number,shape?:string,entropy?:string,seed?:string,generation?:string}} options
 */
const inventory = ({
  count,
  shape = 'new',
  entropy = 'incompressible',
  seed = SEED,
  generation = GENERATION,
} = {}) => {
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_IMAGES)
    throw Error('Image count outside supported default envelope');
  if (!['new', 'borrowed', 'mixed'].includes(shape))
    throw Error('Invalid shape');
  if (!['compressible', 'incompressible'].includes(entropy))
    throw Error('Invalid entropy');
  if (
    !/^[1-9][0-9]{0,18}$/.test(generation) ||
    BigInt(generation) > 9223372036854775807n
  )
    throw Error('Invalid generation');
  if (typeof seed !== 'string' || !/^[a-z0-9-]{1,64}$/.test(seed))
    throw Error('Invalid seed');
  const compressible = entropy === 'compressible';
  const uploadId = uuid('upload', seed);
  const operationId = uuid('operation', seed);
  const prefix = root(uploadId, operationId, generation);
  const owner = `${operationId}:${generation}`;
  const marker = {
    image: {
      key: `${prefix}/images/.generation-marker`,
      token: derive('marker:image', 32, seed),
    },
    archive: {
      key: `${prefix}/archive/.generation-marker`,
      token: derive('marker:archive', 32, seed),
    },
  };
  const archiveToken = derive('archive:object', 32, seed);
  const archiveFinal = `${prefix}/archive/original${EXTENSION}`;
  const archive = {
    kind: 'TAR_BZ2',
    sha256: derive('archive:sha', 32, seed),
    length: String(MAX_ARCHIVE_BYTES),
    finalKey: archiveFinal,
    tempKey: `${archiveFinal}.tmp-${archiveToken}`,
    objectToken: archiveToken,
    owner,
  };
  const newImages = [];
  const borrowedImages = [];
  const canonicalManifest = [];
  // Equal legal lengths keep total extracted bytes <= 4 GiB and each <= 1 GiB.
  const imageLength = String(
    Math.min(MAX_ENTRY_BYTES, Math.floor(MAX_EXTRACTED_BYTES / count))
  );
  for (let i = 0; i < count; i++) {
    const studyUid = uid('study', i, compressible, seed);
    const seriesUid = uid('series', i, compressible, seed);
    const sopUid = uid('sop', i, false, seed);
    const sha256 = compressible
      ? 'a'.repeat(64)
      : derive(`image:${i}:sha`, 32, seed);
    const isNew = shape === 'new' || (shape === 'mixed' && i % 2 === 0);
    const common = { studyUid, seriesUid, sopUid, sha256, length: imageLength };
    if (isNew) {
      const objectToken = derive(`image:${i}:object`, 32, seed);
      const finalKey = `${prefix}/images/${objectToken}`;
      newImages.push({
        ...common,
        finalKey,
        tempKey: `${finalKey}.tmp-${objectToken}`,
        objectToken,
        owner,
      });
    } else {
      const id = fileIdentity(`borrowed:${i}:identity`, seed);
      borrowedImages.push({
        ...common,
        imageId: uuid(`borrowed:${i}:image`, seed),
        sourceSha256: compressible
          ? 'b'.repeat(64)
          : derive(`borrowed:${i}:source`, 32, seed),
        device: id.device,
        inode: id.inode,
        owner: null,
      });
    }
    canonicalManifest.push({
      ...common,
      classification: isNew ? 'NEW' : 'BORROWED',
    });
  }
  const order = (a, b) => {
    const left = `${a.studyUid}|${a.seriesUid}|${a.sopUid}`;
    const right = `${b.studyUid}|${b.seriesUid}|${b.sopUid}`;
    return left < right ? -1 : left > right ? 1 : 0;
  };
  newImages.sort(order);
  borrowedImages.sort(order);
  canonicalManifest.sort(order);
  const manifestSha256 = digest(
    Buffer.from(JSON.stringify(canonicalManifest), 'utf8')
  );
  const planSha256 = digest(
    JSON.stringify({
      manifestSha256,
      newCount: newImages.length,
      borrowedCount: borrowedImages.length,
      archiveSha256: archive.sha256,
    })
  );
  // Iteration order and fixed key order are canonical; SOP is unique by index.
  return {
    version: 1,
    uploadId,
    operationId,
    generation,
    marker,
    archive,
    newImages,
    borrowedImages,
    canonicalManifest,
    manifestSha256,
    planSha256,
  };
};

const serialize = (value) => {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (
    !bytes.equals(
      Buffer.from(JSON.stringify(JSON.parse(bytes.toString('utf8'))), 'utf8')
    )
  )
    throw Error('Noncanonical inventory');
  return { bytes, sha256: digest(bytes) };
};

const fixture = (options) => {
  const value = inventory(options);
  return { value, ...serialize(value) };
};

/** Closest legal image counts on either side; never pads or truncates fields. */
const boundaryCounts = (
  shape = 'mixed',
  entropy = 'incompressible',
  seed = SEED,
  candidateBytes = CANDIDATE_BYTES,
  maxImages = MAX_IMAGES
) => {
  if (
    !Number.isSafeInteger(candidateBytes) ||
    candidateBytes < 1 ||
    !Number.isSafeInteger(maxImages) ||
    maxImages < 1 ||
    maxImages > MAX_IMAGES
  )
    throw Error('Invalid boundary envelope');
  let low = 1,
    high = maxImages;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (
      fixture({ count: mid, shape, entropy, seed }).bytes.length >
      candidateBytes
    )
      high = mid;
    else low = mid + 1;
  }
  const above = fixture({ count: low, shape, entropy, seed });
  if (above.bytes.length <= candidateBytes)
    return {
      below: { count: maxImages, bytes: above.bytes.length },
      above: null,
    };
  const below =
    low > 1 ? fixture({ count: low - 1, shape, entropy, seed }) : null;
  return {
    below: below && { count: low - 1, bytes: below.bytes.length },
    above: { count: low, bytes: above.bytes.length },
  };
};

module.exports = {
  SEED,
  CANDIDATE_BYTES,
  MAX_IMAGES,
  MAX_EXTRACTED_BYTES,
  MAX_ENTRY_BYTES,
  MAX_ARCHIVE_BYTES,
  GENERATION,
  EXTENSION,
  derive,
  uuid,
  uid,
  fileIdentity,
  inventory,
  serialize,
  fixture,
  boundaryCounts,
};
