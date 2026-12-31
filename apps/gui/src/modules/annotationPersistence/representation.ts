/**
 * Issue #81: the stored annotation representation, schema v1 (DESIGN-81.md
 * §3). The production port of the approved spike codec
 * (`docs/issue-81/spike/lib/codec.mjs`, archived at the Git tag
 * `issue-81-evidence`), with the same rules as the server's
 * `annotation-representation.ts`.
 *
 * Stored: kind, image identity (SOP Instance/Class UID, frame null), two
 * image-pixel points, label (expression, position) and colour.
 * Never stored: any measured value (dwv quantification or the #80 policy's
 * readout), calibration values, dwv/Konva objects, group metadata, plane
 * points, raw DICOM data. Measurements are recomputed at display time and
 * shown only through the #80 policy.
 */
import { deepFreeze, isObject } from './util';

export const ANNOTATION_SCHEMA_VERSION = 1;
/** Label expression length (UTF-16 code units, OD-16). */
export const ANNOTATION_LABEL_MAX = 1000;
/** The label position may lie up to this many image sizes outside the image (not a measurement). */
export const ANNOTATION_LABEL_OUTSIDE_FACTOR = 1;
export const ANNOTATION_KINDS = ['ruler', 'rectangle'] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

export type Point = readonly [number, number];

export interface AnnotationRepresentation {
  readonly schemaVersion: 1;
  readonly kind: AnnotationKind;
  readonly image: {
    readonly sopInstanceUid: string;
    readonly sopClassUid: string;
    readonly frame: null;
  };
  readonly geometry: { readonly points: readonly [Point, Point] };
  readonly label: { readonly expression: string; readonly position: Point | null };
  readonly style: { readonly colour: string };
}

/** The facts of one loaded image the representation is checked against. */
export interface ImageFacts {
  readonly sopInstanceUid: string;
  readonly sopClassUid: string;
  readonly rows: number;
  readonly columns: number;
}

/** The validator's refusal codes (identical to the server's `INVALID_ANNOTATION:<code>`). */
export type RepresentationCode =
  | 'shape'
  | 'unsupportedVersion'
  | 'unsupportedKind'
  | 'badUid'
  | 'unsupportedFrame'
  | 'badGeometry'
  | 'badLabel'
  | 'badStyle'
  | 'badImage'
  | 'outOfBounds';

export type RepresentationCheck =
  | { ok: true; value: AnnotationRepresentation }
  | { ok: false; code: RepresentationCode };

