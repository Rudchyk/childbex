// Issue #80 phase 80.1 spike: real dwv 0.35.1 in the built ChildBEx public
// viewer (/dwv), synthetic DICOM only. Records, per calibration case, what
// dwv computes and what is painted on the draw-layer canvas, the toolbar and
// the measurement dialog. With `hook`, a prototype per-viewer label guard
// (Konva Layer `beforeDraw`, guard.mjs) is installed. Every string painted on
// the Konva canvases is recorded with its phase; check-guard.mjs asserts on it.
// Usage: node spike80.mjs <baseUrl> <outDir> <dpr> <cdpPort> <baseline|hook> [scenario,...]
import { readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { launch, sleep, importFiles, LOADED } from './cdp.mjs';
import { GUARD } from './guard.mjs';

const [base, outDir, dprArg, portArg, mode, only] = process.argv.slice(2);
const DPR = Number(dprArg ?? 1);
const HOOK = mode === 'hook';
const HERE = import.meta.dirname;
mkdirSync(outDir, { recursive: true });

// ---- fixtures -------------------------------------------------------------
const S = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const SCENARIOS = {
  iso: { slices: S(3, () => ({ ps: '0.5\\0.5' })), sp: { x: 0.5, y: 0.5 } },
  aniso: { slices: S(3, () => ({ ps: '0.8\\0.5' })), sp: { x: 0.5, y: 0.8 }, oracle: true, labels: true },
  aspect: { slices: S(3, () => ({ aspect: '1\\2' })) },
  none: { slices: S(3, () => ({})) },
  imager: { slices: S(3, () => ({ imager: '0.2\\0.3' })) },
  nominal: { slices: S(3, () => ({ nominal: '0.25\\0.25' })) },
  psZero: { slices: S(3, () => ({ ps: '0\\0.5' })) },
  psNegative: { slices: S(3, () => ({ ps: '-0.8\\0.5' })) },
  psInfinity: { slices: S(3, () => ({ ps: 'Infinity\\0.5' })) },
  psNaN: { slices: S(3, () => ({ ps: 'abc\\0.5' })) },
  psUnit: { slices: S(3, () => ({ ps: '0.8mm\\0.5' })) },
  psOne: { slices: S(3, () => ({ ps: '0.8' })) },
  psThree: { slices: S(3, () => ({ ps: '0.8\\0.5\\0.3' })) },
  psNegImager: { slices: S(3, () => ({ ps: '-0.8\\0.5', imager: '0.2\\0.2' })) },
  psUnitImager: { slices: S(3, () => ({ ps: '0.8mm\\0.5', imager: '0.2\\0.2' })) },
  psOneImager: { slices: S(3, () => ({ ps: '0.8', imager: '0.2\\0.2' })) },
  // Different valid in-plane spacing per slice.
  mixed: { slices: [{ ps: '0.8\\0.5' }, { ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }] },
  mixedReversed: { slices: [{ ps: '0.8\\0.5' }, { ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }], order: [2, 1, 0] },
  mixedFirstOdd: { slices: [{ ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }, { ps: '0.8\\0.5' }] },
  mixedPresence: { slices: [{ ps: '0.8\\0.5' }, {}, { ps: '0.8\\0.5' }] },
  dupInstance: { slices: [{ ps: '0.8\\0.5', instance: 1 }, { ps: '0.8\\0.5', instance: 1 }, { ps: '0.8\\0.5', instance: 2 }] },
  dupInstanceMixed: { slices: [{ ps: '0.8\\0.5', instance: 1 }, { ps: '0.4\\0.25', instance: 1 }, { ps: '0.8\\0.5', instance: 2 }] },
  noInstance: { slices: [{ ps: '0.8\\0.5', instance: null }, { ps: '0.8\\0.5', instance: null }, { ps: '0.8\\0.5', instance: null }] },
  partialMixed: { slices: [{ ps: '0.8\\0.5' }, { ps: '0.4\\0.25' }, { ps: '0.8\\0.5' }], subset: [1] },
};
const fixture = (name, sc, idx) => {
  // Fixtures are generated under the output directory, never in the repository.
  const dir = resolve(outDir, 'dicom', name);
  execFileSync(process.execPath, [resolve(HERE, 'make-dicom80.mjs'), dir, JSON.stringify({ root: `80.${idx + 1}`, slices: sc.slices })]);
  const files = readdirSync(dir).sort().map((f) => resolve(dir, f));
  let picked = sc.subset ? sc.subset.map((i) => files[i]) : files;
  if (sc.order) picked = sc.order.map((i) => files[i]);
  return picked;
};

// ---- page side ------------------------------------------------------------
// Test instrumentation only: records the strings painted on draw-layer
// canvases (every Konva layer but the image's), with the frame they were in.
const SPY = `
  window.__painted = [];
  const fill = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
    const c = this.canvas;
    if (c && c.closest && c.closest('.konvajs-content')) window.__painted.push({ text: String(text), t: performance.now(), phase: window.__phase || '' });
    return fill.call(this, text, ...rest);
  };
`;
const PAGE = `window.__s = {
  app() {
    const el = document.querySelector('[data-testid="dicom-viewer"]');
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    for (let f = el[key]; f; f = f.return) for (let h = f.memoizedState; h && typeof h === 'object' && 'next' in h; h = h.next) { const v = h.memoizedState; if (v && v.current && typeof v.current.getViewLayersByDataId === 'function') return v.current; }
    return null;
  },
  dataId() { const app = this.app(); return app.getDataIds().find((d) => app.getData(d)?.image); },
  vc() { return this.app().getViewLayersByDataId(this.dataId())[0].getViewController(); },
  stage() { const vp = document.querySelector('[data-testid="dicom-viewport"]'); return (window.Konva?.stages ?? []).find((s) => vp.contains(s.container())); },
  groups(kind) { return this.stage()?.find('.' + kind + '-group') ?? []; },
  scale() { const st = this.stage(); const r = st.content.getBoundingClientRect(); return { r, sx: r.width / st.width(), sy: r.height / st.height() }; },
  toClient(node, pt) { const { r, sx, sy } = this.scale(); const p = node.getAbsoluteTransform().point(pt); return { x: r.left + p.x * sx, y: r.top + p.y * sy }; },
  rectClient(node) { const { r, sx, sy } = this.scale(); const c = node.getClientRect(); return { x: r.left + (c.x + c.width / 2) * sx, y: r.top + (c.y + c.height / 2) * sy }; },
  annotations() { const app = this.app(); return app.getDrawLayers().flatMap((dl) => dl.getDrawController().getAnnotationGroup().getList()); },
  info(kind, i) {
    const g = typeof i === 'string' ? this.groups(kind).find((x) => x.id() === i) : this.groups(kind)[i]; if (!g) return null;
    const shape = g.findOne('.shape'); const label = g.findOne('.label'); const text = g.findOne('.text');
    const ann = this.annotations().find((a) => a.trackingUid === g.id());
    const s = ann?.mathShape;
    // A Konva group without a dwv annotation in this viewer's draw layers
    // (seen after slice changes in the R4 cases): recorded, not a crash.
    if (!s) {
      const pts = kind === 'ruler' ? shape.points() : [0, 0, shape.width(), shape.height()];
      return { id: g.id(), labelText: text?.text(), label: this.rectClient(label), annMissing: true,
        p0: this.toClient(shape, { x: pts[0], y: pts[1] }), p1: this.toClient(shape, { x: pts[2], y: pts[3] }) };
    }
    const geo = kind === 'ruler'
      ? { dx: s.getEnd().getX() - s.getBegin().getX(), dy: s.getEnd().getY() - s.getBegin().getY(), begin: [s.getBegin().getX(), s.getBegin().getY()],
          p0: this.toClient(shape, { x: shape.points()[0], y: shape.points()[1] }), p1: this.toClient(shape, { x: shape.points()[2], y: shape.points()[3] }) }
      : { w: Math.abs(s.getEnd().getX() - s.getBegin().getX()), h: Math.abs(s.getEnd().getY() - s.getBegin().getY()),
          p0: this.toClient(shape, { x: 0, y: 0 }), p1: this.toClient(shape, { x: shape.width(), y: shape.height() }) };
    const vc = this.vc();
    return { id: g.id(), labelText: text?.text(), label: this.rectClient(label), ...geo,
      ann: ann && { uid: ann.referencedSopInstanceUID, textExpr: ann.textExpr, getText: (() => { try { return ann.getText(); } catch (e) { return 'THROWS ' + e.message; } })(),
        quant: Object.fromEntries(Object.entries(ann.quantification ?? {}).filter(([k]) => ['length', 'surface', 'width', 'height'].includes(k)).map(([k, v]) => [k, { value: v.value, unit: v.unit }])),
        planeOrigin: ann.planeOrigin?.toString?.() },
      dwv: { spacing2D: vc.get2DSpacing(), lengthUnit: vc.getLengthUnit(), slice: vc.getCurrentIndex().getValues()[2], shownUid: vc.getCurrentImageUid?.() } };
  },
  meta() {
    const m = this.app().getMetaData(this.dataId()) ?? {};
    const pick = (t) => m[t]?.value;
    return { instance: pick('00200013'), sop: pick('00080018'), ps: pick('00280030'), imager: pick('00181164'), nominal: pick('00182010'), aspect: pick('00280034') };
  },
  ui() {
    const t = (id) => document.querySelector('[data-testid="' + id + '"]')?.textContent ?? null;
    return { toolbar: t('length-calibration'), loadErrors: t('local-load-errors'), incomplete: t('local-load-incomplete'), metaErrors: t('local-load-metadata-errors'), stateError: document.body.innerText.match(/could not be displayed[^\\n]*/)?.[0] ?? null };
  },
  dialog() {
    const d = document.querySelector('[data-testid="measurement-dialog"] [role="dialog"]');
    if (!d) return null;
    const t = (id) => d.querySelector('[data-testid="' + id + '"]')?.textContent ?? null;
    return { kind: t('measurement-kind'), value: t('measurement-value'), unavailable: t('measurement-unavailable'), calibration: t('measurement-calibration'), label: t('measurement-label'), labelState: d.querySelector('[data-testid="measurement-label"]')?.dataset.state ?? null };
  },
};`;

// ---- driver ---------------------------------------------------------------
const b = await launch(outDir, { port: Number(portArg ?? 9480), width: 1366, height: 768, dpr: DPR });
await b.send('Page.addScriptToEvaluateOnNewDocument', { source: SPY + 'window.prompt = () => null;' });
const ev = (expression) => b.evaluate(`(() => { ${PAGE}; ${HOOK ? GUARD : ''}; return ${expression}; })()`);
const rect = (selector) => b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, top: r.top, left: r.left }; })()`);
const tool = async (label) => { const r = await rect(`button[aria-label="${label}"]`); if (!r) throw new Error('no button ' + label); await b.click(r); await sleep(300); };
const phase = (p) => b.evaluate(`window.__phase = ${JSON.stringify(p)}`);
const dblclick = async (p) => {
  await b.mouse('mouseMoved', p.x, p.y, { button: 'none' });
  await b.mouse('mousePressed', p.x, p.y, { clickCount: 1 });
  await b.mouse('mouseReleased', p.x, p.y, { clickCount: 1 });
  await b.mouse('mousePressed', p.x, p.y, { clickCount: 2 });
  await b.mouse('mouseReleased', p.x, p.y, { clickCount: 2 });
  await sleep(600);
};
const escape = () => b.key('Escape', 'Escape', 27);
const dialogButton = async (name) => {
  const p = await b.evaluate(`(() => { const d = document.querySelector('[data-testid="measurement-dialog"] [role="dialog"]'); const e = d && [...d.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || x.textContent).trim() === ${JSON.stringify(name)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) throw new Error('no dialog button ' + name);
  await b.click(p);
  await sleep(350);
};
const viewport = () => rect('[data-testid="dicom-viewport"]');
/** Draws with the current tool; records every painted string while drawing. */
const draw = async (from, to, label) => {
  await phase('draw:' + label);
  await b.drag(from, to);
  await sleep(500);
  await phase('');
};
const fmt = (v) => new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4, useGrouping: false }).format(v);

