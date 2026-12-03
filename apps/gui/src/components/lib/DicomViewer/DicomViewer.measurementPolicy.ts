/**
 * The one measurement safety policy of the DICOM viewer (Issue #80): what
 * the canvas labels, the Measurement dialog, Copy Measurement and the
 * toolbar may present as a length or area. Pure: no dwv import, no DOM.
 *
 * - The value is always dwv's own quantification of the drawing (dwv
 *   multiplies image-pixel geometry by the volume's in-plane spacing). This
 *   module never computes a length or area itself: it only decides whether
 *   dwv's value is verified, and how it must be qualified.
 * - Calibration is taken from each instance's own DICOM header, copied when
 *   dwv reported the item (`loaditem`), never from dwv's merged volume
 *   metadata: dwv loses the tags of slices with duplicate or missing
 *   Instance Numbers there (R4), and takes the volume spacing from whichever
 *   slice loaded first (R3).
 * - The whole volume is unavailable until every requested instance has been
 *   stored without errors, matched one to one with its header by SOP
 *   Instance UID, every header gives the same supported calibration, and
 *   dwv's spacing and unit are exactly that calibration. Anything missing,
 *   mixed, malformed, contradictory or of unknown provenance is unavailable
 *   for the whole volume, never "best effort".
 * - Calibration provenance follows DICOM PS3.3 §10.7 (Basic Pixel Spacing
 *   Calibration Macro). Modality alone never proves a calibration.
 */

/* ------------------------------------------------------------------ */
/* Per-instance header snapshot                                        */
/* ------------------------------------------------------------------ */

/** The header attributes the policy reads, as dwv keys them. */
export const POLICY_TAGS = {
  sopClassUid: '00080016',
  sopInstanceUid: '00080018',
  modality: '00080060',
  imageType: '00080008',
  conversionType: '00080064',
  numberOfFrames: '00280008',
  rows: '00280010',
  columns: '00280011',
  pixelSpacing: '00280030',
  imagerPixelSpacing: '00181164',
  nominalScannedPixelSpacing: '00182010',
  pixelAspectRatio: '00280034',
  calibrationType: '00280A02',
  calibrationDescription: '00280A04',
  imageOrientation: '00200037',
  imagePosition: '00200032',
  sharedFunctionalGroups: '52009229',
  perFrameFunctionalGroups: '52009230',
} as const;
export type PolicyTag = keyof typeof POLICY_TAGS;

/**
 * One instance's header, as the policy reads it: each attribute's values as
 * strings (undefined: absent). Copied, so later merges by dwv cannot change
 * it.
 */
export type InstanceHeader = Readonly<Partial<Record<PolicyTag, readonly string[]>>>;

/**
 * Copies the policy's attributes out of the DICOM elements dwv reports for
 * one loaded item (`loaditem` event `data`). Anything unreadable is left out
 * (absent), which the policy then treats as missing.
 */
export const snapshotInstanceHeader = (elements: unknown): InstanceHeader => {
  const header: Partial<Record<PolicyTag, readonly string[]>> = {};
  if (!elements || typeof elements !== 'object') return header;
  const source = elements as Record<string, unknown>;
  for (const name of Object.keys(POLICY_TAGS) as PolicyTag[]) {
    const element = source[POLICY_TAGS[name]];
    if (!element || typeof element !== 'object') continue;
    const value = (element as { value?: unknown }).value;
    if (!Array.isArray(value)) continue;
    // Sequences (functional groups) only matter by their presence.
    header[name] = value.map((item) =>
      item !== null && typeof item === 'object' ? '[item]' : String(item)
    );
  }
  return header;
};

/* ------------------------------------------------------------------ */
/* Strict value parsing                                                */
/* ------------------------------------------------------------------ */

/** DICOM Decimal String: a fixed or exponent number, at most 16 bytes. */
const DECIMAL_STRING = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** DICOM Integer String. */
const INTEGER_STRING = /^[+-]?\d+$/;

const decimal = (raw: string) => {
  const text = raw.trim();
  return text.length <= 16 && DECIMAL_STRING.test(text) ? Number(text) : NaN;
};
const integer = (raw: string) => {
  const text = raw.trim();
  return text.length <= 12 && INTEGER_STRING.test(text) ? Number(text) : NaN;
};

/** A value that is present but holds nothing (zero length): absent. */
const isEmpty = (values: readonly string[] | undefined) =>
  !values || values.every((value) => value.trim() === '');

type Pair = { row: number; column: number };
type PairState = { state: 'absent' } | { state: 'invalid' } | ({ state: 'valid' } & Pair);

/**
 * A pixel spacing attribute: exactly two Decimal Strings, finite and
 * positive (row spacing, column spacing in mm). PS3.3 §10.7.1.3 allows zero
 * only for a single row or column, which the viewer does not support.
 */
const spacingPair = (values: readonly string[] | undefined): PairState => {
  if (isEmpty(values)) return { state: 'absent' };
  if (values?.length !== 2) return { state: 'invalid' };
  const [row, column] = values.map(decimal);
  if (![row, column].every((value) => Number.isFinite(value) && value > 0)) {
    return { state: 'invalid' };
  }
  return { state: 'valid', row, column };
};

