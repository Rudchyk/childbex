/**
 * Issue #80: the one measurement policy (canvas, dialog, Copy, toolbar).
 * Synthetic DICOM headers only. Values are dwv's quantification; the
 * expected texts below are computed independently (oracle) from the
 * synthetic geometry, never from the policy.
 */
import {
  canvasLabelText,
  classifyInstance,
  describeVolume,
  formatMeasurementValue,
  measurementClipboardText,
  sameSpacing,
  parseLabelExpression,
  readMeasurement,
  snapshotInstanceHeader,
  unsupportedTokens,
  verifyVolume,
  UNAVAILABLE_REASON,
  UNAVAILABLE_TEXT,
  type InstanceHeader,
  type LoadFacts,
  type MeasurementReadout,
  type VolumeCalibration,
  type VolumeFacts,
} from './DicomViewer.measurementPolicy';

const CT = '1.2.840.10008.5.1.4.1.1.2';
const DX = '1.2.840.10008.5.1.4.1.1.1.1';
const CR = '1.2.840.10008.5.1.4.1.1.1';
const SC = '1.2.840.10008.5.1.4.1.1.7';

/** A synthetic single-frame CT slice (Image Plane present), 256 x 256. */
const ct = (uid: string, extra: Partial<Record<keyof InstanceHeader, string[] | undefined>> = {}) =>
  ({
    sopClassUid: [CT],
    sopInstanceUid: [uid],
    modality: ['CT'],
    imageType: ['ORIGINAL', 'PRIMARY', 'AXIAL'],
    rows: ['256'],
    columns: ['256'],
    imageOrientation: ['1', '0', '0', '0', '1', '0'],
    imagePosition: ['0', '0', uid.length.toString()],
    pixelSpacing: ['0.8', '0.5'],
    ...extra,
  }) as InstanceHeader;
/** A synthetic projection image (no Image Plane). */
const projection = (
  uid: string,
  extra: Partial<Record<keyof InstanceHeader, string[] | undefined>> = {},
  sopClass = DX,
  modality = 'DX'
) =>
  ({
    sopClassUid: [sopClass],
    sopInstanceUid: [uid],
    modality: [modality],
    rows: ['256'],
    columns: ['256'],
    ...extra,
  }) as InstanceHeader;

/* ------------------------------------------------------------------ */

describe('snapshotInstanceHeader (an item’s own header, from dwv’s loaditem)', () => {
  it('copies the policy’s attributes as strings, by dwv’s tag keys', () => {
    const elements = {
      '00080018': { value: ['1.2.3'] },
      '00280030': { value: ['0.8', '0.5'] },
      '00280010': { value: [256] },
      '00280A02': { value: ['GEOMETRY'] },
      '52009230': { value: [{ '00289110': {} }] },
      '00100010': { value: ['SYNTHETIC^PHANTOM'] },
    };
    const header = snapshotInstanceHeader(elements);
    expect(header).toEqual({
      sopInstanceUid: ['1.2.3'],
      pixelSpacing: ['0.8', '0.5'],
      rows: ['256'],
      calibrationType: ['GEOMETRY'],
      perFrameFunctionalGroups: ['[item]'],
    });
    // A copy: dwv merging (mutating) the elements later changes nothing.
    elements['00280030'].value[0] = '0.4';
    expect(header.pixelSpacing).toEqual(['0.8', '0.5']);
  });

  it('reads nothing from unreadable elements', () => {
    expect(snapshotInstanceHeader(undefined)).toEqual({});
    expect(snapshotInstanceHeader({ '00280030': 'junk', '00080018': { value: 'x' } })).toEqual({});
  });
});

describe('classifyInstance: strict spacing values', () => {
  it.each([
    ['0.8', '0.5'],
    [' 0.8 ', '0.5'],
    ['8e-1', '+.5'],
    ['0.80000', '0.500'],
  ])('accepts Decimal Strings %j \\ %j', (row, column) => {
    expect(classifyInstance(ct('a', { pixelSpacing: [row, column] }))).toEqual({
      ok: true,
      calibration: { basis: 'patient', source: 'pixelSpacing', rowSpacing: 0.8, columnSpacing: 0.5 },
    });
  });

  it.each([
    [['0', '0.5']],
    [['-0.8', '0.5']],
    [['0.8mm', '0.5']],
    [['Infinity', '0.5']],
    [['NaN', '0.5']],
    [['abc', '0.5']],
    [['0.8']],
    [['0.8', '0.5', '0.5']],
    [['0.80000000000000001', '0.5']],
    [['1e400', '0.5']],
  ])('rejects Pixel Spacing %j as malformed, never falling back to another tag', (values) => {
    expect(classifyInstance(ct('a', { pixelSpacing: values }))).toEqual({
      ok: false,
      code: 'invalidSpacing',
    });
    // An Imager Pixel Spacing dwv would not use either way is not taken instead.
    expect(
      classifyInstance(ct('a', { pixelSpacing: values, imagerPixelSpacing: ['0.2', '0.2'] }))
    ).toEqual({ ok: false, code: 'invalidSpacing' });
  });

  it('treats an empty (zero-length) attribute as absent', () => {
    expect(classifyInstance(ct('a', { pixelSpacing: [''] }))).toMatchObject({
      ok: true,
      calibration: { basis: 'pixel' },
    });
  });

  it('rejects malformed Imager / Nominal Scanned Pixel Spacing and Pixel Aspect Ratio', () => {
    for (const extra of [
      { imagerPixelSpacing: ['0.2'] },
      { nominalScannedPixelSpacing: ['-1', '1'] },
      { pixelAspectRatio: ['1.5', '1'] },
    ]) {
      expect(classifyInstance(projection('a', extra))).toEqual({ ok: false, code: 'invalidSpacing' });
    }
  });
});

