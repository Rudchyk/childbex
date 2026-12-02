import {
  describeCalibration,
  dwvSpacingSource,
  getLengthCalibration,
  imageSliceKey,
  measurementLabelTexts,
} from './DicomViewer.calibration';

/** dwv metadata as `App#getMetaData` returns it (tag -> data element). */
const meta = (elements: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(elements).map(([tag, value]) => [tag, { value }]));

describe('getLengthCalibration', () => {
  it('uses Pixel Spacing (row, column) as the physical calibration', () => {
    expect(getLengthCalibration(meta({ '00280030': ['0.68', '0.70'] }))).toEqual({
      kind: 'pixelSpacing',
      rowSpacingMm: 0.68,
      columnSpacingMm: 0.7,
    });
  });

  it('reads backslash-separated and per-slice values', () => {
    expect(getLengthCalibration(meta({ '00280030': ['0.5\\0.5'] }))).toMatchObject({
      kind: 'pixelSpacing',
      rowSpacingMm: 0.5,
    });
    expect(
      getLengthCalibration(meta({ '00280030': { 1: ['0.4', '0.4'], 2: ['0.4', '0.4'] } }))
    ).toMatchObject({ kind: 'pixelSpacing', columnSpacingMm: 0.4 });
  });

  it('prefers Pixel Spacing over Imager Pixel Spacing', () => {
    expect(
      getLengthCalibration(meta({ '00280030': ['0.7', '0.7'], '00181164': ['0.2', '0.2'] }))
    ).toMatchObject({ kind: 'pixelSpacing', rowSpacingMm: 0.7 });
  });

  it('Imager Pixel Spacing alone is at the detector, not in the patient', () => {
    expect(getLengthCalibration(meta({ '00181164': ['0.2', '0.2'] }))).toMatchObject({
      kind: 'imagerPixelSpacing',
    });
  });

  it.each([
    [{ '00280030': ['0', '0.7'] }, 'none'],
    [{ '00280030': ['-1', '0.7'] }, 'none'],
    [{ '00280030': ['abc', '0.7'] }, 'none'],
    [{ '00280030': ['0.7'] }, 'none'],
    [{ '00182010': ['0.1', '0.1'] }, 'nominalScanned'],
    [{ '00280034': ['1', '1'] }, 'aspectRatioOnly'],
    [{}, 'none'],
  ])('never invents millimetres from invalid or missing spacing (%j)', (elements, reason) => {
    expect(getLengthCalibration(meta(elements))).toEqual({ kind: 'uncalibrated', reason });
  });
});

describe('calibration of one image of a merged volume', () => {
  // dwv merges per-slice values by Instance Number.
  const volume = meta({
    '00080018': { 1: ['uid-a'], 2: ['uid-b'], 3: ['uid-c'] },
    '00280030': { 1: ['0.5', '0.5'], 2: ['0.8', '0.6'], 3: ['0.5', '0.5'] },
  });

  it('finds the slice key of an image by its SOP Instance UID', () => {
    expect(imageSliceKey(volume, 'uid-b')).toBe('2');
    expect(imageSliceKey(volume, 'uid-unknown')).toBeUndefined();
    // One image (nothing merged): its values are plain.
    expect(imageSliceKey(meta({ '00080018': ['uid-a'] }), 'uid-a')).toBeNull();
    expect(imageSliceKey(meta({ '00080018': ['uid-a'] }), 'uid-b')).toBeUndefined();
    expect(imageSliceKey(meta({}), 'uid-a')).toBeUndefined();
  });

  it('reads the calibration of that slice, not the first one', () => {
    expect(getLengthCalibration(volume, '2')).toEqual({
      kind: 'pixelSpacing',
      rowSpacingMm: 0.8,
      columnSpacingMm: 0.6,
    });
    expect(getLengthCalibration(volume)).toMatchObject({ rowSpacingMm: 0.5 });
    // A value the same for every slice is not keyed by slice.
    expect(getLengthCalibration(meta({ '00280030': ['0.7', '0.7'] }), '3')).toMatchObject({
      kind: 'pixelSpacing',
    });
    // A slice without the tag has no calibration from it.
    expect(
      getLengthCalibration(meta({ '00280030': { 1: ['0.7', '0.7'], 2: undefined } }), '2')
    ).toEqual({ kind: 'uncalibrated', reason: 'none' });
  });
});

describe('dwvSpacingSource (what dwv 0.35 measures with)', () => {
  it('takes the first tag with two values, as x = column and y = row spacing', () => {
    expect(dwvSpacingSource(meta({ '00280030': ['0.8', '0.6'] }))).toEqual({
      tag: 'pixelSpacing',
      x: 0.6,
      y: 0.8,
    });
    expect(
      dwvSpacingSource(meta({ '00181164': ['0.2', '0.3'], '00280034': ['1', '1'] }))
    ).toMatchObject({ tag: 'imagerPixelSpacing' });
    expect(dwvSpacingSource(meta({ '00280034': ['4', '3'] }))).toMatchObject({
      tag: 'pixelAspectRatio',
    });
    expect(dwvSpacingSource(meta({}))).toBeUndefined();
  });

  it('takes invalid Pixel Spacing too (unlike getLengthCalibration)', () => {
    const elements = meta({ '00280030': ['0', '0.7'], '00181164': ['0.2', '0.2'] });
    expect(dwvSpacingSource(elements)).toMatchObject({ tag: 'pixelSpacing', y: 0 });
    expect(getLengthCalibration(elements)).toMatchObject({ kind: 'imagerPixelSpacing' });
  });
});

describe('measurement labels', () => {
  it('labels plainly only for Pixel Spacing; qualifies everything else', () => {
    expect(
      measurementLabelTexts({ kind: 'pixelSpacing', rowSpacingMm: 1, columnSpacingMm: 1 })
    ).toEqual({ ruler: { '*': '{length}' }, rectangle: { '*': '{surface}' } });
    expect(
      measurementLabelTexts({ kind: 'imagerPixelSpacing', rowSpacingMm: 1, columnSpacingMm: 1 }).ruler['*']
    ).toBe('{length} (at detector)');
    expect(measurementLabelTexts({ kind: 'uncalibrated', reason: 'aspectRatioOnly' }).ruler['*']).toBe(
      '{length} (NOT calibrated)'
    );
    // Without any spacing dwv itself reports "pixels".
    expect(measurementLabelTexts({ kind: 'uncalibrated', reason: 'none' }).ruler['*']).toBe('{length}');
  });

  it('describes the calibration for the toolbar', () => {
    expect(
      describeCalibration({ kind: 'pixelSpacing', rowSpacingMm: 0.68359375, columnSpacingMm: 0.68359375 })
    ).toMatchObject({ calibrated: true, label: 'mm · 0.6836 × 0.6836 mm/px' });
    expect(describeCalibration({ kind: 'uncalibrated', reason: 'none' })).toMatchObject({
      calibrated: false,
      label: 'Not calibrated',
    });
  });
});