/** Pixel Aspect Ratio: two positive Integer Strings (vertical, horizontal). */
const aspectPair = (values: readonly string[] | undefined): PairState => {
  if (isEmpty(values)) return { state: 'absent' };
  if (values?.length !== 2) return { state: 'invalid' };
  const [row, column] = values.map(integer);
  if (![row, column].every((value) => Number.isFinite(value) && value > 0)) {
    return { state: 'invalid' };
  }
  return { state: 'valid', row, column };
};

/**
 * The same positive spacing (or ratio): equal within a purely relative
 * 1e-9, i.e. only binary rounding of the same decimal. There is no
 * absolute floor, so tiny values are compared as strictly as large ones
 * (1e-10 and 1e-9 differ); zero, negative and non-finite values never
 * match anything.
 */
export const sameSpacing = (a: number, b: number) =>
  Number.isFinite(a) &&
  Number.isFinite(b) &&
  a > 0 &&
  b > 0 &&
  Math.abs(a - b) <= 1e-9 * Math.max(a, b);
const same = sameSpacing;
const samePair = (a: Pair, b: Pair) => same(a.row, b.row) && same(a.column, b.column);

const single = (values: readonly string[] | undefined) =>
  isEmpty(values) ? undefined : values?.length === 1 ? values[0].trim() : null;

/* ------------------------------------------------------------------ */
/* Per-instance calibration                                            */
/* ------------------------------------------------------------------ */

/**
 * What a verified value is a size of:
 * - `patient`: Pixel Spacing of a cross-sectional image (Image Plane): a
 *   size in the patient's image plane;
 * - `detector`: Imager Pixel Spacing (or Pixel Spacing equal to it): at the
 *   detector plane, not corrected for geometric magnification;
 * - `geometry`, `fiducial`: projection Pixel Spacing corrected for
 *   magnification (GEOMETRY) or calibrated against a fiducial (FIDUCIAL),
 *   valid only near the central ray at the stated depth;
 * - `scannedFilm`, `scannedMedia`: Nominal Scanned Pixel Spacing: a size on
 *   the scanned medium ("film" only when the image says it is digitized
 *   film), never in the patient;
 * - `pixel`: no spacing at all: image pixels.
 */
export type CalibrationBasis =
  | 'patient'
  | 'detector'
  | 'geometry'
  | 'fiducial'
  | 'scannedFilm'
  | 'scannedMedia'
  | 'pixel';

/** The attribute dwv 0.35 takes its spacing from for a basis. */
export type SpacingSource = 'pixelSpacing' | 'imagerPixelSpacing' | 'nominalScannedPixelSpacing';

/**
 * Why measurements are unavailable (whole volume, or one drawing). Stable
 * codes; the texts are `UNAVAILABLE_REASON`.
 */
export type UnavailableCode =
  | 'pending'
  | 'noImages'
  | 'incompleteLoad'
  | 'loadErrors'
  | 'instanceMismatch'
  | 'mixedCalibration'
  | 'invalidSpacing'
  | 'aspectRatioOnly'
  | 'contradictoryCalibration'
  | 'unknownProvenance'
  | 'multiframe'
  | 'unsupportedGeometry'
  | 'unsupportedImageType'
  | 'localizer'
  | 'incompleteCalibration'
  | 'notVerified'
  | 'notLoaded'
  | 'unsupportedView'
  | 'notComputed'
  | 'unitMismatch'
  | 'notMeasurement';

export const UNAVAILABLE_REASON: Record<UnavailableCode, string> = {
  pending:
    'The calibration is verified once every requested image has loaded: no measurement is shown until then.',
  noImages: 'No images are loaded.',
  incompleteLoad:
    'Not every requested image could be loaded, so the calibration of this volume cannot be verified.',
  loadErrors:
    'The viewer reported errors while loading these images (for example duplicate or missing Instance Numbers), so their calibration cannot be verified.',
  instanceMismatch:
    'The loaded images could not be matched one to one with their DICOM headers (missing or duplicate SOP Instance UIDs).',
  mixedCalibration:
    'The calibration differs between the loaded images, or is present in only some of them: measurements are off for the whole volume.',
  invalidSpacing:
    'The pixel spacing in the DICOM header is malformed: it must be exactly two positive numbers.',
  aspectRatioOnly:
    'The images have only a Pixel Aspect Ratio: the proportions of a pixel, not a physical size.',
  contradictoryCalibration: 'The calibration attributes of these images contradict each other.',
  unknownProvenance:
    'The images do not state how their Pixel Spacing was obtained, so it cannot be presented as a physical size.',
  multiframe: 'Measurements on multi-frame images are not supported.',
  unsupportedGeometry: 'The image geometry of these images is not supported for measurements.',
  unsupportedImageType:
    'Measurements in the patient are supported only for single-frame CT, MR and PET cross-sectional images whose SOP Class, Modality and Image Type agree.',
  localizer:
    'These are localizer (scout) images: a projection, so their Pixel Spacing is not a size in the patient.',
  incompleteCalibration:
    'The Pixel Spacing calibration of these images is incomplete: a Pixel Spacing Calibration Type requires its Pixel Spacing Calibration Description, and a description requires its type (DICOM PS3.3 Table 10-10).',
  notVerified:
    'The spacing the viewer measured with is not the verified calibration of these images.',
  notLoaded: 'The annotated image is not part of the volume loaded in this viewer.',
  unsupportedView:
    'This drawing is not on an image in its acquisition plane, which is not supported for measurements.',
  notComputed: 'The viewer could not compute this measurement.',
  unitMismatch: 'The unit of this measurement could not be verified.',
  notMeasurement: 'This annotation has no length or area measurement.',
};