describe('classifyInstance: provenance (PS3.3 §10.7)', () => {
  it('cross-sectional Pixel Spacing with an Image Plane: a size in the patient', () => {
    expect(classifyInstance(ct('a'))).toMatchObject({ ok: true, calibration: { basis: 'patient' } });
  });

  it('Pixel Spacing without an Image Plane or stated provenance is unknown', () => {
    expect(
      classifyInstance(ct('a', { imageOrientation: undefined, imagePosition: undefined }))
    ).toEqual({ ok: false, code: 'unknownProvenance' });
    expect(classifyInstance(ct('a', { imageOrientation: ['1', '0', '0', '1', '0', '0'] }))).toEqual({
      ok: false,
      code: 'unknownProvenance',
    });
    expect(classifyInstance(projection('a', { pixelSpacing: ['0.2', '0.2'] }, SC, 'OT'))).toEqual({
      ok: false,
      code: 'unknownProvenance',
    });
  });

  it('modality alone never proves a calibration: projection Pixel Spacing alone is unknown', () => {
    for (const [sopClass, modality, code] of [
      [DX, 'DX', 'unknownProvenance'],
      [CR, 'CR', 'unknownProvenance'],
      // A CT SOP Class with another Modality (and no Image Type) is not a CT image.
      [CT, 'MG', 'unsupportedImageType'],
      [DX, 'OT', 'unknownProvenance'],
    ]) {
      expect(
        classifyInstance(
          projection(
            'a',
            {
              pixelSpacing: ['0.2', '0.2'],
              imageOrientation: ['1', '0', '0', '0', '1', '0'],
              imagePosition: ['0', '0', '0'],
            },
            sopClass,
            modality
          )
        )
      ).toEqual({ ok: false, code });
    }
  });

  it('Imager Pixel Spacing alone: at the detector plane', () => {
    expect(classifyInstance(projection('a', { imagerPixelSpacing: ['0.2', '0.3'] }))).toEqual({
      ok: true,
      calibration: {
        basis: 'detector',
        source: 'imagerPixelSpacing',
        rowSpacing: 0.2,
        columnSpacing: 0.3,
      },
    });
  });

  it('Pixel Spacing equal to Imager Pixel Spacing: uncorrected, at the detector', () => {
    expect(
      classifyInstance(
        projection('a', { pixelSpacing: ['0.2', '0.2'], imagerPixelSpacing: ['0.20', '0.2'] })
      )
    ).toEqual({
      ok: true,
      calibration: { basis: 'detector', source: 'pixelSpacing', rowSpacing: 0.2, columnSpacing: 0.2 },
    });
  });

  it('a calibration type with uncorrected spacing contradicts it', () => {
    expect(
      classifyInstance(
        projection('a', {
          pixelSpacing: ['0.2', '0.2'],
          imagerPixelSpacing: ['0.2', '0.2'],
          calibrationType: ['GEOMETRY'],
          calibrationDescription: ['Synthetic'],
        })
      )
    ).toEqual({ ok: false, code: 'contradictoryCalibration' });
  });

  it.each([
    ['GEOMETRY', 'geometry'],
    ['FIDUCIAL', 'fiducial'],
  ])('corrected Pixel Spacing with Calibration Type %s', (type, basis) => {
    expect(
      classifyInstance(
        projection('a', {
          pixelSpacing: ['0.16', '0.16'],
          imagerPixelSpacing: ['0.2', '0.2'],
          calibrationType: [type],
          calibrationDescription: ['Synthetic sphere 25 mm'],
        })
      )
    ).toEqual({
      ok: true,
      calibration: {
        basis,
        source: 'pixelSpacing',
        rowSpacing: 0.16,
        columnSpacing: 0.16,
        description: 'Synthetic sphere 25 mm',
      },
    });
    // Stated without Imager Pixel Spacing too.
    expect(
      classifyInstance(
        projection('a', {
          pixelSpacing: ['0.16', '0.16'],
          calibrationType: [type],
          calibrationDescription: ['Synthetic'],
        })
      )
    ).toMatchObject({ ok: true, calibration: { basis } });
  });

  it('corrected Pixel Spacing without a stated calibration type is unknown', () => {
    expect(
      classifyInstance(
        projection('a', { pixelSpacing: ['0.16', '0.16'], imagerPixelSpacing: ['0.2', '0.2'] })
      )
    ).toEqual({ ok: false, code: 'unknownProvenance' });
  });

  it('an undefined calibration type is unknown; several values contradict', () => {
    expect(
      classifyInstance(projection('a', { pixelSpacing: ['0.16', '0.16'], calibrationType: ['MAGIC'] }))
    ).toEqual({ ok: false, code: 'unknownProvenance' });
    expect(
      classifyInstance(
        projection('a', { pixelSpacing: ['0.16', '0.16'], calibrationType: ['GEOMETRY', 'FIDUCIAL'] })
      )
    ).toEqual({ ok: false, code: 'contradictoryCalibration' });
  });

  it('a calibration type without Pixel Spacing contradicts it', () => {
    expect(
      classifyInstance(
        projection('a', {
          imagerPixelSpacing: ['0.2', '0.2'],
          calibrationType: ['FIDUCIAL'],
          calibrationDescription: ['Synthetic'],
        })
      )
    ).toEqual({ ok: false, code: 'contradictoryCalibration' });
  });

  it('Imager and Nominal Scanned Pixel Spacing together are ambiguous', () => {
    expect(
      classifyInstance(
        projection('a', {
          imagerPixelSpacing: ['0.2', '0.2'],
          nominalScannedPixelSpacing: ['0.2', '0.2'],
        })
      )
    ).toEqual({ ok: false, code: 'contradictoryCalibration' });
  });

  it('Nominal Scanned Pixel Spacing: scanned media, film only when digitized film', () => {
    expect(
      classifyInstance(projection('a', { nominalScannedPixelSpacing: ['0.25', '0.25'] }, SC, 'OT'))
    ).toMatchObject({ ok: true, calibration: { basis: 'scannedMedia', source: 'nominalScannedPixelSpacing' } });
    expect(
      classifyInstance(
        projection('a', { nominalScannedPixelSpacing: ['0.25', '0.25'], conversionType: ['DF'] }, SC, 'OT')
      )
    ).toMatchObject({ ok: true, calibration: { basis: 'scannedFilm' } });
    expect(
      classifyInstance(
        projection(
          'a',
          { nominalScannedPixelSpacing: ['0.25', '0.25'], pixelSpacing: ['0.25', '0.25'], conversionType: ['SI'] },
          SC,
          'OT'
        )
      )
    ).toMatchObject({ ok: true, calibration: { basis: 'scannedMedia', source: 'pixelSpacing' } });
  });

  it('Pixel Aspect Ratio alone is never a physical size', () => {
    expect(classifyInstance(projection('a', { pixelAspectRatio: ['1', '2'] }))).toEqual({
      ok: false,
      code: 'aspectRatioOnly',
    });
  });

  it('Pixel Aspect Ratio must agree with the spacing it accompanies', () => {
    expect(classifyInstance(ct('a', { pixelAspectRatio: ['8', '5'] }))).toMatchObject({ ok: true });
    expect(classifyInstance(ct('a', { pixelAspectRatio: ['1', '1'] }))).toEqual({
      ok: false,
      code: 'contradictoryCalibration',
    });
  });

  it('no spacing at all: image pixels', () => {
    expect(classifyInstance(ct('a', { pixelSpacing: undefined }))).toEqual({
      ok: true,
      calibration: { basis: 'pixel', rowSpacing: 1, columnSpacing: 1 },
    });
  });
});

