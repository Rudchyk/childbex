// Issue #80 verification driver: the production build of ChildBEx (no
// injected guard, no patched dwv), real dwv 0.35.1 in headless Chrome over
// CDP, synthetic DICOM only. For each run of the manifest it records what
// the page shows: every string painted on a draw-layer canvas (with whether
// the canvas was visible then, the whole history, never cleared), each
// drawing's geometry in image pixels (Konva, the public `window.Konva`), the
// image on screen (its barcode), the toolbar, the Measurement dialog, what
// Copy wrote, the requests made. Phase 80.2.1: also every Ruler / Rectangle
// label Konva paints with its geometry at that paint (a wrapper of Konva's
// Layer#drawScene that only reads), when each requested file completed (XHR
// loadend) and every toolbar change, all in page time. It asserts nothing:
// check.mjs does, from the manifest. No React internals are read. The
// Fullscreen API is emulated (headless Chrome refuses it): focus-mode checks
// are of the viewer's behaviour, not a real headed fullscreen acceptance.
// Usage: node run.mjs <baseUrl> <outDir> <cdpPort> [scenario@dpr,...]
//   baseUrl: serve.mjs, started on <outDir>/dicom as its fixtures root.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FAKE_KEYCLOAK, HEADED, importFiles, launch, LOADED, sleep } from './cdp.mjs';
import { RUNS, SCENARIOS } from './manifest.mjs';

const [base, outDir, portArg, onlyArg] = process.argv.slice(2);
const HERE = import.meta.dirname;
const FIXTURES = resolve(outDir, 'dicom');
mkdirSync(FIXTURES, { recursive: true });
const SERIES_ROUTE =
  '/patients/11111111-1111-4111-8111-111111111111/studies/44444444-4444-4444-8444-444444444444/series/55555555-5555-4555-8555-555555555555';
const only = onlyArg ? new Set(onlyArg.split(',')) : null;

/** Generates a scenario's files; returns them in the order to import. */
const fixture = (name, sc, idx) => {
  const dir = resolve(FIXTURES, name);
  execFileSync(process.execPath, [resolve(HERE, 'make-dicom.mjs'), dir, JSON.stringify({ root: `80.2.${idx + 1}`, slices: sc.slices })]);
  const files = readdirSync(dir).sort().map((f) => resolve(dir, f));
  if (sc.subset) return sc.subset.map((i) => files[i]);
  if (sc.order) return sc.order.map((i) => files[i]);
  return files;
};

