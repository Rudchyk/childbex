// Issue #80 verification: the complete scenario manifest. Every scenario
// states its synthetic fixture and what the measurement policy must show,
// written here from DICOM PS3.3 and the approved policy (REPORT-80.1 §7),
// never read back from the application. check.mjs fails a run that is
// missing any scenario, any required step, or any expectation.
//
// expect (verified): basis, row/column spacing (mm per pixel; null for
// image pixels), the unit and qualifier of every value, the toolbar text.
// expect (unavailable): the policy codes allowed (dialog data-code).

const S = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const PLANE = {}; // make-dicom writes Image Position/Orientation by default
const CT_PS = (ps) => S(3, () => ({ ps, ...PLANE }));
const DX = '1.2.840.10008.5.1.4.1.1.1.1'; // Digital X-Ray Image Storage - For Presentation
const SC = '1.2.840.10008.5.1.4.1.1.7'; // Secondary Capture Image Storage
// One image: without Image Position (Patient) dwv puts every image at the
// same origin and refuses a second one ("Cannot append same origin twice").
const projection = (extra, n = 1) => S(n, () => ({ modality: 'DX', sopClass: DX, noPlane: true, ...extra }));
const scanned = (extra) => S(1, () => ({ modality: 'OT', sopClass: SC, noPlane: true, ...extra }));

/**
 * What Copy must keep with a value, by basis (Phase 80.2.1 F4): the
 * calibration label and its limitation (the approved presentation; the
 * images' calibration description is appended for GEOMETRY / FIDUCIAL).
 */
const COPY = {
  patient: ['Calibrated (Pixel Spacing)', ''],
  detector: ['At detector plane, not corrected for magnification', 'At the detector plane: not corrected for geometric magnification, not a size in the patient.'],
  geometry: ['Magnification-corrected (GEOMETRY)', 'Valid only for objects close to the central ray at the assumed depth in the patient.'],
  fiducial: ['Calibrated against a fiducial (FIDUCIAL)', 'Valid only for objects close to the central ray at the depth of the fiducial.'],
  scannedFilm: ['On scanned film (Nominal Scanned Pixel Spacing)', 'A size on the scanned film, not in the patient.'],
  scannedMedia: ['On scanned media (Nominal Scanned Pixel Spacing)', 'A size on the scanned medium (not stated to be film), not in the patient.'],
  pixel: ['Not calibrated (image pixels)', 'Image pixels, not millimetres.'],
};
const verified = (basis, rs, cs, toolbar, qualifier = '', description) => ({
  status: 'verified',
  basis,
  rs,
  cs,
  unit: rs === null ? { length: 'px', area: 'px²' } : { length: 'mm', area: 'cm²' },
  qualifier,
  toolbar,
  copyLabel: COPY[basis][0],
  copyLimitation: [COPY[basis][1], description ? `Calibration description in the images: “${description}”.` : ''].filter(Boolean).join(' '),
});
const MR = '1.2.840.10008.5.1.4.1.1.4'; // MR Image Storage
const PET = '1.2.840.10008.5.1.4.1.1.128'; // Positron Emission Tomography Image Storage
const UNKNOWN_SOP = '1.2.826.0.1.3680043.10.9999.80.99'; // a synthetic SOP Class no standard defines
const unavailable = (...codes) => ({ status: 'unavailable', codes });

/** The interactions every "full" scenario performs (check.mjs requires each). */
export const FULL_STEPS = [
  'draw-ruler',
  'draw-rectangle',
  'dialog-ruler',
  'copy-ruler',
  'dialog-rectangle',
  'copy-rectangle',
  'note-label',
  'note-copy',
  'anchor-edit',
  'undo',
  'redo',
  'zoom',
  'pan',
  'fit',
  'actual-pixels',
  'slice-change',
  'slice-draw',
  'slice-back',
  'focus-mode',
  'focus-dialog',
  // Phase 80.3 headed acceptance
  'dialog-keys',
  'resize',
  'resize-back',
  'focus-exit',
  'delete',
  'delete-undo',
  'delete-redo',
  'fixed-geometry',
];
/** The interactions of every other scenario. */
export const BASIC_STEPS = ['draw-ruler', 'draw-rectangle', 'dialog-ruler', 'copy-ruler', 'dialog-rectangle', 'copy-rectangle'];