describe('classifyInstance: unsupported geometry', () => {
  it.each([
    [{ numberOfFrames: ['2'] }, 'multiframe'],
    [{ numberOfFrames: ['x'] }, 'unsupportedGeometry'],
    [{ perFrameFunctionalGroups: ['[item]'] }, 'unsupportedGeometry'],
    [{ sharedFunctionalGroups: ['[item]'] }, 'unsupportedGeometry'],
    [{ rows: ['1'] }, 'unsupportedGeometry'],
    [{ columns: ['1'] }, 'unsupportedGeometry'],
    [{ rows: undefined }, 'unsupportedGeometry'],
  ])('%j is %s', (extra, code) => {
    expect(classifyInstance(ct('a', extra))).toEqual({ ok: false, code });
  });

  it('a single frame stated explicitly is supported', () => {
    expect(classifyInstance(ct('a', { numberOfFrames: ['1'] }))).toMatchObject({ ok: true });
  });
});

/* ------------------------------------------------------------------ */

const LOADED: LoadFacts = {
  expected: 3,
  stored: 3,
  failed: 0,
  errorEvents: 0,
  storedWithErrors: 0,
  unattributedErrors: 0,
  gaveUp: false,
  ended: true,
  settled: true,
};
/** A complete load of `instances` as dwv's slices, measured at 0.5 x 0.8. */
const facts = (instances: InstanceHeader[], extra: Partial<VolumeFacts> = {}): VolumeFacts => ({
  load: { ...LOADED, expected: instances.length, stored: instances.length },
  instances,
  sliceUids: instances.map((header) => header.sopInstanceUid?.[0]),
  dwvSpacing: { x: 0.5, y: 0.8 },
  dwvLengthUnit: 'unit.mm',
  ...extra,
});
const SERIES = [ct('1.1'), ct('1.2'), ct('1.3')];

describe('verifyVolume: the whole volume, from every instance', () => {
  it('verifies a uniform series whose spacing dwv measures with (x: column, y: row)', () => {
    const volume = verifyVolume(facts(SERIES));
    expect(volume).toMatchObject({
      status: 'verified',
      calibration: { basis: 'patient', rowSpacing: 0.8, columnSpacing: 0.5 },
    });
    expect(volume.status === 'verified' && [...volume.sliceUids]).toEqual(['1.1', '1.2', '1.3']);
  });

  it('a deliberately selected complete subset is verified', () => {
    expect(verifyVolume(facts([ct('1.2')]))).toMatchObject({ status: 'verified' });
  });

  it.each([
    [{ ended: false }],
    [{ settled: false }],
    [{ stored: 2 }],
  ])('is pending while the load is not complete (%j)', (load) => {
    expect(verifyVolume(facts(SERIES, { load: { ...LOADED, ...load } }))).toEqual({
      status: 'pending',
      code: 'pending',
    });
  });

  it.each([
    [{ failed: 1 }, 'incompleteLoad'],
    [{ gaveUp: true }, 'incompleteLoad'],
    [{ errorEvents: 1 }, 'loadErrors'],
    [{ storedWithErrors: 1, errorEvents: 1 }, 'loadErrors'],
    [{ unattributedErrors: 1 }, 'loadErrors'],
    // Even while still loading: an error is final, never verified later.
    [{ errorEvents: 1, ended: false, settled: false }, 'loadErrors'],
  ])('is unavailable after any load failure (%j: %s)', (load, code) => {
    expect(verifyVolume(facts(SERIES, { load: { ...LOADED, ...load } }))).toEqual({
      status: 'unavailable',
      code,
    });
  });

  it('nothing loaded', () => {
    expect(verifyVolume(facts(SERIES, { load: null }))).toEqual({ status: 'unavailable', code: 'noImages' });
  });

  it.each([
    ['a header missing', { instances: SERIES.slice(0, 2) }],
    ['a slice without a header', { sliceUids: ['1.1', '1.2', '9.9'] }],
    ['a slice whose UID is unknown to dwv', { sliceUids: ['1.1', '1.2', undefined] }],
    ['two headers with one SOP Instance UID', { instances: [SERIES[0], SERIES[1], ct('1.1')] }],
    ['two slices with one SOP Instance UID', { sliceUids: ['1.1', '1.2', '1.2'] }],
    ['fewer slices than inputs', { sliceUids: ['1.1', '1.2'] }],
  ])('instances that do not match one to one: %s', (_name, extra) => {
    expect(verifyVolume(facts(SERIES, extra as Partial<VolumeFacts>))).toEqual({
      status: 'unavailable',
      code: 'instanceMismatch',
    });
  });

  it('a header without a SOP Instance UID', () => {
    expect(
      verifyVolume(facts(SERIES, { instances: [SERIES[0], SERIES[1], ct('1.3', { sopInstanceUid: undefined })] }))
    ).toEqual({ status: 'unavailable', code: 'instanceMismatch' });
  });

  it('calibration differing between slices disables the whole volume, either load order', () => {
    const mixed = [ct('1.1'), ct('1.2', { pixelSpacing: ['0.4', '0.25'] }), ct('1.3')];
    expect(verifyVolume(facts(mixed))).toEqual({ status: 'unavailable', code: 'mixedCalibration' });
    expect(verifyVolume(facts([...mixed].reverse(), { dwvSpacing: { x: 0.25, y: 0.4 } }))).toEqual({
      status: 'unavailable',
      code: 'mixedCalibration',
    });
  });

  it('spacing present in only some slices disables the whole volume', () => {
    expect(verifyVolume(facts([ct('1.1'), ct('1.2', { pixelSpacing: undefined }), ct('1.3')]))).toEqual({
      status: 'unavailable',
      code: 'mixedCalibration',
    });
  });

  it('a differing calibration description or basis is mixed too', () => {
    const typed = (uid: string, description: string) =>
      projection(uid, {
        pixelSpacing: ['0.16', '0.16'],
        calibrationType: ['FIDUCIAL'],
        calibrationDescription: [description],
      });
    expect(
      verifyVolume(facts([typed('1', 'A'), typed('2', 'B')], { dwvSpacing: { x: 0.16, y: 0.16 } }))
    ).toEqual({ status: 'unavailable', code: 'mixedCalibration' });
  });

  it('one invalid instance disables the whole volume with its reason', () => {
    expect(verifyVolume(facts([ct('1.1'), ct('1.2', { pixelSpacing: ['-0.8', '0.5'] })]))).toEqual({
      status: 'unavailable',
      code: 'invalidSpacing',
    });
  });

  it('R4: tags dwv lost in its merged metadata are read from each item’s own header', () => {
    // Duplicate Instance Numbers: dwv reports a metadata error and drops the
    // odd slice's Pixel Spacing from its merged header (it would look
    // uniformly 0.8\0.5). The policy never reads that header.
    const dupMixed = [ct('1.1'), ct('1.2', { pixelSpacing: ['0.4', '0.25'] }), ct('1.3')];
    expect(
      verifyVolume(facts(dupMixed, { load: { ...LOADED, errorEvents: 1, storedWithErrors: 1 } }))
    ).toEqual({ status: 'unavailable', code: 'loadErrors' });
    expect(verifyVolume(facts(dupMixed))).toEqual({ status: 'unavailable', code: 'mixedCalibration' });
  });

  it.each([
    ['transposed spacing', { dwvSpacing: { x: 0.8, y: 0.5 } }],
    ['another spacing', { dwvSpacing: { x: 0.25, y: 0.4 } }],
    ['no spacing', { dwvSpacing: undefined }],
    ['pixel unit for a calibrated volume', { dwvLengthUnit: 'unit.pixel' }],
  ])('dwv measuring with anything but the verified calibration: %s', (_name, extra) => {
    expect(verifyVolume(facts(SERIES, extra as Partial<VolumeFacts>))).toEqual({
      status: 'unavailable',
      code: 'notVerified',
    });
  });

  it('pixels only when dwv measures in pixels, at 1 x 1', () => {
    const none = SERIES.map((header) => ({ ...header, pixelSpacing: undefined }));
    expect(
      verifyVolume(facts(none, { dwvSpacing: { x: 1, y: 1 }, dwvLengthUnit: 'unit.pixel' }))
    ).toMatchObject({ status: 'verified', calibration: { basis: 'pixel' } });
    // dwv's Pixel Aspect Ratio "spacing" in mm is never pixels.
    expect(
      verifyVolume(facts(none, { dwvSpacing: { x: 1, y: 1 }, dwvLengthUnit: 'unit.mm' }))
    ).toEqual({ status: 'unavailable', code: 'notVerified' });
  });
});