// ---- page instrumentation (installed before the app's scripts) ------------
// Test instrumentation only, in the page of the test browser: records text
// painted on draw-layer canvases (dwv's "drawLayer" divs) and what each
// canvas holds when the viewer shows it; spies on Copy and the prompt;
// emulates a granted fullscreen (headless Chrome refuses the API).
const INSTRUMENT = `
  window.__painted = [];
  window.__shown = [];
  window.__phase = 'init';
  const content = new WeakMap();
  const layerOf = (canvas) => canvas && canvas.closest && canvas.closest('.drawLayer');
  // Shown: connected, not hidden by the viewer's CSS (visibility) nor by
  // Konva's own layer visibility (display: none on the layer's canvas).
  const visible = (canvas) => canvas.isConnected && getComputedStyle(canvas).visibility === 'visible' && getComputedStyle(canvas).display !== 'none';
  // Phase 80.2.1 F5: when each requested file actually completed (XHR
  // loadend, page time), and every change of the toolbar's calibration
  // (MutationObserver), so pending is checked against real completion.
  window.__files = [];
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    if (/\\/file(?:$|[?#])/.test(String(url))) {
      this.addEventListener('loadend', () => window.__files.push({ t: performance.now(), status: this.status }));
    }
    return open.call(this, method, url, ...rest);
  };
  window.__toolbar = [];
  const readToolbar = () => {
    const c = document.querySelector('[data-testid="length-calibration"]');
    const now = c ? { status: c.dataset.status ?? null, text: c.textContent } : { status: null, text: null };
    const last = window.__toolbar[window.__toolbar.length - 1];
    if (!last || last.status !== now.status || last.text !== now.text) {
      window.__toolbar.push({ t: performance.now(), filesDone: window.__files.length, ...now });
    }
  };
  new MutationObserver(readToolbar).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-status'] });
  // Every Ruler / Rectangle label Konva paints on a draw layer, with its
  // drawing's geometry in image pixels at that moment (recorded after the
  // layer's paint, so after the viewer's guard ran in beforeDraw): the
  // numerical check of every label actually painted.
  window.__labels = [];
  const hookKonva = (K) => {
    if (!K || !K.Layer || K.__labelsHooked) return;
    K.__labelsHooked = true;
    const drawScene = K.Layer.prototype.drawScene;
    K.Layer.prototype.drawScene = function (...args) {
      const result = drawScene.apply(this, args);
      try {
        const canvas = this.getCanvas()._canvas;
        if (layerOf(canvas)) {
          const shown = visible(canvas) && this.isVisible();
          const inverse = this.getAbsoluteTransform().copy().invert();
          for (const t of this.find('.text')) {
            const label = t.getParent();
            const group = label && label.getParent();
            const kind = group && { 'ruler-group': 'ruler', 'rectangle-group': 'rectangle' }[group.name()];
            if (!kind || !t.isVisible()) continue;
            const shape = group.findOne('.shape');
            let a; let b;
            if (shape.getClassName() === 'Line') { const p = shape.points(); a = { x: p[0], y: p[1] }; b = { x: p[2], y: p[3] }; }
            else { a = { x: 0, y: 0 }; b = { x: shape.width(), y: shape.height() }; }
            const m = inverse.copy().multiply(shape.getAbsoluteTransform());
            window.__labels.push({ t: performance.now(), phase: window.__phase, kind, id: group.id(), text: t.text(), visible: shown,
              committed: group.getParent() && group.getParent().name() === 'position-group', imgA: m.point(a), imgB: m.point(b) });
          }
        }
      } catch (e) {
        window.__labels.push({ error: String(e), phase: window.__phase });
      }
      return result;
    };
  };
  // Konva puts itself on window first and registers Layer on that object
  // later (Konva._injectGlobal, then _registerNode): hook when Layer comes.
  let konva;
  Object.defineProperty(window, 'Konva', { configurable: true, enumerable: true, get: () => konva, set: (value) => {
    konva = value;
    if (value && !value.Layer) {
      let layer;
      Object.defineProperty(value, 'Layer', { configurable: true, enumerable: true, get: () => layer, set: (cls) => { layer = cls; hookKonva(value); } });
    } else hookKonva(value);
  } });
  const fill = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
    const c = this.canvas;
    if (layerOf(c)) {
      content.set(c, [...(content.get(c) ?? []), String(text)]);
      window.__painted.push({ text: String(text), visible: visible(c), phase: window.__phase, t: Math.round(performance.now()) });
    }
    return fill.call(this, text, ...rest);
  };
  const clear = CanvasRenderingContext2D.prototype.clearRect;
  CanvasRenderingContext2D.prototype.clearRect = function (...args) {
    if (layerOf(this.canvas)) content.set(this.canvas, []);
    return clear.apply(this, args);
  };
  // A draw layer the viewer starts showing: what its canvas holds then.
  new MutationObserver((records) => {
    for (const r of records) {
      const el = r.target;
      if (el.classList?.contains('drawLayer') && el.getAttribute('data-measurement-labels') === 'guarded') {
        for (const c of el.querySelectorAll('canvas')) window.__shown.push({ texts: [...(content.get(c) ?? [])], phase: window.__phase });
      }
    }
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-measurement-labels'] });
  window.__prompts = 0;
  window.prompt = () => { window.__prompts += 1; return null; };
  window.__copied = [];
  if (navigator.clipboard) {
    const write = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = (text) => { window.__copied.push(text); return write(text).catch(() => undefined); };
  }
  window.__fsCalls = [];
${HEADED ? `
  // Headed (Phase 80.3): the browser's real Fullscreen API, only recorded:
  // each call, its outcome and every real fullscreenchange.
  const request = Element.prototype.requestFullscreen;
  Element.prototype.requestFullscreen = function (...args) {
    window.__fsCalls.push('request');
    return request.apply(this, args).then(() => { window.__fsCalls.push('granted'); }, (e) => { window.__fsCalls.push('refused: ' + e); throw e; });
  };
  const exit = Document.prototype.exitFullscreen;
  Document.prototype.exitFullscreen = function (...args) { window.__fsCalls.push('exit'); return exit.apply(this, args); };
  document.addEventListener('fullscreenchange', () => window.__fsCalls.push(document.fullscreenElement ? 'real:on' : 'real:off'));
` : `
  let fsElement = null;
  Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => true });
  Object.defineProperty(Document.prototype, 'fullscreenElement', { get: () => fsElement });
  Element.prototype.requestFullscreen = function () { window.__fsCalls.push('request'); fsElement = this; setTimeout(() => document.dispatchEvent(new Event('fullscreenchange'))); return Promise.resolve(); };
  Document.prototype.exitFullscreen = function () { window.__fsCalls.push('exit'); fsElement = null; setTimeout(() => document.dispatchEvent(new Event('fullscreenchange'))); return Promise.resolve(); };
`}`;