export const SCENARIOS = [
  // ---- public viewer (/dwv, local import) --------------------------------
  {
    name: 'patient', viewer: 'public', dpr: [1, 2], steps: FULL_STEPS,
    slices: CT_PS('0.8\\0.5'),
    expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px'),
  },
  {
    name: 'detector', viewer: 'public', steps: BASIC_STEPS,
    slices: projection({ imager: '0.2\\0.3' }),
    expect: verified('detector', 0.2, 0.3, 'mm at detector plane', ' (detector plane)'),
  },
  {
    name: 'detectorPsEqual', viewer: 'public', steps: BASIC_STEPS,
    slices: projection({ imager: '0.2\\0.3', ps: '0.2\\0.3' }),
    expect: verified('detector', 0.2, 0.3, 'mm at detector plane', ' (detector plane)'),
  },
  {
    name: 'geometry', viewer: 'public', steps: BASIC_STEPS,
    // PS3.3 Table 10-10: the Calibration Type requires its description (Type 1C).
    slices: projection({ imager: '0.2\\0.2', ps: '0.18\\0.18', calibrationType: 'GEOMETRY', calibrationDescription: 'SYNTHETIC MAGNIFICATION 1.11' }),
    expect: verified('geometry', 0.18, 0.18, 'mm · magnification-corrected', ' (magnification-corrected)', 'SYNTHETIC MAGNIFICATION 1.11'),
  },
  {
    name: 'fiducial', viewer: 'public', steps: BASIC_STEPS,
    slices: projection({ imager: '0.2\\0.2', ps: '0.25\\0.25', calibrationType: 'FIDUCIAL', calibrationDescription: 'SYNTHETIC BALL' }),
    expect: verified('fiducial', 0.25, 0.25, 'mm · fiducial-calibrated', ' (fiducial-calibrated)', 'SYNTHETIC BALL'),
  },
  // ---- Phase 80.2.1 F1: a size in the patient only for supported cross-sectional images
  {
    name: 'mrPatient', viewer: 'public', steps: BASIC_STEPS,
    slices: S(3, () => ({ sopClass: MR, modality: 'MR', imageType: 'ORIGINAL\\PRIMARY\\M\\ND', ps: '0.8\\0.5' })),
    expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px'),
  },
  { name: 'unknownSopClass', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ sopClass: UNKNOWN_SOP, ps: '0.8\\0.5' })), expect: unavailable('unknownProvenance') },
  { name: 'noSopClass', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ sopClass: null, ps: '0.8\\0.5' })), expect: unavailable('unknownProvenance') },
  { name: 'noModality', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ modality: null, ps: '0.8\\0.5' })), expect: unavailable('unknownProvenance') },
  // Secondary Capture with a full image plane (Image Position / Orientation) and Pixel Spacing.
  { name: 'scPlane', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ sopClass: SC, modality: 'OT', imageType: 'DERIVED\\SECONDARY', ps: '0.8\\0.5' })), expect: unavailable('unknownProvenance') },
  { name: 'ctLocalizer', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ imageType: 'ORIGINAL\\PRIMARY\\LOCALIZER', ps: '0.8\\0.5' })), expect: unavailable('localizer') },
  { name: 'ctNoImageType', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ imageType: null, ps: '0.8\\0.5' })), expect: unavailable('unsupportedImageType') },
  // ---- F4: incomplete calibration provenance (PS3.3 Table 10-10)
  { name: 'geometryNoDescription', viewer: 'public', steps: BASIC_STEPS, slices: projection({ imager: '0.2\\0.2', ps: '0.18\\0.18', calibrationType: 'GEOMETRY' }), expect: unavailable('incompleteCalibration') },
  { name: 'descriptionNoType', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ ps: '0.8\\0.5', calibrationDescription: 'SYNTHETIC' })), expect: unavailable('incompleteCalibration') },
  // ---- F3: tiny spacings, compared relatively (no absolute floor)
  {
    name: 'tinyPatient', viewer: 'public', steps: BASIC_STEPS,
    slices: S(3, () => ({ ps: '1e-4\\1e-4' })),
    expect: verified('patient', 1e-4, 1e-4, 'mm · 0.0001 × 0.0001 mm/px'),
  },
  { name: 'mixedTiny', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '1e-4\\1e-4' }, { ps: '1e-5\\1e-5' }, { ps: '1e-4\\1e-4' }], expect: unavailable('mixedCalibration') },
  // ---- F2: the production guard fails closed on the real page (a label
  // whose text cannot be set hides its layer; a fully guarded paint shows it again)
  {
    name: 'guardFailure', viewer: 'public', steps: [...BASIC_STEPS, 'guard-break', 'guard-recover'],
    slices: CT_PS('0.8\\0.5'),
    expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px'),
  },
  {
    name: 'scannedFilm', viewer: 'public', steps: BASIC_STEPS,
    slices: scanned({ conversionType: 'DF', nominal: '0.3\\0.3' }),
    expect: verified('scannedFilm', 0.3, 0.3, 'mm on scanned film', ' (on scanned film)'),
  },
  {
    name: 'scannedMedia', viewer: 'public', steps: BASIC_STEPS,
    slices: scanned({ conversionType: 'WSD', nominal: '0.3\\0.3' }),
    expect: verified('scannedMedia', 0.3, 0.3, 'mm on scanned media', ' (on scanned media)'),
  },
  {
    name: 'pixels', viewer: 'public', steps: BASIC_STEPS,
    slices: S(3, () => ({})),
    expect: verified('pixel', null, null, 'Not calibrated (pixels)'),
  },
  // Unavailable for the whole volume.
  { name: 'aspectOnly', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ aspect: '1\\2' })), expect: unavailable('aspectRatioOnly') },
  // Two projection images without a position: dwv refuses one of them (a failed
  // item; which one dwv keeps varies from run to run).
  { name: 'projectionStack', viewer: 'public', steps: BASIC_STEPS, slices: projection({ imager: '0.2\\0.3' }, 2), expectInstance: [1, 2], expect: unavailable('incompleteLoad') },
  { name: 'projectionPsOnly', viewer: 'public', steps: BASIC_STEPS, slices: projection({ ps: '0.2\\0.2' }), expect: unavailable('unknownProvenance') },
  { name: 'noPlanePs', viewer: 'public', steps: BASIC_STEPS, slices: S(1, () => ({ ps: '0.5\\0.5', noPlane: true })), expect: unavailable('unknownProvenance') },
  // A complete GEOMETRY statement (with its Type 1C description) on uncorrected spacing.
  { name: 'contradictory', viewer: 'public', steps: BASIC_STEPS, slices: projection({ imager: '0.2\\0.2', ps: '0.2\\0.2', calibrationType: 'GEOMETRY', calibrationDescription: 'SYNTHETIC' }), expect: unavailable('contradictoryCalibration') },
  { name: 'unknownCalibrationType', viewer: 'public', steps: BASIC_STEPS, slices: projection({ imager: '0.2\\0.2', ps: '0.18\\0.18', calibrationType: 'SOMETHING' }), expect: unavailable('unknownProvenance') },
  { name: 'psZero', viewer: 'public', steps: BASIC_STEPS, notDisplayed: true, slices: CT_PS('0\\0.5'), expect: unavailable('invalidSpacing') },
  { name: 'psNegative', viewer: 'public', steps: BASIC_STEPS, slices: CT_PS('-0.8\\0.5'), expect: unavailable('invalidSpacing') },
  { name: 'psInfinity', viewer: 'public', steps: BASIC_STEPS, notDisplayed: true, slices: CT_PS('Infinity\\0.5'), expect: unavailable('invalidSpacing') },
  { name: 'psNaN', viewer: 'public', steps: BASIC_STEPS, notDisplayed: true, slices: CT_PS('abc\\0.5'), expect: unavailable('invalidSpacing') },
  { name: 'psUnit', viewer: 'public', steps: BASIC_STEPS, slices: CT_PS('0.8mm\\0.5'), expect: unavailable('invalidSpacing') },
  { name: 'psOne', viewer: 'public', steps: BASIC_STEPS, slices: CT_PS('0.8'), expect: unavailable('invalidSpacing') },
  { name: 'psThree', viewer: 'public', steps: BASIC_STEPS, slices: CT_PS('0.8\\0.5\\0.3'), expect: unavailable('invalidSpacing') },
  { name: 'multiframe', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '0.5\\0.5', frames: 3 }], expect: unavailable('multiframe') },
  // Mixed / lost metadata (REPORT-80.1 R3/R4): the whole volume.
  { name: 'mixed', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '0.8\\0.5' }, { ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }], expect: unavailable('mixedCalibration') },
  { name: 'mixedReversed', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '0.8\\0.5' }, { ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }], order: [2, 1, 0], expect: unavailable('mixedCalibration') },
  { name: 'mixedFirstOdd', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }, { ps: '0.8\\0.5' }], expect: unavailable('mixedCalibration') },
  // The import splits images with and without Pixel Spacing into parts (never one stack):
  // opening part 1 (images 1 and 3, never 2) is a deliberately selected complete subset.
  { name: 'mixedPresence', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '0.8\\0.5' }, {}, { ps: '0.8\\0.5' }], openPart: 'part 1 of 2', expectInstance: [1, 3], expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px') },
  // dwv merges images with the same (or no) Instance Number: fewer slices than
  // images, and dwv reports errors for them, so the load is not clean. The policy
  // stops at the load errors (before its own per-instance UID check, which the
  // unit and integration tests cover without dwv's error events).
  { name: 'dupInstance', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '0.8\\0.5', instance: 1 }, { ps: '0.8\\0.5', instance: 1 }, { ps: '0.8\\0.5', instance: 2 }], expect: unavailable('loadErrors') },
  { name: 'dupInstanceMixed', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '0.8\\0.5', instance: 1 }, { ps: '0.4\\0.25', instance: 1 }, { ps: '0.8\\0.5', instance: 2 }], expect: unavailable('loadErrors') },
  { name: 'noInstance', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ ps: '0.8\\0.5', instance: null })), expect: unavailable('loadErrors') },
  // A deliberately selected complete subset (one image of a mixed Series).
  { name: 'subset', viewer: 'public', steps: BASIC_STEPS, slices: [{ ps: '0.8\\0.5' }, { ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }], subset: [1], expectInstance: 2, expect: verified('patient', 0.4, 0.25, 'mm · 0.4 × 0.25 mm/px') },
  // Successive loads in one viewer: a new Series replaces the first one.
  {
    name: 'successive', viewer: 'public', steps: [...BASIC_STEPS, 'second-load', 'second-draw', 'second-dialog'],
    slices: CT_PS('0.8\\0.5'),
    expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px'),
    second: { name: 'successive2', slices: projection({ imager: '0.2\\0.3' }), expect: verified('detector', 0.2, 0.3, 'mm at detector plane', ' (detector plane)') },
  },
  // ---- private Series review (mock API, fake sign-in) -----------------------
  {
    name: 'privatePatient', viewer: 'private', dpr: [1, 2],
    steps: [...BASIC_STEPS, 'pending', 'focus-mode', 'focus-dialog', 'vote', 'slice-change', 'slice-back'],
    slices: CT_PS('0.8\\0.5'),
    // Out of order: the last file first, each slower than the next.
    delays: [1500, 1000, 200],
    // The viewer shows the image that arrives first.
    expectInstance: 3,
    expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px'),
  },
  {
    // F5: a drawing made while two requested files are still in flight (the
    // first image is shown, tools enabled): unavailable ("pending") on every
    // surface until every file has completed, then the verified value.
    name: 'privateDrawPending', viewer: 'private', steps: [...BASIC_STEPS, 'pending', 'draw-pending'],
    slices: CT_PS('0.8\\0.5'),
    delays: [0, 6000, 6000],
    expectInstance: 1,
    expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px'),
  },
  {
    name: 'privateFailedFile', viewer: 'private', steps: [...BASIC_STEPS, 'vote'],
    slices: CT_PS('0.8\\0.5'), fail: [1], delays: [0, 0, 600], expectInstance: 1,
    expect: unavailable('incompleteLoad'),
  },
  {
    name: 'privateMixed', viewer: 'private', steps: BASIC_STEPS,
    slices: [{ ps: '0.8\\0.5' }, { ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }], delays: [600, 0, 300], expectInstance: 2,
    expect: unavailable('mixedCalibration'),
  },
  {
    // A Series review is never split: dwv refuses to stack the image without
    // Pixel Spacing with the others ("Only 2 of 3 images of this series are
    // loaded"), a failed item: the volume is incomplete.
    name: 'privateMixedPresence', viewer: 'private', steps: BASIC_STEPS,
    slices: [{ ps: '0.8\\0.5' }, {}, { ps: '0.8\\0.5' }], delays: [0, 300, 600], expectInstance: 1,
    expect: unavailable('incompleteLoad'),
  },
  // ---- Phase 80.2.1 F1.1: Image Type Values 1 and 2 are defined terms
  // (PS3.3 C.7.6.1.1.2); appended so the earlier scenarios keep their UIDs.
  { name: 'ctImageTypeBogus1', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ imageType: 'BOGUS\\PRIMARY\\AXIAL', ps: '0.8\\0.5' })), expect: unavailable('unsupportedImageType') },
  { name: 'ctImageTypeBogus2', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ imageType: 'ORIGINAL\\BOGUS\\AXIAL', ps: '0.8\\0.5' })), expect: unavailable('unsupportedImageType') },
  { name: 'mrImageTypeBogus1', viewer: 'public', steps: BASIC_STEPS, slices: S(3, () => ({ sopClass: MR, modality: 'MR', imageType: 'BOGUS\\PRIMARY\\M', ps: '0.8\\0.5' })), expect: unavailable('unsupportedImageType') },
  {
    name: 'ctDerivedSecondary', viewer: 'public', steps: BASIC_STEPS,
    slices: S(3, () => ({ imageType: 'DERIVED\\SECONDARY\\AXIAL', ps: '0.8\\0.5' })),
    expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px'),
  },
  // ---- Phase 80.3: PET Image Storage (no Image Type Value 3 terms defined)
  {
    name: 'petPatient', viewer: 'public', steps: BASIC_STEPS,
    // Series Date / Time: Type 1 in the PET Series Module (synthetic values).
    slices: S(3, () => ({ sopClass: PET, modality: 'PT', imageType: 'ORIGINAL\\PRIMARY', seriesDate: '20260101', seriesTime: '120000', ps: '0.8\\0.5' })),
    expect: verified('patient', 0.8, 0.5, 'mm · 0.8 × 0.5 mm/px'),
  },
];

/** Every (scenario, DPR) run the manifest requires. */
// Issue #81 Phase 81.4a: ALL_DPR=1,2 runs (and requires) every scenario at each
// of these DPRs. Set it for run.mjs, check.mjs and summarize.mjs alike.
if (process.env.ALL_DPR) for (const s of SCENARIOS) s.dpr = process.env.ALL_DPR.split(',').map(Number);
export const RUNS = SCENARIOS.flatMap((s) => (s.dpr ?? [1]).map((dpr) => ({ scenario: s.name, dpr })));
