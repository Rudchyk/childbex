/**
 * Issues #77/#80: dwv's own resolution of a label expression
 * (`Annotation#getText`, recorded from the installed dwv 0.35.1 in Node by
 * `testing/dwvAnnotationText.mjs`) is never what ChildBEx paints or shows.
 * The label on the image and in the dialog comes from the measurement
 * policy only: for a verified measurement it formats like dwv (four
 * significant digits), with the verified unit; for anything else it reads
 * "Measurement unavailable" and never a size, whatever dwv would print
 * (a size for Pixel Aspect Ratio only, "NaN mm", a raw flag, or a throw).
 * Synthetic metadata only.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  UNAVAILABLE_TEXT,
  canvasLabelText,
  parseLabelExpression,
  readMeasurement,
  verifyVolume,
  type InstanceHeader,
  type VolumeCalibration,
} from './DicomViewer.measurementPolicy';
import { DicomViewerMeasurementDialog } from './DicomViewerMeasurementDialog';

const LINE = { getWorldLength: () => null };
const RECTANGLE = { getWorldSurface: () => null };

interface Case {
  textExpr: string;
  /** JSON-safe; a value "NaN" is NaN in dwv. */
  quantification: unknown;
}
const CASES = {
  length: { textExpr: '{length}', quantification: { length: { value: 25.123456, unit: 'unit.mm' } } },
  custom: {
    textExpr: 'Lesion {length}',
    quantification: { length: { value: 25.123456, unit: 'unit.mm' } },
  },
  surface: { textExpr: '{surface}', quantification: { surface: { value: 5.33912, unit: 'unit.cm2' } } },
  aspectOnly: { textExpr: '{length}', quantification: { length: { value: 86.33, unit: 'unit.mm' } } },
  stringValue: { textExpr: '{length}', quantification: { length: { value: '12', unit: 'unit.mm' } } },
  objectValue: { textExpr: '{length}', quantification: { length: { value: {}, unit: 'unit.mm' } } },
  nullValue: { textExpr: '{length}', quantification: { length: { value: null, unit: 'unit.mm' } } },
  nanValue: { textExpr: '{length}', quantification: { length: { value: 'NaN', unit: 'unit.mm' } } },
  noEntry: { textExpr: '{length}', quantification: {} },
  junk: { textExpr: '{length}', quantification: 'junk' },
} satisfies Record<string, Case>;
type CaseName = keyof typeof CASES;

/** What dwv's `getText` did for each case: its text, or the error it threw. */
let dwvText: Record<CaseName, { text?: string; throws?: string }>;
beforeAll(() => {
  const names = Object.keys(CASES) as CaseName[];
  const output = execFileSync(
    process.execPath,
    [join(__dirname, 'testing', 'dwvAnnotationText.mjs'), JSON.stringify(names.map((n) => CASES[n]))],
    { encoding: 'utf8', timeout: 60_000 }
  );
  const results = JSON.parse(output) as { text?: string; throws?: string }[];
  dwvText = Object.fromEntries(names.map((name, i) => [name, results[i]])) as typeof dwvText;
}, 60_000);

/** A dwv annotation on `uid-1` whose own label resolution is dwv's. */
const annotation = (name: CaseName) => {
  const { quantification, textExpr } = CASES[name];
  const revived = JSON.parse(JSON.stringify(quantification), (key, value) =>
    key === 'value' && value === 'NaN' ? NaN : value
  );
  return {
    mathShape: name === 'surface' ? RECTANGLE : LINE,
    quantification: revived,
    referencedSopInstanceUID: 'uid-1',
    textExpr,
    getText: jest.fn(() => {
      const result = dwvText[name];
      if (result.throws) throw new TypeError(`dwv threw ${result.throws}`);
      return result.text as string;
    }),
  };
};

const LOADED = {
  expected: 1,
  stored: 1,
  failed: 0,
  errorEvents: 0,
  storedWithErrors: 0,
  unattributedErrors: 0,
  gaveUp: false,
  ended: true,
  settled: true,
};
const volumeOf = (header: InstanceHeader, dwvSpacing: { x: number; y: number }) =>
  verifyVolume({
    load: LOADED,
    instances: [{ sopInstanceUid: ['uid-1'], rows: ['64'], columns: ['64'], ...header }],
    sliceUids: ['uid-1'],
    dwvSpacing,
    dwvLengthUnit: 'unit.mm',
  });
const CALIBRATED = volumeOf(
  {
    // A synthetic single-frame CT cross-sectional image (Issue #80 F1).
    sopClassUid: ['1.2.840.10008.5.1.4.1.1.2'],
    modality: ['CT'],
    imageType: ['ORIGINAL', 'PRIMARY', 'AXIAL'],
    pixelSpacing: ['0.5', '0.5'],
    imageOrientation: ['1', '0', '0', '0', '1', '0'],
    imagePosition: ['0', '0', '0'],
  },
  { x: 0.5, y: 0.5 }
);
/** dwv takes Pixel Aspect Ratio alone as a spacing in mm. */
const ASPECT_ONLY = volumeOf({ pixelAspectRatio: ['1', '1'] }, { x: 1, y: 1 });
/** Pixel Spacing in the header, but dwv measured with another spacing. */
const MISMATCHED = volumeOf(
  {
    // A synthetic single-frame CT cross-sectional image (Issue #80 F1).
    sopClassUid: ['1.2.840.10008.5.1.4.1.1.2'],
    modality: ['CT'],
    imageType: ['ORIGINAL', 'PRIMARY', 'AXIAL'],
    pixelSpacing: ['0.5', '0.5'],
    imageOrientation: ['1', '0', '0', '0', '1', '0'],
    imagePosition: ['0', '0', '0'],
  },
  { x: 0.7, y: 0.7 }
);