// Reads the page (DOM and the public Konva global only).
const PAGE = `window.__v = {
  vp() { return document.querySelector('[data-testid="dicom-viewport"]'); },
  stages() { const vp = this.vp(); return (window.Konva?.stages ?? []).filter((s) => vp && vp.contains(s.container()) && s.container().classList.contains('drawLayer')); },
  stage() { const all = this.stages(); return all[all.length - 1]; },
  layer() { return this.stage()?.getLayers()[0]; },
  groups(kind) { return this.stage()?.find('.' + kind + '-group') ?? []; },
  scale() { const st = this.stage(); const r = st.content.getBoundingClientRect(); return { r, sx: r.width / st.width(), sy: r.height / st.height() }; },
  client(node, pt) { const { r, sx, sy } = this.scale(); const p = node.getAbsoluteTransform().point(pt); return { x: r.left + p.x * sx, y: r.top + p.y * sy }; },
  /** A point of a node in the draw layer's own coordinates: image pixels. */
  image(node, pt) { const t = this.layer().getAbsoluteTransform().copy().invert().multiply(node.getAbsoluteTransform()); const p = t.point(pt); return { x: p.x, y: p.y }; },
  imageToClient(pt) { const { r, sx, sy } = this.scale(); const p = this.layer().getAbsoluteTransform().point(pt); return { x: r.left + p.x * sx, y: r.top + p.y * sy }; },
  shape(kind, id) {
    const g = this.groups(kind).find((x) => x.id() === id) ?? (typeof id === 'number' ? this.groups(kind)[id] : null);
    if (!g) return null;
    const shape = g.findOne('.shape'); const label = g.findOne('.label'); const text = g.findOne('.text');
    let a; let b;
    if (shape.getClassName() === 'Line') { const p = shape.points(); a = { x: p[0], y: p[1] }; b = { x: p[2], y: p[3] }; }
    else { a = { x: 0, y: 0 }; b = { x: shape.width(), y: shape.height() }; }
    const lr = label.getClientRect(); const { r, sx, sy } = this.scale();
    const ticks = g.find((n) => /tick/i.test(n.name())).map((n) => n.isVisible());
    return { id: g.id(), visible: g.isVisible(), text: text?.text() ?? null, imgA: this.image(shape, a), imgB: this.image(shape, b),
      clientA: this.client(shape, a), clientB: this.client(shape, b),
      label: { x: r.left + (lr.x + lr.width / 2) * sx, y: r.top + (lr.y + lr.height / 2) * sy }, ticksVisible: ticks.filter(Boolean).length };
  },
  /** The instance on screen: its barcode (index + 1), read from the image canvas. */
  barcode() {
    const vp = this.vp(); if (!this.stage()) return null;
    const canvas = [...vp.querySelectorAll('canvas')].filter((c) => !c.closest('.drawLayer')).sort((x, y) => y.width * y.height - x.width * x.height)[0];
    if (!canvas) return null;
    const ctx = canvas.getContext('2d'); const cr = canvas.getBoundingClientRect();
    let value = 0;
    for (let bit = 0; bit < 9; bit++) {
      const p = this.imageToClient({ x: 16 + bit * 24 + 8, y: 14 });
      const px = Math.round((p.x - cr.left) * canvas.width / cr.width); const py = Math.round((p.y - cr.top) * canvas.height / cr.height);
      if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return null;
      const d = ctx.getImageData(px, py, 1, 1).data;
      if (d[0] > 128) value |= 1 << bit;
    }
    return value;
  },
  /** The draw layer's guard state: its container mark, Konva visibility, canvas CSS. */
  layerState() {
    const st = this.stage(); const l = this.layer(); if (!st || !l) return null;
    const c = l.getCanvas()._canvas; const cs = getComputedStyle(c);
    return { guarded: st.container().getAttribute('data-measurement-labels'), konvaVisible: l.visible(), display: cs.display, visibility: cs.visibility };
  },
  toolbar() { const c = document.querySelector('[data-testid="length-calibration"]'); return c ? { text: c.textContent, status: c.dataset.status } : null; },
  dialog() {
    const d = document.querySelector('[data-testid="measurement-dialog"] [role="dialog"]');
    if (!d) return null;
    const q = (id) => d.querySelector('[data-testid="' + id + '"]');
    const r = d.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { kind: q('measurement-kind')?.textContent ?? null, value: q('measurement-value')?.textContent ?? null,
      unavailableCode: q('measurement-unavailable')?.dataset.code ?? null, unavailable: q('measurement-unavailable')?.textContent ?? null,
      calibration: q('measurement-calibration')?.textContent ?? null, basis: q('measurement-calibration')?.dataset.basis ?? null, level: q('measurement-calibration')?.dataset.level ?? null,
      labelText: q('measurement-label-text')?.textContent ?? null, noteHelp: !!q('measurement-note-help'),
      copyDisabled: [...d.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Copy')?.disabled ?? null,
      visible: d.contains(hit), inFullscreen: document.fullscreenElement ? document.fullscreenElement.contains(d) : null };
  },
  state() { return { painted: window.__painted.length, prompts: window.__prompts, copied: [...window.__copied], fs: [...window.__fsCalls],
    fullscreen: !!document.fullscreenElement, dpr: window.devicePixelRatio, inner: { w: innerWidth, h: innerHeight },
    focus: document.querySelector('[data-testid="dicom-viewer"]')?.dataset.focusMode ?? null,
    guardedLayers: [...document.querySelectorAll('.drawLayer')].map((d) => d.getAttribute('data-measurement-labels')) }; },
};`;

// A covered headed window must not be suspended (as in #82's accept.mjs).
const NO_THROTTLE = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
const results = { runs: [], started: new Date().toISOString(), headed: HEADED };
const idxOf = (name) => SCENARIOS.findIndex((s) => s.name === name);