/* ------------------------------------------------------------------ */

const LINE = { getWorldLength: () => null };
const RECTANGLE = { getWorldSurface: () => null };
const verified = (instances: InstanceHeader[], extra: Partial<VolumeFacts> = {}) => {
  const volume = verifyVolume(facts(instances, extra));
  if (volume.status !== 'verified') throw new Error(`not verified: ${JSON.stringify(volume)}`);
  return volume;
};
const PATIENT = verified(SERIES);
/** A dwv annotation on slice 1.2 with dwv's quantification. */
const ruler = (value: unknown, unit = 'unit.mm', extra: Record<string, unknown> = {}) => ({
  mathShape: LINE,
  quantification: { length: { value, unit } },
  referencedSopInstanceUID: '1.2',
  textExpr: '{length}',
  ...extra,
});
const rectangle = (value: unknown, unit = 'unit.cm2') => ({
  mathShape: RECTANGLE,
  quantification: { surface: { value, unit } },
  referencedSopInstanceUID: '1.2',
  textExpr: '{surface}',
});

/** Independent oracle: the 30 x 40 px synthetic ruler / rectangle. */
const ORACLE = {
  // x = columns (0.5 mm), y = rows (0.8 mm).
  length: Math.hypot(30 * 0.5, 40 * 0.8),
  // mm² / 100 = cm².
  area: (30 * 0.5 * 40 * 0.8) / 100,
};

