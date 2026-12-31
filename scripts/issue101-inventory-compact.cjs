/** DB-free proposed inventory v2. Exact v1 reconstruction is its compatibility test. */
const { createHash } = require('node:crypto');
const legacy = require('./issue101-inventory-fixture.cjs');

const sha = (value) => createHash('sha256').update(value).digest('hex');
const hex = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uid = /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))*$/;
const commonImageKeys = [
  'studyUid',
  'seriesUid',
  'sopUid',
  'sha256',
  'length',
  'classification',
  'ownership',
];
const newImageKeys = [...commonImageKeys, 'objectToken'];
const borrowedImageKeys = [
  ...commonImageKeys,
  'imageId',
  'sourceSha256',
  'device',
  'inode',
];
const keys = (object, expected) =>
  object &&
  typeof object === 'object' &&
  !Array.isArray(object) &&
  Object.keys(object).join(',') === expected.join(',');
const validUid = (value) =>
  typeof value === 'string' && value.length <= 64 && uid.test(value);
const decimal = (value) =>
  typeof value === 'string' &&
  /^(?:0|[1-9][0-9]*)$/.test(value) &&
  BigInt(value) <= 18446744073709551615n;
const order = (a, b) => {
  const left = `${a.studyUid}|${a.seriesUid}|${a.sopUid}`;
  const right = `${b.studyUid}|${b.seriesUid}|${b.sopUid}`;
  return left < right ? -1 : left > right ? 1 : 0;
};

const fromLegacy = (value) => {
  const newBySop = new Map(value.newImages.map((x) => [x.sopUid, x]));
  const borrowedBySop = new Map(value.borrowedImages.map((x) => [x.sopUid, x]));
  const images = value.canonicalManifest.map((entry) => {
    const common = {
      studyUid: entry.studyUid,
      seriesUid: entry.seriesUid,
      sopUid: entry.sopUid,
      sha256: entry.sha256,
      length: entry.length,
      classification: 'USABLE', // synthetic D-compatible default; not a clinical claim
      ownership: entry.classification,
    };
    if (entry.classification === 'NEW')
      return { ...common, objectToken: newBySop.get(entry.sopUid).objectToken };
    const borrowed = borrowedBySop.get(entry.sopUid);
    return {
      ...common,
      imageId: borrowed.imageId,
      sourceSha256: borrowed.sourceSha256,
      device: borrowed.device,
      inode: borrowed.inode,
    };
  });
  return {
    version: 2,
    uploadId: value.uploadId,
    operationId: value.operationId,
    generation: value.generation,
    marker: {
      imageToken: value.marker.image.token,
      archiveToken: value.marker.archive.token,
    },
    archive: {
      kind: value.archive.kind,
      sha256: value.archive.sha256,
      length: value.archive.length,
      objectToken: value.archive.objectToken,
    },
    images,
    manifestSha256: value.manifestSha256,
    planSha256: value.planSha256,
  };
};