/** The verified calibration of one instance (or of the whole volume). */
export interface Calibration {
  basis: CalibrationBasis;
  /** Undefined for `pixel`. */
  source?: SpacingSource;
  /** mm per pixel; 1 (pixels) for `pixel`. */
  rowSpacing: number;
  columnSpacing: number;
  /** Pixel Spacing Calibration Description (GEOMETRY / FIDUCIAL). */
  description?: string;
}

export type InstanceCalibration =
  | { ok: true; calibration: Calibration }
  | { ok: false; code: UnavailableCode };

/**
 * The image types whose Pixel Spacing is, by definition, a size in the
 * patient (Image Plane Module, PS3.3 C.7.6.2: "Physical distance in the
 * patient between the center of each pixel"): the single-frame CT, MR and
 * PET Image Storage SOP Classes, each with the Modality of its IOD. A
 * positive list: any other or missing SOP Class (Secondary Capture,
 * projection radiography, unknown) never yields a size in the patient from
 * Image Orientation / Position alone.
 */
const CROSS_SECTIONAL: Readonly<Record<string, 'CT' | 'MR' | 'PT'>> = {
  '1.2.840.10008.5.1.4.1.1.2': 'CT',
  '1.2.840.10008.5.1.4.1.1.4': 'MR',
  '1.2.840.10008.5.1.4.1.1.128': 'PT',
};

/** Image Type (0008,0008) Values 1 and 2 (PS3.3 C.7.6.1.1.2). */
const IMAGE_TYPE_VALUE_1: ReadonlySet<string | undefined> = new Set(['ORIGINAL', 'DERIVED']);
const IMAGE_TYPE_VALUE_2: ReadonlySet<string | undefined> = new Set(['PRIMARY', 'SECONDARY']);

/**
 * Whether the image is a supported cross-sectional image, from its SOP
 * Class, Modality and Image Type (0008,0008), Type 1 in the CT, MR and PET
 * Image Modules (PS3.3 C.8.2.1.1.1, C.8.3.1.1.1, C.8.9.4.1.1):
 * - CT: Value 3 must be AXIAL ("a CT Cross-sectional Image", which covers
 *   transverse, coronal, sagittal and oblique); LOCALIZER is a projection
 *   (scout); any other Value 3 is not a defined term;
 * - MR: Value 3 PROJECTION IMAGE is a projection; its other defined terms
 *   (maps, MPR, …) and vendor terms keep the image plane;
 * - PET: no Value 3 terms are defined.
 */
const crossSectional = (header: InstanceHeader): UnavailableCode | undefined => {
  const sopClass = single(header.sopClassUid);
  const modality = single(header.modality)?.toUpperCase();
  if (!sopClass || !modality) return 'unknownProvenance';
  const kind = CROSS_SECTIONAL[sopClass];
  if (!kind) return 'unknownProvenance';
  if (modality !== kind) return 'unsupportedImageType';
  const imageType = (header.imageType ?? []).map((value) => value.trim().toUpperCase());
  // Type 1, PS3.3 C.7.6.1.1.2: Value 1 (Pixel Data Characteristics) is
  // ORIGINAL or DERIVED; Value 2 (Patient Examination Characteristics) is
  // PRIMARY or SECONDARY. Anything else is not a defined image.
  if (!IMAGE_TYPE_VALUE_1.has(imageType[0]) || !IMAGE_TYPE_VALUE_2.has(imageType[1])) {
    return 'unsupportedImageType';
  }
  const value3 = imageType[2];
  if (kind === 'CT') {
    if (value3 === 'LOCALIZER') return 'localizer';
    if (value3 !== 'AXIAL') return 'unsupportedImageType';
  }
  if (kind === 'MR' && value3 === 'PROJECTION IMAGE') return 'unsupportedImageType';
  return undefined;
};

/**
 * A cross-sectional image plane (Image Plane Module): Image Orientation
 * (Patient) of two orthonormal direction cosines and an Image Position
 * (Patient). Its Pixel Spacing is a size in the patient by definition.
 */