describe('readMeasurement: verified values (oracle)', () => {
  it('a Ruler on an anisotropic calibrated volume: 35.34 mm in the patient', () => {
    expect(ORACLE.length).toBeCloseTo(35.3412, 4);
    const readout = readMeasurement(ruler(ORACLE.length), PATIENT);
    expect(readout).toMatchObject({
      available: true,
      kind: 'length',
      value: ORACLE.length,
      unit: 'mm',
      text: '35.34 mm',
      calibration: { basis: 'patient', level: 'patient', label: 'Calibrated (Pixel Spacing)' },
    });
  });

  it('a Rectangle area in cm² (dwv divides mm² by 100), never mm² or a length unit', () => {
    expect(readMeasurement(rectangle(ORACLE.area), PATIENT)).toMatchObject({
      available: true,
      kind: 'area',
      unit: 'cm²',
      text: '4.8 cm²',
    });
  });

  it('isotropic: 30 x 40 px at 0.5 mm is 25 mm and 3 cm²', () => {
    const iso = verified(
      SERIES.map((header) => ({ ...header, pixelSpacing: ['0.5', '0.5'] })),
      { dwvSpacing: { x: 0.5, y: 0.5 } }
    );
    expect(readMeasurement(ruler(Math.hypot(15, 20)), iso)).toMatchObject({ text: '25 mm' });
    expect(readMeasurement(rectangle(3), iso)).toMatchObject({ text: '3 cm²' });
  });

  it('pixels: px and px² (square units), never "pixels" or mm', () => {
    const none = SERIES.map((header) => ({ ...header, pixelSpacing: undefined }));
    const pixels = verified(none, { dwvSpacing: { x: 1, y: 1 }, dwvLengthUnit: 'unit.pixel' });
    expect(readMeasurement(ruler(50, 'unit.pixel'), pixels)).toMatchObject({
      text: '50 px',
      calibration: { level: 'uncalibrated' },
    });
    expect(
      readMeasurement({ ...rectangle(1200, 'unit.pixel'), quantification: { surface: { value: 1200, unit: 'unit.pixel' } } }, pixels)
    ).toMatchObject({ text: '1200 px²' });
  });

  it.each([
    [{ imagerPixelSpacing: ['0.2', '0.3'] }, { x: 0.3, y: 0.2 }, '12.11 mm (detector plane)', 'detector'],
    [
      { pixelSpacing: ['0.16', '0.16'], calibrationType: ['GEOMETRY'], calibrationDescription: ['Synthetic'] },
      { x: 0.16, y: 0.16 },
      '12.11 mm (magnification-corrected)',
      'geometry',
    ],
    [
      { pixelSpacing: ['0.16', '0.16'], calibrationType: ['FIDUCIAL'], calibrationDescription: ['Synthetic'] },
      { x: 0.16, y: 0.16 },
      '12.11 mm (fiducial-calibrated)',
      'fiducial',
    ],
    [{ nominalScannedPixelSpacing: ['0.25', '0.25'] }, { x: 0.25, y: 0.25 }, '12.11 mm (on scanned media)', 'scannedMedia'],
    [
      { nominalScannedPixelSpacing: ['0.25', '0.25'], conversionType: ['DF'] },
      { x: 0.25, y: 0.25 },
      '12.11 mm (on scanned film)',
      'scannedFilm',
    ],
  ])('qualifies %j: never a patient-plane claim', (extra, dwvSpacing, text, basis) => {
    const volume = verified([projection('1.2', extra)], { dwvSpacing });
    const readout = readMeasurement(ruler(12.1104), volume);
    expect(readout).toMatchObject({ available: true, text, calibration: { basis, level: 'qualified' } });
  });

  it('a value changed by dwv (moved anchors) is read again', () => {
    expect(readMeasurement(ruler(ORACLE.length), PATIENT)).toMatchObject({ text: '35.34 mm' });
    expect(readMeasurement(ruler(Math.hypot(50 * 0.5, 46.25 * 0.8)), PATIENT)).toMatchObject({
      text: '44.65 mm',
    });
  });

  it('four significant digits, as dwv’s own label, without exponents or trailing zeros', () => {
    expect(formatMeasurementValue(123456.7)).toBe('123500');
    expect(formatMeasurementValue(0.0000123456)).toBe('0.00001235');
    expect(formatMeasurementValue(4.8)).toBe('4.8');
  });
});

describe('readMeasurement: unavailable rather than wrong', () => {
  it('in a volume that is not verified, with the volume’s reason', () => {
    const volume: VolumeCalibration = { status: 'unavailable', code: 'mixedCalibration' };
    expect(readMeasurement(ruler(35.34), volume)).toEqual({
      available: false,
      kind: 'length',
      code: 'mixedCalibration',
      reason: UNAVAILABLE_REASON.mixedCalibration,
    });
    expect(readMeasurement(ruler(35.34), { status: 'pending', code: 'pending' })).toMatchObject({
      available: false,
      code: 'pending',
    });
  });

  it('a drawing on an image that is not part of the verified volume', () => {
    expect(readMeasurement(ruler(35.34, 'unit.mm', { referencedSopInstanceUID: '9.9' }), PATIENT)).toMatchObject({
      available: false,
      code: 'notLoaded',
    });
  });

  it('a drawing in another view orientation, or on a frame', () => {
    expect(readMeasurement(ruler(35.34, 'unit.mm', { planePoints: [] }), PATIENT)).toMatchObject({
      code: 'unsupportedView',
    });
    expect(readMeasurement(ruler(35.34, 'unit.mm', { referencedFrameNumber: 0 }), PATIENT)).toMatchObject({
      code: 'unsupportedView',
    });
  });

  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [-1], ['35'], [null], [{}]])(
    'a value dwv could not compute (%p)',
    (value) => {
      expect(readMeasurement(ruler(value), PATIENT)).toMatchObject({ available: false, code: 'notComputed' });
    }
  );

  it('a unit that is not dwv’s for this calibration', () => {
    expect(readMeasurement(ruler(50, 'unit.pixel'), PATIENT)).toMatchObject({ code: 'unitMismatch' });
    expect(readMeasurement(rectangle(4.8, 'unit.mm'), PATIENT)).toMatchObject({ code: 'unitMismatch' });
  });

  it('not a Ruler or Rectangle', () => {
    expect(readMeasurement({ mathShape: {}, quantification: {} }, PATIENT)).toEqual({
      available: false,
      kind: undefined,
      code: 'notMeasurement',
      reason: UNAVAILABLE_REASON.notMeasurement,
    });
  });

  it('anything throwing is unavailable, never an error', () => {
    const throwing = {
      mathShape: LINE,
      referencedSopInstanceUID: '1.2',
      get quantification(): unknown {
        throw new Error('boom');
      },
    };
    expect(readMeasurement(throwing, PATIENT)).toMatchObject({ available: false, kind: 'length' });
    const badShape = {
      get mathShape(): unknown {
        throw new Error('boom');
      },
    };
    expect(readMeasurement(badShape, PATIENT)).toMatchObject({ available: false, kind: undefined });
  });

  it('never carries a calibration status when unavailable', () => {
    const readout = readMeasurement(ruler(35.34), { status: 'unavailable', code: 'loadErrors' });
    expect(readout).not.toHaveProperty('calibration');
    expect(readout).not.toHaveProperty('text');
  });
});

/* ------------------------------------------------------------------ */

const AVAILABLE = readMeasurement(ruler(ORACLE.length), PATIENT);
const UNAVAILABLE = readMeasurement(ruler(ORACLE.length), { status: 'unavailable', code: 'loadErrors' });
const label = (expression: unknown, readout: MeasurementReadout = AVAILABLE) =>
  canvasLabelText(readout, parseLabelExpression(expression, readout.kind));