for (const run of RUNS) {
  const key = `${run.scenario}@${run.dpr}`;
  if (only && !only.has(key) && !only.has(run.scenario)) continue;
  const sc = SCENARIOS.find((s) => s.name === run.scenario);
  const rec = { key, scenario: sc.name, viewer: sc.viewer, dpr: run.dpr, steps: {}, requests: [], errors: [] };
  results.runs.push(rec);
  const port = Number(portArg ?? 9480) + results.runs.length;
  const b = await launch(resolve(outDir, 'chrome'), { port, width: 1366, height: 768, dpr: run.dpr, args: HEADED ? NO_THROTTLE : [] });
  try {
    await b.send('Browser.grantPermissions', { origin: new URL(base).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => undefined);
    if (sc.viewer === 'private') await b.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_KEYCLOAK });
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: INSTRUMENT });
    await b.send('Network.enable');
    // Local only: the app's sign-in check and web fonts are attempted
    // (recorded) but never leave the machine.
    await b.send('Network.setBlockedURLs', { urls: ['*://*.childbex.com/*', '*://fonts.googleapis.com/*', '*://fonts.gstatic.com/*'] });
    b.listeners.push((msg) => {
      if (msg.method === 'Network.requestWillBeSent') rec.requests.push({ method: msg.params.request.method, url: msg.params.request.url.replace(base, '') });
    });
    const ev = (expression) => b.evaluate(`(() => { ${PAGE}; return ${expression}; })()`);
    const phase = (p) => b.evaluate(`window.__phase = ${JSON.stringify(p)}`);
    const rect = (selector) => b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, top: r.top, left: r.left }; })()`);
    const tool = async (label) => { const r = await rect(`button[aria-label="${label}"]`); if (!r) throw new Error('no button ' + label); await b.click(r); await sleep(300); };
    const dblclick = async (p) => {
      await b.mouse('mouseMoved', p.x, p.y, { button: 'none' });
      await b.mouse('mousePressed', p.x, p.y, { clickCount: 1 });
      await b.mouse('mouseReleased', p.x, p.y, { clickCount: 1 });
      await b.mouse('mousePressed', p.x, p.y, { clickCount: 2 });
      await b.mouse('mouseReleased', p.x, p.y, { clickCount: 2 });
      await sleep(600);
    };
    const escape = () => b.key('Escape', 'Escape', 27);
    /** Clicks the (first) button whose accessible name or text matches. */
    const button = async (pattern) => {
      const p = await b.evaluate(`(() => { const e = [...document.querySelectorAll('button')].find((x) => ${pattern}.test((x.getAttribute('aria-label') || x.textContent).trim())); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (p) await b.click(p);
      return !!p;
    };
    const dialogButton = async (name) => {
      const p = await b.evaluate(`(() => { const d = document.querySelector('[data-testid="measurement-dialog"] [role="dialog"]'); const e = d && [...d.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || x.textContent).trim() === ${JSON.stringify(name)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (!p) throw new Error('no dialog button ' + name);
      await b.click(p);
      await sleep(400);
    };
    /** A step: what the page shows after it (the shapes given, toolbar, barcode). */
    const step = async (name, shapes = []) => {
      const snapshot = { toolbar: await ev('__v.toolbar()'), barcode: await ev('__v.barcode()'), state: await ev('__v.state()'), shapes: {} };
      for (const [kind, id] of shapes) snapshot.shapes[id] = { kind, ...(await ev(`__v.shape(${JSON.stringify(kind)}, ${JSON.stringify(id)})`)) };
      rec.steps[name] = { ...(rec.steps[name] ?? {}), ...snapshot };
      return snapshot;
    };
    const openDialog = async (kind, id, name) => {
      const s = await ev(`__v.shape(${JSON.stringify(kind)}, ${JSON.stringify(id)})`);
      await dblclick(s.label);
      const dialog = await ev('__v.dialog()');
      rec.steps[name] = { ...(rec.steps[name] ?? {}), dialog, shapeId: id };
      return dialog;
    };
    const copy = async (name) => {
      const before = (await ev('__v.state()')).copied.length;
      const d = await ev('__v.dialog()');
      if (d && d.copyDisabled === false) await dialogButton('Copy');
      await sleep(300);
      const copied = (await ev('__v.state()')).copied.slice(before);
      rec.steps[name] = { ...(rec.steps[name] ?? {}), copied, copyDisabled: d?.copyDisabled ?? null };
    };

    // ---- load -----------------------------------------------------------
    const idx = idxOf(sc.name);
    const files = fixture(sc.name, sc, idx);
    await phase('load');
    if (sc.viewer === 'public') {
      await b.send('Page.navigate', { url: `${base}/dwv` });
      await sleep(800);
      await importFiles(b, files);
      if (sc.openPart) {
        // The import offers the Series in parts: open the one chosen.
        await b.waitFor(`[...document.querySelectorAll('button')].some((x) => (x.getAttribute('aria-label') || '').includes(${JSON.stringify(sc.openPart)}))`, 15000);
        if (!(await button(`/${sc.openPart}$/`))) throw new Error('no part ' + sc.openPart);
      }
    } else {
      await fetch(`${base}/__series?dir=${sc.name}`);
      await fetch(`${base}/__files?delays=${(sc.delays ?? []).join(',')}&fail=${(sc.fail ?? []).join(',')}`);
      await b.send('Page.navigate', { url: `${base}${SERIES_ROUTE}` });
    }
    if (sc.notDisplayed) {
      // dwv cannot show this Series: nothing to measure. What the page shows.
      await sleep(8000);
      rec.notDisplayed = await b.evaluate(`(() => ({
        toolsEnabled: ${LOADED},
        drawLayers: document.querySelectorAll('[data-testid="dicom-viewport"] .drawLayer').length,
        toolbar: document.querySelector('[data-testid="length-calibration"]')?.textContent ?? null,
        notice: [...document.querySelectorAll('[role="alert"], .MuiAlert-message')].map((e) => e.textContent).join(' | ').slice(0, 400),
      }))()`);
      await b.screenshot(`${sc.name}-not-displayed`);
      throw Object.assign(new Error('not displayed (expected)'), { expected: true });
    }
    /** The id of a drawing of `kind` not among `known` (the one just drawn). */
    const newId = async (kind, known = []) => (await ev(`__v.groups(${JSON.stringify(kind)}).map((g) => g.id())`)).find((id) => !known.includes(id));
    const centre = async () => {
      const vp = await rect('[data-testid="dicom-viewport"]');
      return { x: Math.round(vp.left + vp.w * 0.5), y: Math.round(vp.top + vp.h * 0.5) };
    };
    if (sc.steps.includes('draw-pending')) {
      // F5: try to draw while requested files are still in flight (the first
      // file has completed and dwv shows its image). The viewer sets up its
      // tools only after dwv's loadend (its settle step): what the page allows then.
      await b.waitFor(`window.__files.length >= 1 && !!document.querySelector('[data-testid="dicom-viewport"] canvas')`, 30000);
      await sleep(300);
      await phase('draw-pending');
      const state = () => b.evaluate(`({ filesDone: window.__files.length, t: performance.now(),
        rulerDisabled: document.querySelector('[aria-label="Ruler (length)"]')?.disabled ?? null,
        drawLayers: document.querySelectorAll('[data-testid="dicom-viewport"] .drawLayer').length,
        drawings: (window.Konva?.stages ?? []).reduce((n, s) => n + s.find('.ruler-group').length + s.find('.rectangle-group').length, 0),
        toolbar: document.querySelector('[data-testid="length-calibration"]')?.dataset.status ?? null })`);
      const before = await state();
      const p0 = await centre();
      const ruler = await rect('button[aria-label="Ruler (length)"]');
      if (ruler) await b.click(ruler);
      await sleep(300);
      await b.drag({ x: p0.x - 120, y: p0.y + 60 }, { x: p0.x - 40, y: p0.y + 100 });
      await sleep(400);
      rec.steps['draw-pending'] = { before, after: await state() };
      await b.screenshot(`${key.replace('@', '-')}-draw-pending`);
      await phase('pending-wait');
    }
    await b.waitFor(LOADED, 30000);
    // Issue #81: the "temporary" notice of /dwv stands above the viewer. Scroll
    // by its height, as a user would: the strokes below stay inside the window.
    await b.evaluate(`(() => { const n = [...document.querySelectorAll('[role="alert"]')].find((e) => e.textContent.trim() === 'Annotations in this viewer are temporary and are not saved.'); if (n) window.scrollBy(0, n.offsetHeight + parseFloat(getComputedStyle(n).marginBottom)); })()`);
    const c = await centre();
    const pendingShapes = [];
    // Private viewer: every file the load asked for has completed (XHR
    // loadend; check.mjs requires all of them), then settled. The public
    // viewer reads local files (no request): settled after a pause.
    if (sc.viewer === 'private') await b.waitFor(`window.__files.length >= ${sc.slices.length}`, 30000).catch(() => undefined);
    await sleep(1200);
    if (sc.steps.includes('pending')) {
      rec.steps.pending = { files: await b.evaluate('window.__files'), toolbar: await b.evaluate('window.__toolbar') };
    }
    await phase('loaded');
    rec.loaded = await step('loaded', pendingShapes);

    // ---- drawings -------------------------------------------------------
    await tool('Actual pixels 1:1');
    await tool('Ruler (length)');
    await phase('draw-ruler');
    await b.drag(c, { x: c.x + 60, y: c.y + 45 });
    await sleep(500);
    const rulerId = await newId('ruler', pendingShapes.map(([, id]) => id));
    await step('draw-ruler', [['ruler', rulerId]]);
    await tool('Area (rectangle)');
    await phase('draw-rectangle');
    await b.drag({ x: c.x - 150, y: c.y - 140 }, { x: c.x - 90, y: c.y - 90 });
    await sleep(500);
    const rectId = await newId('rectangle');
    await step('draw-rectangle', [['ruler', rulerId], ['rectangle', rectId]]);
    let both = [['ruler', rulerId], ['rectangle', rectId], ...pendingShapes];

    // ---- dialogs and Copy ----------------------------------------------
    await phase('dialog-ruler');
    await openDialog('ruler', rulerId, 'dialog-ruler');
    await step('dialog-ruler', both);
    await copy('copy-ruler');
    await escape();
    await phase('dialog-rectangle');
    await openDialog('rectangle', rectId, 'dialog-rectangle');
    await step('dialog-rectangle', both);
    await copy('copy-rectangle');
    await escape();

    if (sc.steps.includes('guard-break')) {
      // F2 on the real page, with the production guard: the ruler's Konva
      // text node stops taking any text (its setter is ignored and it reads
      // back a stale value, as a broken node would). dwv's next repaint (a
      // zoom) must conceal the layer; the stale text is never painted visibly.
      await phase('guard-break');
      const broke = await ev(`(() => {
        const g = __v.groups('ruler').find((x) => x.id() === ${JSON.stringify(rulerId)});
        const t = g && g.findOne('.text');
        if (!t) return false;
        window.__restoreText = () => { delete t.text; };
        t.text = function (value) { return value === undefined ? 'STALE 99.99 mm' : this; };
        return true;
      })()`);
      await tool('Zoom and pan');
      await b.wheel(c, -200);
      await sleep(700);
      rec.steps['guard-break'] = { broke, layer: await ev('__v.layerState()') };
      await step('guard-break');
      await phase('guard-recover');
      // The node takes text again: the next repaint (dwv, zoom) is fully
      // guarded, so the layer is shown again with the policy's text.
      await b.evaluate('window.__restoreText && window.__restoreText()');
      await b.wheel(c, 200);
      await sleep(700);
      rec.steps['guard-recover'] = { layer: await ev('__v.layerState()') };
      await step('guard-recover', both);
    }
    if (sc.steps.includes('note-label')) {
      // A note in the label (the editor is single-line: one note line).
      await phase('note-label');
      await openDialog('ruler', rulerId, 'note-open');
      await dialogButton('Edit label');
      await b.key('a', 'KeyA', 65, 2);
      await b.send('Input.insertText', { text: 'Lesion A {length}' });
      await sleep(200);
      await dialogButton('Save label');
      await sleep(400);
      await openDialog('ruler', rulerId, 'note-label');
      await step('note-label', both);
      await copy('note-copy');
      await escape();
    }
    if (sc.steps.includes('dialog-keys')) {
      // Phase 80.3 (#70/#76 keyboard): with the dialog open, dwv's window
      // shortcuts are off: Delete, Backspace, Ctrl+Z and Ctrl+Up/Down change
      // neither the drawings nor the slice. The dialog stays open.
      // Issue #82 (Phase 82.2): dwv changes slice on Ctrl+Shift+Up/Down (not
      // Ctrl alone, as pressed up to Phase 80.3), so those are the keys here,
      // after a positive control with the dialog closed (the slice changes,
      // then back). The barcode is recorded after each arrow key.
      await phase('dialog-keys');
      const control = { start: await ev('__v.barcode()') };
      let [away, back] = [['ArrowUp', 38], ['ArrowDown', 40]];
      await b.key(away[0], away[0], away[1], 2 | 8);
      await sleep(600);
      if ((await ev('__v.barcode()')) === control.start) {
        [away, back] = [back, away];
        await b.key(away[0], away[0], away[1], 2 | 8);
        await sleep(600);
      }
      control.moved = await ev('__v.barcode()');
      await b.key(back[0], back[0], back[1], 2 | 8);
      await sleep(600);
      control.returned = await ev('__v.barcode()');
      await openDialog('ruler', rulerId, 'dialog-keys-open');
      const before = { barcode: await ev('__v.barcode()'), rulers: await ev(`__v.groups('ruler').length`), rects: await ev(`__v.groups('rectangle').length`) };
      await b.key('Delete', 'Delete', 46);
      await b.key('Backspace', 'Backspace', 8);
      await b.key('z', 'KeyZ', 90, 2);
      const arrows = {};
      for (const [name, code] of [away, back]) {
        await b.key(name, name, code, 2 | 8);
        await sleep(400);
        arrows[`Ctrl+Shift+${name}`] = await ev('__v.barcode()');
      }
      await sleep(400);
      const after = { barcode: await ev('__v.barcode()'), rulers: await ev(`__v.groups('ruler').length`), rects: await ev(`__v.groups('rectangle').length`) };
      rec.steps['dialog-keys'] = { before, after, control, arrows, dialogOpen: !!(await ev('__v.dialog()')) };
      await step('dialog-keys', both);
      await escape();
    }
    if (sc.steps.includes('anchor-edit')) {
      await phase('anchor-edit');
      await tool('Ruler (length)');
      const s = await ev(`__v.shape('ruler', ${JSON.stringify(rulerId)})`);
      await b.click(s.label);
      await sleep(300);
      const s2 = await ev(`__v.shape('ruler', ${JSON.stringify(rulerId)})`);
      await b.drag(s2.clientB, { x: s2.clientB.x + 30, y: s2.clientB.y - 20 });
      await sleep(500);
      await escape();
      await step('anchor-edit', both);
      await phase('undo');
      await b.key('z', 'KeyZ', 90, 2);
      await step('undo', both);
      await phase('redo');
      await b.key('y', 'KeyY', 89, 2);
      await step('redo', both);
    }
    if (sc.steps.includes('zoom')) {
      await tool('Zoom and pan');
      await phase('zoom');
      await b.wheel(c, -300);
      await b.wheel(c, -300);
      await sleep(400);
      await step('zoom', both);
      await phase('pan');
      await b.drag({ x: c.x + 100, y: c.y + 100 }, { x: c.x + 40, y: c.y + 60 });
      await step('pan', both);
      await phase('fit');
      await tool('Fit to window');
      await step('fit', both);
      await phase('actual-pixels');
      await tool('Actual pixels 1:1');
      await step('actual-pixels', both);
    }
    if (sc.steps.includes('resize')) {
      // Phase 80.3: the window (headed) or viewport is resized and restored;
      // the same image-pixel geometry must keep the same text.
      const before = await ev('__v.state().inner');
      await phase('resize');
      await b.resize(1100, 680);
      await sleep(1200);
      rec.steps.resize = { inner: await ev('__v.state().inner'), innerBefore: before };
      await step('resize', both);
      await phase('resize-back');
      await b.resize(1366, 768);
      await sleep(1200);
      rec.steps['resize-back'] = { inner: await ev('__v.state().inner') };
      await step('resize-back', both);
    }
    if (sc.steps.includes('slice-change')) {
      await phase('slice-change');
      // dwv takes keys on the window: no click (with a draw tool, a click
      // starts a drawing, which then keeps the arrow keys).
      // To a neighbouring slice: up, or down when the first one is the last.
      const startBarcode = await ev('__v.barcode()');
      let [away, back] = [['ArrowUp', 38], ['ArrowDown', 40]];
      await b.key(away[0], away[0], away[1], 2 | 8);
      await sleep(600);
      if ((await ev('__v.barcode()')) === startBarcode) {
        [away, back] = [back, away];
        await b.key(away[0], away[0], away[1], 2 | 8);
        await sleep(600);
      }
      rec.steps['slice-change'] = { direction: away[0] };
      await b.screenshot(`${key.replace('@', '-')}-slice-change`);
      await step('slice-change', both);
      if (sc.steps.includes('slice-draw')) {
        await tool('Ruler (length)');
        await phase('slice-draw');
        await b.drag({ x: c.x - 60, y: c.y + 80 }, { x: c.x + 20, y: c.y + 80 });
        await sleep(500);
        const all = await ev(`__v.groups('ruler').map((g) => g.id())`);
        const otherId = all.find((id) => id !== rulerId);
        rec.steps['slice-draw'] = { otherId };
        await step('slice-draw', [...both, ['ruler', otherId]]);
        await openDialog('ruler', otherId, 'slice-draw');
        await escape();
      }
      await phase('slice-back');
      await b.key(back[0], back[0], back[1], 2 | 8);
      await sleep(600);
      await step('slice-back', both);
    }
    if (sc.steps.includes('focus-mode')) {
      await phase('focus-mode');
      await b.click(await rect('[data-testid="focus-mode-toggle"]'));
      await sleep(800);
      await step('focus-mode', both);
      await openDialog('ruler', rulerId, 'focus-dialog');
      await step('focus-dialog', both);
      await escape();
      await b.click(await rect('[data-testid="focus-mode-toggle"]'));
      await sleep(900);
      if (sc.steps.includes('focus-exit')) {
        await phase('focus-exit');
        await step('focus-exit', both);
      }
    }
    if (sc.steps.includes('delete')) {
      // Phase 80.3: the Rectangle is selected and deleted (dwv's Delete key
      // on the window); no orphan label remains. Undo brings it back with
      // the same geometry and text; redo deletes it again.
      await phase('delete');
      await tool('Area (rectangle)');
      const r0 = await ev(`__v.shape('rectangle', ${JSON.stringify(rectId)})`);
      await b.click(r0.label);
      await sleep(400);
      await b.key('Delete', 'Delete', 46);
      await sleep(600);
      const count = async () => ({ rects: await ev(`__v.groups('rectangle').length`), rulers: await ev(`__v.groups('ruler').length`),
        painted: await ev(`window.__labels.filter((l) => l.id === ${JSON.stringify(rectId)} && l.visible).length`) });
      const del = await count();
      await sleep(300);
      // No paint of the deleted Rectangle's label after the deletion.
      const del2 = await count();
      rec.steps.delete = { before: r0, counts: del, paintedLater: del2.painted - del.painted };
      await step('delete', [['ruler', rulerId]]);
      await escape();
      await phase('delete-undo');
      await b.key('z', 'KeyZ', 90, 2);
      await sleep(500);
      rec.steps['delete-undo'] = { counts: await count() };
      await step('delete-undo', both);
      await phase('delete-redo');
      await b.key('y', 'KeyY', 89, 2);
      await sleep(500);
      rec.steps['delete-redo'] = { counts: await count() };
      await step('delete-redo', [['ruler', rulerId]]);
      both = [['ruler', rulerId]];
    }
    if (sc.steps.includes('fixed-geometry')) {
      // Phase 80.3 B4: a Ruler between the same image pixels at every DPR
      // (under Fit to window, whose CSS scale does not depend on the DPR),
      // so check.mjs can compare the runs of one scenario at DPR 1 and 2.
      await phase('fixed-geometry');
      await tool('Fit to window');
      await tool('Ruler (length)');
      const known = await ev(`__v.groups('ruler').map((g) => g.id())`);
      // Whole CSS pixels: the input is quantized to device pixels, so only
      // whole CSS pixels are the same positions at every DPR.
      const whole = (p) => ({ x: Math.round(p.x), y: Math.round(p.y) });
      const from = whole(await ev('__v.imageToClient({ x: 90, y: 60 })'));
      const to = whole(await ev('__v.imageToClient({ x: 170, y: 110 })'));
      const vp = await rect('[data-testid="dicom-viewport"]');
      const inside = (p) => p.x > vp.left && p.x < vp.left + vp.w && p.y > vp.top && p.y < vp.top + vp.h;
      if (!inside(from) || !inside(to)) throw new Error('fixed-geometry: target outside the viewport ' + JSON.stringify({ from, to, vp }));
      await b.drag(from, to);
      await sleep(500);
      const fixedId = await newId('ruler', known);
      rec.steps['fixed-geometry'] = { id: fixedId, target: { a: { x: 90, y: 60 }, b: { x: 170, y: 110 } } };
      await step('fixed-geometry', [...both, ['ruler', fixedId]]);
      both = [...both, ['ruler', fixedId]];
    }
    if (sc.steps.includes('vote')) {
      // #70/#76: a vote from the review panel still saves (and only it).
      await phase('vote');
      const before = await (await fetch(`${base}/__stats`)).json();
      // The review panel's own Vote button (its default choice).
      const p = await button('/^Vote$/');
      await sleep(1200);
      const after = await (await fetch(`${base}/__stats`)).json();
      rec.steps.vote = { found: !!p, votesBefore: before.votes.length, votesAfter: after.votes.length, rejected: after.rejected.length, lastVote: after.votes.at(-1) && { id: after.votes.at(-1).id, vote: after.votes.at(-1).body.vote, expected: !!after.votes.at(-1).body.expected } };
    }
    if (sc.second) {
      // A second Series in the same viewer (Clean, then import).
      await phase('second-load');
      const cleanBtn = await rect('button[title="Clean"]');
      if (!cleanBtn) throw new Error('no Clean');
      await b.click(cleanBtn);
      await sleep(800);
      // Clean returns to the imported Series list: choose other files there.
      if (!(await button('/^Choose other files$/'))) throw new Error('no "Choose other files"');
      await sleep(500);
      const files2 = fixture(sc.second.name, sc.second, SCENARIOS.length + idx);
      await importFiles(b, files2);
      await b.waitFor(LOADED, 30000);
      await sleep(1200);
      await step('second-load');
      await tool('Actual pixels 1:1');
      await tool('Ruler (length)');
      await phase('second-draw');
      await b.drag(c, { x: c.x + 60, y: c.y + 45 });
      await sleep(500);
      const id2 = (await ev(`__v.shape('ruler', 0)`))?.id;
      rec.steps['second-draw'] = { id: id2 };
      await step('second-draw', [['ruler', id2]]);
      await openDialog('ruler', id2, 'second-dialog');
      await step('second-dialog', [['ruler', id2]]);
      await copy('second-dialog');
      await escape();
      // The first Series (and its drawings) was replaced.
      both = [['ruler', id2]];
    }
    await phase('end');
    rec.final = await step('end', both);
  } catch (error) {
    if (!error?.expected) {
      rec.errors.push(String(error?.stack ?? error).slice(0, 800));
      try {
        await b.screenshot(`${key.replace('@', '-')}-error`);
      } catch {
        // No screenshot: the error is recorded anyway.
      }
    }
  }
  try {
    rec.painted = await b.evaluate('window.__painted');
    rec.shown = await b.evaluate('window.__shown');
    rec.labels = await b.evaluate('window.__labels');
    rec.files = await b.evaluate('window.__files');
    rec.toolbarLog = await b.evaluate('window.__toolbar');
    rec.console = b.consoleLog.slice(0, 50);
    if (sc.viewer === 'private') rec.trace = await (await fetch(`${base}/__trace`)).json();
  } catch (error) {
    rec.errors.push('collect: ' + String(error).slice(0, 300));
  }
  b.close();
  console.log(`${key}: ${rec.errors.length ? 'ERROR ' + rec.errors[0].split('\n')[0] : 'recorded'} (${Object.keys(rec.steps).length} steps, ${rec.painted?.length ?? 0} paints)`);
  await sleep(500);
}
results.finished = new Date().toISOString();
const file = resolve(outDir, `results${onlyArg ? '-partial' : ''}.json`);
writeFileSync(file, JSON.stringify(results, null, 1));
console.log('wrote', file);
process.exit(0);