const hasImagePlane = (header: InstanceHeader) => {
  const orientation = header.imageOrientation?.map(decimal) ?? [];
  const position = header.imagePosition?.map(decimal) ?? [];
  if (orientation.length !== 6 || position.length !== 3) return false;
  if (![...orientation, ...position].every(Number.isFinite)) return false;
  const [a, b] = [orientation.slice(0, 3), orientation.slice(3)];
  const dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  return (
    Math.abs(dot(a, a) - 1) < 1e-3 && Math.abs(dot(b, b) - 1) < 1e-3 && Math.abs(dot(a, b)) < 1e-3
  );
};

const fail = (code: UnavailableCode): InstanceCalibration => ({ ok: false, code });
const ok = (calibration: Calibration): InstanceCalibration => ({ ok: true, calibration });

/**
 * The calibration of one instance, from its own header (PS3.3 §10.7.1):
 *
 * - Pixel Spacing equal to Imager (or Nominal Scanned) Pixel Spacing: not
 *   corrected, so at the detector (or on the scanned medium).
 * - Pixel Spacing different from them: corrected or calibrated, and only
 *   accepted with Pixel Spacing Calibration Type GEOMETRY or FIDUCIAL.
 * - Pixel Spacing alone: GEOMETRY / FIDUCIAL when stated; otherwise a size
 *   in the patient only for a cross-sectional image plane (never for
 *   projection radiography, where it "cannot be determined").
 * - An invalid higher-priority attribute never falls back to another one.
 */
export const classifyInstance = (header: InstanceHeader): InstanceCalibration => {
  if (!isEmpty(header.sharedFunctionalGroups) || !isEmpty(header.perFrameFunctionalGroups)) {
    // Enhanced (functional group) objects: dwv ignores their spacing.
    return fail('unsupportedGeometry');
  }
  if (!isEmpty(header.numberOfFrames)) {
    const frames = header.numberOfFrames?.length === 1 ? integer(header.numberOfFrames[0]) : NaN;
    if (!(frames >= 1)) return fail('unsupportedGeometry');
    if (frames > 1) return fail('multiframe');
  }
  const rows = header.rows?.length === 1 ? integer(header.rows[0]) : NaN;
  const columns = header.columns?.length === 1 ? integer(header.columns[0]) : NaN;
  // A single row or column has no in-plane spacing in that direction.
  if (!(rows > 1) || !(columns > 1)) return fail('unsupportedGeometry');

  const pixel = spacingPair(header.pixelSpacing);
  const imager = spacingPair(header.imagerPixelSpacing);
  const nominal = spacingPair(header.nominalScannedPixelSpacing);
  const aspect = aspectPair(header.pixelAspectRatio);
  if ([pixel, imager, nominal, aspect].some((pair) => pair.state === 'invalid')) {
    return fail('invalidSpacing');
  }
  const calibrationType = single(header.calibrationType);
  if (calibrationType === null) return fail('contradictoryCalibration');
  const correction =
    calibrationType === undefined
      ? undefined
      : calibrationType.toUpperCase() === 'GEOMETRY'
        ? ('geometry' as const)
        : calibrationType.toUpperCase() === 'FIDUCIAL'
          ? ('fiducial' as const)
          : null;
  // A calibration type the standard does not define: provenance unknown.
  if (correction === null) return fail('unknownProvenance');
  const description = isEmpty(header.calibrationDescription)
    ? undefined
    : header.calibrationDescription?.join('\\').replace(/\s+/g, ' ').trim();
  // PS3.3 Table 10-10: Pixel Spacing Calibration Description is Type 1C,
  // "Required if Pixel Spacing Calibration Type (0028,0A02) is present"
  // (and, without "May be present otherwise", absent otherwise).
  if ((correction === undefined) !== (description === undefined)) {
    return fail('incompleteCalibration');
  }
  // Imager and Nominal Scanned together: which medium is meant is unclear.
  if (imager.state === 'valid' && nominal.state === 'valid') return fail('contradictoryCalibration');
  const scanned: CalibrationBasis =
    single(header.conversionType)?.toUpperCase() === 'DF' ? 'scannedFilm' : 'scannedMedia';

  let calibration: Calibration;
  if (pixel.state === 'valid') {
    const reference = imager.state === 'valid' ? imager : nominal.state === 'valid' ? nominal : null;
    let basis: CalibrationBasis;
    if (reference) {
      if (samePair(pixel, reference)) {
        // Uncorrected: a calibration type would contradict it.
        if (correction) return fail('contradictoryCalibration');
        basis = imager.state === 'valid' ? 'detector' : scanned;
      } else if (correction) {
        basis = correction;
      } else {
        // Corrected by an unknown method (§10.7.1.1).
        return fail('unknownProvenance');
      }
    } else if (correction) {
      basis = correction;
    } else {
      // A size in the patient only for a positively supported
      // cross-sectional image with a valid image plane. Anything else
      // (projection, Secondary Capture, unknown) "cannot be determined"
      // (§10.7.1.1).
      const unsupported = crossSectional(header);
      if (unsupported) return fail(unsupported);
      if (!hasImagePlane(header)) return fail('unknownProvenance');
      basis = 'patient';
    }
    calibration = {
      basis,
      source: 'pixelSpacing',
      rowSpacing: pixel.row,
      columnSpacing: pixel.column,
      ...(basis === 'geometry' || basis === 'fiducial' ? { description } : {}),
    };
  } else {
    // A calibration type describes Pixel Spacing, which is absent.
    if (correction) return fail('contradictoryCalibration');
    if (imager.state === 'valid') {
      calibration = {
        basis: 'detector',
        source: 'imagerPixelSpacing',
        rowSpacing: imager.row,
        columnSpacing: imager.column,
      };
    } else if (nominal.state === 'valid') {
      calibration = {
        basis: scanned,
        source: 'nominalScannedPixelSpacing',
        rowSpacing: nominal.row,
        columnSpacing: nominal.column,
      };
    } else if (aspect.state === 'valid') {
      // dwv would measure with the ratio itself and call it mm.
      return fail('aspectRatioOnly');
    } else {
      calibration = { basis: 'pixel', rowSpacing: 1, columnSpacing: 1 };
    }
  }
  // Pixel Aspect Ratio must agree with the spacing it accompanies.
  if (
    aspect.state === 'valid' &&
    calibration.source &&
    !same(aspect.row / aspect.column, calibration.rowSpacing / calibration.columnSpacing)
  ) {
    return fail('contradictoryCalibration');
  }
  return ok(calibration);
};