/** Direct synthetic v2 generation without duplicated v1 arrays. */
const generate = ({
  count,
  shape = 'new',
  entropy = 'incompressible',
  seed = legacy.SEED,
  generation = legacy.GENERATION,
} = {}) => {
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > legacy.MAX_IMAGES ||
    !['new', 'borrowed', 'mixed'].includes(shape) ||
    !['compressible', 'incompressible'].includes(entropy) ||
    typeof seed !== 'string' ||
    !/^[a-z0-9-]{1,64}$/.test(seed) ||
    !decimal(generation) ||
    BigInt(generation) < 1n ||
    BigInt(generation) > 9223372036854775807n
  )
    throw Error('Invalid compact generator envelope');
  const compressible = entropy === 'compressible';
  const uploadId = legacy.uuid('upload', seed);
  const operationId = legacy.uuid('operation', seed);
  const images = [];
  const length = String(
    Math.min(
      legacy.MAX_ENTRY_BYTES,
      Math.floor(legacy.MAX_EXTRACTED_BYTES / count)
    )
  );
  for (let i = 0; i < count; i++) {
    const isNew = shape === 'new' || (shape === 'mixed' && i % 2 === 0);
    const common = {
      studyUid: legacy.uid('study', i, compressible, seed),
      seriesUid: legacy.uid('series', i, compressible, seed),
      sopUid: legacy.uid('sop', i, false, seed),
      sha256: compressible
        ? 'a'.repeat(64)
        : legacy.derive(`image:${i}:sha`, 32, seed),
      length,
      classification: 'USABLE',
      ownership: isNew ? 'NEW' : 'BORROWED',
    };
    if (isNew)
      images.push({
        ...common,
        objectToken: legacy.derive(`image:${i}:object`, 32, seed),
      });
    else {
      const id = legacy.fileIdentity(`borrowed:${i}:identity`, seed);
      images.push({
        ...common,
        imageId: legacy.uuid(`borrowed:${i}:image`, seed),
        sourceSha256: compressible
          ? 'b'.repeat(64)
          : legacy.derive(`borrowed:${i}:source`, 32, seed),
        device: id.device,
        inode: id.inode,
      });
    }
  }
  images.sort(order);
  const manifestHash = createHash('sha256');
  manifestHash.update('[');
  let newCount = 0;
  for (let i = 0; i < images.length; i++) {
    const item = images[i];
    if (item.ownership === 'NEW') newCount++;
    if (i) manifestHash.update(',');
    manifestHash.update(
      JSON.stringify({
        studyUid: item.studyUid,
        seriesUid: item.seriesUid,
        sopUid: item.sopUid,
        sha256: item.sha256,
        length: item.length,
        classification: item.ownership,
      })
    );
  }
  const manifestSha256 = manifestHash.update(']').digest('hex');
  const archiveSha256 = legacy.derive('archive:sha', 32, seed);
  const planSha256 = sha(
    JSON.stringify({
      manifestSha256,
      newCount,
      borrowedCount: count - newCount,
      archiveSha256,
    })
  );
  return {
    version: 2,
    uploadId,
    operationId,
    generation,
    marker: {
      imageToken: legacy.derive('marker:image', 32, seed),
      archiveToken: legacy.derive('marker:archive', 32, seed),
    },
    archive: {
      kind: 'TAR_BZ2',
      sha256: archiveSha256,
      length: String(legacy.MAX_ARCHIVE_BYTES),
      objectToken: legacy.derive('archive:object', 32, seed),
    },
    images,
    manifestSha256,
    planSha256,
  };
};

