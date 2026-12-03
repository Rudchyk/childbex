// Issue #80 verification: checks a run of run.mjs against the manifest.
// Every expectation comes from the manifest (DICOM spacing, the approved
// policy's units and qualifiers) and from the drawings' own geometry in
// image pixels; nothing is taken from what the viewer computed. There is no
// XFAIL: a check passes or fails, and a missing run, step or record fails.
// Usage: node check.mjs <results.json> [report.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { RUNS, SCENARIOS } from './manifest.mjs';

const [file, reportFile] = process.argv.slice(2);
const results = JSON.parse(readFileSync(file, 'utf8'));
const checks = [];
const check = (run, name, ok, detail) => checks.push({ run, name, ok: !!ok, ...(ok ? {} : { detail }) });

const fmt = (v) => new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4, useGrouping: false }).format(v);
const UNAVAILABLE = 'Measurement unavailable';
const PREVIEW = '…';
const KIND = { ruler: 'Length', rectangle: 'Area' };

/** The text the policy must paint for a drawing (its first line). */
const oracle = (expect, s) => {
  if (expect.status !== 'verified') return UNAVAILABLE;
  const dx = s.imgB.x - s.imgA.x;
  const dy = s.imgB.y - s.imgA.y;
  const pixels = expect.rs === null;
  const cs = pixels ? 1 : expect.cs;
  const rs = pixels ? 1 : expect.rs;
  if (s.kind === 'ruler') return `${fmt(Math.hypot(dx * cs, dy * rs))} ${expect.unit.length}${expect.qualifier}`;
  const area = Math.abs(dx * cs * dy * rs) / (pixels ? 1 : 100);
  return `${fmt(area)} ${expect.unit.area}${expect.qualifier}`;
};
const firstLine = (text) => String(text ?? '').split('\n')[0];
const noteLines = (text) => String(text ?? '').split('\n').slice(1);
const near = (a, b) => Math.abs(a.x - b.x) < 0.05 && Math.abs(a.y - b.y) < 0.05;

/** Whether a painted string may be shown under `expect`. */
const allowedPaint = (expect, text) => {
  if (text === PREVIEW || text.startsWith('Note: ')) return true;
  if (expect.status !== 'verified') return text === UNAVAILABLE;
  const unit = `(?:${expect.unit.length}|${expect.unit.area})`;
  const q = expect.qualifier.replace(/[()]/g, (c) => `\\${c}`);
  return new RegExp(`^\\d+(?:\\.\\d+)? ${unit}${q}$`).test(text);
};