const showDialog = (name: CaseName, volume: VolumeCalibration) => {
  const target = annotation(name);
  const readout = readMeasurement(target, volume);
  const label = parseLabelExpression(target.textExpr, readout.kind);
  const labelText = canvasLabelText(readout, label);
  render(
    <DicomViewerMeasurementDialog
      readout={readout}
      labelExpression={target.textExpr}
      labelText={labelText}
      noteLines={label.noteLines}
      onClose={jest.fn()}
      onSaveLabel={jest.fn()}
    />
  );
  return { target, readout, labelText, view: within(screen.getByTestId('measurement-dialog')) };
};
/** Any size in mm or cm² (a value with a unit), anywhere in the dialog. */
const SIZE = /\d\s*(mm|cm²|cm2)\b|NaN/;

describe('dwv’s own label resolution (dwv 0.35.1, recorded)', () => {
  it('resolves {length} / {surface} with four significant digits', () => {
    expect(dwvText.length).toEqual({ text: '25.12 mm' });
    expect(dwvText.custom).toEqual({ text: 'Lesion 25.12 mm' });
    expect(dwvText.surface).toEqual({ text: '5.339 cm²' });
    expect(dwvText.aspectOnly).toEqual({ text: '86.33 mm' });
  });

  it('throws for a non-numeric value, prints NaN, or leaves the flag', () => {
    expect(dwvText.stringValue.throws).toBeTruthy();
    expect(dwvText.objectValue.throws).toBeTruthy();
    expect(dwvText.nanValue).toEqual({ text: 'NaN mm' });
    expect(dwvText.nullValue).toEqual({ text: '{length}' });
    expect(dwvText.noEntry).toEqual({ text: '{length}' });
    expect(dwvText.junk).toEqual({ text: '{length}' });
  });
});

describe('The policy’s label, never dwv’s', () => {
  it('a verified measurement formats like dwv, with the verified unit', () => {
    expect(CALIBRATED.status).toBe('verified');
    const { target, view, labelText } = showDialog('custom', CALIBRATED);
    expect(view.getByTestId('measurement-value').textContent).toBe('25.12 mm');
    // The user's text is a note on its own line, not part of the value.
    expect(labelText).toBe('25.12 mm\nNote: Lesion');
    expect(view.getByTestId('measurement-label-text').textContent).toBe(labelText);
    expect(view.getByTestId('measurement-calibration').dataset.level).toBe('patient');
    expect(view.getByRole('button', { name: 'Copy' })).toHaveProperty('disabled', false);
    expect(target.getText).not.toHaveBeenCalled();
  });

  it('agrees with dwv’s digits for an area', () => {
    const { labelText } = showDialog('surface', CALIBRATED);
    expect(labelText).toBe(dwvText.surface.text);
  });

  it.each([
    ['Pixel Aspect Ratio only', 'aspectOnly', ASPECT_ONLY],
    ['a calibration dwv did not measure with', 'length', MISMATCHED],
    ['a non-numeric value (dwv’s label throws)', 'stringValue', CALIBRATED],
    ['an object value (dwv’s label throws)', 'objectValue', CALIBRATED],
    ['NaN (dwv’s label reads “NaN mm”)', 'nanValue', CALIBRATED],
    ['no value', 'nullValue', CALIBRATED],
    ['no quantification entry', 'noEntry', CALIBRATED],
    ['a malformed quantification', 'junk', CALIBRATED],
  ] as const)('%s: unavailable, no size, no calibration badge, nothing to copy', (_, name, volume) => {
    const { target, readout, labelText, view } = showDialog(name, volume);
    expect(readout.available).toBe(false);
    expect(labelText).toBe(UNAVAILABLE_TEXT);
    expect(labelText).not.toBe(dwvText[name].text);
    expect(view.getByTestId('measurement-unavailable')).toBeTruthy();
    expect(view.queryByTestId('measurement-value')).toBeNull();
    expect(view.queryByTestId('measurement-calibration')).toBeNull();
    expect(view.getByTestId('measurement-label-text').textContent).toBe(UNAVAILABLE_TEXT);
    // dwv's label is never resolved (it may throw, or state a wrong size).
    expect(target.getText).not.toHaveBeenCalled();
    expect(screen.getByTestId('measurement-dialog').textContent).not.toMatch(SIZE);
    expect(view.getByRole('button', { name: 'Copy' })).toHaveProperty('disabled', true);
  });

  it('keeps the original expression in the explicit label editor', () => {
    const { view } = showDialog('aspectOnly', ASPECT_ONLY);
    fireEvent.click(view.getByRole('button', { name: 'Edit label' }));
    const input = view.getByTestId('measurement-label-input') as HTMLInputElement;
    expect(input.value).toBe('{length}');
  });
});
