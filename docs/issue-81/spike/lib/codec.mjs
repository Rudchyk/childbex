// Issue #81 Phase 81.1 spike: the minimal, versioned annotation codec
// (prototype; not production code). Pure ES module: runs in the browser and
// in Node. dwv is passed in (never imported), so Node tests need no DOM.
//
// What is stored (schema v1) — and nothing else:
//   kind            'ruler' | 'rectangle'
//   image           { sopInstanceUid, sopClassUid, frame: null }
//   geometry        { points: [[x, y], [x, y]] } image-pixel (dwv plane)
//                   coordinates; a rectangle in dwv's normalised min/max form
//   label           { expression, position: [x, y] | null }
//   style           { colour: '#rrggbb' }
// Never stored: quantification (any number dwv or the #80 policy derives),
// dwv / Konva objects, annotation-group meta (dwv copies PatientName etc.
// into it), plane points, plane origin, dwv's trackingId.

export const SCHEMA_VERSION = 1;
export const LIMITS = Object.freeze({
  /** Label expression length (UTF-16 code units). */
  labelMax: 1000,
  /**
   * Measurement geometry (OD-12, PENDING). 'insideImage' (proposal since
   * Phase 81.1.1, the independent reviewer's recommendation): every
   * measurement point lies on the image, [0, columns] x [0, rows] in dwv's
   * plane coordinates; anything else is refused, never clamped (the drawing
   * stays on screen in the explicit "not saved" mode, OD-14).
   * 'tolerateOutside' (the Phase 81.1 proposal): up to one image size beyond
   * the edges.
   */
  geometry: 'insideImage',
  /** The label position is not a measurement: it may lie this many image
   *  widths/heights outside the image (dwv places labels there). */
  outsideFactor: 1,
});

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
export const isUuid = (v) => typeof v === 'string' && UUID_V4.test(v);
export const isSha256 = (v) => typeof v === 'string' && SHA256_HEX.test(v);

const KINDS = ['ruler', 'rectangle'];
const UID = /^(0|[1-9]\d*)(\.(0|[1-9]\d*))*$/;
const COLOUR = /^#[0-9a-f]{6}$/;
// C0 controls other than TAB / LF / CR, and DEL.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const fail = (code, detail) => ({ ok: false, code, ...(detail ? { detail } : {}) });
const isUid = (v) => typeof v === 'string' && v.length <= 64 && UID.test(v);
const isFinitePair = (p) => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && Number.isFinite(n));
const exactKeys = (o, keys) =>
  !!o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));

/**
 * Validates a stored representation, strictly: exact keys, types and
 * bounds. `image` (optional) is the loaded instance ({ rows, columns }) for
 * the coordinate bounds; without it only finiteness is checked (server side
 * the bounds come from PatientImage rows / columns).
 */
export function validateRecord(rep, image, { geometry = LIMITS.geometry } = {}) {
  if (!exactKeys(rep, ['schemaVersion', 'kind', 'image', 'geometry', 'label', 'style'])) return fail('shape');
  if (rep.schemaVersion !== SCHEMA_VERSION) return fail('unsupportedVersion');
  if (!KINDS.includes(rep.kind)) return fail('unsupportedKind');
  if (!exactKeys(rep.image, ['sopInstanceUid', 'sopClassUid', 'frame'])) return fail('shape', 'image');
  if (!isUid(rep.image.sopInstanceUid) || !isUid(rep.image.sopClassUid)) return fail('badUid');
  // Only single-frame images (Phase 81.1): any frame reference fails closed.
  if (rep.image.frame !== null) return fail('unsupportedFrame');
  if (!exactKeys(rep.geometry, ['points'])) return fail('shape', 'geometry');
  const { points } = rep.geometry;
  if (!Array.isArray(points) || points.length !== 2 || !points.every(isFinitePair)) return fail('badGeometry');
  if (rep.kind === 'rectangle' && (points[0][0] > points[1][0] || points[0][1] > points[1][1])) {
    return fail('badGeometry', 'rectangle not normalised');
  }
  if (!exactKeys(rep.label, ['expression', 'position'])) return fail('shape', 'label');
  const { expression, position } = rep.label;
  if (typeof expression !== 'string' || expression.length > LIMITS.labelMax || CONTROL.test(expression)) {
    return fail('badLabel');
  }
  if (position !== null && !isFinitePair(position)) return fail('badLabel', 'position');
  if (!exactKeys(rep.style, ['colour']) || !COLOUR.test(rep.style.colour)) return fail('badStyle');
  if (image) {
    const { rows, columns } = image;
    if (!(Number.isInteger(rows) && rows > 0 && Number.isInteger(columns) && columns > 0)) return fail('badImage');
    const within = (f) => ([x, y]) => x >= -f * columns && x <= (1 + f) * columns && y >= -f * rows && y <= (1 + f) * rows;
    const pointOk = geometry === 'tolerateOutside' ? within(LIMITS.outsideFactor) : within(0);
    if (!points.every(pointOk)) return fail('outOfBounds');
    if (position && !within(LIMITS.outsideFactor)(position)) return fail('outOfBounds', 'label');
  }
  return { ok: true };
}

