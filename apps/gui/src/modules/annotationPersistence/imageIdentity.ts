/**
 * Issue #81: image identity and content version (DESIGN-81.md §4, F1).
 *
 * An annotation is bound to one image (`patientImageId`, the id the private
 * viewer requested the file by), to its SOP Instance/Class UIDs, and to the
 * SHA-256 of the exact DICOM file bytes it was drawn on (`imageSha256`). A
 * SOP Instance UID is never treated as a content version. The header
 * fingerprint is descriptive only (`imageSha256` is the authority, OD-15).
 */
import type { InstanceHeader } from '../../components/lib/DicomViewer/DicomViewer.measurementPolicy';
import {
  encodeAnnotation,
  isDicomUid,
  type AnnotationRepresentation,
  type EncodableAnnotation,
  type EncodeCode,
  type ImageFacts,
  type KindOf,
} from './representation';
import { isSha256, isUuid } from './util';

type Subtle = Pick<SubtleCrypto, 'digest'>;
const defaultSubtle = (): Subtle => {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto (SHA-256) is not available');
  return subtle;
};
const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');

/** SHA-256 (lowercase hex) of the exact bytes given: the file as it was decoded. */
export const sha256Hex = async (
  bytes: ArrayBuffer | ArrayBufferView,
  subtle: Subtle = defaultSubtle()
): Promise<string> => {
  const view =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // A copy: the digest never sees a buffer that changes underneath it.
  return hex(await subtle.digest('SHA-256', view.slice()));
};

/** Header attributes (the #80 policy snapshot) that define the image geometry. */
export const FINGERPRINT_TAGS = [
  'sopInstanceUid',
  'sopClassUid',
  'rows',
  'columns',
  'numberOfFrames',
  'pixelSpacing',
  'imagerPixelSpacing',
  'nominalScannedPixelSpacing',
  'pixelAspectRatio',
  'calibrationType',
  'calibrationDescription',
  'imageOrientation',
  'imagePosition',
] as const;

/**
 * `v1:<sha256 hex>` of the instance's geometry-defining header values
 * (canonical JSON, absent attributes as null). Identical to the spike's, so
 * fingerprints stay comparable.
 */
export const imageFingerprint = async (
  header: InstanceHeader,
  subtle: Subtle = defaultSubtle()
): Promise<string> => {
  const canonical = JSON.stringify(
    FINGERPRINT_TAGS.map((tag) => [tag, header[tag] ? [...(header[tag] as string[])] : null])
  );
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return `v1:${hex(digest)}`;
};

const single = (header: InstanceHeader, tag: keyof InstanceHeader) => {
  const values = header[tag];
  return values && values.length === 1 ? values[0].trim() : undefined;
};
const positiveInteger = (text: string | undefined) =>
  text !== undefined && /^[1-9]\d{0,5}$/.test(text) ? Number(text) : undefined;

/**
 * The annotatable facts of one instance, strictly from its header: one SOP
 * Instance and Class UID, positive integer rows and columns, and at most one
 * frame (v1 is single-frame only). Anything else: undefined (fail closed).
 */
export const imageFactsFromHeader = (header: InstanceHeader): ImageFacts | undefined => {
  const sopInstanceUid = single(header, 'sopInstanceUid');
  const sopClassUid = single(header, 'sopClassUid');
  const rows = positiveInteger(single(header, 'rows'));
  const columns = positiveInteger(single(header, 'columns'));
  if (!isDicomUid(sopInstanceUid) || !isDicomUid(sopClassUid) || !rows || !columns) return undefined;
  if (header.numberOfFrames !== undefined && positiveInteger(single(header, 'numberOfFrames')) !== 1)
    return undefined;
  return Object.freeze({ sopInstanceUid, sopClassUid, rows, columns });
};

/** One file of the current load, as the private viewer requested and decoded it. */
export interface LoadedImage {
  /** The server's image id the file was requested by. */
  readonly patientImageId: string;
  readonly header: InstanceHeader;
  /** SHA-256 of the bytes dwv decoded (null: not computed, not annotatable). */
  readonly sha256: string | null;
  /** `imageFingerprint(header)` (null: not computed). */
  readonly fingerprint: string | null;
}

/** Why an image of this load cannot carry a persisted annotation. */
export type ImageRefusal = 'imageUnknown' | 'ambiguousImage' | 'imageNotAnnotatable' | 'imageVersionUnknown';

/** What the client binds an annotation to: the image and its content version. */
export interface ImageBinding {
  readonly patientImageId: string;
  readonly imageSha256: string;
  readonly imageFingerprint: string;
}

/** Everything hydration, conflict resolution and saving check against one load. */
export interface LoadIndex {
  /** The verified slices of the volume (#80 `verifyVolume`). */
  readonly sliceUids: ReadonlySet<string>;
  /** Facts of an annotatable, unambiguous instance; undefined otherwise. */
  imageFacts(sop: string): ImageFacts | undefined;
  /** The binding of a SOP Instance UID in this load, or why there is none. */
  binding(sop: string): { ok: true; value: ImageBinding } | { ok: false; code: ImageRefusal };
}

