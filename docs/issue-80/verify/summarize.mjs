// Issue #80 verification: the sanitized per-run summary of a run of
// run.mjs and its check report (no image data, no page paths; synthetic
// fixtures only). Usage: node summarize.mjs <results.json> <report.json> <summary.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { SCENARIOS } from './manifest.mjs';

const [resultsFile, reportFile, outFile] = process.argv.slice(2);
const results = JSON.parse(readFileSync(resultsFile, 'utf8'));
const report = JSON.parse(readFileSync(reportFile, 'utf8'));

const expected = (e) => (e.status === 'verified' ? `verified: ${e.toolbar}` : `unavailable: ${e.codes.join(' | ')}`);
const runs = results.runs.map((rec) => {
  const sc = SCENARIOS.find((s) => s.name === rec.scenario);
  const checks = report.checks.filter((c) => c.run === rec.key);
  const ruler = Object.values(rec.steps['draw-ruler']?.shapes ?? {})[0];
  const dialog = rec.steps['dialog-ruler']?.dialog;
  const labels = rec.labels ?? [];
  return {
    run: rec.key,
    viewer: rec.viewer,
    expected: expected(sc.expect),
    notDisplayed: !!sc.notDisplayed,
    toolbar: rec.steps.loaded?.toolbar ?? null,
    rulerOnCanvas: ruler?.text ?? null,
    dialog: dialog ? { value: dialog.value, code: dialog.unavailableCode, basis: dialog.basis, calibration: dialog.calibration } : null,
    copied: { ruler: rec.steps['copy-ruler']?.copied ?? null, rectangle: rec.steps['copy-rectangle']?.copied ?? null },
    instanceDrawnOn: rec.steps['draw-ruler']?.barcode ?? null,
    steps: Object.keys(rec.steps),
    paints: rec.painted?.length ?? 0,
    visiblePaints: (rec.painted ?? []).filter((p) => p.visible).length,
    labelPaintsChecked: labels.filter((l) => l.visible && !l.error).length,
    filesCompleted: rec.viewer === 'private' ? (rec.files ?? []).length : null,
    ...(rec.steps['draw-pending'] ? { drawPending: rec.steps['draw-pending'] } : {}),
    ...(rec.steps['guard-break'] ? { guardBreak: rec.steps['guard-break'].layer, guardRecover: rec.steps['guard-recover']?.layer } : {}),
    checks: checks.length,
    failed: checks.filter((c) => !c.ok).length,
    driverErrors: rec.errors.length,
  };
});
writeFileSync(outFile, `${JSON.stringify({ started: results.started, finished: results.finished, summary: report.summary, runs }, null, 1)}\n`);
console.log(outFile, runs.length);