describe('labels: dynamic tokens and notes', () => {
  it.each([
    ['{length}', '35.34 mm'],
    ['Lesion {length}', '35.34 mm\nNote: Lesion'],
    ['{length} lesion A', '35.34 mm\nNote: lesion A'],
    ['{length} {length}', '35.34 mm'],
    ['12.5 mm', 'Note: 12.5 mm'],
    ['12.5 mm {length}', '35.34 mm\nNote: 12.5 mm'],
    ['', ''],
    ['   ', ''],
    ['Line one\nLine two {length}', '35.34 mm\nNote: Line one\nNote: Line two'],
    ['A\r\n\r\nB', 'Note: A\nNote: B'],
    ['{surface} {width}', 'Note: {surface} {width}'],
    [undefined, ''],
    [42, ''],
  ])('ruler %j -> %j', (expression, text) => {
    expect(label(expression)).toBe(text);
  });

  it('a rectangle’s {surface}; other tokens are kept as typed, never resolved', () => {
    const area = readMeasurement(rectangle(ORACLE.area), PATIENT);
    expect(label('{surface}', area)).toBe('4.8 cm²');
    expect(label('W {width} H {height}', area)).toBe('Note: W {width} H {height}');
    expect(label('{surface} {mean}', area)).toBe('4.8 cm²\nNote: {mean}');
    expect(label('{length}', area)).toBe('Note: {length}');
  });

  it('an unavailable measurement is said so, notes still marked as notes', () => {
    expect(label('Lesion {length}', UNAVAILABLE)).toBe(`${UNAVAILABLE_TEXT}\nNote: Lesion`);
    expect(label('{length}', UNAVAILABLE)).toBe(UNAVAILABLE_TEXT);
  });

  it('lists the unsupported tokens of an expression', () => {
    expect(unsupportedTokens('W {width} {surface} {mean}', 'area')).toEqual(['{width}', '{mean}']);
    expect(unsupportedTokens('{length}', 'length')).toEqual([]);
  });

  it('Copy never includes a note: value, unit and calibration only', () => {
    const lesion = readMeasurement(ruler(ORACLE.length, 'unit.mm', { textExpr: 'Lesion {length}' }), PATIENT);
    if (!lesion.available) throw new Error('unavailable');
    expect(measurementClipboardText(lesion)).toBe('Length: 35.34 mm — Calibrated (Pixel Spacing)');
    const detector = readMeasurement(
      ruler(12.1104),
      verified([projection('1.2', { imagerPixelSpacing: ['0.2', '0.3'] })], { dwvSpacing: { x: 0.3, y: 0.2 } })
    );
    if (!detector.available) throw new Error('unavailable');
    expect(measurementClipboardText(detector)).toBe(
      'Length: 12.11 mm (detector plane) — At detector plane, not corrected for magnification. At the detector plane: not corrected for geometric magnification, not a size in the patient.'
    );
  });
});

describe('describeVolume (toolbar): the same policy', () => {
  it('describes each state', () => {
    expect(describeVolume(PATIENT)).toMatchObject({ label: 'mm · 0.8 × 0.5 mm/px', tone: 'ok' });
    expect(describeVolume({ status: 'pending', code: 'pending' })).toMatchObject({
      label: 'Verifying calibration…',
      tone: 'info',
    });
    expect(describeVolume({ status: 'unavailable', code: 'mixedCalibration' })).toEqual({
      label: 'Measurement unavailable',
      detail: UNAVAILABLE_REASON.mixedCalibration,
      tone: 'warning',
    });
    expect(
      describeVolume(verified([projection('1.2', { imagerPixelSpacing: ['0.2', '0.3'] })], { dwvSpacing: { x: 0.3, y: 0.2 } }))
    ).toMatchObject({ label: 'mm at detector plane', tone: 'warning' });
    const none = SERIES.map((header) => ({ ...header, pixelSpacing: undefined }));
    expect(
      describeVolume(verified(none, { dwvSpacing: { x: 1, y: 1 }, dwvLengthUnit: 'unit.pixel' }))
    ).toMatchObject({ label: 'Not calibrated (pixels)', tone: 'warning' });
  });
});

/* ------------------------------------------------------------------ */
/* Phase 80.2.1: independent review findings F1, F3, F4                */
/* ------------------------------------------------------------------ */

const MR = '1.2.840.10008.5.1.4.1.1.4';
const PET = '1.2.840.10008.5.1.4.1.1.128';
const PLANE = {
  imageOrientation: ['1', '0', '0', '0', '1', '0'],
  imagePosition: ['0', '0', '0'],
  pixelSpacing: ['0.8', '0.5'],
};

