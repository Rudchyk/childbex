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
// Phase 80.3: a headed run (real DPR, the browser's real Fullscreen API).
const headed = results.headed === true;
const fsKind = headed ? 'real fullscreen' : 'emulated fullscreen';
const checks = [];
const check = (run, name, ok, detail) => checks.push({ run, name, ok: !!ok, ...(ok ? {} : { detail }) });

const fmt = (v) => new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4, useGrouping: false }).format(v);
const UNAVAILABLE = 'Measurement unavailable';
const PREVIEW = '…';
const KIND = { ruler: 'Length', rectangle: 'Area' };

/** The text the policy must paint for a drawing (its first line). */
const oracle = (expect, s) => {
  if (expect.status !== 'verified') return UNAVAILABLE;
  // No geometry recorded: no value can be expected (the check then fails).
  if (!s?.imgA || !s?.imgB) return null;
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
  // A drawing made while requested files are in flight: pending (F5).
  const PENDING = { status: 'unavailable', codes: ['pending'] };
  const expectFor = (phase) =>
    phase === 'draw-pending' ? PENDING : sc.second && (/^second-/.test(phase) || phase === 'end') ? sc.second.expect : sc.expect;
  // While waiting for the load to complete: still pending, or (once every
  // file completed and the volume verified) the verified value.
  const pendingWait = (phase) => phase === 'pending-wait';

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
      check(key, `${name}: dialog value = oracle (numeric)`, !!shape && d.value === oracle(expect, shape), { value: d.value, oracle: shape && oracle(expect, shape) });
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
    if (name === 'focus-dialog') check(key, `focus-dialog (${fsKind}): inside the fullscreen element`, d.inFullscreen === true, d.inFullscreen);
  }
  // Copy: the oracle's value, the manifest's calibration label and its
  // limitation (F4), for the Ruler and the Rectangle of every scenario.
  for (const [name, dialogName, kind] of [['copy-ruler', 'dialog-ruler', 'ruler'], ['copy-rectangle', 'dialog-rectangle', 'rectangle'], ['note-copy', 'note-label', 'ruler'], ['second-dialog', 'second-dialog', 'ruler']]) {
    if (!sc.steps.includes(name)) continue;
    const step = rec.steps[name];
    const dialogStep = rec.steps[dialogName];
    const shape = dialogStep?.shapes?.[dialogStep?.shapeId];
    const expect = expectFor(name);
    if (expect.status === 'verified') {
      const value = shape && oracle(expect, shape);
      const want = `${KIND[kind]}: ${value} — ${expect.copyLabel}${expect.copyLimitation ? `. ${expect.copyLimitation}` : ''}`;
      check(key, `${name}: Copy = oracle value — calibration. limitation`, !!shape && step?.copied?.length === 1 && step.copied[0] === want, { copied: step?.copied, want });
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
  const bad = painted.filter((p) => p.visible && !allowedPaint(expectFor(p.phase), p.text) && !(pendingWait(p.phase) && (allowedPaint(PENDING, p.text) || allowedPaint(sc.expect, p.text))));
  check(key, 'every visible paint is the policy’s', bad.length === 0, bad.slice(0, 10));
  const badShown = (rec.shown ?? []).flatMap((s) => s.texts.filter((t) => !allowedPaint(expectFor(s.phase), t) && !(pendingWait(s.phase) && (allowedPaint(PENDING, t) || allowedPaint(sc.expect, t)))).map((t) => ({ t, phase: s.phase })));

  // F5: every Ruler / Rectangle label Konva painted visibly, checked
  // numerically against the oracle of its drawing's geometry at that paint
  // (not only its format). A drawing still being drawn shows the preview.
  const labels = rec.labels ?? [];
  check(key, 'label recorder: no error', labels.every((l) => !l.error), labels.filter((l) => l.error).slice(0, 3));
  const visibleLabels = labels.filter((l) => l.visible && !l.error);
  const labelOk = (l) => {
    const line = firstLine(l.text);
    if (!noteLines(l.text).every((n) => n.startsWith('Note: '))) return false;
    if (!l.committed && line === PREVIEW) return true;
    const want = [expectFor(l.phase), ...(pendingWait(l.phase) ? [PENDING, sc.expect] : [])].map((e) => oracle(e, l));
    return want.includes(line);
  };
  const badLabels = visibleLabels.filter((l) => !labelOk(l));
  check(key, 'every visible label paint = oracle of its geometry (numeric)', badLabels.length === 0, badLabels.slice(0, 6).map((l) => ({ phase: l.phase, kind: l.kind, text: l.text, oracle: oracle(expectFor(l.phase), l), a: l.imgA, b: l.imgB })));
  const committedVisible = visibleLabels.filter((l) => l.committed);
  check(key, 'visible committed label paints checked (non-vacuous)', committedVisible.length >= 2, committedVisible.length);

  // F5: pending against the actual completion of every requested file.
  if (sc.viewer === 'private') {
    const files = rec.files ?? [];
    check(key, 'pending: every requested file completed (XHR loadend)', files.length === sc.slices.length, files.length);
    const lastDone = Math.max(...files.map((f) => f.t));
    const log = rec.toolbarLog ?? [];
    const early = log.filter((e) => e.t < lastDone);
    check(key, 'pending: no calibration claimed before every file completed', early.every((e) => e.status === null || e.status === 'pending' || e.status === 'unavailable') && early.every((e) => e.status !== 'verified'), early);
    check(key, 'pending: verified only once every file completed', log.filter((e) => e.status === 'verified').every((e) => e.t >= lastDone && e.filesDone === sc.slices.length), log.filter((e) => e.status === 'verified').slice(0, 3));
    const earlyLabels = visibleLabels.filter((l) => l.t < lastDone && l.committed);
    check(key, 'pending: no measurement value painted before every file completed', earlyLabels.every((l) => firstLine(l.text) === UNAVAILABLE), earlyLabels.slice(0, 5));
    if (sc.steps.includes('pending')) {
      // The toolbar is set up only after dwv's loadend: while files are in
      // flight it is absent (null), never a calibration.
      const firstDone = Math.min(...files.map((f) => f.t));
      check(key, 'pending: a real in-flight window (first file done ≥ 500 ms before the last)', lastDone - firstDone >= 500, { firstDone, lastDone });
      check(key, 'pending: toolbar observed during that window, no calibration in it', early.length > 0 && early.every((e) => e.status === null || e.status === 'pending'), early);
      if (sc.expect.status === 'verified') {
        check(key, 'pending: never unavailable on the way to verified', !log.some((e) => e.status === 'unavailable'), log);
        check(key, 'pending: verified at the end', log.at(-1)?.status === 'verified', log.at(-1));
      }
    }
  }
  if (sc.steps.includes('draw-pending')) {
    // The viewer sets up its tools only after dwv's loadend: an attempt to
    // draw while files are in flight creates nothing and shows no value.
    const s = rec.steps['draw-pending'];
    const n = sc.slices.length;
    check(key, 'draw-pending: attempted while requested files were in flight (image shown)', s?.before?.filesDone >= 1 && s?.before?.filesDone < n && s?.after?.filesDone < n, { before: s?.before, after: s?.after, n });
    check(key, 'draw-pending: drawing tools disabled while incomplete', s?.before?.rulerDisabled === true && s?.after?.rulerDisabled === true, s);
    check(key, 'draw-pending: no drawing and no draw layer created', s?.after?.drawings === 0 && s?.after?.drawLayers === 0, s?.after);
    check(key, 'draw-pending: no calibration shown while incomplete', [s?.before?.toolbar, s?.after?.toolbar].every((t) => t === null || t === 'pending'), s);
    check(key, 'draw-pending: nothing painted on a draw layer while incomplete', !painted.some((p) => p.phase === 'draw-pending') && !labels.some((l) => l.phase === 'draw-pending'), null);
  }

  // F2 on the real page: a label the production guard cannot rewrite.
  if (sc.steps.includes('guard-break')) {
    const br = rec.steps['guard-break'];
    check(key, 'guard-break: the label node was broken', br?.broke === true, br?.broke);
    check(key, 'guard-break: layer concealed (mark removed, Konva hidden, canvas not displayed)', br?.layer?.guarded === null && br?.layer?.konvaVisible === false && br?.layer?.display === 'none', br?.layer);
    check(key, 'guard-break: the stale text never painted visibly', !painted.some((p) => p.visible && /STALE/.test(p.text)) && !visibleLabels.some((l) => /STALE/.test(l.text)), null);
    check(key, 'guard-break: the toolbar still verified (only the layer failed)', br?.toolbar?.status === 'verified', br?.toolbar);
    const rc = rec.steps['guard-recover'];
    check(key, 'guard-recover: shown again after a fully guarded paint', rc?.layer?.guarded === 'guarded' && rc?.layer?.konvaVisible === true && rc?.layer?.display !== 'none', rc?.layer);
  }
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
    if (headed) {
      // Phase 80.3: the browser's real Fullscreen API (headed Chrome).
      check(key, 'focus-mode (real fullscreen): focus mode, fullscreen granted by the browser', f?.state?.focus === 'true' && f.state.fs.includes('granted') && f.state.fullscreen === true, f?.state);
    } else {
      // Headless Chrome refuses the Fullscreen API: run.mjs emulates a granted
      // one. This checks the viewer's behaviour, not real headed fullscreen.
      check(key, 'focus-mode (emulated fullscreen): viewer in focus mode, fullscreen requested', f?.state?.focus === 'true' && f.state.fs.includes('request'), f?.state);
    }
  }
  if (sc.steps.includes('focus-exit')) {
    const f = rec.steps['focus-exit'];
    check(key, `focus-exit (${fsKind}): focus mode and fullscreen left`, f?.state?.focus !== 'true' && f?.state?.fullscreen === false, f?.state);
  }
  // Phase 80.3: the same image-pixel geometry keeps the same text.
  const rulerAt = (n) => Object.values(rec.steps[n]?.shapes ?? {}).find((x) => x?.kind === 'ruler');
  const sameAs = (n, ref) => { const a = rulerAt(n); const b = rulerAt(ref); return !!a && !!b && near(a.imgA, b.imgA) && near(a.imgB, b.imgB) && a.text === b.text; };
  if (sc.steps.includes('resize')) {
    const r = rec.steps.resize;
    check(key, 'resize: the window really changed size', r && (r.inner.w !== r.innerBefore.w || r.inner.h !== r.innerBefore.h), r);
    check(key, 'resize: same drawing and text', sameAs('resize', 'actual-pixels'), [rulerAt('resize'), rulerAt('actual-pixels')]);
    check(key, 'resize-back: same drawing and text', sameAs('resize-back', 'actual-pixels'), rulerAt('resize-back'));
  }
  if (sc.steps.includes('focus-exit')) check(key, 'focus-exit: same drawing and text', sameAs('focus-exit', 'actual-pixels'), rulerAt('focus-exit'));
  if (sc.steps.includes('dialog-keys')) {
    const k = rec.steps['dialog-keys'];
    check(key, 'dialog-keys: Delete, Backspace, Ctrl+Z, Ctrl+arrows change no drawing (#70/#76)', k && k.before.rulers === k.after.rulers && k.before.rects === k.after.rects, k);
    check(key, 'dialog-keys: the slice did not change', k && k.before.barcode === k.after.barcode, k);
    // Issue #82: Ctrl+Shift+Up/Down with the dialog open, after a control.
    check(key, 'dialog-keys: control: Ctrl+Shift+arrow changes the slice with the dialog closed, and back (#82)',
      k?.control && k.control.start !== null && k.control.moved !== k.control.start && k.control.returned === k.control.start, k?.control);
    check(key, 'dialog-keys: Ctrl+Shift+ArrowUp/Down keep the slice with the dialog open (#82)',
      k?.arrows && Object.keys(k.arrows).length === 2 && Object.values(k.arrows).every((v) => v !== null && v === k.before.barcode), k?.arrows);
    check(key, 'dialog-keys: the dialog stayed open', k?.dialogOpen === true, k);
  }
  if (sc.steps.includes('delete')) {
    const d = rec.steps.delete;
    const u = rec.steps['delete-undo'];
    const r = rec.steps['delete-redo'];
    const rect = (n) => Object.values(rec.steps[n]?.shapes ?? {}).find((x) => x?.kind === 'rectangle');
    check(key, 'delete: the Rectangle is removed', d?.counts?.rects === 0, d?.counts);
    check(key, 'delete: no paint of its label afterwards (no orphan)', d?.paintedLater === 0, d);
    check(key, 'delete-undo: the Rectangle is back', u?.counts?.rects === 1, u?.counts);
    check(key, 'delete-undo: same geometry and text', !!rect('delete-undo') && near(rect('delete-undo').imgA, d.before.imgA) && near(rect('delete-undo').imgB, d.before.imgB) && rect('delete-undo').text === d.before.text, [rect('delete-undo'), d?.before]);
    check(key, 'delete-redo: removed again', r?.counts?.rects === 0, r?.counts);
  }
  if (headed) check(key, `headed: real device pixel ratio ${dpr}`, rec.final?.state?.dpr === dpr, rec.final?.state?.dpr);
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
  }
  const external = rec.requests.filter((r) => /^https?:\/\//.test(r.url) && !/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(r.url));
  const unexpectedHosts = external.filter((r) => !/^https:\/\/(auth\.childbex\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//.test(r.url));
  check(key, 'no other host than the app’s sign-in and fonts (both blocked)', unexpectedHosts.length === 0, unexpectedHosts.slice(0, 5));
  const exceptions = (rec.console ?? []).filter((l) => /^EXC/.test(l) && !/login iframe|Timeout when waiting for 3rd party check iframe/.test(l));
  check(key, 'no page exception (but the sign-in check, blocked here)', exceptions.length === 0, exceptions);
}

// Phase 80.3 B4: the same image-pixel geometry, the same value at every DPR.
for (const sc of SCENARIOS.filter((s) => s.steps.includes('fixed-geometry') && (s.dpr ?? [1]).length > 1)) {
  const fixed = (s) => {
    const rec = results.runs.find((r) => r.key === `${sc.name}@${s}`);
    const f = rec?.steps['fixed-geometry'];
    return f && f.shapes?.[f.id];
  };
  const runs = (sc.dpr ?? [1]).map((d) => ({ dpr: d, shape: fixed(d) }));
  if (runs.some((r) => !r.shape)) {
    if (runs.some((r) => r.shape)) check(sc.name, 'fixed-geometry: recorded at every DPR', false, runs.map((r) => r.dpr));
    continue;
  }
  const [first, ...rest] = runs;
  const target = (r) => Math.max(Math.abs(r.shape.imgA.x - 90), Math.abs(r.shape.imgA.y - 60), Math.abs(r.shape.imgB.x - 170), Math.abs(r.shape.imgB.y - 110));
  check(sc.name, 'fixed-geometry: drawn on the requested image pixels (±1 px) at every DPR', runs.every((r) => target(r) <= 1), runs.map((r) => ({ dpr: r.dpr, a: r.shape.imgA, b: r.shape.imgB })));
  check(sc.name, 'fixed-geometry: same image geometry at every DPR (±0.05 px)', rest.every((r) => near(r.shape.imgA, first.shape.imgA) && near(r.shape.imgB, first.shape.imgB)), runs.map((r) => ({ dpr: r.dpr, a: r.shape.imgA, b: r.shape.imgB })));
  check(sc.name, 'fixed-geometry: same value at every DPR', rest.every((r) => r.shape.text === first.shape.text), runs.map((r) => ({ dpr: r.dpr, text: r.shape.text })));
}

const extra = results.runs.filter((r) => !RUNS.some((x) => `${x.scenario}@${x.dpr}` === r.key));
check('manifest', 'no run outside the manifest', extra.length === 0, extra.map((r) => r.key));
const failed = checks.filter((c) => !c.ok);
const summary = { runs: RUNS.length, recorded: results.runs.length, checks: checks.length, passed: checks.length - failed.length, failed: failed.length, xfail: 0 };
console.log(JSON.stringify(summary));
for (const f of failed.slice(0, 80)) console.log('FAIL', f.run, '|', f.name, '|', JSON.stringify(f.detail ?? null).slice(0, 300));
if (reportFile) writeFileSync(reportFile, JSON.stringify({ summary, checks }, null, 1));
process.exit(failed.length ? 1 : 0);
