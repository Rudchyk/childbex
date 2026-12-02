/**
 * The measurement dialog's value: dwv's quantification of the drawing,
 * shown only when the annotated image's own calibration is the one dwv
 * measured with, in dwv's unit, and never taken from the label.
 * Synthetic metadata only.
 */
import {
  formatMeasurementValue,
  measurementClipboardText,
  measurementKind,
  measurementLabel,
  readMeasurement,
  type AnnotatedImage,
  type MeasuredAnnotation,
} from './DicomViewer.measurement';

/** dwv metadata as `App#getMetaData` returns it (tag -> data element). */
const meta = (elements: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(elements).map(([tag, value]) => [tag, { value }]));

/** dwv 0.35.1 shapes (only what tells them apart). */
const LINE = { getWorldLength: () => null };
const RECTANGLE = { getWorldSurface: () => null };

type Spacing = { x: number; y: number };
/**
 * dwv 0.35.1's own quantification: `Line#quantify` (length in the image's
 * length unit) and `Rectangle#quantify` (mm² / 100 as cm² when calibrated,
 * square pixels labelled with the length unit otherwise).
 */
const ruler = (dx: number, dy: number, spacing: Spacing, lengthUnit: string, textExpr = '{length}') => ({
  mathShape: LINE,
  textExpr,
  quantification: {
    length: { value: Math.hypot(dx * spacing.x, dy * spacing.y), unit: lengthUnit },
  },
});
const rectangle = (w: number, h: number, spacing: Spacing, lengthUnit: string) => {
  const surface = w * h * spacing.x * spacing.y;
  return {
    mathShape: RECTANGLE,
    textExpr: '{surface}',
    quantification: {
      width: { value: w * spacing.x, unit: lengthUnit },
      height: { value: h * spacing.y, unit: lengthUnit },
      surface:
        lengthUnit === 'unit.mm'
          ? { value: surface / 100, unit: 'unit.cm2' }
          : { value: surface, unit: lengthUnit },
    },
  };
};

const SINGLE = { '00080018': ['uid-1'] };
/** The annotated image `uid-1`, as dwv holds it. */
const image = (
  elements: Record<string, unknown>,
  spacing2D: Spacing | undefined,
  lengthUnit: string
): AnnotatedImage => ({ meta: meta({ ...SINGLE, ...elements }), imageUid: 'uid-1', spacing2D, lengthUnit });

const PIXEL_SPACING = { '00280030': ['0.5', '0.5'] };
const calibrated = image(PIXEL_SPACING, { x: 0.5, y: 0.5 }, 'unit.mm');

