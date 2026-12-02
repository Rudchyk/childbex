/**
 * Issue #77 (audit): the label on the image is dwv's resolution of the
 * label expression with the measured value. It is recorded here from the
 * installed dwv itself (`Annotation#getText`, run in Node by
 * `testing/dwvAnnotationText.mjs`), and the dialog must never present it
 * as a measurement unless the measurement itself was verified: not for
 * Pixel Aspect Ratio only, a calibration dwv did not measure with, or a
 * malformed value (for which dwv's resolution throws or prints NaN).
 * Synthetic metadata only.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  measurementLabel,
  readMeasurement,
  type AnnotatedImage,
} from './DicomViewer.measurement';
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

/** A dwv annotation whose label resolves exactly as dwv's did. */
const annotation = (name: CaseName) => {
  const { quantification } = CASES[name];
  const revived = JSON.parse(JSON.stringify(quantification), (key, value) =>
    key === 'value' && value === 'NaN' ? NaN : value
  );
  return {
    mathShape: name === 'surface' ? RECTANGLE : LINE,
    quantification: revived,
    getText: jest.fn(() => {
      const result = dwvText[name];
      if (result.throws) throw new TypeError(`dwv threw ${result.throws}`);
      return result.text as string;
    }),
  };
};

const meta = (elements: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(elements).map(([tag, value]) => [tag, { value }]));
const CALIBRATED: AnnotatedImage = {
  meta: meta({ '00080018': ['uid-1'], '00280030': ['0.5', '0.5'] }),
  imageUid: 'uid-1',
  spacing2D: { x: 0.5, y: 0.5 },
  lengthUnit: 'unit.mm',
};
/** dwv takes Pixel Aspect Ratio alone as a spacing in mm. */
const ASPECT_ONLY: AnnotatedImage = {
  meta: meta({ '00080018': ['uid-1'], '00280034': ['1', '1'] }),
  imageUid: 'uid-1',
  spacing2D: { x: 1, y: 1 },
  lengthUnit: 'unit.mm',
};
/** Pixel Spacing in the header, but dwv measured with another spacing. */
const MISMATCHED: AnnotatedImage = { ...CALIBRATED, spacing2D: { x: 0.7, y: 0.7 } };

const showDialog = (name: CaseName, image: AnnotatedImage) => {
  const target = annotation(name);
  const readout = readMeasurement(target, image);
  const label = measurementLabel(target, readout);
  render(
    <DicomViewerMeasurementDialog
      readout={readout}
      labelExpression={CASES[name].textExpr}
      label={label}
      onClose={jest.fn()}
      onSaveLabel={jest.fn()}
    />
  );
  return { target, readout, view: within(screen.getByTestId('measurement-dialog')) };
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

describe('Measurement dialog with dwv’s labels', () => {
  it('a verified measurement shows dwv’s label beside it', () => {
    const { view } = showDialog('custom', CALIBRATED);
    expect(view.getByTestId('measurement-value').textContent).toBe('25.12 mm');
    expect(view.getByTestId('measurement-label').textContent).toContain('Lesion 25.12 mm');
    expect(view.getByTestId('measurement-calibration').dataset.level).toBe('patient');
    expect(view.getByRole('button', { name: 'Copy' })).toHaveProperty('disabled', false);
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
  ] as const)('%s: unavailable, no size, no calibration badge, nothing to copy', (_, name, image) => {
    const { target, readout, view } = showDialog(name, image);
    expect(readout.available).toBe(false);
    expect(view.getByTestId('measurement-unavailable')).toBeTruthy();
    expect(view.queryByTestId('measurement-value')).toBeNull();
    expect(view.queryByTestId('measurement-calibration')).toBeNull();
    expect(view.getByTestId('measurement-label').dataset.state).toBe('unverified');
    // dwv's label is not even resolved (it may throw, or state a wrong size).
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
