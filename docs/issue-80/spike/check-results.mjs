// Assertions over spike80.mjs results (and two/e80.mjs results).
// Usage: node check-results.mjs <result-*.json | two-dpr*.json>...
// Exit 1 when any assertion fails.
//
// baseline: each documented defect must still reproduce (evidence that the
//   spike observes what the report says), and the oracle must hold.
// hook: EVERY string painted on the Konva canvases (one entry per fillText
//   call, i.e. per painted line in every frame, including creation preview,
//   anchor drag, label edit, undo/redo and slice change) must be the guard's:
//   "…" (preview), "Measurement unavailable", a quoted user note, or a value in
//   the form the case's calibration allows. DWV's own formats ("25.00 mm",
//   "1200 pixels", "(NOT calibrated)", "(at detector)" unquoted) fail.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

// Oracle (independent of dwv): rows 0.8 mm, columns 0.5 mm; ruler +30 px x, +40 px y.
const ORACLE_MM = Math.hypot(30 * 0.5, 40 * 0.8); // 35.3412
const ORACLE_CM2 = (30 * 0.5 * (40 * 0.8)) / 100; // 4.8

// What the proposed policy (report §8) allows per case (null: the viewer does
// not load). Nominal Scanned stays unavailable here: the prototype predates
// owner decision 3 (scanned-media qualification), see report §0.
const CATEGORY = {
  iso: ['patient'], aniso: ['patient'], aspect: ['unavailable'], none: ['pixel'],
  imager: ['detector'], nominal: ['unavailable'],
  psZero: null, psInfinity: null, psNaN: null, mixedPresence: null,
  psNegative: ['unavailable'], psUnit: ['unavailable'], psOne: ['unavailable'], psThree: ['unavailable'],
  psNegImager: ['unavailable'], psUnitImager: ['unavailable'], psOneImager: ['unavailable'],
  mixed: ['unavailable'], mixedReversed: ['unavailable'], mixedFirstOdd: ['unavailable'],
  dupInstance: ['unavailable'], dupInstanceMixed: ['unavailable'], noInstance: ['unavailable'],
  partialMixed: ['patient'],
};
// Known gaps of the PROTOTYPE guard against that policy: expected to fail
// (XFAIL), reported but not counted; an unexpected pass is reported (XPASS).
const XFAIL = {
  'hook:dupInstance': 'R4: dwv dropped the duplicate slice\'s tags from the merged header; the prototype cannot see that and shows values (80.2: detect lost tags, fail closed)',
  'hook:dupInstanceMixed': 'R4: the odd slice\'s Pixel Spacing is lost from the merged header, so the prototype sees a uniform 0.8\\0.5 and shows values (80.2: detect lost tags, fail closed)',
  'hook:noInstance': 'R4: tags of slices without Instance Number are lost; the prototype shows values (80.2: detect lost tags, fail closed)',
};
const NUM = String.raw`\d+(?:\.\d+)?`; // guard: up to 4 significant digits, no trailing zeros
const VALUE = {
  patient: new RegExp(`^${NUM} (?:mm|cm²)$`),
  detector: new RegExp(`^${NUM} (?:mm|cm²) \\(detector\\)$`),
  pixel: new RegExp(`^${NUM} (?:px|px²)$`),
  unavailable: /^Measurement unavailable$/,
};
const trailingZero = /\.\d*0(?: |$)/;
const NOTE = /^“.*”$/;

let failures = 0;
let xfails = 0;
let xfail = null; // reason when the current case is a known prototype gap
const check = (ok, what) => {
  if (!ok && xfail) xfails += 1;
  else if (!ok) failures += 1;
  const tag = ok ? (xfail ? 'XPASS' : 'PASS') : xfail ? 'XFAIL' : 'FAIL';
  console.log(`${tag.padEnd(5)}  ${what}${!ok && xfail ? `\n       known gap: ${xfail}` : ''}`);
};
const near = (a, b, eps = 1e-3) => typeof a === 'number' && Math.abs(a - b) <= eps;

