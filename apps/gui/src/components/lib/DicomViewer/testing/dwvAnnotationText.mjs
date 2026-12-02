/**
 * Test helper (not bundled): dwv's own label resolution, run in Node by
 * DicomViewer.dwvLabel.spec.ts. Jest cannot load dwv's bundle (ESM with
 * private class methods), so the spec runs this file in a child process.
 * dwv's rendering dependencies (Konva, JSZip, magic-wand-tool) are not
 * used by `Annotation#getText` and are stubbed; dwv itself is the
 * installed version.
 *
 * Input (argv[2]): JSON array of { textExpr, quantification }; a value
 * given as the string "NaN" stands for NaN (JSON has none).
 * Output (stdout): JSON array of { text } or { throws: errorName }.
 */
import { register } from 'node:module';

const STUBBED = ['konva', 'jszip', 'magic-wand-tool'];
register(
  'data:text/javascript,' +
    encodeURIComponent(
      `const stubbed = new Set(${JSON.stringify(STUBBED)});
      export async function resolve(specifier, context, next) {
        if (stubbed.has(specifier)) {
          return { url: 'data:text/javascript,export default {};', shortCircuit: true };
        }
        return next(specifier, context);
      }`
    )
);

const { Annotation } = await import('dwv');

const revive = (quantification) =>
  JSON.parse(JSON.stringify(quantification ?? null), (key, value) =>
    key === 'value' && value === 'NaN' ? NaN : value
  ) ?? undefined;

const cases = JSON.parse(process.argv[2]);
const results = cases.map(({ textExpr, quantification }) => {
  const annotation = new Annotation();
  annotation.textExpr = textExpr;
  annotation.quantification = revive(quantification);
  try {
    return { text: annotation.getText() };
  } catch (error) {
    return { throws: error?.constructor?.name ?? 'Error' };
  }
});
process.stdout.write(JSON.stringify(results));