const sameCalibration = (a: Calibration, b: Calibration) =>
  a.basis === b.basis &&
  a.source === b.source &&
  same(a.rowSpacing, b.rowSpacing) &&
  same(a.columnSpacing, b.columnSpacing) &&
  a.description === b.description;

/* ------------------------------------------------------------------ */
/* Whole-volume verification                                           */
/* ------------------------------------------------------------------ */

/** What the viewer's load accounting knows (`DicomViewer.loadAccount`). */
export interface LoadFacts {
  /** Inputs (files or URLs) requested in this load. */
  expected: number;
  /** Inputs dwv stored in the image. */
  stored: number;
  /** Inputs that failed, and all error / abort events of the load. */
  failed: number;
  errorEvents: number;
  storedWithErrors: number;
  unattributedErrors: number;
  gaveUp: boolean;
  /** dwv's overall `loadend` came, and every input is accounted for. */
  ended: boolean;
  settled: boolean;
}

/** The facts the volume is verified from, all read from dwv at one time. */
export interface VolumeFacts {
  load: LoadFacts | null;
  /** The header of each item dwv reported for this load, in order. */
  instances: readonly InstanceHeader[];
  /** SOP Instance UID of each slice of dwv's image, in slice order. */
  sliceUids: readonly (string | undefined)[];
  /** dwv's in-plane spacing (`ViewController#get2DSpacing`: x column, y row). */
  dwvSpacing: { x: number; y: number } | undefined;
  /** dwv's length unit (`ViewController#getLengthUnit`). */
  dwvLengthUnit: unknown;
}

export type VolumeCalibration =
  | {
      status: 'verified';
      calibration: Calibration;
      /** The verified slices (SOP Instance UIDs). */
      sliceUids: ReadonlySet<string>;
    }
  | { status: 'pending'; code: 'pending' }
  | { status: 'unavailable'; code: UnavailableCode };

const volumeUnavailable = (code: UnavailableCode): VolumeCalibration =>
  code === 'pending' ? { status: 'pending', code } : { status: 'unavailable', code };

/**
 * The calibration of the whole loaded volume, or why there is none.
 * Verified only when every requested input was stored without any error,
 * the instances and dwv's slices match one to one by SOP Instance UID,
 * every instance has the same supported calibration and dwv measures with
 * exactly that spacing and unit. A deliberately selected subset of a
 * Series (all of its requested inputs loaded) is a complete load; a load
 * still in progress is pending, one with failures is unavailable.
 */
export const verifyVolume = (facts: VolumeFacts): VolumeCalibration => {
  const { load } = facts;
  if (!load) return volumeUnavailable('noImages');
  // Any error is final: a load that had one is never verified later.
  if (load.gaveUp || load.failed > 0) return volumeUnavailable('incompleteLoad');
  if (load.errorEvents > 0 || load.storedWithErrors > 0 || load.unattributedErrors > 0) {
    return volumeUnavailable('loadErrors');
  }
  if (!load.ended || !load.settled || load.stored < load.expected) {
    return volumeUnavailable('pending');
  }
  if (load.expected === 0 || load.stored !== load.expected) return volumeUnavailable('incompleteLoad');

  // One header per requested input, one slice per header, same UIDs.
  if (facts.instances.length !== load.expected || facts.sliceUids.length !== load.expected) {
    return volumeUnavailable('instanceMismatch');
  }
  const headerUids = new Set<string>();
  for (const header of facts.instances) {
    const uid = single(header.sopInstanceUid);
    if (!uid || headerUids.has(uid)) return volumeUnavailable('instanceMismatch');
    headerUids.add(uid);
  }
  const sliceUids = new Set<string>();
  for (const uid of facts.sliceUids) {
    if (!uid || sliceUids.has(uid) || !headerUids.has(uid)) {
      return volumeUnavailable('instanceMismatch');
    }
    sliceUids.add(uid);
  }

  // Every instance, the same supported calibration (first failure wins).
  let calibration: Calibration | undefined;
  for (const header of facts.instances) {
    const result = classifyInstance(header);
    if (!result.ok) return volumeUnavailable(result.code);
    if (!calibration) calibration = result.calibration;
    else if (!sameCalibration(calibration, result.calibration)) {
      return volumeUnavailable('mixedCalibration');
    }
  }
  if (!calibration) return volumeUnavailable('noImages');

  // dwv measures with exactly this spacing (x: column, y: row) and unit.
  const spacing = facts.dwvSpacing;
  const unit = calibration.source ? 'unit.mm' : 'unit.pixel';
  if (
    !spacing ||
    facts.dwvLengthUnit !== unit ||
    !same(spacing.x, calibration.columnSpacing) ||
    !same(spacing.y, calibration.rowSpacing)
  ) {
    return volumeUnavailable('notVerified');
  }
  return { status: 'verified', calibration, sliceUids };
};

