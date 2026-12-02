/**
 * What the measurement dialog shows for a dwv annotation (pure): its
 * computed length or area, in dwv's own unit, and how far that value is a
 * physical size in the patient.
 *
 * The value is dwv's quantification of the shape (`annotation.quantification`,
 * computed in image-pixel space times the image's spacing), never the label:
 * the label is a user-editable expression (`{length}`, `{surface}`, or any
 * text) and may omit or misstate the measurement. Nothing is computed from
 * browser pixels, and dwv's mathematics is not repeated or corrected here:
 * a value is only shown when the calibration of the annotated image (its own
 * DICOM header) is the one dwv measured with; otherwise the measurement is
 * unavailable.
 */
import {
  dwvSpacingSource,
  getLengthCalibration,
  imageSliceKey,
  type LengthCalibration,
  type SpacingTag,
} from './DicomViewer.calibration';

export type MeasurementKind = 'length' | 'area';

/** The parts of a dwv `Annotation` the dialog reads (never writes). */
export interface MeasuredAnnotation {
  mathShape?: unknown;
  quantification?: unknown;
}

/** The label of a dwv annotation, as dwv resolves it (`Annotation#getText`). */
export interface LabelledAnnotation {
  getText?: () => unknown;
}

/** The annotated image as the viewer holds it. */
export interface AnnotatedImage {
  /** dwv's merged metadata of the loaded volume (`App#getMetaData`). */
  meta: Record<string, unknown>;
  /** SOP Instance UID of the annotated image. */
  imageUid: string;
  /** The in-plane spacing dwv measures with (`ViewController#get2DSpacing`). */
  spacing2D: { x: number; y: number } | undefined;
  /** dwv's length unit of the image (`ViewController#getLengthUnit`). */
  lengthUnit: unknown;
}

export interface CalibrationStatus {
  /** Physical size in the patient, at the detector, or not a physical size. */
  level: 'patient' | 'detector' | 'uncalibrated';
  label: string;
  detail: string;
}

export type MeasurementReadout =
  | {
      available: true;
      kind: MeasurementKind;
      /** dwv's value, in `unit`. */
      value: number;
      /** The unit as shown (qualified when not a size in the patient). */
      unit: string;
      /** Value and unit as shown, e.g. "23.45 mm". */
      text: string;
      calibration: CalibrationStatus;
    }
  | {
      available: false;
      /** Undefined: not a length or area annotation. */
      kind?: MeasurementKind;
      reason: string;
      calibration?: CalibrationStatus;
    };

export const MEASUREMENT_KIND_LABEL: Record<MeasurementKind, string> = {
  length: 'Length',
  area: 'Area',
};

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
 * Four significant digits: what dwv's own label shows (`toPrecision(4)`),
 * so the dialog and the label on the image agree; without exponents.
 */
const valueFormat = new Intl.NumberFormat('en-US', {
  maximumSignificantDigits: 4,
  useGrouping: false,
});
export const formatMeasurementValue = (value: number) => valueFormat.format(value);

/** By calibration kind, or by reason when uncalibrated. */
const STATUS: Record<string, CalibrationStatus> = {
  pixelSpacing: {
    level: 'patient',
    label: 'Calibrated (Pixel Spacing)',
    detail:
      'From the Pixel Spacing (0028,0030) of the annotated image: a size in the patient. Zoom, pan and screen resolution do not change it.',
  },
  imagerPixelSpacing: {
    level: 'detector',
    label: 'At detector plane (Imager Pixel Spacing)',
    detail:
      'Only Imager Pixel Spacing (0018,1164) is present: the size at the detector, not corrected for geometric magnification. Not a size in the patient.',
  },
  nominalScanned: {
    level: 'uncalibrated',
    label: 'Not calibrated (Nominal Scanned Pixel Spacing)',
    detail:
      'Only Nominal Scanned Pixel Spacing (0018,2010) is present: the size on the scanned film, not in the patient.',
  },
  aspectRatioOnly: {
    level: 'uncalibrated',
    label: 'Not calibrated (Pixel Aspect Ratio only)',
    detail:
      'Only Pixel Aspect Ratio (0028,0034) is present: it gives the proportions of a pixel, no physical size.',
  },
  none: {
    level: 'uncalibrated',
    label: 'Not calibrated (image pixels)',
    detail: 'The image has no pixel spacing: the value is in image pixels, not millimetres.',
  },
};

const statusOf = (calibration: LengthCalibration) =>
  STATUS[calibration.kind === 'uncalibrated' ? calibration.reason : calibration.kind];

/** The tag dwv must have measured with for this calibration (none: pixels). */
const expectedTag = (calibration: LengthCalibration): SpacingTag | undefined => {
  if (calibration.kind !== 'uncalibrated') return calibration.kind;
  switch (calibration.reason) {
    case 'nominalScanned':
      return 'nominalScannedPixelSpacing';
    case 'aspectRatioOnly':
      return 'pixelAspectRatio';
    default:
      return undefined;
  }
};

