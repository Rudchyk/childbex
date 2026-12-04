// Issue #82 Phase 82.1: reproduces the keyboard leak of the private viewer's
// review context menu in real dwv 0.35.1 (production build, synthetic DICOM
// only), and measures dwv's window keydown listeners over the viewer's
// lifecycle. It changes nothing in the app; it records what happens.
//
// Reuses the Issue #80 harness: cdp.mjs (Chrome over CDP), make-dicom.mjs and
// the `privatePatient` scenario of manifest.mjs, served by serve.mjs.
// Usage: node probe.mjs <baseUrl> <outDir> <cdpPort> [dpr]
//   baseUrl: docs/issue-80/verify/serve.mjs, started on <outDir>/dicom.
//   HEADED=1 runs a visible window at a real device pixel ratio.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FAKE_KEYCLOAK, HEADED, launch, LOADED, sleep } from '../../issue-80/verify/cdp.mjs';
import { SCENARIOS } from '../../issue-80/verify/manifest.mjs';

const [base, outDir, portArg, dprArg = '1'] = process.argv.slice(2);
const dpr = Number(dprArg);
const V80 = resolve(import.meta.dirname, '../../issue-80/verify');
const SERIES_ROUTE =
  '/patients/11111111-1111-4111-8111-111111111111/studies/44444444-4444-4444-8444-444444444444/series/55555555-5555-4555-8555-555555555555';
const sc = SCENARIOS.find((s) => s.name === 'privatePatient');
execFileSync(process.execPath, [resolve(V80, 'make-dicom.mjs'), resolve(outDir, 'dicom', 'probe82'), JSON.stringify({ root: '82.1.1', slices: sc.slices })]);

// CDP modifiers: Alt 1, Ctrl 2, Meta 4, Shift 8.
const CTRL = 2;
const SHIFT = 8;
const KEYS = {
  Delete: ['Delete', 'Delete', 46, 0],
  Backspace: ['Backspace', 'Backspace', 8, 0],
  'Ctrl+Z': ['z', 'KeyZ', 90, CTRL],
  'Ctrl+Y': ['y', 'KeyY', 89, CTRL],
  'Ctrl+Shift+ArrowUp': ['ArrowUp', 'ArrowUp', 38, CTRL | SHIFT],
  'Ctrl+Shift+ArrowDown': ['ArrowDown', 'ArrowDown', 40, CTRL | SHIFT],
  'Ctrl+ArrowUp': ['ArrowUp', 'ArrowUp', 38, CTRL],
  Escape: ['Escape', 'Escape', 27, 0],
};

const PAGE = `({
  vp() { return document.querySelector('[data-testid="dicom-viewport"]'); },
  stage() { const vp = this.vp(); const all = (window.Konva?.stages ?? []).filter((s) => vp && vp.contains(s.container()) && s.container().classList.contains('drawLayer')); return all[all.length - 1]; },
  layer() { return this.stage()?.getLayers()[0]; },
  rulers() { return this.stage()?.find('.ruler-group') ?? []; },
  scale() { const st = this.stage(); const r = st.content.getBoundingClientRect(); return { r, sx: r.width / st.width(), sy: r.height / st.height() }; },
  imageToClient(pt) { const { r, sx, sy } = this.scale(); const p = this.layer().getAbsoluteTransform().point(pt); return { x: r.left + p.x * sx, y: r.top + p.y * sy }; },
  rulerLine() { const g = this.rulers()[0]; if (!g) return null; const p = g.findOne('.shape').points(); return p.map((v) => Math.round(v * 100) / 100).join(','); },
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
      if (ctx.getImageData(px, py, 1, 1).data[0] > 128) value |= 1 << bit;
    }
    return value;
  },
  menuOpen() { return !!document.querySelector('[data-testid="review-context-menu"] [role="menu"]'); },
  dialogOpen() { return !!document.querySelector('[data-testid="measurement-dialog"] [role="dialog"]'); },
  active() { const a = document.activeElement; return a ? (a.getAttribute('role') || a.tagName) + (a.getAttribute('data-testid') ? '#' + a.getAttribute('data-testid') : '') : null; },
})`;