/* ------------------------------------------------------------------ */
/* One annotation                                                      */
/* ------------------------------------------------------------------ */

export type MeasurementKind = 'length' | 'area';

export const MEASUREMENT_KIND_LABEL: Record<MeasurementKind, string> = {
  length: 'Length',
  area: 'Area',
};

/** The parts of a dwv `Annotation` the policy reads (never writes). */
export interface PolicyAnnotation {
  mathShape?: unknown;
  quantification?: unknown;
  referencedSopInstanceUID?: unknown;
  referencedFrameNumber?: unknown;
  planePoints?: unknown;
  textExpr?: unknown;
}

/**
 * Ruler (dwv `Line`) or Rectangle, by the shape's own measuring method:
 * dwv's minified bundle does not export `Line` to test against.
 */
export const measurementKind = (mathShape: unknown): MeasurementKind | undefined => {
  if (!mathShape || typeof mathShape !== 'object') return undefined;
  const shape = mathShape as Record<string, unknown>;
  if (typeof shape.getWorldSurface === 'function') return 'area';
  if (typeof shape.getWorldLength === 'function') return 'length';
  return undefined;
};

/**
 * Four significant digits (dwv's label uses `toPrecision(4)`), without
 * trailing zeros, grouping or exponents.
 */
const valueFormat = new Intl.NumberFormat('en-US', {
  maximumSignificantDigits: 4,
  useGrouping: false,
});
export const formatMeasurementValue = (value: number) => valueFormat.format(value);

/** How a verified value is presented, by its basis. */
export interface CalibrationStatus {
  basis: CalibrationBasis;
  /** `patient` only for a size in the patient. */
  level: 'patient' | 'qualified' | 'uncalibrated';
  label: string;
  detail: string;
  /**
   * What the value is not, in one sentence: kept with every copy of the
   * value (Copy Measurement); empty for a size in the patient.
   */
  limitation: string;
}

/** Unit and qualifier shown after the value, by basis. */
const PRESENTATION: Record<
  CalibrationBasis,
  { units: Record<MeasurementKind, string>; qualifier: string }
> = {
  patient: { units: { length: 'mm', area: 'cm²' }, qualifier: '' },
  detector: { units: { length: 'mm', area: 'cm²' }, qualifier: ' (detector plane)' },
  geometry: { units: { length: 'mm', area: 'cm²' }, qualifier: ' (magnification-corrected)' },
  fiducial: { units: { length: 'mm', area: 'cm²' }, qualifier: ' (fiducial-calibrated)' },
  scannedFilm: { units: { length: 'mm', area: 'cm²' }, qualifier: ' (on scanned film)' },
  scannedMedia: { units: { length: 'mm', area: 'cm²' }, qualifier: ' (on scanned media)' },
  pixel: { units: { length: 'px', area: 'px²' }, qualifier: '' },
};