const hookCase = (r) => {
  const allowed = CATEGORY[r.name];
  if (allowed === undefined) return check(false, `${r.name}: unknown case`);
  if (allowed === null) return check(r.loaded === false || !!r.ui?.stateError, `${r.name}: viewer does not load (fails safe)`);
  check(!r.error, `${r.name}: run completed${r.error ? ` (${r.error.split('\n')[0]})` : ''}`);
  const painted = r.painted ?? [];
  check(painted.length > 0, `${r.name}: paints recorded (${painted.length})`);
  const bad = painted.filter(({ text }) =>
    !(text === '…' || NOTE.test(text) || (allowed.some((c) => VALUE[c].test(text)) && !trailingZero.test(text))));
  xfail = XFAIL[`hook:${r.name}`] ?? null; // only this assertion can be a known gap
  check(bad.length === 0, `${r.name}: all ${painted.length} painted strings are guard output [${allowed}]` +
    (bad.length ? ` — ${bad.length} not: ${[...new Set(bad.map((b) => `${b.phase}|${b.text}`))].slice(0, 6).join(' ; ')}` : ''));
  xfail = null;
  const preview = painted.filter((p) => p.phase.startsWith('draw:') && p.text === '…').length;
  check(preview > 0, `${r.name}: creation preview painted "…" (${preview} times)`);
  if (r.name === 'aniso') {
    check(near(r.ruler?.ann?.quant?.length?.value, ORACLE_MM), `aniso: dwv length ${r.ruler?.ann?.quant?.length?.value} = oracle ${ORACLE_MM.toFixed(4)} mm`);
    check(near(r.rect?.ann?.quant?.surface?.value, ORACLE_CM2), `aniso: dwv area ${r.rect?.ann?.quant?.surface?.value} = oracle ${ORACLE_CM2} cm²`);
    check(r.ruler?.labelText === '35.34 mm', `aniso: ruler canvas "${r.ruler?.labelText}"`);
    check(r.rect?.labelText === '4.8 cm²', `aniso: rectangle canvas "${r.rect?.labelText}"`);
    check(r.hRuler?.labelText === '25 mm' && r.vRuler?.labelText === '40 mm', `aniso: horizontal 50 px "${r.hRuler?.labelText}", vertical 50 px "${r.vRuler?.labelText}" (x = columns)`);
    if (r.labels) {
      const free = r.labels.find((l) => l.expr === '12.5 mm');
      check(!!free && free.canvas.split('\n')[1] === '“12.5 mm”' && VALUE.patient.test(free.canvas.split('\n')[0]), `aniso: free text "12.5 mm" painted as a note: ${JSON.stringify(free?.canvas)}`);
      check(r.rectWidthLabel?.canvas === '4.8 cm²\n“W  H”', `aniso: {width}/{height} not resolved: ${JSON.stringify(r.rectWidthLabel?.canvas)}`);
      check(r.rectUndo !== undefined && r.rectRedo === r.rectWidthLabel?.canvas, `aniso: label undo ${JSON.stringify(r.rectUndo)} / redo ${JSON.stringify(r.rectRedo)}`);
    }
  }
  if (r.name.startsWith('mixed') && r.slice2Ruler) check(r.slice2Ruler.labelText.startsWith('Measurement unavailable'), `${r.name}: slice-2 ruler "${r.slice2Ruler.labelText}"`);
};