/**
 * Indexes one verified load by SOP Instance UID. A SOP Instance UID that
 * occurs in more than one file is ambiguous: nothing is bound to it.
 */
export const createLoadIndex = ({
  images,
  sliceUids,
}: {
  images: readonly LoadedImage[];
  sliceUids: ReadonlySet<string>;
}): LoadIndex => {
  const bySop = new Map<string, LoadedImage>();
  const ambiguous = new Set<string>();
  const facts = new Map<string, ImageFacts>();
  for (const image of images) {
    const sop = single(image.header, 'sopInstanceUid');
    if (!sop) continue;
    if (bySop.has(sop)) ambiguous.add(sop);
    bySop.set(sop, image);
    const f = imageFactsFromHeader(image.header);
    if (f) facts.set(sop, f);
  }
  const slices = new Set(sliceUids);
  return Object.freeze({
    sliceUids: slices,
    imageFacts: (sop: string) => (ambiguous.has(sop) ? undefined : facts.get(sop)),
    binding(sop: string) {
      const image = bySop.get(sop);
      if (!image || !slices.has(sop) || !isUuid(image.patientImageId))
        return { ok: false as const, code: 'imageUnknown' as const };
      if (ambiguous.has(sop)) return { ok: false as const, code: 'ambiguousImage' as const };
      if (!facts.has(sop)) return { ok: false as const, code: 'imageNotAnnotatable' as const };
      if (!isSha256(image.sha256) || !image.fingerprint || !/^v1:[0-9a-f]{64}$/.test(image.fingerprint))
        return { ok: false as const, code: 'imageVersionUnknown' as const };
      return {
        ok: true as const,
        value: Object.freeze({
          patientImageId: image.patientImageId,
          imageSha256: image.sha256,
          imageFingerprint: image.fingerprint,
        }),
      };
    },
  });
};

/**
 * F17: the image a "not saved" local geometry was drawn on: the image id,
 * the SOP identity, the fingerprint and the SHA-256 of the exact bytes of
 * that load. A later load shows the geometry again only on this same image.
 */
export interface UnpersistableBinding {
  readonly patientImageId: string;
  readonly imageSha256: string;
  readonly imageFingerprint: string;
  readonly sopInstanceUid: string;
  readonly sopClassUid: string;
}

/** The complete binding of `local` in this load, or null when any part is unknown. */
export const unpersistableBindingIn = (
  load: LoadIndex,
  local: AnnotationRepresentation
): UnpersistableBinding | null => {
  const sop = local.image.sopInstanceUid;
  const binding = load.binding(sop);
  const facts = load.imageFacts(sop);
  if (!binding.ok || !facts || facts.sopClassUid !== local.image.sopClassUid) return null;
  return Object.freeze({ ...binding.value, sopInstanceUid: sop, sopClassUid: facts.sopClassUid });
};

/** What one completed dwv command leaves for annotation `id`, ready for the save queue. */
export type SaveCandidate =
  | {
      ok: true;
      payload: {
        patientImageId: string;
        imageSha256: string;
        imageFingerprint: string;
        representation: AnnotationRepresentation;
      };
    }
  | {
      ok: false;
      code: EncodeCode | ImageRefusal;
      /** The local representation, for the "not saved" display only (F8). */
      local: AnnotationRepresentation | null;
      /** F17: the image `local` was drawn on, when completely known in this load. */
      binding: UnpersistableBinding | null;
    };

/**
 * Encodes a live annotation and binds it to the image and file version of
 * this load. Fails closed: an unknown, ambiguous or unverified image, or a
 * representation that cannot be stored, gives a code (OD-14 "not saved"),
 * with the local geometry and (F17) its binding whenever they are known.
 */
export const encodeForSave = (
  annotation: EncodableAnnotation,
  load: LoadIndex,
  kindOf: KindOf
): SaveCandidate => {
  const sop = annotation.referencedSopInstanceUID;
  const facts = typeof sop === 'string' ? load.imageFacts(sop) : undefined;
  if (typeof sop === 'string' && !facts) {
    // Say why the image cannot carry it (ambiguous, multi-frame, not loaded).
    const binding = load.binding(sop);
    if (!binding.ok) return { ok: false, code: binding.code, local: null, binding: null };
  }
  const encoded = encodeAnnotation(annotation, { kindOf, image: facts });
  if (!encoded.ok)
    return {
      ok: false,
      code: encoded.code,
      local: encoded.local,
      binding: encoded.local ? unpersistableBindingIn(load, encoded.local) : null,
    };
  const binding = load.binding(encoded.value.image.sopInstanceUid);
  if (!binding.ok) return { ok: false, code: binding.code, local: encoded.value, binding: null };
  return { ok: true, payload: { ...binding.value, representation: encoded.value } };
};