/**
 * The stored representation of a live dwv annotation, or why it cannot be
 * stored (fail closed: nothing partial is ever produced).
 * `kindOf(mathShape)`: the #80 policy's `measurementKind` ('length' | 'area').
 * `image`: the loaded instance it must belong to ({ sopInstanceUid,
 * sopClassUid, rows, columns }), resolved by the caller from dwv's volume.
 */
export function encodeAnnotation(annotation, { kindOf, image }) {
  try {
    if (annotation.referencedFrameNumber !== undefined) return fail('unsupportedFrame');
    if (annotation.planePoints !== undefined) return fail('unsupportedView');
    if (!image || annotation.referencedSopInstanceUID !== image.sopInstanceUid) return fail('imageMismatch');
    if (annotation.referencedSopClassUID !== image.sopClassUid) return fail('imageMismatch', 'SOP Class');
    const measure = kindOf(annotation.mathShape);
    const kind = measure === 'length' ? 'ruler' : measure === 'area' ? 'rectangle' : undefined;
    if (!kind) return fail('unsupportedKind');
    const shape = annotation.mathShape;
    const pt = (p) => [p.getX(), p.getY()];
    const lp = annotation.labelPosition;
    const rep = {
      schemaVersion: SCHEMA_VERSION,
      kind,
      image: { sopInstanceUid: image.sopInstanceUid, sopClassUid: image.sopClassUid, frame: null },
      geometry: { points: [pt(shape.getBegin()), pt(shape.getEnd())] },
      label: { expression: annotation.textExpr ?? '', position: lp === undefined ? null : pt(lp) },
      // dwv's default colour may be any CSS colour; v1 stores hex only.
      style: { colour: typeof annotation.colour === 'string' ? annotation.colour.toLowerCase() : '' },
    };
    const valid = validateRecord(rep, image);
    return valid.ok ? { ok: true, value: rep } : valid;
  } catch {
    return fail('unreadable');
  }
}

/**
 * The dwv tracking UID of a stored annotation: a UUID-derived UID (DICOM
 * PS3.5 §B.2, root 2.25), so it is unique across sessions and devices
 * (dwv's own UIDs are only unique within one page: date to the second plus a
 * per-page counter).
 */
export function trackingUidFor(id) {
  const hex = String(id).replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('not a UUID');
  return `2.25.${BigInt(`0x${hex}`).toString(10)}`;
}

/* ---------------- decode: through dwv's public DICOM SR factory --------- */

const code = (value, meaning, scheme = 'DCM') => ({
  value: [{ CodeValue: value, CodingSchemeDesignator: scheme, CodeMeaning: meaning }],
});
const srcImage = (image) => ({
  RelationshipType: 'SELECTED FROM', ValueType: 'IMAGE',
  ConceptNameCodeSequence: code('121324', 'Source Image'),
  ReferencedSOPSequence: { value: [{ ReferencedSOPClassUID: image.sopClassUid, ReferencedSOPInstanceUID: image.sopInstanceUid }] },
});
const num = (n) => String(n); // shortest round-trip form of a double

/** One TID 1500 Measurement Group: geometry, identity, label, colour. No NUM items. */
function measurementGroup(rep, trackingUid) {
  const [[x0, y0], [x1, y1]] = rep.geometry.points;
  const graphicData = rep.kind === 'ruler'
    ? [x0, y0, x1, y1]
    // dwv's own rectangle polyline (closed, 5 points), read back as a Rectangle.
    : [x0, y0, x0, y1, x1, y1, x1, y0, x0, y0];
  const shortLabel = {
    RelationshipType: 'HAS CONCEPT MOD', ValueType: 'TEXT',
    ConceptNameCodeSequence: code('125309', 'Short Label'), TextValue: rep.label.expression,
  };
  if (rep.label.position) {
    shortLabel.ContentSequence = { value: [{
      RelationshipType: 'HAS PROPERTIES', ValueType: 'SCOORD',
      ConceptNameCodeSequence: code('122438', 'Reference Points'),
      GraphicType: 'POINT', GraphicData: rep.label.position.map(num),
      ContentSequence: { value: [srcImage(rep.image)] },
    }] };
  }
  return {
    RelationshipType: 'CONTAINS', ValueType: 'CONTAINER', ContinuityOfContent: 'SEPARATE',
    ConceptNameCodeSequence: code('125007', 'Measurement Group'),
    ContentSequence: { value: [
      {
        RelationshipType: 'CONTAINS', ValueType: 'SCOORD',
        ConceptNameCodeSequence: code('111030', 'Image Region'),
        GraphicType: 'POLYLINE', GraphicData: graphicData.map(num),
        ContentSequence: { value: [srcImage(rep.image)] },
      },
      {
        RelationshipType: 'HAS OBS CONTEXT', ValueType: 'UIDREF',
        ConceptNameCodeSequence: code('112040', 'Tracking Unique Identifier'), UID: trackingUid,
      },
      // dwv writes no Short Label for an empty expression; neither do we.
      ...(rep.label.expression.length ? [shortLabel] : []),
      {
        RelationshipType: 'HAS CONCEPT MOD', ValueType: 'TEXT',
        ConceptNameCodeSequence: code('718499004', 'Color', 'SCT'), TextValue: rep.style.colour,
      },
    ] },
  };
}