/** The calibration status of a verified basis (dialog, toolbar, Copy). */
export const calibrationStatus = (calibration: Calibration): CalibrationStatus => {
  const description = calibration.description
    ? ` Calibration description in the images: “${calibration.description}”.`
    : '';
  switch (calibration.basis) {
    case 'patient':
      return {
        basis: 'patient',
        level: 'patient',
        label: 'Calibrated (Pixel Spacing)',
        limitation: '',
        detail:
          'From the Pixel Spacing (0028,0030) of every loaded image, verified against the spacing the viewer measured with: a size in the patient’s image plane. Zoom, pan and screen resolution do not change it.',
      };
    case 'detector':
      return {
        basis: 'detector',
        level: 'qualified',
        label: 'At detector plane, not corrected for magnification',
        limitation:
          'At the detector plane: not corrected for geometric magnification, not a size in the patient.',
        detail:
          calibration.source === 'imagerPixelSpacing'
            ? 'From the Imager Pixel Spacing (0018,1164): a size at the detector plane, not corrected for geometric magnification. Not a size in the patient.'
            : 'The Pixel Spacing equals the Imager Pixel Spacing (0018,1164), so it was not corrected for geometric magnification: a size at the detector plane, not in the patient.',
      };
    case 'geometry':
      return {
        basis: 'geometry',
        level: 'qualified',
        label: 'Magnification-corrected (GEOMETRY)',
        limitation:
          `Valid only for objects close to the central ray at the assumed depth in the patient.${description}`,
        detail: `The Pixel Spacing was corrected for an assumed or known geometric magnification at an unspecified depth in the patient (Pixel Spacing Calibration Type GEOMETRY): valid only for objects close to the central ray and at that depth.${description}`,
      };
    case 'fiducial':
      return {
        basis: 'fiducial',
        level: 'qualified',
        label: 'Calibrated against a fiducial (FIDUCIAL)',
        limitation:
          `Valid only for objects close to the central ray at the depth of the fiducial.${description}`,
        detail: `The Pixel Spacing was calibrated against an object of known size in the image (Pixel Spacing Calibration Type FIDUCIAL): valid only for objects close to the central ray and at the depth of that object.${description}`,
      };
    case 'scannedFilm':
      return {
        basis: 'scannedFilm',
        level: 'qualified',
        label: 'On scanned film (Nominal Scanned Pixel Spacing)',
        limitation:
          'A size on the scanned film, not in the patient.',
        detail:
          'From the Nominal Scanned Pixel Spacing (0018,2010) of digitized film: a size on the film, not in the patient.',
      };
    case 'scannedMedia':
      return {
        basis: 'scannedMedia',
        level: 'qualified',
        label: 'On scanned media (Nominal Scanned Pixel Spacing)',
        limitation:
          'A size on the scanned medium (not stated to be film), not in the patient.',
        detail:
          'From the Nominal Scanned Pixel Spacing (0018,2010): a size on the scanned medium, not in the patient. The images do not state that the medium is film.',
      };
    default:
      return {
        basis: 'pixel',
        level: 'uncalibrated',
        label: 'Not calibrated (image pixels)',
        limitation:
          'Image pixels, not millimetres.',
        detail: 'The images have no pixel spacing: the value is in image pixels, not millimetres.',
      };
  }
};

export type MeasurementReadout =
  | {
      available: true;
      kind: MeasurementKind;
      /** dwv's value (mm, cm² or pixels). */
      value: number;
      /** The unit (mm, cm², px, px²). */
      unit: string;
      /** Value, unit and qualifier as shown everywhere, e.g. "12.11 mm (detector plane)". */
      text: string;
      calibration: CalibrationStatus;
    }
  | {
      available: false;
      /** Undefined: not a length or area annotation. */
      kind?: MeasurementKind;
      code: UnavailableCode;
      reason: string;
    };

const readoutUnavailable = (code: UnavailableCode, kind?: MeasurementKind): MeasurementReadout => ({
  available: false,
  kind,
  code,
  reason: UNAVAILABLE_REASON[code],
});

const readAnnotation = (
  annotation: PolicyAnnotation,
  volume: VolumeCalibration
): MeasurementReadout => {
  const kind = measurementKind(annotation.mathShape);
  if (!kind) return readoutUnavailable('notMeasurement');
  if (volume.status !== 'verified') return readoutUnavailable(volume.code, kind);
  const uid = annotation.referencedSopInstanceUID;
  if (typeof uid !== 'string' || !volume.sliceUids.has(uid)) return readoutUnavailable('notLoaded', kind);
  // Only single-frame images in their acquisition plane: dwv sets plane
  // points for any other view orientation, a frame number for frames.
  if (annotation.planePoints !== undefined || annotation.referencedFrameNumber !== undefined) {
    return readoutUnavailable('unsupportedView', kind);
  }
  const quantification = annotation.quantification as
    | Record<string, { value?: unknown; unit?: unknown } | undefined>
    | undefined;
  const entry = quantification?.[kind === 'length' ? 'length' : 'surface'];
  const value = entry?.value;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return readoutUnavailable('notComputed', kind);
  }
  // dwv's units: lengths in mm (calibrated) or pixels; areas in cm²
  // (dwv divides mm² by 100) or pixels.
  const { calibration } = volume;
  const calibrated = calibration.source !== undefined;
  const expectedUnit = calibrated ? (kind === 'length' ? 'unit.mm' : 'unit.cm2') : 'unit.pixel';
  if (entry?.unit !== expectedUnit) return readoutUnavailable('unitMismatch', kind);
  const presentation = PRESENTATION[calibration.basis];
  const unit = presentation.units[kind];
  return {
    available: true,
    kind,
    value,
    unit,
    text: `${formatMeasurementValue(value)} ${unit}${presentation.qualifier}`,
    calibration: calibrationStatus(calibration),
  };
};

/**
 * The measurement of `annotation` in `volume`, from dwv's quantification.
 * Fails closed: anything unexpected (e.g. a throwing getter) is unavailable.
 */
export const readMeasurement = (
  annotation: PolicyAnnotation,
  volume: VolumeCalibration
): MeasurementReadout => {
  try {
    return readAnnotation(annotation, volume);
  } catch {
    let kind: MeasurementKind | undefined;
    try {
      kind = measurementKind(annotation.mathShape);
    } catch {
      kind = undefined;
    }
    return readoutUnavailable('notVerified', kind);
  }
};

