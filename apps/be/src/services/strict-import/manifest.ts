import { createHash } from 'node:crypto';

export type Classification = 'USABLE' | 'TRACKABLE_BROKEN';

export interface StrictInstance {
  readonly studyInstanceUid: string;
  readonly seriesInstanceUid: string;
  readonly sopInstanceUid: string;
  readonly fileSha256: string;
  readonly byteLength: number;
  readonly classification: Classification;
  /** Private extracted file; never serialize into a response or digest. */
  readonly filePath: string;
  readonly fileId: string;
}

export interface ManifestEntry {
  readonly sopInstanceUid: string;
  readonly fileSha256: string;
  readonly byteLength: number;
}

export interface SeriesManifest {
  readonly schemaVersion: 1;
  readonly studyInstanceUid: string;
  readonly seriesInstanceUid: string;
  readonly instances: readonly ManifestEntry[];
}

export interface BuiltSeries {
  readonly manifest: SeriesManifest;
  readonly manifestSha256: string;
  readonly instances: readonly StrictInstance[];
  readonly duplicateCount: number;
}

export class StrictImportError extends Error {
  constructor(
    readonly code: string,
    readonly kind: 'REJECTED' | 'RETRYABLE' | 'READINESS_REQUIRED' = 'REJECTED'
  ) {
    super(code);
    this.name = 'StrictImportError';
  }
}

const SHA256 = /^[0-9a-f]{64}$/;
const UID = /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))*$/;
export const validUid = (value: string) =>
  value.length > 0 && value.length <= 64 && UID.test(value);
const ascii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const canonicalManifestBytes = (manifest: SeriesManifest): Buffer => {
  if (
    manifest.schemaVersion !== 1 ||
    !validUid(manifest.studyInstanceUid) ||
    !validUid(manifest.seriesInstanceUid) ||
    manifest.instances.length === 0
  )
    throw new StrictImportError('INVALID_MANIFEST');
  let previous = '';
  for (const entry of manifest.instances) {
    if (
      !validUid(entry.sopInstanceUid) ||
      (previous && ascii(previous, entry.sopInstanceUid) >= 0) ||
      !SHA256.test(entry.fileSha256) ||
      !Number.isSafeInteger(entry.byteLength) ||
      entry.byteLength < 1
    )
      throw new StrictImportError('INVALID_MANIFEST');
    previous = entry.sopInstanceUid;
  }
  // Object construction order is deliberate and covered by a byte-level vector.
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      studyInstanceUid: manifest.studyInstanceUid,
      seriesInstanceUid: manifest.seriesInstanceUid,
      instances: manifest.instances.map((entry) => ({
        sopInstanceUid: entry.sopInstanceUid,
        fileSha256: entry.fileSha256,
        byteLength: String(entry.byteLength),
      })),
    }),
    'utf8'
  );
};

export const manifestDigest = (manifest: SeriesManifest) =>
  createHash('sha256').update(canonicalManifestBytes(manifest)).digest('hex');

/** Rejects any conflict before returning any series. No file-name ordering. */
export const buildSeriesManifests = (
  incoming: readonly StrictInstance[]
): readonly BuiltSeries[] => {
  const bySop = new Map<string, StrictInstance>();
  const studyBySeries = new Map<string, string>();
  const duplicates = new Map<string, number>();
  for (const item of incoming) {
    if (
      !validUid(item.studyInstanceUid) ||
      !validUid(item.seriesInstanceUid) ||
      !validUid(item.sopInstanceUid) ||
      !SHA256.test(item.fileSha256) ||
      !Number.isSafeInteger(item.byteLength) ||
      item.byteLength < 1
    )
      throw new StrictImportError('INVALID_INSTANCE_IDENTITY');
    const earlierStudy = studyBySeries.get(item.seriesInstanceUid);
    if (earlierStudy && earlierStudy !== item.studyInstanceUid)
      throw new StrictImportError('SERIES_HIERARCHY_CONFLICT');
    studyBySeries.set(item.seriesInstanceUid, item.studyInstanceUid);
    const earlier = bySop.get(item.sopInstanceUid);
    if (earlier) {
      if (
        earlier.studyInstanceUid !== item.studyInstanceUid ||
        earlier.seriesInstanceUid !== item.seriesInstanceUid
      )
        throw new StrictImportError('SOP_HIERARCHY_CONFLICT');
      if (
        earlier.fileSha256 !== item.fileSha256 ||
        earlier.byteLength !== item.byteLength
      )
        throw new StrictImportError('SOP_CONTENT_CONFLICT');
      duplicates.set(
        item.seriesInstanceUid,
        (duplicates.get(item.seriesInstanceUid) ?? 0) + 1
      );
      // Equal bytes cannot have a different usability classification.
      if (earlier.classification !== item.classification)
        throw new StrictImportError('AMBIGUOUS_DUPLICATE');
      continue;
    }
    bySop.set(item.sopInstanceUid, item);
  }
  const groups = new Map<string, StrictInstance[]>();
  for (const item of bySop.values()) {
    const key = `${item.studyInstanceUid}|${item.seriesInstanceUid}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  if (!groups.size) throw new StrictImportError('NO_USABLE_DICOM');
  const result: BuiltSeries[] = [];
  for (const group of groups.values()) {
    if (!group.some((item) => item.classification === 'USABLE'))
      throw new StrictImportError('BROKEN_ONLY_SERIES');
    group.sort((a, b) => ascii(a.sopInstanceUid, b.sopInstanceUid));
    const first = group[0];
    const manifest: SeriesManifest = {
      schemaVersion: 1,
      studyInstanceUid: first.studyInstanceUid,
      seriesInstanceUid: first.seriesInstanceUid,
      instances: group.map(({ sopInstanceUid, fileSha256, byteLength }) => ({
        sopInstanceUid,
        fileSha256,
        byteLength,
      })),
    };
    result.push({
      manifest,
      manifestSha256: manifestDigest(manifest),
      instances: group,
      duplicateCount: duplicates.get(first.seriesInstanceUid) ?? 0,
    });
  }
  return result.sort(
    (a, b) =>
      ascii(a.manifest.studyInstanceUid, b.manifest.studyInstanceUid) ||
      ascii(a.manifest.seriesInstanceUid, b.manifest.seriesInstanceUid)
  );
};

export const sameManifest = (a: SeriesManifest, b: SeriesManifest) =>
  canonicalManifestBytes(a).equals(canonicalManifestBytes(b));