/**
 * Builds dwv annotations for stored records via dwv's public
 * `AnnotationGroupFactory` (the only public way to obtain dwv's private
 * `Line` class). The SR elements are transient, in memory, and contain no
 * patient or study attributes and no measured values.
 * Returns [{ id, annotation }] in input order; throws if dwv's result does
 * not match the records exactly (fail closed).
 */
export function buildAnnotations(dwv, entries) {
  if (entries.length === 0) return [];
  const simple = {
    // dwv 0.35.1 reads this unguarded (checkElements → startsWith). A
    // synthetic test-root value, not a dwv version: the TID 1500 path is taken.
    ImplementationClassUID: '1.2.826.0.1.3680043.10.9999.81.1',
    ContentTemplateSequence: { value: [{ MappingResource: 'DCMR', TemplateIdentifier: '1500' }] },
    ValueType: 'CONTAINER',
    ConceptNameCodeSequence: code('126000', 'Imaging Measurement Report'),
    ContinuityOfContent: 'SEPARATE',
    ContentSequence: { value: [{
      RelationshipType: 'CONTAINS', ValueType: 'CONTAINER', ContinuityOfContent: 'SEPARATE',
      ConceptNameCodeSequence: code('126010', 'Imaging Measurements'),
      ContentSequence: { value: entries.map(({ rep, trackingUid }) => measurementGroup(rep, trackingUid)) },
    }] },
  };
  const factory = new dwv.AnnotationGroupFactory();
  const elements = dwv.getElementsFromJSONTags(simple);
  const warning = factory.checkElements(elements);
  if (warning) throw new Error(`dwv refused the SR: ${warning}`);
  const list = factory.create(elements).getList();
  if (list.length !== entries.length) throw new Error('dwv built a different number of annotations');
  return entries.map(({ id, rep, trackingUid }, i) => {
    const a = list[i];
    // dwv 0.35.1 leaves the SR label position as the GraphicData strings
    // (the shape points are parsed to numbers). `labelPosition` is the public
    // field dwv itself assigns on a label drag: set it to numbers. String(x)
    // is the shortest round-trip form, so Number() gives the stored double.
    if (a.labelPosition) {
      a.labelPosition = new dwv.Point2D(Number(a.labelPosition.getX()), Number(a.labelPosition.getY()));
    }
    // Exactly what was stored, or nothing.
    const [[x0, y0], [x1, y1]] = rep.geometry.points;
    const b = a.mathShape?.getBegin?.();
    const e = a.mathShape?.getEnd?.();
    const lp = a.labelPosition;
    const same =
      a.trackingUid === trackingUid &&
      a.referencedSopInstanceUID === rep.image.sopInstanceUid &&
      a.referencedSopClassUID === rep.image.sopClassUid &&
      a.referencedFrameNumber === undefined && a.planePoints === undefined &&
      (a.textExpr ?? '') === rep.label.expression &&
      a.colour === rep.style.colour &&
      a.quantification === undefined &&
      b && e && Object.is(b.getX(), x0) && Object.is(b.getY(), y0) && Object.is(e.getX(), x1) && Object.is(e.getY(), y1) &&
      (rep.label.position === null ? lp === undefined
        : !!lp && Object.is(lp.getX(), rep.label.position[0]) && Object.is(lp.getY(), rep.label.position[1])) &&
      (rep.kind === 'rectangle' ? a.mathShape instanceof dwv.Rectangle : !(a.mathShape instanceof dwv.Rectangle));
    if (!same) throw new Error(`dwv's annotation differs from record ${id}`);
    return { id, annotation: a };
  });
}

/* ---------------- image identity -------------------------------------- */

/** Header attributes (the #80 policy snapshot) that define the image geometry. */
export const FINGERPRINT_TAGS = [
  'sopInstanceUid', 'sopClassUid', 'rows', 'columns', 'numberOfFrames',
  'pixelSpacing', 'imagerPixelSpacing', 'nominalScannedPixelSpacing', 'pixelAspectRatio',
  'calibrationType', 'calibrationDescription', 'imageOrientation', 'imagePosition',
];

/**
 * `v1:<sha256 hex>` of the instance's geometry-defining header values
 * (canonical JSON, absent attributes as null). Changes if the image the
 * annotation was drawn on is not the image loaded now.
 */
export async function imageFingerprint(header, subtle = globalThis.crypto.subtle) {
  const canonical = JSON.stringify(FINGERPRINT_TAGS.map((t) => [t, header[t] ? [...header[t]] : null]));
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return `v1:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