describe('F1: a size in the patient only for positively supported cross-sectional images', () => {
  it('valid cross-sectional CT (Image Type AXIAL, also DERIVED / oblique) is a size in the patient', () => {
    expect(classifyInstance(ct('a'))).toEqual({
      ok: true,
      calibration: { basis: 'patient', source: 'pixelSpacing', rowSpacing: 0.8, columnSpacing: 0.5 },
    });
    expect(
      classifyInstance(ct('a', { imageType: ['DERIVED', 'SECONDARY', 'AXIAL'] }))
    ).toMatchObject({ ok: true, calibration: { basis: 'patient' } });
    const s = Math.SQRT1_2.toFixed(8);
    expect(
      classifyInstance(ct('a', { imageOrientation: [s, s, '0', '0', '0', '-1'] }))
    ).toMatchObject({ ok: true, calibration: { basis: 'patient' } });
  });

  it('MR and PET cross-sectional images with their own Modality', () => {
    expect(
      classifyInstance(
        projection('a', { ...PLANE, imageType: ['ORIGINAL', 'PRIMARY', 'M', 'ND'] }, MR, 'MR')
      )
    ).toMatchObject({ ok: true, calibration: { basis: 'patient' } });
    expect(
      classifyInstance(projection('a', { ...PLANE, imageType: ['ORIGINAL', 'PRIMARY'] }, PET, 'PT'))
    ).toMatchObject({ ok: true, calibration: { basis: 'patient' } });
  });

  it('an unknown SOP Class with an image plane is unknown provenance', () => {
    expect(
      classifyInstance(
        projection('a', { ...PLANE, imageType: ['ORIGINAL', 'PRIMARY', 'AXIAL'] }, '1.2.3.4.5', 'CT')
      )
    ).toEqual({ ok: false, code: 'unknownProvenance' });
  });

  it('missing SOP Class or Modality is unknown provenance', () => {
    expect(classifyInstance(ct('a', { sopClassUid: undefined }))).toEqual({
      ok: false,
      code: 'unknownProvenance',
    });
    expect(classifyInstance(ct('a', { modality: undefined }))).toEqual({
      ok: false,
      code: 'unknownProvenance',
    });
    expect(classifyInstance(ct('a', { sopClassUid: [''], modality: [''] }))).toEqual({
      ok: false,
      code: 'unknownProvenance',
    });
    // The 80.2 fixtures' shape: no identity at all, only an image plane.
    expect(
      classifyInstance({ sopInstanceUid: ['a'], rows: ['64'], columns: ['64'], ...PLANE })
    ).toEqual({ ok: false, code: 'unknownProvenance' });
  });

  it('Secondary Capture with image-plane attributes is never a size in the patient', () => {
    for (const modality of ['OT', 'CT']) {
      expect(
        classifyInstance(
          projection('a', { ...PLANE, imageType: ['DERIVED', 'SECONDARY', 'AXIAL'] }, SC, modality)
        )
      ).toEqual({ ok: false, code: 'unknownProvenance' });
    }
  });

  it('a CT localizer (Image Type Value 3 LOCALIZER) is a projection', () => {
    expect(classifyInstance(ct('a', { imageType: ['ORIGINAL', 'PRIMARY', 'LOCALIZER'] }))).toEqual({
      ok: false,
      code: 'localizer',
    });
    expect(classifyInstance(ct('a', { imageType: [' original ', 'primary', 'localizer'] }))).toEqual({
      ok: false,
      code: 'localizer',
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', ['']],
    ['one value', ['ORIGINAL']],
    ['no Value 3', ['ORIGINAL', 'PRIMARY']],
    ['an undefined Value 3', ['ORIGINAL', 'PRIMARY', 'SCOUT']],
    ['an empty Value 1', ['', 'PRIMARY', 'AXIAL']],
  ])('CT Image Type %s is not a supported CT image', (_name, imageType) => {
    expect(classifyInstance(ct('a', { imageType }))).toEqual({
      ok: false,
      code: 'unsupportedImageType',
    });
  });

  describe('F1.1: Image Type Values 1 and 2 (PS3.3 C.7.6.1.1.2)', () => {
    it.each([
      ['an invalid Value 1', ['BOGUS', 'PRIMARY', 'AXIAL']],
      ['an invalid Value 2', ['ORIGINAL', 'BOGUS', 'AXIAL']],
      ['both invalid', ['BOGUS', 'BOGUS', 'AXIAL']],
      ['swapped Values 1 and 2', ['PRIMARY', 'ORIGINAL', 'AXIAL']],
      ['an empty Value 2', ['ORIGINAL', '', 'AXIAL']],
      ['a partial term', ['ORIG', 'PRIMARY', 'AXIAL']],
    ])('CT with %s is unsupported', (_name, imageType) => {
      expect(classifyInstance(ct('a', { imageType }))).toEqual({
        ok: false,
        code: 'unsupportedImageType',
      });
    });

    it.each([
      ['MR', MR, ['BOGUS', 'PRIMARY', 'M']],
      ['MR', MR, ['ORIGINAL', 'BOGUS', 'M']],
      ['PT', PET, ['BOGUS', 'PRIMARY']],
      ['PT', PET, ['ORIGINAL', 'BOGUS']],
    ])('%s with Image Type %j is unsupported', (modality, sopClass, imageType) => {
      expect(
        classifyInstance(projection('a', { ...PLANE, imageType }, sopClass, modality))
      ).toEqual({ ok: false, code: 'unsupportedImageType' });
    });

    it.each([
      ['ORIGINAL', 'PRIMARY'],
      ['ORIGINAL', 'SECONDARY'],
      ['DERIVED', 'PRIMARY'],
      ['DERIVED', 'SECONDARY'],
    ])('every valid combination %s\\%s keeps CT, MR and PET a size in the patient', (v1, v2) => {
      const patient = { ok: true, calibration: { basis: 'patient' } };
      expect(classifyInstance(ct('a', { imageType: [v1, v2, 'AXIAL'] }))).toMatchObject(patient);
      expect(
        classifyInstance(projection('a', { ...PLANE, imageType: [v1, v2, 'M'] }, MR, 'MR'))
      ).toMatchObject(patient);
      expect(
        classifyInstance(projection('a', { ...PLANE, imageType: [v1, v2] }, PET, 'PT'))
      ).toMatchObject(patient);
    });

    it('normalization is preserved: case and padding of Values 1 and 2', () => {
      expect(
        classifyInstance(ct('a', { imageType: [' derived ', 'secondary ', 'axial'] }))
      ).toMatchObject({ ok: true, calibration: { basis: 'patient' } });
    });

    it('one malformed instance disables the whole volume', () => {
      expect(
        verifyVolume(facts([ct('1.1'), ct('1.2', { imageType: ['BOGUS', 'PRIMARY', 'AXIAL'] }), ct('1.3')]))
      ).toEqual({ status: 'unavailable', code: 'unsupportedImageType' });
    });
  });

  it('an MR projection image, and a SOP Class with another Modality, are unsupported', () => {
    expect(
      classifyInstance(
        projection('a', { ...PLANE, imageType: ['DERIVED', 'SECONDARY', 'PROJECTION IMAGE'] }, MR, 'MR')
      )
    ).toEqual({ ok: false, code: 'unsupportedImageType' });
    expect(
      classifyInstance(projection('a', { ...PLANE, imageType: ['ORIGINAL', 'PRIMARY', 'AXIAL'] }, CT, 'MR'))
    ).toEqual({ ok: false, code: 'unsupportedImageType' });
  });

  it('one localizer in a series disables the whole volume', () => {
    expect(
      verifyVolume(facts([ct('1.1'), ct('1.2', { imageType: ['ORIGINAL', 'PRIMARY', 'LOCALIZER'] }), ct('1.3')]))
    ).toEqual({ status: 'unavailable', code: 'localizer' });
  });

  it('a stated GEOMETRY / FIDUCIAL calibration or a detector / scanned spacing does not depend on the SOP Class', () => {
    expect(
      classifyInstance(projection('a', { imagerPixelSpacing: ['0.2', '0.2'] }, SC, 'OT'))
    ).toMatchObject({ ok: true, calibration: { basis: 'detector' } });
  });
});

describe('F3: spacing comparison without an absolute floor', () => {
  it('tiny spacings are compared relatively: 1e-10 and 1e-9 differ', () => {
    expect(sameSpacing(1e-10, 1e-9)).toBe(false);
    expect(sameSpacing(1e-10, 1.0001e-10)).toBe(false);
    expect(sameSpacing(1e-10, 1e-10)).toBe(true);
  });

  it('materially different spacings differ, the same decimal in any notation does not', () => {
    expect(sameSpacing(0.5, 0.5001)).toBe(false);
    expect(sameSpacing(0.5, 0.5000001)).toBe(false);
    expect(sameSpacing(Number('0.5'), Number('5e-1'))).toBe(true);
    expect(sameSpacing(Number('0.80000'), Number('.8'))).toBe(true);
    // Binary rounding of the same value (one ulp).
    expect(sameSpacing(0.1 + 0.2, 0.3)).toBe(true);
  });

  it('never matches zero, negative or non-finite values', () => {
    expect(sameSpacing(0, 0)).toBe(false);
    expect(sameSpacing(-0.5, -0.5)).toBe(false);
    expect(sameSpacing(NaN, NaN)).toBe(false);
    expect(sameSpacing(Infinity, Infinity)).toBe(false);
  });

  it('a volume of tiny but different spacings is mixed, never verified', () => {
    expect(
      verifyVolume(
        facts([ct('1.1', { pixelSpacing: ['1e-10', '1e-10'] }), ct('1.2', { pixelSpacing: ['1e-9', '1e-9'] })], {
          dwvSpacing: { x: 1e-10, y: 1e-10 },
        })
      )
    ).toEqual({ status: 'unavailable', code: 'mixedCalibration' });
  });

  it('row and column must each match; matching representations verify', () => {
    expect(
      verifyVolume(
        facts([ct('1.1', { pixelSpacing: ['0.8', '0.5'] }), ct('1.2', { pixelSpacing: ['8e-1', '0.50'] })], {
          dwvSpacing: { x: 0.5, y: 0.8 },
        })
      )
    ).toMatchObject({ status: 'verified' });
    expect(
      verifyVolume(
        facts([ct('1.1', { pixelSpacing: ['0.8', '0.5'] }), ct('1.2', { pixelSpacing: ['0.8', '0.5001'] })], {
          dwvSpacing: { x: 0.5, y: 0.8 },
        })
      )
    ).toEqual({ status: 'unavailable', code: 'mixedCalibration' });
  });

  it('dwv spacing differing from the headers, even slightly or only when tiny, is not verified', () => {
    for (const dwvSpacing of [
      { x: 0.5, y: 0.8001 },
      { x: 0.5000001, y: 0.8 },
    ]) {
      expect(verifyVolume(facts(SERIES, { dwvSpacing }))).toEqual({
        status: 'unavailable',
        code: 'notVerified',
      });
    }
    const tiny = [ct('1.1', { pixelSpacing: ['1e-10', '1e-10'] })];
    expect(verifyVolume(facts(tiny, { dwvSpacing: { x: 1e-9, y: 1e-9 } }))).toEqual({
      status: 'unavailable',
      code: 'notVerified',
    });
    expect(verifyVolume(facts(tiny, { dwvSpacing: { x: 1e-10, y: 1e-10 } }))).toMatchObject({
      status: 'verified',
    });
  });
});

describe('F4: calibration provenance (PS3.3 Table 10-10) and copied limitations', () => {
  const corrected = (extra: Partial<Record<keyof InstanceHeader, string[] | undefined>>) =>
    projection('1.2', { pixelSpacing: ['0.16', '0.16'], imagerPixelSpacing: ['0.2', '0.2'], ...extra });

  it.each(['GEOMETRY', 'FIDUCIAL'])('Calibration Type %s without its Type 1C description is incomplete', (type) => {
    for (const calibrationDescription of [undefined, [''], ['  ']]) {
      expect(classifyInstance(corrected({ calibrationType: [type], calibrationDescription }))).toEqual({
        ok: false,
        code: 'incompleteCalibration',
      });
    }
  });

  it('a calibration description without a Calibration Type contradicts the macro', () => {
    expect(classifyInstance(corrected({ calibrationDescription: ['Synthetic'] }))).toEqual({
      ok: false,
      code: 'incompleteCalibration',
    });
    expect(classifyInstance(ct('a', { calibrationDescription: ['Synthetic'] }))).toEqual({
      ok: false,
      code: 'incompleteCalibration',
    });
  });

  it('GEOMETRY / FIDUCIAL limitations and description travel with the copied value', () => {
    for (const [type, limitation] of [
      ['GEOMETRY', 'Valid only for objects close to the central ray at the assumed depth in the patient.'],
      ['FIDUCIAL', 'Valid only for objects close to the central ray at the depth of the fiducial.'],
    ]) {
      const volume = verified(
        [corrected({ calibrationType: [type], calibrationDescription: ['Synthetic  sphere\n25 mm'] })],
        { dwvSpacing: { x: 0.16, y: 0.16 } }
      );
      const readout = readMeasurement(ruler(12.1104), volume);
      if (!readout.available) throw new Error('unavailable');
      const copied = measurementClipboardText(readout);
      expect(copied).toContain(limitation);
      expect(copied).toContain('Calibration description in the images: “Synthetic sphere 25 mm”.');
      expect(copied).not.toMatch(/\n/);
    }
  });

  it('detector-plane and scanned-media qualifications stay distinct when copied', () => {
    const copy = (header: InstanceHeader, spacing: number) => {
      const readout = readMeasurement(
        ruler(12.1104),
        verified([header], { dwvSpacing: { x: spacing, y: spacing } })
      );
      if (!readout.available) throw new Error('unavailable');
      return measurementClipboardText(readout);
    };
    const detector = copy(projection('1.2', { imagerPixelSpacing: ['0.2', '0.2'] }), 0.2);
    const media = copy(projection('1.2', { nominalScannedPixelSpacing: ['0.25', '0.25'] }, SC, 'OT'), 0.25);
    const film = copy(
      projection('1.2', { nominalScannedPixelSpacing: ['0.25', '0.25'], conversionType: ['DF'] }, SC, 'OT'),
      0.25
    );
    expect(detector).toContain('(detector plane)');
    expect(detector).toContain('not corrected for geometric magnification, not a size in the patient');
    expect(detector).not.toMatch(/scanned/);
    expect(media).toContain('(on scanned media)');
    expect(media).toContain('A size on the scanned medium (not stated to be film), not in the patient.');
    expect(media).not.toMatch(/detector|on scanned film/);
    expect(film).toContain('A size on the scanned film, not in the patient.');
    expect(new Set([detector, media, film]).size).toBe(3);
  });
});