/* ------------------------------------------------------------------ */
/* Labels: dynamic tokens and user notes                               */
/* ------------------------------------------------------------------ */

/** The token that shows a kind's measurement in a label expression. */
export const MEASUREMENT_TOKEN: Record<MeasurementKind, string> = {
  length: '{length}',
  area: '{surface}',
};

/** dwv's flag syntax (`utils/string.js` getFlags). */
const FLAG = /\{(\w+)\}/g;

export interface LabelExpression {
  /** The expression contains the kind's measurement token. */
  showsMeasurement: boolean;
  /**
   * The user's own text without the measurement token, one entry per line
   * (empty lines dropped). Other `{…}` tokens are kept as typed: they are
   * never resolved, so dwv's unverified values (width, height, pixel
   * statistics) can never appear.
   */
  noteLines: string[];
}

export const parseLabelExpression = (
  expression: unknown,
  kind: MeasurementKind | undefined
): LabelExpression => {
  const text = typeof expression === 'string' ? expression : '';
  const token = kind ? MEASUREMENT_TOKEN[kind] : undefined;
  const showsMeasurement = !!token && text.includes(token);
  const note = token ? text.split(token).join(' ') : text;
  const noteLines = note
    .split(/\r\n|\r|\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0);
  return { showsMeasurement, noteLines };
};

/** Other tokens in an expression (shown as typed, never resolved). */
export const unsupportedTokens = (expression: string, kind: MeasurementKind | undefined) => {
  const supported = kind ? MEASUREMENT_TOKEN[kind] : undefined;
  return [...expression.matchAll(FLAG)].map((match) => match[0]).filter((flag) => flag !== supported);
};

export const UNAVAILABLE_TEXT = 'Measurement unavailable';
/** A drawing still being drawn (no annotation yet). */
export const PREVIEW_TEXT = '…';
export const NOTE_PREFIX = 'Note: ';

/**
 * The label on the image: the verified measurement (or "Measurement
 * unavailable") when the expression asks for it, then every line of the
 * user's text, each marked as a note. The dialog shows exactly this.
 */
export const canvasLabelText = (readout: MeasurementReadout, label: LabelExpression) => {
  const lines: string[] = [];
  if (label.showsMeasurement) lines.push(readout.available ? readout.text : UNAVAILABLE_TEXT);
  for (const line of label.noteLines) lines.push(`${NOTE_PREFIX}${line}`);
  return lines.join('\n');
};

/**
 * What Copy puts on the clipboard: value, unit, calibration and its
 * limitation (GEOMETRY / FIDUCIAL with the images' calibration
 * description), so a copied value keeps its qualification; never a note.
 */
export const measurementClipboardText = (
  readout: Extract<MeasurementReadout, { available: true }>
) => {
  const { label, limitation } = readout.calibration;
  const text = `${MEASUREMENT_KIND_LABEL[readout.kind]}: ${readout.text} — ${label}`;
  return limitation ? `${text}. ${limitation}` : text;
};

/* ------------------------------------------------------------------ */
/* Toolbar                                                             */
/* ------------------------------------------------------------------ */

export interface VolumeDescription {
  label: string;
  detail: string;
  /** `ok`: a size in the patient; `warning`: qualified or unavailable; `info`: pending. */
  tone: 'ok' | 'warning' | 'info';
}

const mmPerPixel = (value: number) => formatMeasurementValue(value);

/** The toolbar's indication: the same policy as every value shown. */
export const describeVolume = (volume: VolumeCalibration): VolumeDescription => {
  if (volume.status === 'pending') {
    return { label: 'Verifying calibration…', detail: UNAVAILABLE_REASON.pending, tone: 'info' };
  }
  if (volume.status === 'unavailable') {
    return {
      label: 'Measurement unavailable',
      detail: UNAVAILABLE_REASON[volume.code],
      tone: 'warning',
    };
  }
  const { calibration } = volume;
  const status = calibrationStatus(calibration);
  const spacing = `${mmPerPixel(calibration.rowSpacing)} × ${mmPerPixel(calibration.columnSpacing)} mm/px`;
  switch (calibration.basis) {
    case 'patient':
      return { label: `mm · ${spacing}`, detail: status.detail, tone: 'ok' };
    case 'detector':
      return { label: 'mm at detector plane', detail: status.detail, tone: 'warning' };
    case 'geometry':
      return { label: 'mm · magnification-corrected', detail: status.detail, tone: 'warning' };
    case 'fiducial':
      return { label: 'mm · fiducial-calibrated', detail: status.detail, tone: 'warning' };
    case 'scannedFilm':
      return { label: 'mm on scanned film', detail: status.detail, tone: 'warning' };
    case 'scannedMedia':
      return { label: 'mm on scanned media', detail: status.detail, tone: 'warning' };
    default:
      return { label: 'Not calibrated (pixels)', detail: status.detail, tone: 'warning' };
  }
};