// Headed: a window covered by others is still rendered at full speed (Chrome
// otherwise throttles it, and the viewer's load never settles).
const NO_THROTTLE = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
const b = await launch(outDir, { port: Number(portArg), dpr, args: HEADED ? NO_THROTTLE : [] });
// Never leave the browser running, also when a step throws.
process.on('exit', () => b.close());
const ev = (expr) => b.evaluate(`(() => { const __p = ${PAGE}; return ${expr.replaceAll('__v.', '__p.')}; })()`);
const rect = (selector) => b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, top: r.top, left: r.left }; })()`);
const tool = async (label) => { const r = await rect(`button[aria-label="${label}"]`); if (!r) throw new Error('no button ' + label); await b.click(r); await sleep(300); };
const key = (name) => b.key(...KEYS[name]);
const rightClick = async (p) => {
  await b.mouse('mouseMoved', p.x, p.y, { button: 'none' });
  await b.mouse('mousePressed', p.x, p.y, { button: 'right', buttons: 2 });
  await b.mouse('mouseReleased', p.x, p.y, { button: 'right', buttons: 0 });
  await sleep(500);
};

/** dwv's (and everyone's) keydown listeners on window, from the debugger. */
const windowKeydown = async () => {
  const { result } = await b.send('Runtime.evaluate', { expression: 'window' });
  const { listeners } = await b.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
  await b.send('Runtime.releaseObject', { objectId: result.objectId });
  const keydown = listeners.filter((l) => l.type === 'keydown');
  return { capture: keydown.filter((l) => l.useCapture).length, bubble: keydown.filter((l) => !l.useCapture).length };
};
const snap = async () => ({ rulers: await ev('__v.rulers().length'), line: await ev('__v.rulerLine()'), barcode: await ev('__v.barcode()'), menu: await ev('__v.menuOpen()'), dialog: await ev('__v.dialogOpen()'), focus: await ev('__v.active()'), listeners: await windowKeydown() });

const out = { dpr, headed: HEADED, started: new Date().toISOString(), cases: [], listeners: {} };
const record = (name, extra) => { out.cases.push({ name, ...extra }); console.log(name, JSON.stringify(extra)); };

await b.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_KEYCLOAK });
await fetch(`${base}/__series?dir=probe82`);
await fetch(`${base}/__files?delays=&fail=`);
await b.send('Page.navigate', { url: `${base}${SERIES_ROUTE}` });
await b.waitFor(LOADED, 60000).catch(async (error) => { await b.screenshot('load-timeout'); throw error; });
await b.waitFor(`window.Konva && (window.Konva.stages ?? []).length > 0`, 30000).catch(() => undefined);
await sleep(1500);
out.listeners.loaded = await windowKeydown();

const vp = await rect('[data-testid="dicom-viewport"]');
const c = { x: Math.round(vp.left + vp.w * 0.5), y: Math.round(vp.top + vp.h * 0.5) };
// Away from the ruler (drawn towards +x, +y), inside the visible viewport.
const away = { x: c.x - 120, y: c.y - 80 };

// The middle slice (3 slices: 1..3): a slice change is possible both ways.
// The viewer may first show any slice (the file that arrived first). The
// barcode is read through the draw layer, which dwv creates with the first
// drawing: a throwaway ruler first, undone once on the middle slice.
await tool('Ruler (length)');
await b.drag({ x: c.x - 60, y: c.y + 40 }, { x: c.x - 20, y: c.y + 70 });
await sleep(500);
const startBarcode = 2;
for (let i = 0; i < 4 && (await ev('__v.barcode()')) > startBarcode; i++) await key('Ctrl+Shift+ArrowDown');
for (let i = 0; i < 4 && (await ev('__v.barcode()')) < startBarcode; i++) await key('Ctrl+Shift+ArrowUp');
out.startBarcode = await ev('__v.barcode()');
if (out.startBarcode !== startBarcode) throw new Error(`not on the middle slice: ${out.startBarcode}`);
await key('Ctrl+Z');

await b.drag(c, { x: c.x + 90, y: c.y + 60 });
await sleep(500);
out.setupRulers = await ev('__v.rulers().length');
if (out.setupRulers !== 1) throw new Error(`setup: ${out.setupRulers} rulers, expected 1`);
/** Selects the ruler as a user does with the Ruler tool: a click on its label. */
const labelPoint = () => ev(`(() => { const g = __v.rulers()[0]; if (!g) return null; const r = g.findOne('.label').getClientRect(); const { r: cr, sx, sy } = __v.scale(); return { x: cr.left + (r.x + r.width / 2) * sx, y: cr.top + (r.y + r.height / 2) * sy }; })()`);
const select = async () => { const p = await labelPoint(); if (p) { await b.click(p); await sleep(300); } };
const closeAll = async () => { for (let i = 0; i < 3 && ((await ev('__v.menuOpen()')) || (await ev('__v.dialogOpen()'))); i++) await key('Escape'); };
const restore = async () => {
  await closeAll();
  // the ruler back (undo a delete / redo an undo), the middle slice again
  for (let i = 0; i < 3 && (await ev('__v.rulers().length')) === 0; i++) { await key('Ctrl+Z'); }
  for (let i = 0; i < 3 && (await ev('__v.rulers().length')) === 0; i++) { await key('Ctrl+Y'); }
  for (let i = 0; i < 4 && (await ev('__v.barcode()')) !== startBarcode; i++) { await key('Ctrl+Shift+ArrowDown'); }
  for (let i = 0; i < 4 && (await ev('__v.barcode()')) !== startBarcode; i++) { await key('Ctrl+Shift+ArrowUp'); }
};

// ---- C0 control: menu closed, the shortcuts are live ---------------------
for (const k of ['Delete', 'Ctrl+Z', 'Ctrl+Shift+ArrowUp', 'Ctrl+Shift+ArrowDown']) {
  await restore();
  await select();
  const before = await snap();
  await key(k);
  await sleep(300);
  record(`C0 control, no menu: ${k}`, { before, after: await snap() });
}

// ---- C1 mouse-opened menu, the drawing selected --------------------------
const menuKeys = ['Delete', 'Backspace', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+ArrowUp', 'Ctrl+Shift+ArrowDown', 'Ctrl+ArrowUp'];
for (const k of menuKeys) {
  await restore();
  if (k === 'Ctrl+Y') { await key('Ctrl+Z'); await sleep(200); } // something to redo
  else await select();
  await rightClick(away);
  const before = await snap();
  await key(k);
  await sleep(300);
  record(`C1 mouse-opened menu: ${k}`, { before, after: await snap() });
}

// ---- C2 keyboard-opened menu (Shift+F10, viewport focused) ---------------
for (const k of ['Delete', 'Backspace', 'Ctrl+Z', 'Ctrl+Shift+ArrowUp', 'Ctrl+Shift+ArrowDown']) {
  await restore();
  await select();
  await b.evaluate(`document.querySelector('[data-testid="dicom-viewport"]').focus()`);
  await b.key('F10', 'F10', 121, SHIFT);
  await sleep(500);
  const before = await snap();
  await key(k);
  await sleep(300);
  record(`C2 Shift+F10 menu: ${k}`, { before, after: await snap() });
}

// ---- C3 race: the key right after the opening click (no pause) -----------
{
  await restore();
  await select();
  const before = await snap();
  await b.mouse('mouseMoved', away.x, away.y, { button: 'none' });
  await b.mouse('mousePressed', away.x, away.y, { button: 'right', buttons: 2 });
  await b.mouse('mouseReleased', away.x, away.y, { button: 'right', buttons: 0 });
  await b.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  await sleep(500);
  record('C3 Delete with no pause after the right click', { before, after: await snap() });
}

// ---- C4 after the menu closed: the shortcuts work again -------------------
{
  await restore();
  await select();
  await rightClick(away);
  await key('Escape');
  await sleep(300);
  await select();
  const before = await snap();
  await key('Delete');
  await sleep(300);
  record('C4 menu closed with Escape, then Delete', { before, after: await snap() });
}

// ---- C5 the measurement dialog (#79 suspension), for comparison ----------
{
  await restore();
  const label = await labelPoint();
  await b.mouse('mouseMoved', label.x, label.y, { button: 'none' });
  for (const n of [1, 2]) { await b.mouse('mousePressed', label.x, label.y, { clickCount: n }); await b.mouse('mouseReleased', label.x, label.y, { clickCount: n }); }
  await sleep(700);
  const before = await snap();
  await key('Delete');
  await key('Ctrl+Shift+ArrowUp');
  await sleep(300);
  record('C5 measurement dialog open: Delete, Ctrl+Shift+ArrowUp', { before, after: await snap() });
  await closeAll();
  out.listeners.afterDialog = await windowKeydown();
}

// ---- C6 lifecycle: the viewer unmounted (in-app navigation), then new ones
// Each point: the route, whether a viewer is mounted, and window keydown
// listeners. One mounted viewer holds one capture listener (dwv's).
{
  await closeAll();
  const viewers = () => b.evaluate(`document.querySelectorAll('[data-testid="dicom-viewport"]').length`);
  const at = async () => ({ route: await b.evaluate('location.pathname'), viewers: await viewers(), ...(await windowKeydown()) });
  const go = async (path) => {
    await b.evaluate(`history.pushState({}, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate'))`);
    await sleep(2500);
  };
  out.listeners.beforeUnmount = await at();
  // A page without a viewer (the private viewer unmounts).
  await go('/no-viewer-82');
  out.listeners.noViewer1 = await at();
  // The public viewer (a new dwv App), then away again.
  await go('/dwv');
  out.listeners.publicViewer = await at();
  await go('/no-viewer-82');
  out.listeners.noViewer2 = await at();
  // The private viewer again.
  await go(SERIES_ROUTE);
  await b.waitFor(LOADED, 30000).catch(() => undefined);
  await sleep(1500);
  out.listeners.privateAgain = await at();
  record('C6 listeners over the lifecycle', out.listeners);
}

out.console = b.consoleLog;
writeFileSync(resolve(outDir, `probe-82.1-dpr${dpr}${HEADED ? '-headed' : ''}.json`), JSON.stringify(out, null, 2));
b.close();