describe('readMeasurement: calibrated (Pixel Spacing)', () => {
  it('shows a Ruler length in mm, as a size in the patient', () => {
    const readout = readMeasurement(ruler(30, 40, { x: 0.5, y: 0.5 }, 'unit.mm'), calibrated);
    expect(readout).toMatchObject({
      available: true,
      kind: 'length',
      value: 25,
      unit: 'mm',
      text: '25 mm',
      calibration: { level: 'patient', label: 'Calibrated (Pixel Spacing)' },
    });
  });

  it('shows a Rectangle area in cm² (dwv divides mm² by 100), never mm²', () => {
    // 40 × 20 px at 0.5 mm: 20 mm × 10 mm = 200 mm² = 2 cm².
    const readout = readMeasurement(rectangle(40, 20, { x: 0.5, y: 0.5 }, 'unit.mm'), calibrated);
    expect(readout).toMatchObject({ available: true, kind: 'area', value: 2, unit: 'cm²', text: '2 cm²' });
  });

  it('uses dwv anisotropic spacing as given (x: column, y: row)', () => {
    // Pixel Spacing is row\column: rows 0.8 mm apart, columns 0.4 mm.
    const anisotropic = image({ '00280030': ['0.8', '0.4'] }, { x: 0.4, y: 0.8 }, 'unit.mm');
    const horizontal = readMeasurement(ruler(100, 0, { x: 0.4, y: 0.8 }, 'unit.mm'), anisotropic);
    const vertical = readMeasurement(ruler(0, 100, { x: 0.4, y: 0.8 }, 'unit.mm'), anisotropic);
    expect(horizontal).toMatchObject({ available: true, text: '40 mm' });
    expect(vertical).toMatchObject({ available: true, text: '80 mm' });
    expect(
      readMeasurement(rectangle(10, 10, { x: 0.4, y: 0.8 }, 'unit.mm'), anisotropic)
    ).toMatchObject({ available: true, text: '0.32 cm²' });
  });

  it('refuses spacing dwv holds transposed or different from the image', () => {
    const transposed = image({ '00280030': ['0.8', '0.4'] }, { x: 0.8, y: 0.4 }, 'unit.mm');
    expect(readMeasurement(ruler(1, 0, { x: 0.8, y: 0.4 }, 'unit.mm'), transposed)).toMatchObject({
      available: false,
      reason: expect.stringContaining('could not be verified'),
    });
  });

  it('shows a changed measurement once dwv re-quantified the moved anchors', () => {
    const annotation = ruler(30, 40, { x: 0.5, y: 0.5 }, 'unit.mm');
    expect(readMeasurement(annotation, calibrated)).toMatchObject({ text: '25 mm' });
    annotation.quantification = ruler(60, 80, { x: 0.5, y: 0.5 }, 'unit.mm').quantification;
    expect(readMeasurement(annotation, calibrated)).toMatchObject({ text: '50 mm' });
  });

  it('keeps four significant digits, as dwv’s label does, without exponents', () => {
    expect(formatMeasurementValue(23.456789)).toBe('23.46');
    expect(formatMeasurementValue(0.0123456)).toBe('0.01235');
    expect(formatMeasurementValue(12345.6)).toBe('12350');
    expect(formatMeasurementValue(0)).toBe('0');
  });
});

describe('readMeasurement: the label is never the measurement', () => {
  it.each(['{length}', 'Lesion A', '', '{surface}', '99 mm'])(
    'label expression %j does not change the value',
    (textExpr) => {
      const readout = readMeasurement(
        ruler(30, 40, { x: 0.5, y: 0.5 }, 'unit.mm', textExpr),
        calibrated
      );
      expect(readout).toMatchObject({ available: true, text: '25 mm' });
    }
  );
});

describe('readMeasurement: not a size in the patient', () => {
  it('qualifies Imager Pixel Spacing as at the detector plane', () => {
    const detector = image({ '00181164': ['0.2', '0.2'] }, { x: 0.2, y: 0.2 }, 'unit.mm');
    expect(readMeasurement(ruler(50, 0, { x: 0.2, y: 0.2 }, 'unit.mm'), detector)).toMatchObject({
      available: true,
      text: '10 mm at detector',
      calibration: { level: 'detector' },
    });
    expect(
      readMeasurement(rectangle(50, 50, { x: 0.2, y: 0.2 }, 'unit.mm'), detector)
    ).toMatchObject({ available: true, text: '1 cm² at detector' });
  });

  it('shows image pixels without any spacing (dwv labels square pixels "pixel")', () => {
    const pixels = image({}, { x: 1, y: 1 }, 'unit.pixel');
    expect(readMeasurement(ruler(3, 4, { x: 1, y: 1 }, 'unit.pixel'), pixels)).toMatchObject({
      available: true,
      text: '5 px',
      calibration: { level: 'uncalibrated', label: 'Not calibrated (image pixels)' },
    });
    expect(readMeasurement(rectangle(10, 20, { x: 1, y: 1 }, 'unit.pixel'), pixels)).toMatchObject({
      available: true,
      text: '200 px²',
    });
  });

  it('qualifies Nominal Scanned Pixel Spacing as on the scanned film', () => {
    const film = image({ '00182010': ['0.1', '0.1'] }, { x: 0.1, y: 0.1 }, 'unit.mm');
    expect(readMeasurement(ruler(100, 0, { x: 0.1, y: 0.1 }, 'unit.mm'), film)).toMatchObject({
      available: true,
      text: '10 mm on scanned film',
      calibration: { level: 'uncalibrated' },
    });
  });

  it('shows no value from Pixel Aspect Ratio alone (dwv would call it mm)', () => {
    const ratio = image({ '00280034': ['1', '1'] }, { x: 1, y: 1 }, 'unit.mm');
    const readout = readMeasurement(ruler(10, 0, { x: 1, y: 1 }, 'unit.mm'), ratio);
    expect(readout).toMatchObject({
      available: false,
      kind: 'length',
      reason: expect.stringContaining('no physical calibration'),
    });
    expect(readout).not.toHaveProperty('text');
    expect(readout).not.toHaveProperty('calibration');
  });
});

