/**
 * Physical calibration of in-plane lengths (ruler / area), from the DICOM
 * header of the displayed image (pure).
 *
 * dwv measures in image-pixel space and multiplies by the first spacing it
 * finds among PixelSpacing, ImagerPixelSpacing, NominalScannedPixelSpacing
 * and PixelAspectRatio, labelling the result "mm" for any of them. Only
 * PixelSpacing (0028,0030) is a physical spacing in the patient; Imager
 * Pixel Spacing is at the detector (not corrected for magnification);
 * the others are not a calibration of the patient. The viewer therefore
 * labels anything but PixelSpacing explicitly and never derives a length
 * from browser pixels (dwv's measurement does not depend on zoom, pan or
 * the display's pixel ratio).
 */

export type LengthCalibration =
  | { kind: 'pixelSpacing'; rowSpacingMm: number; columnSpacingMm: number }
  | { kind: 'imagerPixelSpacing'; rowSpacingMm: number; columnSpacingMm: number }
  | { kind: 'uncalibrated'; reason: 'none' | 'nominalScanned' | 'aspectRatioOnly' };

/** The tags as dwv's metadata keys them (group + element, upper case). */
const TAGS = {
  pixelSpacing: '00280030',
  imagerPixelSpacing: '00181164',
  nominalScannedPixelSpacing: '00182010',
  pixelAspectRatio: '00280034',
} as const;

type MetaData = Record<string, unknown>;

const SOP_INSTANCE_UID = '00080018';

/** A value dwv merged per slice: keyed by slice (Instance Number). */
const isPerSlice = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * dwv keys values that differ between slices by Instance Number ("1", ...):
 * the value of the slice `sliceKey` (none: the first slice's). A value the
 * same for every slice is kept as is.
 */
const sliceValue = (value: unknown, sliceKey?: string): unknown =>
  isPerSlice(value)
    ? sliceKey === undefined
      ? Object.values(value)[0]
      : value[sliceKey]
    : value;

/** A tag's raw value (dwv data element or plain array) for a slice. */
const rawValues = (meta: MetaData, tag: string, sliceKey?: string): unknown[] | null => {
  const element = meta[tag] as { value?: unknown } | unknown[] | undefined;
  const raw = Array.isArray(element)
    ? element
    : element && typeof element === 'object' && 'value' in element
      ? sliceValue(element.value, sliceKey)
      : undefined;
  return Array.isArray(raw) ? raw : null;
};

/** The numeric values of a tag (dwv data element or plain array), or null. */
const numbers = (meta: MetaData, tag: string, sliceKey?: string): number[] | null => {
  const raw = rawValues(meta, tag, sliceKey);
  if (!raw) return null;
  const values = raw.flatMap((value) => String(value).split('\\')).map(Number);
  return values.length ? values : null;
};

/**
 * Where dwv's merged metadata keeps the values of the image `imageUid`:
 * its slice key (Instance Number) when values are merged per slice, null
 * when they are not (one image, or the image's values are the only ones).
 * Undefined when the image cannot be found: its calibration is unknown.
 */
export const imageSliceKey = (meta: MetaData, imageUid: string): string | null | undefined => {
  const element = meta[SOP_INSTANCE_UID] as { value?: unknown } | undefined;
  const value = element && typeof element === 'object' ? element.value : undefined;
  if (Array.isArray(value)) return value.length === 1 && value[0] === imageUid ? null : undefined;
  if (!isPerSlice(value)) return undefined;
  const keys = Object.keys(value).filter((key) => {
    const uids = value[key];
    return Array.isArray(uids) && uids.length === 1 && uids[0] === imageUid;
  });
  return keys.length === 1 ? keys[0] : undefined;
};

/** A valid in-plane spacing: two finite, positive values (row, column). */
const spacing = (values: number[] | null) =>
  values &&
  values.length === 2 &&
  values.every((value) => Number.isFinite(value) && value > 0)
    ? { rowSpacingMm: values[0], columnSpacingMm: values[1] }
    : null;

/**
 * The calibration of the first slice (the toolbar), or of the slice
 * `sliceKey` (`imageSliceKey`: e.g. the image an annotation is on).
 */
export const getLengthCalibration = (meta: MetaData, sliceKey?: string): LengthCalibration => {
  const pixel = spacing(numbers(meta, TAGS.pixelSpacing, sliceKey));
  if (pixel) return { kind: 'pixelSpacing', ...pixel };
  const imager = spacing(numbers(meta, TAGS.imagerPixelSpacing, sliceKey));
  if (imager) return { kind: 'imagerPixelSpacing', ...imager };
  if (spacing(numbers(meta, TAGS.nominalScannedPixelSpacing, sliceKey))) {
    return { kind: 'uncalibrated', reason: 'nominalScanned' };
  }
  if (numbers(meta, TAGS.pixelAspectRatio, sliceKey)) {
    return { kind: 'uncalibrated', reason: 'aspectRatioOnly' };
  }
  return { kind: 'uncalibrated', reason: 'none' };
};

export type SpacingTag = keyof typeof TAGS;

/**
 * The tag dwv 0.35 takes its in-plane spacing from (`getPixelSpacing`): the
 * first of these with exactly two values, whatever they are (unlike
 * `getLengthCalibration`, it does not check them), and that spacing as dwv
 * holds it (x: column spacing, y: row spacing). Undefined: none, so dwv
 * measures in pixels.
 */
export const dwvSpacingSource = (
  meta: MetaData,
  sliceKey?: string
): { tag: SpacingTag; x: number; y: number } | undefined => {
  for (const tag of Object.keys(TAGS) as SpacingTag[]) {
    const raw = rawValues(meta, TAGS[tag], sliceKey);
    if (raw && raw.length === 2) {
      return { tag, x: parseFloat(String(raw[1])), y: parseFloat(String(raw[0])) };
    }
  }
  return undefined;
};

/**
 * dwv shape label templates (`custom.labelTexts`) for a calibration: plain
 * for PixelSpacing, explicitly qualified otherwise (dwv would print "mm").
 */
export const measurementLabelTexts = (
  calibration: LengthCalibration
): Record<'ruler' | 'rectangle', Record<string, string>> => {
  const suffix =
    calibration.kind === 'pixelSpacing'
      ? ''
      : calibration.kind === 'imagerPixelSpacing'
        ? ' (at detector)'
        : calibration.reason === 'none'
          ? ''
          : ' (NOT calibrated)';
  return {
    ruler: { '*': `{length}${suffix}` },
    rectangle: { '*': `{surface}${suffix}` },
  };
};

/** A short human description of the calibration (toolbar). */
export const describeCalibration = (calibration: LengthCalibration) => {
  const mm = (value: number) => Number(value.toPrecision(4));
  switch (calibration.kind) {
    case 'pixelSpacing':
      return {
        label: `mm · ${mm(calibration.rowSpacingMm)} × ${mm(calibration.columnSpacingMm)} mm/px`,
        detail:
          'Lengths and areas use the DICOM Pixel Spacing (0028,0030): physical size in the patient. Zoom and pan do not change them.',
        calibrated: true,
      };
    case 'imagerPixelSpacing':
      return {
        label: 'mm at detector',
        detail:
          'Only Imager Pixel Spacing (0018,1164) is present: lengths are at the detector plane and are not corrected for geometric magnification.',
        calibrated: false,
      };
    default:
      return {
        label: 'Not calibrated',
        detail:
          calibration.reason === 'none'
            ? 'The image has no pixel spacing: lengths are in image pixels, not millimetres.'
            : 'The image has no Pixel Spacing; the values the viewer shows are not physical millimetres.',
        calibrated: false,
      };
  }
};