/** @param {unknown} value */
const reconstruct = (value, materialize = true, returnSummary = false) => {
  if (
    !keys(value, [
      'version',
      'uploadId',
      'operationId',
      'generation',
      'marker',
      'archive',
      'images',
      'manifestSha256',
      'planSha256',
    ]) ||
    value.version !== 2 ||
    !uuid.test(value.uploadId) ||
    !uuid.test(value.operationId) ||
    !decimal(value.generation) ||
    BigInt(value.generation) < 1n ||
    BigInt(value.generation) > 9223372036854775807n ||
    !keys(value.marker, ['imageToken', 'archiveToken']) ||
    !hex.test(value.marker.imageToken) ||
    !hex.test(value.marker.archiveToken) ||
    !keys(value.archive, ['kind', 'sha256', 'length', 'objectToken']) ||
    value.archive.kind !== 'TAR_BZ2' ||
    !hex.test(value.archive.sha256) ||
    !decimal(value.archive.length) ||
    BigInt(value.archive.length) < 1n ||
    BigInt(value.archive.length) > BigInt(legacy.MAX_ARCHIVE_BYTES) ||
    !hex.test(value.archive.objectToken) ||
    !Array.isArray(value.images) ||
    value.images.length < 1 ||
    value.images.length > legacy.MAX_IMAGES ||
    !hex.test(value.manifestSha256) ||
    !hex.test(value.planSha256)
  )
    throw Error('Invalid compact inventory header');
  const prefix = `project-imports/${value.uploadId}/${value.operationId}/${value.generation}`;
  const owner = `${value.operationId}:${value.generation}`;
  const archiveFinal = `${prefix}/archive/original.tar.bz2`;
  const archive = {
    kind: value.archive.kind,
    sha256: value.archive.sha256,
    length: value.archive.length,
    finalKey: archiveFinal,
    tempKey: `${archiveFinal}.tmp-${value.archive.objectToken}`,
    objectToken: value.archive.objectToken,
    owner,
  };
  const marker = {
    image: {
      key: `${prefix}/images/.generation-marker`,
      token: value.marker.imageToken,
    },
    archive: {
      key: `${prefix}/archive/.generation-marker`,
      token: value.marker.archiveToken,
    },
  };
  const newImages = [],
    borrowedImages = [],
    canonicalManifest = [];
  const manifestHash = createHash('sha256');
  manifestHash.update('[');
  let newCount = 0,
    borrowedCount = 0,
    manifestCount = 0;
  const seenSop = new Set(),
    seenToken = new Set([
      value.marker.imageToken,
      value.marker.archiveToken,
      value.archive.objectToken,
    ]);
  if (seenToken.size !== 3) throw Error('Ambiguous control/object token');
  const seenBorrowedId = new Set(),
    series = new Map();
  let totalLength = 0n;
  const maxEntryBytes = BigInt(legacy.MAX_ENTRY_BYTES);
  const maxExtractedBytes = BigInt(legacy.MAX_EXTRACTED_BYTES);
  let previous;
  for (const item of value.images) {
    if (
      !keys(
        item,
        item?.ownership === 'NEW' ? newImageKeys : borrowedImageKeys
      ) ||
      !validUid(item.studyUid) ||
      !validUid(item.seriesUid) ||
      !validUid(item.sopUid) ||
      !hex.test(item.sha256) ||
      !decimal(item.length) ||
      BigInt(item.length) < 1n ||
      BigInt(item.length) > maxEntryBytes ||
      !['USABLE', 'TRACKABLE_BROKEN'].includes(item.classification) ||
      !['NEW', 'BORROWED'].includes(item.ownership) ||
      seenSop.has(item.sopUid) ||
      (previous && order(previous, item) >= 0)
    )
      throw Error('Invalid or ambiguous compact image');
    seenSop.add(item.sopUid);
    previous = item;
    totalLength += BigInt(item.length);
    if (totalLength > maxExtractedBytes)
      throw Error('Extracted-byte envelope exceeded');
    const priorSeries = series.get(item.seriesUid);
    if (
      priorSeries &&
      (priorSeries.studyUid !== item.studyUid ||
        priorSeries.ownership !== item.ownership)
    )
      throw Error('Ambiguous strict-plan series mapping');
    series.set(item.seriesUid, {
      studyUid: item.studyUid,
      ownership: item.ownership,
      usable: !!priorSeries?.usable || item.classification === 'USABLE',
    });
    const common = {
      studyUid: item.studyUid,
      seriesUid: item.seriesUid,
      sopUid: item.sopUid,
      sha256: item.sha256,
      length: item.length,
    };
    if (item.ownership === 'NEW') {
      if (!hex.test(item.objectToken) || seenToken.has(item.objectToken))
        throw Error('Duplicate or invalid object token');
      seenToken.add(item.objectToken);
      newCount++;
      const finalKey = `${prefix}/images/${item.objectToken}`;
      if (materialize)
        newImages.push({
          ...common,
          finalKey,
          tempKey: `${finalKey}.tmp-${item.objectToken}`,
          objectToken: item.objectToken,
          owner,
        });
    } else {
      if (
        !uuid.test(item.imageId) ||
        !hex.test(item.sourceSha256) ||
        !decimal(item.device) ||
        !decimal(item.inode) ||
        seenBorrowedId.has(item.imageId)
      )
        throw Error('Invalid borrowed reference');
      seenBorrowedId.add(item.imageId);
      borrowedCount++;
      if (materialize)
        borrowedImages.push({
          ...common,
          imageId: item.imageId,
          sourceSha256: item.sourceSha256,
          device: item.device,
          inode: item.inode,
          owner: null,
        });
    }
    const manifestEntry = {
      ...common,
      classification: item.ownership,
    };
    if (manifestCount++) manifestHash.update(',');
    manifestHash.update(JSON.stringify(manifestEntry));
    if (materialize) canonicalManifest.push(manifestEntry);
  }
  if ([...series.values()].some((entry) => !entry.usable))
    throw Error('Broken-only strict-plan series');
  const manifestSha256 = manifestHash.update(']').digest('hex');
  const planSha256 = sha(
    JSON.stringify({
      manifestSha256,
      newCount,
      borrowedCount,
      archiveSha256: archive.sha256,
    })
  );
  if (
    value.manifestSha256 !== manifestSha256 ||
    value.planSha256 !== planSha256
  )
    throw Error('Compact inventory digest mismatch');
  if (!materialize)
    return returnSummary
      ? {
          version: 1,
          uploadId: value.uploadId,
          operationId: value.operationId,
          generation: value.generation,
          marker,
          archive,
          newCount,
          borrowedCount,
          manifestCount,
          manifestSha256,
          planSha256,
        }
      : true;
  return {
    version: 1,
    uploadId: value.uploadId,
    operationId: value.operationId,
    generation: value.generation,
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
  reconstruct(value, false); // validates without materializing a duplicate graph
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  return { bytes, sha256: sha(bytes) };
};
const parse = (
  bytes,
  { onPhase = () => {}, skipHash = false, materialize = true } = {}
) => {
  const text = bytes.toString('utf8');
  const value = JSON.parse(text);
  onPhase('parse');
  // JSON.parse already yielded the object that will be reconstructed below.
  // Canonical comparison rejects altered encoding; the single reconstruct
  // pass still performs every schema, identity and digest check.
  if (text !== JSON.stringify(value)) throw Error('Noncanonical compact bytes');
  onPhase('canonicalValidation');
  const reconstructed = reconstruct(value, materialize, !materialize);
  onPhase('reconstruction');
  const sha256 = skipHash ? undefined : sha(bytes);
  return { value, reconstructed, sha256 };
};
/**
 * Exact Phase D canonical SeriesManifest v1 field order and digest projection.
 * Streaming requires the strictly ordered, hierarchy-validated image array
 * established by reconstruct(). The default call validates it here;
 * alreadyValidated=true is only for callers that completed that check first.
 */
const phaseDProjection = (
  value,
  alreadyValidated = false,
  summaryOnly = false
) => {
  if (!alreadyValidated) reconstruct(value, false);
  const projected = [];
  let currentKey;
  let manifest;
  let projectedSeries = 0;
  let instanceCount = 0;
  const flush = () => {
    if (!manifest) return;
    const manifestSha256 = sha(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          studyInstanceUid: manifest.studyInstanceUid,
          seriesInstanceUid: manifest.seriesInstanceUid,
          instances: manifest.instances.map((item) => ({
            sopInstanceUid: item.sopInstanceUid,
            fileSha256: item.fileSha256,
            byteLength: String(item.byteLength),
          })),
        })
      )
    );
    projectedSeries++;
    if (!summaryOnly) projected.push({ manifest, manifestSha256 });
  };
  for (const item of value.images) {
    const key = `${item.studyUid}|${item.seriesUid}`;
    if (key !== currentKey) {
      flush();
      currentKey = key;
      manifest = {
        schemaVersion: 1,
        studyInstanceUid: item.studyUid,
        seriesInstanceUid: item.seriesUid,
        instances: [],
      };
    }
    manifest.instances.push({
      sopInstanceUid: item.sopUid,
      fileSha256: item.sha256,
      byteLength: Number(item.length),
    });
    instanceCount++;
  }
  flush();
  return summaryOnly ? { projectedSeries, instanceCount } : projected;
};
module.exports = {
  generate,
  fromLegacy,
  reconstruct,
  serialize,
  parse,
  phaseDProjection,
};