describe('readMeasurement: unavailable rather than wrong', () => {
  it.each([
    ['missing quantification', undefined],
    ['no length entry', {}],
    ['NaN', { length: { value: NaN, unit: 'unit.mm' } }],
    ['Infinity', { length: { value: Infinity, unit: 'unit.mm' } }],
    ['negative', { length: { value: -1, unit: 'unit.mm' } }],
    ['a string', { length: { value: '25', unit: 'unit.mm' } }],
  ])('%s', (_, quantification) => {
    expect(
      readMeasurement({ mathShape: LINE, quantification } as MeasuredAnnotation, calibrated)
    ).toMatchObject({ available: false, kind: 'length', reason: 'The viewer could not compute this measurement.' });
  });

  it('a unit that is not dwv’s for this image', () => {
    expect(
      readMeasurement({ mathShape: LINE, quantification: { length: { value: 2, unit: 'unit.cm2' } } }, calibrated)
    ).toMatchObject({ available: false, reason: 'The unit of this measurement could not be verified.' });
    expect(
      readMeasurement({ mathShape: RECTANGLE, quantification: { surface: { value: 2, unit: 'unit.mm' } } }, calibrated)
    ).toMatchObject({ available: false, kind: 'area' });
  });

  it('dwv measuring with invalid Pixel Spacing the header check rejected', () => {
    // dwv takes "0\0.7" (two values); the viewer's calibration does not.
    const invalid = image(
      { '00280030': ['0', '0.7'], '00181164': ['0.2', '0.2'] },
      { x: 0.7, y: 0 },
      'unit.mm'
    );
    expect(readMeasurement(ruler(10, 10, { x: 0.7, y: 0 }, 'unit.mm'), invalid)).toMatchObject({
      available: false,
      reason: expect.stringContaining('could not be verified'),
    });
  });

  it('a slice whose own spacing differs from the one dwv measured the volume with', () => {
    const volume: AnnotatedImage = {
      meta: meta({
        '00080018': { 1: ['uid-1'], 2: ['uid-2'] },
        '00280030': { 1: ['0.5', '0.5'], 2: ['0.7', '0.7'] },
      }),
      imageUid: 'uid-2',
      spacing2D: { x: 0.5, y: 0.5 },
      lengthUnit: 'unit.mm',
    };
    expect(readMeasurement(ruler(10, 0, { x: 0.5, y: 0.5 }, 'unit.mm'), volume)).toMatchObject({
      available: false,
    });
    // The first slice itself is consistent.
    expect(
      readMeasurement(ruler(10, 0, { x: 0.5, y: 0.5 }, 'unit.mm'), { ...volume, imageUid: 'uid-1' })
    ).toMatchObject({ available: true, text: '5 mm' });
  });

  it('an image whose header cannot be found, or that is not loaded', () => {
    expect(
      readMeasurement(ruler(1, 0, { x: 0.5, y: 0.5 }, 'unit.mm'), { ...calibrated, imageUid: 'uid-other' })
    ).toMatchObject({ available: false });
    expect(readMeasurement(ruler(1, 0, { x: 0.5, y: 0.5 }, 'unit.mm'), null)).toMatchObject({
      available: false,
      kind: 'length',
      reason: 'The annotated image is no longer loaded in this viewer.',
    });
  });

  it('pixels claimed without the pixel unit, or no spacing at all', () => {
    expect(
      readMeasurement(ruler(3, 4, { x: 1, y: 1 }, 'unit.mm'), image({}, { x: 1, y: 1 }, 'unit.mm'))
    ).toMatchObject({ available: false });
    expect(
      readMeasurement(ruler(3, 4, { x: 1, y: 1 }, 'unit.mm'), image(PIXEL_SPACING, undefined, 'unit.mm'))
    ).toMatchObject({ available: false });
  });

  it('a drawing that is neither a Ruler nor a Rectangle', () => {
    expect(readMeasurement({ mathShape: {}, quantification: {} }, calibrated)).toEqual({
      available: false,
      kind: undefined,
      reason: 'This annotation has no length or area measurement.',
    });
    expect(measurementKind(undefined)).toBeUndefined();
  });
});