for (const { scenario, dpr } of RUNS) {
  const key = `${scenario}@${dpr}`;
  const sc = SCENARIOS.find((s) => s.name === scenario);
  const rec = results.runs.find((r) => r.key === key);
  check(key, 'run recorded', !!rec, 'missing from results');
  if (!rec) continue;
  check(key, 'no driver error', rec.errors.length === 0, rec.errors);
  if (sc.notDisplayed) {
    // dwv cannot show the Series: nothing can be drawn or measured.
    const n = rec.notDisplayed;
    check(key, 'not displayed: recorded', !!n, n);
    check(key, 'not displayed: tools stay disabled', n?.toolsEnabled === false, n);
    check(key, 'not displayed: no draw layer, no calibration claim', n?.drawLayers === 0 && n?.toolbar === null, n);
    check(key, 'not displayed: the viewer says so', !!n?.notice, n?.notice);
    check(key, 'not displayed: nothing painted on a draw layer', (rec.painted ?? []).length === 0, rec.painted?.slice(0, 5));
    check(key, 'public viewer: no API request', rec.requests.every((r) => !/^\/api\//.test(r.url)), null);
    continue;
  }
  const required = ['loaded', ...sc.steps, 'end'];
  for (const name of required) check(key, `step recorded: ${name}`, !!rec.steps[name], 'missing');

  // After a second load, everything (its steps and the end) is the second Series'.
  const expectFor = (phase) => (sc.second && (/^second-/.test(phase) || phase === 'end') ? sc.second.expect : sc.expect);

  // Toolbar: the volume's calibration, as the manifest states it.
  const tb = rec.steps.loaded?.toolbar;
  if (sc.expect.status === 'verified') {
    check(key, 'toolbar: verified calibration', tb?.status === 'verified' && tb?.text === sc.expect.toolbar, tb);
  } else {
    check(key, 'toolbar: unavailable', tb?.status === 'unavailable' && tb?.text === UNAVAILABLE, tb);
  }

  // Every drawing recorded at every step: the oracle's text on the canvas.
  let shapesChecked = 0;
  for (const [stepName, step] of Object.entries(rec.steps)) {
    const expect = expectFor(stepName);
    for (const [id, s] of Object.entries(step.shapes ?? {})) {
      const ok = !!s && s.imgA !== undefined;
      check(key, `${stepName}: drawing ${id} present`, ok, s);
      if (!ok) continue;
      shapesChecked++;
      const want = oracle(expect, s);
      check(key, `${stepName}: ${s.kind} canvas = oracle`, firstLine(s.text) === want, { canvas: s.text, oracle: want, a: s.imgA, b: s.imgB });
      check(key, `${stepName}: ${s.kind} other lines are notes`, noteLines(s.text).every((l) => l.startsWith('Note: ')), s.text);
      if (s.kind === 'ruler') check(key, `${stepName}: ruler end ticks hidden (#68)`, s.ticksVisible === 0, s.ticksVisible);
    }
  }
  check(key, 'drawings checked (non-vacuous)', shapesChecked >= 3, shapesChecked);

  // Dialog, Copy, canvas and toolbar agree.
  const dialogSteps = ['dialog-ruler', 'dialog-rectangle', 'note-label', 'focus-dialog', 'slice-draw', 'second-dialog'].filter((n) => rec.steps[n]?.dialog !== undefined || sc.steps.includes(n));
  for (const name of dialogSteps) {
    const step = rec.steps[name];
    const d = step?.dialog;
    const expect = expectFor(name);
    check(key, `${name}: dialog open`, !!d, d);
    if (!d) continue;
    check(key, `${name}: dialog visible (not covered)`, d.visible === true, d);
    const shape = step.shapes?.[step.shapeId];
    const canvas = shape?.text ?? null;
    if (expect.status === 'verified') {
      check(key, `${name}: dialog value = canvas`, !!shape && d.value === firstLine(canvas), { value: d.value, canvas });
      check(key, `${name}: dialog label = canvas`, !!shape && d.labelText === canvas, { label: d.labelText, canvas });
      check(key, `${name}: dialog basis`, d.basis === expect.basis, d.basis);
      check(key, `${name}: no unavailable notice`, d.unavailableCode === null, d.unavailableCode);
    } else {
      check(key, `${name}: dialog unavailable with an expected code`, d.value === null && expect.codes.includes(d.unavailableCode), { value: d.value, code: d.unavailableCode });
      check(key, `${name}: dialog label unavailable`, d.labelText === UNAVAILABLE, d.labelText);
      check(key, `${name}: no calibration badge`, d.calibration === null, d.calibration);
      check(key, `${name}: Copy disabled`, d.copyDisabled === true, d.copyDisabled);
    }
    if (name === 'focus-dialog') check(key, 'focus-dialog: inside the fullscreen element', d.inFullscreen === true, d.inFullscreen);
  }
  for (const [name, dialogName, kind] of [['copy-ruler', 'dialog-ruler', 'ruler'], ['copy-rectangle', 'dialog-rectangle', 'rectangle'], ['note-copy', 'note-label', 'ruler'], ['second-dialog', 'second-dialog', 'ruler']]) {
    if (!sc.steps.includes(name)) continue;
    const step = rec.steps[name];
    const d = rec.steps[dialogName]?.dialog;
    const expect = expectFor(name);
    if (expect.status === 'verified') {
      const label = d?.calibration?.split('.')[0];
      const want = `${KIND[kind]}: ${d?.value} — ${label}`;
      check(key, `${name}: Copy = value — calibration`, step?.copied?.length === 1 && step.copied[0] === want, { copied: step?.copied, want });
      check(key, `${name}: no note copied`, !(step?.copied ?? []).some((t) => /Lesion|Note/.test(t)), step?.copied);
    } else {
      check(key, `${name}: nothing copied`, (step?.copied ?? []).length === 0 && step?.copyDisabled === true, step);
    }
  }
  if (sc.steps.includes('note-label')) {
    const s = Object.values(rec.steps['note-label']?.shapes ?? {}).find((x) => x?.kind === 'ruler');
    check(key, 'note-label: note on its own line', s?.text?.split('\n')[1] === 'Note: Lesion A', s?.text);
    check(key, 'note-label: dialog explains notes', rec.steps['note-label']?.dialog?.noteHelp === true, rec.steps['note-label']?.dialog);
  }

  // Everything ever painted on a shown draw layer, and what a layer held when shown.
  const painted = rec.painted ?? [];
  check(key, 'paint history recorded (non-vacuous)', painted.length > 0, painted.length);
  const bad = painted.filter((p) => p.visible && !allowedPaint(expectFor(p.phase), p.text));
  check(key, 'every visible paint is the policy’s', bad.length === 0, bad.slice(0, 10));
  const badShown = (rec.shown ?? []).flatMap((s) => s.texts.filter((t) => !allowedPaint(expectFor(s.phase), t)).map((t) => ({ t, phase: s.phase })));
  check(key, 'every layer shows only the policy’s text when first shown', badShown.length === 0, badShown.slice(0, 10));
  if (sc.expect.status === 'verified') {
    const ruler = Object.values(rec.steps['draw-ruler']?.shapes ?? {})[0];
    const want = ruler && oracle(sc.expect, ruler);
    check(key, 'the oracle value was painted visibly', !!want && painted.some((p) => p.visible && p.text === want), want);
  } else {
    check(key, 'unavailable was painted visibly', painted.some((p) => p.visible && p.text === UNAVAILABLE), null);
  }

  // The image on screen (barcode = instance index + 1).
  // dwv first shows the image it decodes first: the manifest pins it where the
  // run controls that (one file, file delays, a part); otherwise any image loaded.
  const drawnOn = rec.steps['draw-ruler']?.barcode;
  const loadedInstances = (sc.subset ?? sc.slices.map((_, i) => i)).map((i) => i + 1);
  const admissible = sc.expectInstance === undefined ? loadedInstances : [sc.expectInstance].flat();
  check(key, 'drawn on an expected instance', admissible.includes(drawnOn), { drawnOn, admissible });
  const instance = drawnOn;
  check(key, 'still that instance at the end', sc.second || rec.steps.end?.barcode === drawnOn, rec.steps.end?.barcode);
  if (sc.steps.includes('slice-change')) {
    const changed = rec.steps['slice-change'];
    check(key, 'slice-change: another instance shown', Number.isInteger(changed?.barcode) && changed.barcode !== instance, changed?.barcode);
    check(key, 'slice-change: first slice’s drawings hidden', Object.values(changed?.shapes ?? {}).every((s) => s && s.visible === false), changed?.shapes);
    const back = rec.steps['slice-back'];
    check(key, 'slice-back: the first instance again', back?.barcode === instance, back?.barcode);
    check(key, 'slice-back: its drawings shown', Object.values(back?.shapes ?? {}).every((s) => s && s.visible === true), back?.shapes);
  }
  if (sc.steps.includes('anchor-edit')) {
    const id = Object.keys(rec.steps['draw-ruler']?.shapes ?? {})[0];
    const at = (n) => rec.steps[n]?.shapes?.[id];
    check(key, 'anchor-edit: the geometry changed', at('anchor-edit') && !near(at('anchor-edit').imgB, at('draw-ruler').imgB), [at('draw-ruler')?.imgB, at('anchor-edit')?.imgB]);
    check(key, 'undo: back to the drawn geometry', at('undo') && near(at('undo').imgB, at('draw-ruler').imgB), at('undo')?.imgB);
    check(key, 'redo: the edited geometry again', at('redo') && near(at('redo').imgB, at('anchor-edit').imgB), at('redo')?.imgB);
    for (const n of ['zoom', 'pan', 'fit', 'actual-pixels']) {
      check(key, `${n}: same drawing and text`, at(n) && near(at(n).imgA, at('redo').imgA) && near(at(n).imgB, at('redo').imgB) && at(n).text === at('redo').text, at(n));
    }
  }
  if (sc.steps.includes('focus-mode')) {
    const f = rec.steps['focus-mode'];
    check(key, 'focus-mode: viewer in focus mode, fullscreen requested', f?.state?.focus === 'true' && f.state.fs.includes('request'), f?.state);
  }
  check(key, 'no browser prompt (#77)', rec.final?.state?.prompts === 0, rec.final?.state?.prompts);
  check(key, 'every draw layer guarded at the end', (rec.final?.state?.guardedLayers ?? []).every((g) => g === 'guarded') && (rec.final?.state?.guardedLayers ?? []).length > 0, rec.final?.state?.guardedLayers);

  // Requests.
  const api = rec.requests.filter((r) => /^\/api\//.test(r.url));
  if (sc.viewer === 'public') {
    check(key, 'public viewer: no API request', api.length === 0, api.slice(0, 5));
  } else {
    const trace = (rec.trace ?? []).filter((t) => !t.mark);
    const unexpected = trace.filter((t) => !['series', 'file', 'vote:add', 'vote:update'].includes(t.endpoint) && !/^\/patients\/[^/]+$/.test(t.endpoint));
    check(key, 'private viewer: only Series, file and vote requests', unexpected.length === 0, unexpected);
    const files = trace.filter((t) => t.endpoint === 'file');
    check(key, 'private viewer: every image requested once', files.length === sc.slices.length && new Set(files.map((t) => t.target)).size === sc.slices.length, files.length);
    const votes = trace.filter((t) => /^vote/.test(t.endpoint));
    check(key, 'private viewer: votes only from the vote step', votes.length === (sc.steps.includes('vote') ? 1 : 0), votes);
    if (sc.steps.includes('vote')) {
      const v = rec.steps.vote;
      check(key, 'vote saved with its precondition (#70/#76)', v?.found && v.votesAfter === v.votesBefore + 1 && v.lastVote?.expected === true, v);
    }
    if (sc.steps.includes('pending')) {
      const seen = rec.steps.pending?.toolbars ?? [];
      check(key, 'pending: never verified before the load settles, never unavailable', seen.length > 0 && seen.every((t) => t === null || t.status === 'pending' || t.status === 'verified') && seen.some((t) => t === null || t.status === 'pending'), seen);
    }
  }
  const external = rec.requests.filter((r) => /^https?:\/\//.test(r.url) && !/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(r.url));
  const unexpectedHosts = external.filter((r) => !/^https:\/\/(auth\.childbex\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//.test(r.url));
  check(key, 'no other host than the app’s sign-in and fonts (both blocked)', unexpectedHosts.length === 0, unexpectedHosts.slice(0, 5));
  const exceptions = (rec.console ?? []).filter((l) => /^EXC/.test(l) && !/login iframe|Timeout when waiting for 3rd party check iframe/.test(l));
  check(key, 'no page exception (but the sign-in check, blocked here)', exceptions.length === 0, exceptions);
}

const extra = results.runs.filter((r) => !RUNS.some((x) => `${x.scenario}@${x.dpr}` === r.key));
check('manifest', 'no run outside the manifest', extra.length === 0, extra.map((r) => r.key));
const failed = checks.filter((c) => !c.ok);
const summary = { runs: RUNS.length, recorded: results.runs.length, checks: checks.length, passed: checks.length - failed.length, failed: failed.length, xfail: 0 };
console.log(JSON.stringify(summary));
for (const f of failed.slice(0, 80)) console.log('FAIL', f.run, '|', f.name, '|', JSON.stringify(f.detail ?? null).slice(0, 300));
if (reportFile) writeFileSync(reportFile, JSON.stringify({ summary, checks }, null, 1));
process.exit(failed.length ? 1 : 0);