const UID = /^(0|[1-9]\d*)(\.(0|[1-9]\d*))*$/;
const COLOUR = /^#[0-9a-f]{6}$/;
// C0 controls other than TAB / LF / CR, and DEL.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const fail = (code: RepresentationCode): RepresentationCheck => ({ ok: false, code });
const exactKeys = (value: unknown, keys: readonly string[]) =>
  isObject(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
export const isDicomUid = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && UID.test(value);
const isFinitePair = (value: unknown): value is Point =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((n) => typeof n === 'number' && Number.isFinite(n));

/**
 * Validates a representation strictly: exact keys, types and bounds. With
 * `image` (the loaded instance) every measurement point must lie on the
 * image, [0, columns] x [0, rows] (OD-12): refused otherwise, never clamped.
 * Without it only the shape is checked (a server view whose image is not
 * loaded).
 */
export const validateRepresentation = (
  rep: unknown,
  image?: { rows: number; columns: number }
): RepresentationCheck => {
  if (!exactKeys(rep, ['schemaVersion', 'kind', 'image', 'geometry', 'label', 'style']))
    return fail('shape');
  const r = rep as Record<string, unknown>;
  if (r.schemaVersion !== ANNOTATION_SCHEMA_VERSION) return fail('unsupportedVersion');
  if (!ANNOTATION_KINDS.includes(r.kind as AnnotationKind)) return fail('unsupportedKind');
  if (!exactKeys(r.image, ['sopInstanceUid', 'sopClassUid', 'frame'])) return fail('shape');
  const img = r.image as Record<string, unknown>;
  if (!isDicomUid(img.sopInstanceUid) || !isDicomUid(img.sopClassUid)) return fail('badUid');
  // v1 is single-frame only: any frame reference fails closed.
  if (img.frame !== null) return fail('unsupportedFrame');
  if (!exactKeys(r.geometry, ['points'])) return fail('shape');
  const points = (r.geometry as Record<string, unknown>).points;
  if (!Array.isArray(points) || points.length !== 2 || !points.every(isFinitePair))
    return fail('badGeometry');
  const [a, b] = points as [Point, Point];
  // dwv normalises a rectangle to (min, max); any other form is refused.
  if (r.kind === 'rectangle' && (a[0] > b[0] || a[1] > b[1])) return fail('badGeometry');
  if (!exactKeys(r.label, ['expression', 'position'])) return fail('shape');
  const label = r.label as Record<string, unknown>;
  if (
    typeof label.expression !== 'string' ||
    label.expression.length > ANNOTATION_LABEL_MAX ||
    CONTROL.test(label.expression)
  )
    return fail('badLabel');
  if (label.position !== null && !isFinitePair(label.position)) return fail('badLabel');
  if (!exactKeys(r.style, ['colour'])) return fail('badStyle');
  const colour = (r.style as Record<string, unknown>).colour;
  if (typeof colour !== 'string' || !COLOUR.test(colour)) return fail('badStyle');
  if (image) {
    const { rows, columns } = image;
    if (!(Number.isInteger(rows) && rows > 0 && Number.isInteger(columns) && columns > 0))
      return fail('badImage');
    const within =
      (factor: number) =>
      ([x, y]: Point) =>
        x >= -factor * columns &&
        x <= (1 + factor) * columns &&
        y >= -factor * rows &&
        y <= (1 + factor) * rows;
    if (!(points as Point[]).every(within(0))) return fail('outOfBounds');
    if (label.position && !within(ANNOTATION_LABEL_OUTSIDE_FACTOR)(label.position as Point))
      return fail('outOfBounds');
  }
  return { ok: true, value: rep as AnnotationRepresentation };
};

/* ---------------- encode: a live dwv annotation → v1 ----------------- */

/** The part of a dwv 0.35.1 `Annotation` the encoder reads (duck-typed, never imported). */
export interface EncodableAnnotation {
  referencedSopInstanceUID?: unknown;
  referencedSopClassUID?: unknown;
  referencedFrameNumber?: unknown;
  planePoints?: unknown;
  mathShape?: unknown;
  textExpr?: unknown;
  labelPosition?: unknown;
  colour?: unknown;
}

/** The #80 policy's `measurementKind` ('length' | 'area'). */
export type KindOf = (mathShape: unknown) => 'length' | 'area' | undefined;

export type EncodeCode =
  | RepresentationCode
  | 'unsupportedView'
  | 'imageMismatch'
  | 'unreadable';

export type EncodeResult =
  | { ok: true; value: AnnotationRepresentation }
  | {
      ok: false;
      code: EncodeCode;
      /**
       * The complete local representation when it could be read but cannot
       * be stored (for example geometry outside the image, OD-12). Kept in
       * memory only, to show it again as "not saved" (F8); never sent.
       */
      local: AnnotationRepresentation | null;
    };

interface PointLike {
  getX(): number;
  getY(): number;
}
const point = (p: unknown): Point => {
  const pt = p as PointLike;
  return [pt.getX(), pt.getY()];
};

/**
 * The stored representation of a live dwv annotation, or why it cannot be
 * stored. Nothing partial is ever produced for saving; measured values
 * (`quantification`) are never read.
 */
export const encodeAnnotation = (
  annotation: EncodableAnnotation,
  { kindOf, image }: { kindOf: KindOf; image: ImageFacts | undefined }
): EncodeResult => {
  const refuse = (code: EncodeCode, local: AnnotationRepresentation | null = null): EncodeResult => ({
    ok: false,
    code,
    local,
  });
  try {
    if (annotation.referencedFrameNumber !== undefined) return refuse('unsupportedFrame');
    if (annotation.planePoints !== undefined) return refuse('unsupportedView');
    if (!image || annotation.referencedSopInstanceUID !== image.sopInstanceUid)
      return refuse('imageMismatch');
    if (annotation.referencedSopClassUID !== image.sopClassUid) return refuse('imageMismatch');
    const measure = kindOf(annotation.mathShape);
    const kind: AnnotationKind | undefined =
      measure === 'length' ? 'ruler' : measure === 'area' ? 'rectangle' : undefined;
    if (!kind) return refuse('unsupportedKind');
    const shape = annotation.mathShape as { getBegin(): unknown; getEnd(): unknown };
    const position = annotation.labelPosition;
    const rep: AnnotationRepresentation = {
      schemaVersion: ANNOTATION_SCHEMA_VERSION,
      kind,
      image: { sopInstanceUid: image.sopInstanceUid, sopClassUid: image.sopClassUid, frame: null },
      geometry: { points: [point(shape.getBegin()), point(shape.getEnd())] },
      label: {
        expression: typeof annotation.textExpr === 'string' ? annotation.textExpr : '',
        position: position === undefined ? null : point(position),
      },
      // dwv's default colour may be any CSS colour; v1 stores lowercase hex only.
      style: { colour: typeof annotation.colour === 'string' ? annotation.colour.toLowerCase() : '' },
    };
    const valid = validateRepresentation(rep, image);
    if (valid.ok) return { ok: true, value: deepFreeze(rep) };
    // Read completely but not storable (bounds, colour, label): kept locally only.
    return refuse(valid.code, deepFreeze(rep));
  } catch {
    return refuse('unreadable');
  }
};

/**
 * The dwv tracking UID of a stored annotation: the 2.25 form of its UUID
 * (DICOM PS3.5 §B.2), unique across sessions and devices.
 */
export const trackingUidFor = (id: string): string => {
  const hex = String(id).replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('not a UUID');
  return `2.25.${BigInt(`0x${hex}`).toString(10)}`;
};