const results = {};
const names = only ? only.split(',') : Object.keys(SCENARIOS);
for (const [idx, name] of Object.keys(SCENARIOS).entries()) {
  if (!names.includes(name)) continue;
  const sc = SCENARIOS[name];
  const out = { name, dpr: DPR, mode };
  results[name] = out;
  try {
    const files = fixture(name, sc, idx);
    await b.send('Page.navigate', { url: `${base}/dwv` });
    await sleep(800);
    await importFiles(b, files);
    try { await b.waitFor(LOADED, 20000); } catch { out.loaded = false; }
    await sleep(1200);
    out.ui = await ev('__s.ui()');
    if (out.loaded === false) { out.note = 'viewer never enabled the tools'; await b.screenshot(`${name}-notloaded`); continue; }
    out.meta = await ev('__s.meta()');
    if (HOOK) await ev('__guard.install(__s.app())');
    await ev('window.__painted.length = 0');

    // 1:1 so one CSS px is a whole number of image px (DPR 1: one).
    await tool('Actual pixels 1:1');
    await tool('Ruler (length)');
    const vp = await viewport();
    const c = { x: Math.round(vp.left + vp.w * 0.5), y: Math.round(vp.top + vp.h * 0.5) };
    // Calibration stroke (undone): image px per CSS px along x and y.
    await draw({ x: c.x - 100, y: c.y - 100 }, { x: c.x - 40, y: c.y - 20 }, 'calib');
    const cal = await ev(`__s.info('ruler', 0)`);
    const kx = cal ? cal.dx / 60 : 1;
    const ky = cal ? cal.dy / 80 : 1;
    await b.key('z', 'KeyZ', 90, 2);
    await ev('window.__painted.length = 0');
    // Ruler: +30 image px in x, +40 in y.
    await draw(c, { x: c.x + 30 / kx, y: c.y + 40 / ky }, 'ruler');
    out.ruler = await ev(`__s.info('ruler', 0)`);
    // Horizontal and vertical rulers: x is columns, y is rows.
    await draw({ x: c.x - 200, y: c.y + 120 }, { x: c.x - 200 + 50 / kx, y: c.y + 120 }, 'h');
    out.hRuler = await ev(`__s.info('ruler', 1)`);
    await draw({ x: c.x + 200, y: c.y - 150 }, { x: c.x + 200, y: c.y - 150 + 50 / ky }, 'v');
    out.vRuler = await ev(`__s.info('ruler', 2)`);
    await tool('Area (rectangle)');
    await draw({ x: c.x - 150, y: c.y - 150 }, { x: c.x - 150 + 30 / kx, y: c.y - 150 + 40 / ky }, 'rect');
    out.rect = await ev(`__s.info('rectangle', 0)`);
    out.ui = await ev('__s.ui()');
    await b.screenshot(`${name}-dpr${DPR}-${mode}-drawn`);
    // Dialogs.
    await tool('Ruler (length)');
    if (out.ruler) { await dblclick(out.ruler.label); out.rulerDialog = await ev('__s.dialog()'); await escape(); }
    if (out.rect) { await dblclick(out.rect.label); out.rectDialog = await ev('__s.dialog()'); await escape(); }

    // Anchor move on the first ruler (select, drag its end).
    if (out.ruler) {
      await b.click((await ev(`__s.info('ruler', '${out.ruler.id}')`)).label);
      await sleep(300);
      const r = await ev(`__s.info('ruler', '${out.ruler.id}')`);
      await phase('anchor');
      await b.drag(r.p1, { x: r.p1.x + 20, y: r.p1.y + 10 });
      await sleep(400);
      await phase('');
      out.afterAnchor = await ev(`__s.info('ruler', '${out.ruler.id}')`);
      await escape();
    }
    if (sc.labels && out.ruler) {
      out.labels = [];
      for (const expr of ['Lesion {length}', '12.5 mm', '12.5 mm {length}', '{length} {length}', '']) {
        await dblclick((await ev(`__s.info('ruler', '${out.ruler.id}')`)).label);
        await dialogButton('Edit label');
        await b.key('a', 'KeyA', 65, 2);
        if (expr) await b.send('Input.insertText', { text: expr }); else await b.key('Backspace', 'Backspace', 8);
        await sleep(200);
        let saved = true;
        try { await dialogButton('Save label'); } catch { saved = false; await escape(); await escape(); }
        await sleep(300);
        const r = await ev(`__s.info('ruler', '${out.ruler.id}')`);
        out.labels.push({ expr, saved, canvas: r?.labelText, textExpr: r?.ann?.textExpr });
        if (!saved) break;
      }
      // Rectangle label {width}: a length flag dwv also offers.
      await tool('Area (rectangle)');
      await dblclick((await ev(`__s.info('rectangle', '${out.rect.id}')`)).label);
      await dialogButton('Edit label');
      await b.key('a', 'KeyA', 65, 2);
      await b.send('Input.insertText', { text: 'W {width} H {height}' });
      await dialogButton('Save label');
      const rr = await ev(`__s.info('rectangle', '${out.rect.id}')`);
      await dblclick(rr.label);
      out.rectWidthLabel = { canvas: rr.labelText, dialog: await ev('__s.dialog()') };
      await escape();
      // Undo / redo of the label change.
      await b.key('z', 'KeyZ', 90, 2);
      out.rectUndo = (await ev(`__s.info('rectangle', '${out.rect.id}')`))?.labelText;
      await b.key('y', 'KeyY', 89, 2);
      out.rectRedo = (await ev(`__s.info('rectangle', '${out.rect.id}')`))?.labelText;
      await tool('Ruler (length)');
    }

    // Other slices: annotation stays on its slice; draw on slice 2 if any.
    if ((await ev('__s.vc().getImageSize().get(2)')) > 1) {
      await tool('Ruler (length)');
      const vc0 = await ev('__s.vc().getCurrentIndex().getValues()[2]');
      await ev(`(() => { const vc = __s.vc(); const cur = vc.getCurrentIndex(); const v = cur.getValues(); v[2] = ${vc0 === 0 ? 1 : 0}; vc.setCurrentIndex(new cur.constructor(v)); })()`);
      await sleep(600);
      await draw({ x: c.x - 60, y: c.y + 60 }, { x: c.x - 60 + 30 / kx, y: c.y + 60 + 40 / ky }, 'ruler-slice2');
      out.slice2Ruler = await ev(`__s.info('ruler', __s.groups('ruler').length - 1)`);
      out.slice2Visible = await ev(`__s.groups('ruler').filter((g) => g.isVisible()).map((g) => g.findOne('.text')?.text())`);
      if (out.slice2Ruler) { await dblclick(out.slice2Ruler.label); out.slice2Dialog = await ev('__s.dialog()'); if (!out.slice2Dialog) { const r2 = out.slice2Ruler; await dblclick({ x: (r2.p0.x + r2.p1.x) / 2, y: (r2.p0.y + r2.p1.y) / 2 }); out.slice2Dialog = await ev('__s.dialog()'); } await escape(); }
      out.ui2 = await ev('__s.ui()');
    }
    out.painted = await b.evaluate('window.__painted');
    if (HOOK) out.guardLog = await b.evaluate('window.__guard.log.slice(0, 40)');
  } catch (error) {
    out.error = String(error?.stack ?? error).slice(0, 600);
    await b.screenshot(`${name}-error`).catch(() => undefined);
    // Keep what was painted up to the error: the assertions still apply to it.
    out.painted ??= await b.evaluate('window.__painted').catch(() => undefined);
    if (HOOK) out.guardLog ??= await b.evaluate('window.__guard?.log.slice(0, 40)').catch(() => undefined);
  }
  const p = out.painted ?? [];
  const uniq = [...new Set(p.map((x) => `${x.phase}|${x.text}`))];
  console.log(`\n== ${name} (DPR ${DPR}, ${mode})`, JSON.stringify({
    ui: out.ui, meta: out.meta && { ps: out.meta.ps, instance: out.meta.instance },
    ruler: out.ruler && { dx: out.ruler.dx, dy: out.ruler.dy, label: out.ruler.labelText, quant: out.ruler.ann?.quant, dwv: out.ruler.dwv },
    h: out.hRuler && [out.hRuler.dx, out.hRuler.dy, out.hRuler.labelText], v: out.vRuler && [out.vRuler.dx, out.vRuler.dy, out.vRuler.labelText],
    rect: out.rect && { w: out.rect.w, h: out.rect.h, label: out.rect.labelText, quant: out.rect.ann?.quant },
    rulerDialog: out.rulerDialog, rectDialog: out.rectDialog, labels: out.labels, rectWidthLabel: out.rectWidthLabel, rectUndo: out.rectUndo, rectRedo: out.rectRedo,
    afterAnchor: out.afterAnchor && [out.afterAnchor.dx, out.afterAnchor.dy, out.afterAnchor.labelText],
    slice2: out.slice2Ruler && { uid: out.slice2Ruler.ann?.uid, label: out.slice2Ruler.labelText, dwv: out.slice2Ruler.dwv, dialog: out.slice2Dialog }, ui2: out.ui2,
    paintedUnique: uniq.slice(0, 60), error: out.error, loaded: out.loaded,
  }, null, 0));
}
writeFileSync(resolve(outDir, `result-${mode}-dpr${DPR}.json`), JSON.stringify({ results, console: b.consoleLog }, null, 1));
b.close();
process.exit(0);