describe('readMeasurement: fails closed', () => {
  it('never carries a calibration status when unavailable (no positive indicator)', () => {
    // Pixel Spacing in the header, but dwv measured with another spacing.
    const mismatched = image(PIXEL_SPACING, { x: 0.7, y: 0.7 }, 'unit.mm');
    const readout = readMeasurement(ruler(10, 0, { x: 0.7, y: 0.7 }, 'unit.mm'), mismatched);
    expect(readout).toMatchObject({ available: false, kind: 'length' });
    expect(readout).not.toHaveProperty('calibration');
  });

  it('a throwing quantification or shape is unavailable, never an error', () => {
    const throwing = {
      mathShape: LINE,
      get quantification(): unknown {
        throw new TypeError('malformed');
      },
    };
    expect(readMeasurement(throwing, calibrated)).toMatchObject({ available: false, kind: 'length' });
    const shapeThrows = {
      get mathShape(): unknown {
        throw new TypeError('malformed');
      },
    };
    expect(readMeasurement(shapeThrows, calibrated)).toMatchObject({
      available: false,
      kind: undefined,
    });
  });
});

describe('measurementLabel', () => {
  const verified = readMeasurement(ruler(30, 40, { x: 0.5, y: 0.5 }, 'unit.mm'), calibrated);
  const refused = readMeasurement(
    ruler(10, 0, { x: 1, y: 1 }, 'unit.mm'),
    image({ '00280034': ['1', '1'] }, { x: 1, y: 1 }, 'unit.mm')
  );

  it('shows dwv’s resolved label beside a verified measurement', () => {
    expect(measurementLabel({ getText: () => 'Lesion 25.00 mm' }, verified)).toEqual({
      state: 'shown',
      text: 'Lesion 25.00 mm',
    });
  });

  it('never resolves or shows the label when the measurement is unavailable', () => {
    const getText = jest.fn(() => '10.00 mm');
    expect(measurementLabel({ getText }, refused)).toEqual({ state: 'unverified' });
    expect(getText).not.toHaveBeenCalled();
  });

  it('dwv failing to resolve the label (non-numeric value) is unreadable, not a crash', () => {
    const getText = () => {
      throw new TypeError('e.toPrecision is not a function');
    };
    expect(measurementLabel({ getText }, verified)).toEqual({ state: 'unreadable' });
    expect(measurementLabel({ getText: () => 12 }, verified)).toEqual({ state: 'unreadable' });
    expect(measurementLabel({}, verified)).toEqual({ state: 'unreadable' });
  });
});

describe('measurementClipboardText', () => {
  it('copies the value with its unit and calibration', () => {
    const readout = readMeasurement(ruler(30, 40, { x: 0.5, y: 0.5 }, 'unit.mm'), calibrated);
    if (!readout.available) throw new Error('expected a value');
    expect(measurementClipboardText(readout)).toBe('Length: 25 mm — Calibrated (Pixel Spacing)');
  });
});