const baselineCase = (r) => {
  const label = (k) => r[k]?.labelText;
  const expect = {
    aniso: () => {
      check(near(r.ruler?.ann?.quant?.length?.value, ORACLE_MM) && label('ruler') === '35.34 mm', `aniso: oracle ${ORACLE_MM.toFixed(4)} mm, canvas "${label('ruler')}"`);
      check(near(r.rect?.ann?.quant?.surface?.value, ORACLE_CM2) && label('rect') === '4.800 cm²', `aniso: oracle ${ORACLE_CM2} cm², canvas "${label('rect')}"`);
      check(label('hRuler') === '25.00 mm' && label('vRuler') === '40.00 mm', `aniso: x = columns ("${label('hRuler')}", "${label('vRuler')}")`);
      if (r.labels) {
        check(r.labels.find((l) => l.expr === '12.5 mm')?.canvas === '12.5 mm', 'F reproduced: free text "12.5 mm" painted as a measurement');
        check(String(r.rectWidthLabel?.canvas).startsWith('W 15.00 mm H 32.00 mm'), `F reproduced: {width}/{height} painted "${r.rectWidthLabel?.canvas}"`);
      }
    },
    aspect: () => check(/ mm \(NOT calibrated\)$/.test(label('ruler')), `A reproduced: Pixel Aspect Ratio only painted "${label('ruler')}"`),
    none: () => check(label('rect') === '1200 pixels', `D reproduced: uncalibrated area painted "${label('rect')}"`),
    psNegative: () => check(label('ruler') === '35.34 mm' && /Not calibrated/.test(r.ui?.toolbar), `B reproduced: PS -0.8\\0.5 painted "${label('ruler')}", toolbar "${r.ui?.toolbar}"`),
    psUnit: () => check(label('ruler') === '35.34 mm' && /Not calibrated/.test(r.ui?.toolbar), `B reproduced: PS "0.8mm" painted "${label('ruler')}", toolbar "${r.ui?.toolbar}"`),
    psNegImager: () => check(label('ruler') === '35.34 mm (at detector)', `B reproduced: invalid PS + Imager painted "${label('ruler')}" (measured with the PS)`),
    // The same 30x40 px ruler on two slices whose Pixel Spacing differs 2x is
    // painted with the same value, so one of them is wrong by 2x. Which one
    // depends on which file dwv loaded first (not deterministic).
    ...Object.fromEntries(['mixed', 'mixedReversed', 'mixedFirstOdd'].map((n) => [n, () => check(
      label('ruler') && label('ruler') === label('slice2Ruler') && r.ruler?.dwv?.slice !== r.slice2Ruler?.dwv?.slice,
      `C reproduced: slices ${r.ruler?.dwv?.slice} and ${r.slice2Ruler?.dwv?.slice} (PS 0.8\\0.5 vs 0.4\\0.25) both painted "${label('ruler')}" / "${label('slice2Ruler')}"; dwv spacing ${JSON.stringify(r.ruler?.dwv?.spacing2D)}, toolbar "${r.ui?.toolbar}"`)])),
    // R4 observation (root cause not investigated in 80.1): after a slice change
    // the drawn ruler stays a Konva group with no dwv annotation behind it.
    ...Object.fromEntries(['dupInstance', 'dupInstanceMixed', 'noInstance'].map((n) => [n, () => check(
      r.slice2Ruler?.annMissing === true,
      `R4 observed: ruler drawn after the slice change has no dwv annotation; its label stays "${label('slice2Ruler')}"; banner: "${(r.ui?.metaErrors ?? '').slice(0, 40)}…"`)])),
  }[r.name];
  if (CATEGORY[r.name] === null) return check(r.loaded === false || !!r.ui?.stateError, `${r.name}: viewer does not load`);
  check(!r.error, `${r.name}: run completed${r.error ? ` (${r.error.split('\n')[0]})` : ''}`);
  expect?.();
  const preview = (r.painted ?? []).filter((p) => p.phase.startsWith('draw:') && / (mm|cm²|pixels)/.test(p.text)).length;
  check(preview > 0, `${r.name}: preview reproduced: ${preview} dwv-formatted strings painted while drawing`);
};

const twoViewers = (file, data) => {
  const a = data.baseline.out.layerA.labels[0];
  check(a?.endsWith('(at detector)'), `E reproduced (${basename(file)}): viewer A (PS 0.8\\0.5) painted "${a}"`);
  // Under the guard the measurement line follows each viewer's own calibration;
  // the leaked template text survives only as a quoted note (ChildBEx still
  // writes custom.labelTexts in this spike; 80.2 stops writing it).
  const g = data.guard.out.layerA.labels[0] ?? '';
  check(VALUE.patient.test(g.split('\n')[0]) && g.split('\n').slice(1).every((l) => NOTE.test(l)), `E under the guard: viewer A painted ${JSON.stringify(g)}`);
  const gb = data.guard.out.layerB.labels[0] ?? '';
  check(VALUE.detector.test(gb.split('\n')[0]) && gb.split('\n').slice(1).every((l) => NOTE.test(l)), `E under the guard: viewer B painted ${JSON.stringify(gb)}`);
  const during = data.guard.paintedDuringDraw ?? [];
  const badDraw = during.filter((p) => { const t = p.split('|')[2]; return !(t === '…' || NOTE.test(t) || VALUE.patient.test(t) || VALUE.detector.test(t)); });
  check(during.length > 0 && badDraw.length === 0, `E under the guard: ${during.length} distinct strings painted while drawing are guard output${badDraw.length ? ` — not: ${badDraw.join(' ; ')}` : ''}`);
  const leakA = during.filter((p) => p.startsWith('layerA|') && / \(detector\)$/.test(p));
  check(leakA.length === 0, 'E under the guard: viewer A never painted a detector-plane value');
};

for (const file of process.argv.slice(2)) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  console.log(`\n# ${basename(file)}`);
  if (data.baseline && data.guard) { twoViewers(file, data); continue; }
  for (const r of Object.values(data.results)) (r.mode === 'hook' ? hookCase : baselineCase)(r);
}
console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'}${xfails ? ` (${xfails} known prototype gaps: XFAIL)` : ''}`);
process.exit(failures ? 1 : 0);