/** Units as shown, per calibration (dwv's units: mm, cm², pixel). */
const UNITS: Record<string, Record<MeasurementKind, string>> = {
  pixelSpacing: { length: 'mm', area: 'cm²' },
  imagerPixelSpacing: { length: 'mm at detector', area: 'cm² at detector' },
  nominalScanned: { length: 'mm on scanned film', area: 'cm² on scanned film' },
  none: { length: 'px', area: 'px²' },
};

/** Same value, allowing for float parsing (a relative 1e-9). */
const same = (a: number, b: number) =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a));

// Never with a calibration status: the header's calibration was not
// verified to be the one dwv measured with, so it is not shown as one.
const unavailable = (reason: string, kind?: MeasurementKind): MeasurementReadout => ({
  available: false,
  kind,
  reason,
});

const NOT_VERIFIED =
  'The calibration of the annotated image could not be verified against the one the viewer measured with.';

const checkMeasurement = (
  annotation: MeasuredAnnotation,
  image: AnnotatedImage | null
): MeasurementReadout => {
  const kind = measurementKind(annotation.mathShape);
  if (!kind) return unavailable('This annotation has no length or area measurement.');
  if (!image) return unavailable('The annotated image is no longer loaded in this viewer.', kind);

  // The annotated image's own calibration (its slice of the merged header).
  const sliceKey = imageSliceKey(image.meta, image.imageUid);
  if (sliceKey === undefined) return unavailable(NOT_VERIFIED, kind);
  const calibration = getLengthCalibration(image.meta, sliceKey ?? undefined);

  // dwv measured with the spacing of its first slice, picked by its own
  // rules: it must be this image's calibration, as dwv holds it.
  const source = dwvSpacingSource(image.meta, sliceKey ?? undefined);
  const tag = expectedTag(calibration);
  const spacing = image.spacing2D;
  if (source?.tag !== tag || !spacing) return unavailable(NOT_VERIFIED, kind);
  if (source) {
    if (image.lengthUnit !== 'unit.mm' || !same(spacing.x, source.x) || !same(spacing.y, source.y)) {
      return unavailable(NOT_VERIFIED, kind);
    }
  } else if (image.lengthUnit !== 'unit.pixel' || spacing.x !== 1 || spacing.y !== 1) {
    return unavailable(NOT_VERIFIED, kind);
  }
  if (calibration.kind === 'uncalibrated' && calibration.reason === 'aspectRatioOnly') {
    return unavailable(
      'The image has no physical calibration: the viewer would show pixel proportions as millimetres.',
      kind
    );
  }

  // dwv's value in dwv's unit: lengths in the image's length unit; areas
  // in cm² when calibrated (dwv divides mm² by 100), otherwise in pixels
  // (dwv labels square pixels with its length unit).
  const quantification = annotation.quantification as
    | Record<string, { value?: unknown; unit?: unknown } | undefined>
    | undefined;
  const entry = quantification?.[kind === 'length' ? 'length' : 'surface'];
  const value = entry?.value;
  const expectedUnit =
    kind === 'length' ? image.lengthUnit : source ? 'unit.cm2' : 'unit.pixel';
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return unavailable('The viewer could not compute this measurement.', kind);
  }
  if (entry?.unit !== expectedUnit) {
    return unavailable('The unit of this measurement could not be verified.', kind);
  }
  const unit = UNITS[calibration.kind === 'uncalibrated' ? calibration.reason : calibration.kind][kind];
  return {
    available: true,
    kind,
    value,
    unit,
    text: `${formatMeasurementValue(value)} ${unit}`,
    calibration: statusOf(calibration),
  };
};

const measurementKindSafely = (annotation: MeasuredAnnotation) => {
  try {
    return measurementKind(annotation.mathShape);
  } catch {
    return undefined;
  }
};

/**
 * The measurement of `annotation`, from dwv's quantification, checked
 * against the annotated image (`image`; null: it is not loaded here).
 * Fails closed: anything unexpected (e.g. a throwing getter) is unavailable.
 */
export const readMeasurement = (
  annotation: MeasuredAnnotation,
  image: AnnotatedImage | null
): MeasurementReadout => {
  try {
    return checkMeasurement(annotation, image);
  } catch {
    return unavailable(NOT_VERIFIED, measurementKindSafely(annotation));
  }
};

/**
 * The label on the image as the dialog may show it. dwv resolves the
 * expression with the measured value (`{length}` -> "23.45 mm", by
 * `toPrecision`), so it is shown only beside a verified measurement:
 * otherwise it may show an unverified or wrong value as a size. dwv throws
 * for a non-numeric value: unreadable.
 */
export type MeasurementLabel =
  | { state: 'shown'; text: string }
  | { state: 'unverified' }
  | { state: 'unreadable' };

export const measurementLabel = (
  annotation: LabelledAnnotation,
  readout: MeasurementReadout
): MeasurementLabel => {
  if (!readout.available) return { state: 'unverified' };
  try {
    const text = annotation.getText?.();
    return typeof text === 'string' ? { state: 'shown', text } : { state: 'unreadable' };
  } catch {
    return { state: 'unreadable' };
  }
};

/** What Copy puts on the clipboard: the value, its unit and calibration. */
export const measurementClipboardText = (
  readout: Extract<MeasurementReadout, { available: true }>
) => `${MEASUREMENT_KIND_LABEL[readout.kind]}: ${readout.text} — ${readout.calibration.label}`;
