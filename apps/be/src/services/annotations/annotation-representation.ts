/**
 * Issue #81: the stored annotation representation, schema v1
 * (DESIGN-81.md §3; the server-side port of the approved spike codec's
 * `validateRecord`). Strict: exact keys, types and bounds; never clamps.
 *
 * Stored: kind, image identity (SOP Instance/Class UID, frame null),
 * geometry (two image-pixel points), label (expression, position), colour.
 * Never stored: any measured value or calibration, dwv/Konva objects, group
 * metadata, plane points, raw DICOM data.
 */
import { createHash } from 'node:crypto';

export const ANNOTATION_SCHEMA_VERSION = 1;
export const ANNOTATION_LABEL_MAX = 1000;
/** The label position may lie up to this many image sizes outside (not a measurement). */
export const ANNOTATION_LABEL_OUTSIDE_FACTOR = 1;
export const ANNOTATION_KINDS = ['ruler', 'rectangle'] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

export interface AnnotationRepresentation {
  schemaVersion: 1;
  kind: AnnotationKind;
  image: { sopInstanceUid: string; sopClassUid: string; frame: null };
  geometry: { points: [[number, number], [number, number]] };
  label: { expression: string; position: [number, number] | null };
  style: { colour: string };
}

export type RepresentationCheck =
  | { ok: true; value: AnnotationRepresentation }
  | { ok: false; code: string };

const UID = /^(0|[1-9]\d*)(\.(0|[1-9]\d*))*$/;
const COLOUR = /^#[0-9a-f]{6}$/;
// C0 controls other than TAB / LF / CR, and DEL.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const fail = (code: string): RepresentationCheck => ({ ok: false, code });
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: unknown, keys: readonly string[]) =>
  isObject(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
const isUid = (value: unknown) =>
  typeof value === 'string' && value.length <= 64 && UID.test(value);
const isFinitePair = (value: unknown): value is [number, number] =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((n) => typeof n === 'number' && Number.isFinite(n));

/**
 * Validates a representation against the image it is bound to
 * (`rows`/`columns` from patients_images). Every measurement point must lie
 * on the image, [0, columns] x [0, rows] (OD-12, approved): refused
 * otherwise, never clamped.
 */
export const validateRepresentation = (
  rep: unknown,
  image: { rows: number; columns: number }
): RepresentationCheck => {
  if (
    !exactKeys(rep, ['schemaVersion', 'kind', 'image', 'geometry', 'label', 'style'])
  )
    return fail('shape');
  const r = rep as Record<string, unknown>;
  if (r.schemaVersion !== ANNOTATION_SCHEMA_VERSION) return fail('unsupportedVersion');
  if (!ANNOTATION_KINDS.includes(r.kind as AnnotationKind)) return fail('unsupportedKind');
  if (!exactKeys(r.image, ['sopInstanceUid', 'sopClassUid', 'frame'])) return fail('shape');
  const img = r.image as Record<string, unknown>;
  if (!isUid(img.sopInstanceUid) || !isUid(img.sopClassUid)) return fail('badUid');
  // v1 is single-frame only: any frame reference fails closed.
  if (img.frame !== null) return fail('unsupportedFrame');
  if (!exactKeys(r.geometry, ['points'])) return fail('shape');
  const points = (r.geometry as Record<string, unknown>).points;
  if (!Array.isArray(points) || points.length !== 2 || !points.every(isFinitePair))
    return fail('badGeometry');
  const [a, b] = points as [[number, number], [number, number]];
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
  const { rows, columns } = image;
  if (!(Number.isInteger(rows) && rows > 0 && Number.isInteger(columns) && columns > 0))
    return fail('badImage');
  const within =
    (factor: number) =>
    ([x, y]: [number, number]) =>
      x >= -factor * columns &&
      x <= (1 + factor) * columns &&
      y >= -factor * rows &&
      y <= (1 + factor) * rows;
  if (!points.every(within(0))) return fail('outOfBounds');
  if (label.position && !within(ANNOTATION_LABEL_OUTSIDE_FACTOR)(label.position as [number, number]))
    return fail('outOfBounds');
  return { ok: true, value: rep as AnnotationRepresentation };
};

/** JSON with object keys sorted at every level (arrays keep their order). */
export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    isObject(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]])
        )
      : item
  );

/** The request digest kept in the ledger (never the request itself). */
export const requestHash = (request: unknown) =>
  createHash('sha256').update(canonicalJson(request)).digest('hex');

export const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** `If-Match: "<revision>"` (a non-negative integer); anything else is null. */
export const parseExpectedRevision = (header: string | null) => {
  const match = header?.match(/^"(0|[1-9]\d{0,8})"$/);
  return match ? Number(match[1]) : null;
};

/** `Idempotency-Key: <lowercase UUIDv4>`; anything else is null. */
export const parseIdempotencyKey = (header: string | null) =>
  header && UUID_V4.test(header) ? header : null;
