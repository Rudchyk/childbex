// Issue #82 Phase 82.2: keyboard-isolation acceptance in real dwv 0.35.1
// (production build, synthetic DICOM only), in the private viewer. It
// records what happens; check-accept.mjs decides PASS/FAIL. probe.mjs (Phase
// 82.1) stays as it was: it produced the 82.1 evidence.
//
// Every tested shortcut has a positive control: the same key, the same
// shape selected, nothing open, must visibly act. Each isolation case then
// records, before and after the key: the drawings and their geometry, the
// slice on screen (the image's barcode), dwv's crosshair, the vote requests
// sent (mock API trace), and after closing: whether the undo/redo history
// is intact (Ctrl+Z then Ctrl+Y act on the expected drawing).
//
// Also: menu keyboard use (a vote on the slice on screen, one request),
// focus mode, the key right after the opening click, a load while the menu
// holds the shortcuts (dwv switches them on by itself then: the viewer must
// switch them off again before any key event), and the viewer lifecycle
// (dwv's window keydown listeners, from the debugger).
//
// Phase 82.2.1: Ctrl+Space with Ctrl released first; dwv's listener before,
// after the key and once the overlay is closed; an unsaved draft and the
// menu's Discard (P6); the browser's real fullscreen, recorded (headed runs:
// focus mode); Clean and a reload in the public viewer.
// Phase 82.2.2 (F3): Ctrl+Enter with Ctrl released while Enter auto-repeats,
// on a vote item and on Discard.
//
// Test-page instrumentation only (none in the app): a wrapper that logs
// window keydown capture listeners added or removed, with a task counter.
// Usage: node accept.mjs <baseUrl> <outDir> <cdpPort> [dpr]
//   baseUrl: docs/issue-80/verify/serve.mjs, started on <outDir>/dicom.
//   HEADED=1: a visible window at a real device pixel ratio.
import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FAKE_KEYCLOAK, HEADED, importFiles, launch, LOADED, sleep } from '../../issue-80/verify/cdp.mjs';
import { SCENARIOS } from '../../issue-80/verify/manifest.mjs';

const [base, outDir, portArg, dprArg = '1'] = process.argv.slice(2);
const dpr = Number(dprArg);
const V80 = resolve(import.meta.dirname, '../../issue-80/verify');
const SERIES_ROUTE =
  '/patients/11111111-1111-4111-8111-111111111111/studies/44444444-4444-4444-8444-444444444444/series/55555555-5555-4555-8555-555555555555';
/** The mock API's image ids, by file index (files sort in instance order). */
const imageId = (i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i + 1).padStart(12, '0')}`;
const sc = SCENARIOS.find((s) => s.name === 'privatePatient');
execFileSync(process.execPath, [resolve(V80, 'make-dicom.mjs'), resolve(outDir, 'dicom', 'accept82'), JSON.stringify({ root: '82.2.1', slices: sc.slices })]);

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
  'Ctrl+Space': [' ', 'Space', 32, CTRL],
  // Phase 82.2.1: Ctrl goes up before Space (one gesture, two releases).
  'Ctrl+Space (Ctrl up first)': async () => {
    const send = (type, k, code, keyCode, modifiers) => b.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: keyCode, modifiers });
    await send('rawKeyDown', 'Control', 'ControlLeft', 17, CTRL);
    await send('rawKeyDown', ' ', 'Space', 32, CTRL);
    await send('keyUp', 'Control', 'ControlLeft', 17, 0);
    await send('keyUp', ' ', 'Space', 32, 0);
  },
  // Phase 82.2.2 (F3): Ctrl goes up while Enter is held; Enter auto-repeats.
  'Ctrl+Enter (Ctrl up, Enter repeats)': async () => {
    const send = (type, k, code, keyCode, modifiers, autoRepeat = false) => b.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: keyCode, modifiers, autoRepeat });
    await send('rawKeyDown', 'Control', 'ControlLeft', 17, CTRL);
    await send('rawKeyDown', 'Enter', 'Enter', 13, CTRL);
    await send('keyUp', 'Control', 'ControlLeft', 17, 0);
    await send('rawKeyDown', 'Enter', 'Enter', 13, 0, true);
    await send('rawKeyDown', 'Enter', 'Enter', 13, 0, true);
    await send('keyUp', 'Enter', 'Enter', 13, 0);
  },
  Space: [' ', 'Space', 32, 0],
  Escape: ['Escape', 'Escape', 27, 0],
  ArrowDown: ['ArrowDown', 'ArrowDown', 40, 0],
  Enter: ['Enter', 'Enter', 13, 0],
};
/** The keys under test, and the shape that must be selected for each. */
const TESTED = [
  ['Delete', 'ruler'], ['Backspace', 'ruler'], ['Delete', 'rectangle'], ['Backspace', 'rectangle'],
  ['Ctrl+Z', null], ['Ctrl+Y', null], ['Ctrl+Shift+ArrowUp', null], ['Ctrl+Shift+ArrowDown', null], ['Ctrl+Space', null],
  ['Ctrl+Space (Ctrl up first)', null],
];

// Block-scoped and once per window: Chrome may run a new-document script
// again in a reused window (a top-level const would then throw).
const INSTRUMENT = `if (!window.__kd) {
  // Phase 82.2.2: what became of each real requestFullscreen (only read).
  window.__fs = [];
  const request = Element.prototype.requestFullscreen;
  Element.prototype.requestFullscreen = function (...args) {
    const p = request.apply(this, args);
    p.then(() => window.__fs.push('granted'), (e) => window.__fs.push('refused: ' + e));
    return p;
  };
  window.__kd = [];
  window.__tick = 0;
  (function loop() { window.__tick += 1; setTimeout(loop, 0); })();
  const menuOpen = () => !!document.querySelector('[data-testid="review-context-menu"] [role="menu"]');
  const capture = (o) => o === true || !!(o && o.capture);
  const add = EventTarget.prototype.addEventListener;
  const remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, options) {
    if (this === window && type === 'keydown' && capture(options)) window.__kd.push({ op: 'add', tick: window.__tick, t: performance.now(), menu: menuOpen() });
    return add.call(this, type, fn, options);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, options) {
    if (this === window && type === 'keydown' && capture(options)) window.__kd.push({ op: 'remove', tick: window.__tick, t: performance.now(), menu: menuOpen() });
    return remove.call(this, type, fn, options);
  };
}`;

const PAGE = `({
  vp() { return document.querySelector('[data-testid="dicom-viewport"]'); },
  stage() { const vp = this.vp(); const all = (window.Konva?.stages ?? []).filter((s) => vp && vp.contains(s.container()) && s.container().classList.contains('drawLayer')); return all[all.length - 1]; },
  layer() { return this.stage()?.getLayers()[0]; },
  groups(kind) { return this.stage()?.find('.' + kind + '-group') ?? []; },
  scale() { const st = this.stage(); const r = st.content.getBoundingClientRect(); return { r, sx: r.width / st.width(), sy: r.height / st.height() }; },
  imageToClient(pt) { const { r, sx, sy } = this.scale(); const p = this.layer().getAbsoluteTransform().point(pt); return { x: r.left + p.x * sx, y: r.top + p.y * sy }; },
  geometry(kind) { const g = this.groups(kind)[0]; if (!g) return null; const s = g.findOne('.shape'); const t = this.layer().getAbsoluteTransform().copy().invert().multiply(s.getAbsoluteTransform());
    const pts = s.getClassName() === 'Line' ? [{ x: s.points()[0], y: s.points()[1] }, { x: s.points()[2], y: s.points()[3] }] : [{ x: 0, y: 0 }, { x: s.width(), y: s.height() }];
    return pts.map((p) => t.point(p)).map((p) => Math.round(p.x * 100) / 100 + ',' + Math.round(p.y * 100) / 100).join(' '); },
  labelPoint(kind) { const g = this.groups(kind)[0]; if (!g) return null; const r = g.findOne('.label').getClientRect(); const { r: cr, sx, sy } = this.scale(); return { x: cr.left + (r.x + r.width / 2) * sx, y: cr.top + (r.y + r.height / 2) * sy }; },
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
  crosshair() { return !!document.querySelector('[id$="-scroll-crosshair-horizontal"], [id$="-scroll-crosshair-vertical"]'); },
  menuOpen() { return !!document.querySelector('[data-testid="review-context-menu"] [role="menu"]'); },
  dialogOpen() { return !!document.querySelector('[data-testid="measurement-dialog"] [role="dialog"]'); },
  focusMode() { return document.querySelector('[data-testid="dicom-viewer"]')?.dataset.focusMode ?? null; },
  // The browser's real Fullscreen API (not emulated here): its element,
  // and whether the viewer and the open menu are inside it (visible).
  fullscreen() {
    const fe = document.fullscreenElement; if (!fe) return null;
    const menu = document.querySelector('[data-testid="review-context-menu"] [role="menu"]');
    return { viewer: fe.contains(this.vp()), menu: menu ? fe.contains(menu) : null };
  },
  commentField() { const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim() === 'Comment'); return l ? document.getElementById(l.htmlFor) : null; },
  comment() { return this.commentField()?.value ?? null; },
})`;

// Headed: a covered window is still rendered at full speed.
const NO_THROTTLE = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
const b = await launch(outDir, { port: Number(portArg), dpr, args: HEADED ? NO_THROTTLE : [] });
process.on('exit', () => b.close());
const ev = (expr) => b.evaluate(`(() => { const __p = ${PAGE}; return ${expr.replaceAll('__v.', '__p.')}; })()`);
const rect = (selector) => b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, top: r.top, left: r.left }; })()`);
const tool = async (label) => { const r = await rect(`button[aria-label="${label}"]`); if (!r) throw new Error('no button ' + label); await b.click(r); await sleep(300); };
const key = (name) => (typeof KEYS[name] === 'function' ? KEYS[name]() : b.key(...KEYS[name]));
const trace = async () => (await (await fetch(`${base}/__trace`)).json()).filter((e) => /^vote/.test(e.endpoint ?? ''));
const windowKeydown = async () => {
  const { result } = await b.send('Runtime.evaluate', { expression: 'window' });
  const { listeners } = await b.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
  await b.send('Runtime.releaseObject', { objectId: result.objectId });
  return listeners.filter((l) => l.type === 'keydown' && l.useCapture).length;
};
const snap = async () => ({
  rulers: await ev(`__v.groups('ruler').length`), rectangles: await ev(`__v.groups('rectangle').length`),
  ruler: await ev(`__v.geometry('ruler')`), rectangle: await ev(`__v.geometry('rectangle')`),
  barcode: await ev('__v.barcode()'), crosshair: await ev('__v.crosshair()'),
  menu: await ev('__v.menuOpen()'), dialog: await ev('__v.dialogOpen()'), focusMode: await ev('__v.focusMode()'),
  fullscreen: await ev('__v.fullscreen()'),
  dwvListeners: await windowKeydown(), votes: (await trace()).length,
});

const out = { phase: '82.2.2', dpr, headed: HEADED, started: new Date().toISOString(), cases: [], extra: {} };
const record = (c) => { out.cases.push(c); console.log(c.kind, c.name, c.before && c.after ? `${JSON.stringify(diff(c.before, c.after))}` : ''); };
const diff = (a, z) => Object.fromEntries(Object.keys(a).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(z[k])).map((k) => [k, `${a[k]}→${z[k]}`]));

await b.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_KEYCLOAK + INSTRUMENT });
await fetch(`${base}/__reset`, { method: 'POST' });
await fetch(`${base}/__series?dir=accept82`);
await fetch(`${base}/__files?delays=&fail=`);
await b.send('Page.navigate', { url: `${base}${SERIES_ROUTE}` });
await b.waitFor(LOADED, 60000).catch(async (error) => { await b.screenshot('load-timeout'); throw error; });
await sleep(1500);

const vp = await rect('[data-testid="dicom-viewport"]');
const c = { x: Math.round(vp.left + vp.w * 0.5), y: Math.round(vp.top + vp.h * 0.5) };
const away = { x: c.x + 130, y: c.y - 90 };

// ---- setup: the middle slice, a rectangle then a ruler (undo stack: rect, ruler)
await tool('Ruler (length)');
await b.drag({ x: c.x - 60, y: c.y + 40 }, { x: c.x - 20, y: c.y + 70 });
await sleep(500);
const MIDDLE = 2;
for (let i = 0; i < 4 && (await ev('__v.barcode()')) > MIDDLE; i++) await key('Ctrl+Shift+ArrowDown');
for (let i = 0; i < 4 && (await ev('__v.barcode()')) < MIDDLE; i++) await key('Ctrl+Shift+ArrowUp');
if ((await ev('__v.barcode()')) !== MIDDLE) throw new Error('not on the middle slice');
await key('Ctrl+Z');
await tool('Area (rectangle)');
await b.drag({ x: c.x - 150, y: c.y - 110 }, { x: c.x - 90, y: c.y - 60 });
await sleep(400);
await tool('Ruler (length)');
await b.drag(c, { x: c.x + 90, y: c.y + 60 });
await sleep(500);
const baseline = await snap();
out.baseline = baseline;
if (baseline.rulers !== 1 || baseline.rectangles !== 1) throw new Error(`setup: ${baseline.rulers} rulers, ${baseline.rectangles} rectangles`);

const closeAll = async () => {
  for (let i = 0; i < 3 && ((await ev('__v.menuOpen()')) || (await ev('__v.dialogOpen()'))); i++) await key('Escape');
};
/** Back to the baseline: both drawings, middle slice, no crosshair, nothing open. */
const restore = async () => {
  await closeAll();
  for (let i = 0; i < 4 && ((await ev(`__v.groups('ruler').length`)) === 0 || (await ev(`__v.groups('rectangle').length`)) === 0); i++) {
    await key('Ctrl+Z');
    if ((await ev(`__v.groups('ruler').length`)) === 1 && (await ev(`__v.groups('rectangle').length`)) === 1) break;
  }
  for (let i = 0; i < 4 && ((await ev(`__v.groups('ruler').length`)) === 0 || (await ev(`__v.groups('rectangle').length`)) === 0); i++) await key('Ctrl+Y');
  for (let i = 0; i < 4 && (await ev('__v.barcode()')) > MIDDLE; i++) await key('Ctrl+Shift+ArrowDown');
  for (let i = 0; i < 4 && (await ev('__v.barcode()')) < MIDDLE; i++) await key('Ctrl+Shift+ArrowUp');
  if (await ev('__v.crosshair()')) await key('Ctrl+Space');
  const now = await snap();
  return now.rulers === 1 && now.rectangles === 1 && now.ruler === baseline.ruler && now.rectangle === baseline.rectangle && now.barcode === MIDDLE && !now.crosshair && !now.menu && !now.dialog;
};
const select = async (kind) => {
  if (!kind) return;
  await tool(kind === 'ruler' ? 'Ruler (length)' : 'Area (rectangle)');
  const p = await ev(`__v.labelPoint('${kind}')`);
  if (p) { await b.click(p); await sleep(300); }
};
/** Ctrl+Y needs something to redo: the ruler's creation, undone. */
const prepare = async (k) => { if (k === 'Ctrl+Y') { await key('Ctrl+Z'); await sleep(200); } };
const OPENERS = {
  mouse: async () => {
    await b.mouse('mouseMoved', away.x, away.y, { button: 'none' });
    await b.mouse('mousePressed', away.x, away.y, { button: 'right', buttons: 2 });
    await b.mouse('mouseReleased', away.x, away.y, { button: 'right', buttons: 0 });
    await sleep(500);
  },
  'Shift+F10': async () => {
    await b.evaluate(`document.querySelector('[data-testid="dicom-viewport"]').focus()`);
    await b.key('F10', 'F10', 121, SHIFT);
    await sleep(500);
  },
  'ContextMenu key': async () => {
    await b.evaluate(`document.querySelector('[data-testid="dicom-viewport"]').focus()`);
    await b.key('ContextMenu', 'ContextMenu', 93, 0);
    await sleep(500);
  },
};
/** After a case, nothing open: is dwv's undo/redo history as before? */
const historyCheck = async (k) => {
  await closeAll();
  await sleep(200);
  // dwv's listener once the overlay is gone (back on: 1).
  const closedListeners = await windowKeydown();
  if (k === 'Ctrl+Y') {
    // The ruler's creation is still the one to redo.
    const before = await snap();
    await key('Ctrl+Y');
    const after = await snap();
    return { ok: before.rulers === 0 && after.rulers === 1 && after.ruler === baseline.ruler, before: before.rulers, after: after.rulers, closedListeners };
  }
  // The ruler's creation is still the last step: undo removes it, redo
  // brings it back with the same geometry.
  const s0 = await snap();
  await key('Ctrl+Z');
  const s1 = await snap();
  await key('Ctrl+Y');
  const s2 = await snap();
  return { ok: s0.rulers === 1 && s1.rulers === 0 && s1.rectangles === s0.rectangles && s2.rulers === 1 && s2.ruler === baseline.ruler, rulers: [s0.rulers, s1.rulers, s2.rulers], closedListeners };
};

// ---- controls: nothing open, the shortcut acts --------------------------------
for (const [k, kind] of TESTED) {
  const restored = await restore();
  await prepare(k);
  await select(kind);
  const before = await snap();
  await key(k);
  await sleep(300);
  record({ kind: 'control', name: `${k}${kind ? ` (${kind} selected)` : ''}`, key: k, shape: kind, restored, before, after: await snap() });
}

// ---- isolation: the menu open (three openers), the same keys --------------
for (const opener of Object.keys(OPENERS)) {
  for (const [k, kind] of TESTED) {
    if (opener !== 'mouse' && kind === 'rectangle') continue; // the rectangle with the mouse-opened menu
    const restored = await restore();
    await prepare(k);
    await select(kind);
    await OPENERS[opener]();
    const before = await snap();
    await key(k);
    await sleep(300);
    const after = await snap();
    const history = await historyCheck(k);
    record({ kind: 'isolation', opener, name: `${opener} menu: ${k}${kind ? ` (${kind} selected)` : ''}`, key: k, shape: kind, restored, before, after, history });
  }
}

// ---- the key right after the opening right click (no pause) ---------------
{
  const restored = await restore();
  await select('ruler');
  const before = await snap();
  await b.mouse('mouseMoved', away.x, away.y, { button: 'none' });
  await b.mouse('mousePressed', away.x, away.y, { button: 'right', buttons: 2 });
  await b.mouse('mouseReleased', away.x, away.y, { button: 'right', buttons: 0 });
  await b.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  await sleep(500);
  record({ kind: 'race', name: 'Delete with no pause after the right click', restored, before, after: await snap() });
}

// ---- after Escape the shortcuts work again ----------------------------------
{
  const restored = await restore();
  await select('ruler');
  await OPENERS.mouse();
  const opened = await ev('__v.menuOpen()');
  await key('Escape');
  await sleep(300);
  await select('ruler');
  const before = await snap();
  await key('Delete');
  await sleep(300);
  record({ kind: 'restored', name: 'menu closed with Escape, then Delete', opened, restored, before, after: await snap() });
}

// ---- the measurement dialog (PR #79), the real slice shortcut ---------------
{
  const restored = await restore();
  const label = await ev(`__v.labelPoint('ruler')`);
  await b.mouse('mouseMoved', label.x, label.y, { button: 'none' });
  for (const n of [1, 2]) { await b.mouse('mousePressed', label.x, label.y, { clickCount: n }); await b.mouse('mouseReleased', label.x, label.y, { clickCount: n }); }
  await sleep(700);
  for (const k of ['Delete', 'Backspace', 'Ctrl+Z', 'Ctrl+Shift+ArrowUp', 'Ctrl+Shift+ArrowDown', 'Ctrl+Space']) {
    const before = await snap();
    await key(k);
    await sleep(300);
    record({ kind: 'dialog', name: `dialog open: ${k}`, key: k, restored, before, after: await snap() });
  }
  await closeAll();
  await sleep(200);
  out.extra.dialogClosedListeners = await windowKeydown();
}

// ---- menu keyboard use: a vote on the slice on screen -----------------------
{
  const restored = await restore();
  await select('ruler');
  await OPENERS['Shift+F10']();
  const before = await snap();
  const votesBefore = (await trace()).length;
  await key('ArrowDown');
  await key('Enter');
  await sleep(1500);
  const after = await snap();
  const sent = (await trace()).slice(votesBefore);
  record({ kind: 'vote', name: 'Shift+F10, ArrowDown, Enter: one vote', restored, before, after, sent, expectedTarget: imageId(MIDDLE - 1) });
}

// ---- an unsaved draft: Ctrl+Space on "Discard" keeps it (P6) ---------------
// Both orders of release; then the positive control: plain Space discards.
{
  const restored = await restore();
  const saved = await ev('__v.comment()');
  await b.evaluate(`(() => { const __p = ${PAGE}; __p.commentField().focus(); })()`);
  await b.send('Input.insertText', { text: 'draft 82' });
  await sleep(400);
  await OPENERS.mouse();
  const focusDiscard = () => b.evaluate(`(() => { const i = [...document.querySelectorAll('[data-testid="review-context-menu"] [role="menuitem"]')].find((x) => x.textContent.includes('Discard')); i?.focus(); return !!i && document.activeElement === i; })()`);
  const discardFocused = await focusDiscard();
  const before = { ...(await snap()), comment: await ev('__v.comment()') };
  await key('Ctrl+Space');
  await sleep(300);
  await focusDiscard();
  await key('Ctrl+Space (Ctrl up first)');
  await sleep(400);
  const after = { ...(await snap()), comment: await ev('__v.comment()') };
  // 82.2.2 (F3): Ctrl+Enter, Ctrl released, Enter auto-repeating.
  await focusDiscard();
  await key('Ctrl+Enter (Ctrl up, Enter repeats)');
  await sleep(400);
  const afterEnter = { ...(await snap()), comment: await ev('__v.comment()') };
  await focusDiscard();
  await key('Space');
  await sleep(600);
  const control = { comment: await ev('__v.comment()'), votes: (await trace()).length };
  record({ kind: 'draft', name: 'draft: Ctrl+Space (both release orders) and Ctrl+Enter held (Ctrl up, repeats) on Discard keep it; Space discards it', restored, saved, discardFocused, before, after, afterEnter, control });
  await closeAll();
}

// ---- 82.2.2 (F3): a vote item, Ctrl+Enter held with Ctrl released first ----
// The auto-repeating Enter must not vote; the control: a plain Enter on the
// same item votes once.
{
  const restored = await restore();
  await select('ruler');
  await OPENERS['Shift+F10']();
  const focused = await b.evaluate(`(() => { const a = document.activeElement; return a?.getAttribute('role') === 'menuitemradio' && a.getAttribute('aria-disabled') !== 'true' ? a.textContent : null; })()`);
  const before = await snap();
  await key('Ctrl+Enter (Ctrl up, Enter repeats)');
  await sleep(1200);
  const after = await snap();
  const votesBefore = (await trace()).length;
  await key('Enter');
  await sleep(1500);
  const control = { ...(await snap()), sent: (await trace()).slice(votesBefore) };
  record({ kind: 'enterRepeat', name: 'vote item: Ctrl+Enter held (Ctrl up, repeats) does not vote; plain Enter votes once', restored, focused, before, after, control });
  await closeAll();
}

// ---- focus mode: the menu in it, Escape closes the menu only ----------------
{
  const restored = await restore();
  out.extra.focusDiag = { hasFocus: await b.evaluate('document.hasFocus()'), fullscreenEnabled: await b.evaluate('document.fullscreenEnabled') };
  await b.click(await rect('button[aria-label="Focus mode"]'));
  await sleep(800);
  out.extra.focusDiag.requests = await b.evaluate('window.__fs');
  await select('ruler');
  await OPENERS.mouse();
  const before = await snap();
  await key('Delete');
  await sleep(300);
  const after = await snap();
  await key('Escape');
  await sleep(500);
  const afterEscape = await snap();
  record({ kind: 'focus', name: 'focus mode: menu open, Delete, then Escape', restored, before, after, afterEscape });
  if (afterEscape.focusMode === 'true' || afterEscape.focusMode === 'on') await b.click(await rect('button[aria-label="Focus mode"]'));
  await sleep(500);
}

// ---- a load while the menu holds the shortcuts --------------------------------
// The first image arrives with the menu open: dwv sets up its toolbox then,
// switching its shortcuts on by itself; the viewer must switch them off again
// in the same task (before any key event).
{
  await closeAll();
  // Headed: no real fullscreen left over across the navigation (recorded).
  out.extra.fullscreenBeforeReload = await b.evaluate('!!document.fullscreenElement');
  if (out.extra.fullscreenBeforeReload) { await b.evaluate('document.exitFullscreen()').catch(() => undefined); await sleep(800); }
  await fetch(`${base}/__files?delays=4000,4000,4000&fail=`);
  await b.send('Page.navigate', { url: `${base}${SERIES_ROUTE}` });
  await b.waitFor(`!!document.querySelector('[data-testid="dicom-viewport"]')`, 30000).catch(async (error) => {
    await b.screenshot('reload-no-viewport');
    out.extra.reloadNoViewport = { path: await b.evaluate('location.pathname'), ids: await b.evaluate(`[...new Set([...document.querySelectorAll('[data-testid]')].map((e) => e.dataset.testid))].join(',')`) };
    writeFileSync(resolve(outDir, `accept-82.2.2-dpr${dpr}${HEADED ? '-headed' : ''}-aborted.json`), JSON.stringify(out, null, 2));
    throw error;
  });
  await sleep(500);
  await OPENERS['Shift+F10']();
  const openedBeforeImage = { menu: await ev('__v.menuOpen()'), image: !!(await ev(`!!document.querySelector('[data-testid="dicom-viewport"] canvas')`)) };
  const mark = await b.evaluate('window.__kd.length');
  await b.waitFor(LOADED, 60000).catch(() => undefined);
  await sleep(1500);
  const events = await b.evaluate(`window.__kd.slice(${mark})`);
  const listenersNow = await windowKeydown();
  const menuNow = await ev('__v.menuOpen()');
  out.extra.loadDuringHold = { openedBeforeImage, events, listenersNow, menuNow };
  record({ kind: 'load', name: 'first image arrives while the menu is open', openedBeforeImage, events, listenersNow, menuNow });
  await closeAll();
  await fetch(`${base}/__files?delays=&fail=`);
}

// ---- lifecycle: viewers unmounted and mounted (in-app navigation) ---------
{
  await closeAll();
  const viewers = () => b.evaluate(`document.querySelectorAll('[data-testid="dicom-viewport"]').length`);
  const at = async () => ({ route: await b.evaluate('location.pathname'), viewers: await viewers(), listeners: await windowKeydown() });
  const go = async (path) => {
    await b.evaluate(`history.pushState({}, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate'))`);
    await sleep(2500);
  };
  const life = { loaded: await at() };
  await go('/no-viewer-82');
  life.noViewer1 = await at();
  await go('/dwv');
  life.publicViewer = await at();
  // Phase 82.2.1 (Clean, a replacement): local files in the public viewer,
  // Clean, the files again, Clean again. No data: no dwv listener.
  const dir = resolve(outDir, 'dicom', 'accept82');
  const files = readdirSync(dir).filter((f) => f.endsWith('.dcm')).sort().map((f) => resolve(dir, f));
  const loadLocal = async () => {
    try {
      await importFiles(b, files);
    } catch (error) {
      // Recorded (the check then fails), never skipped silently.
      life.publicImportError = {
        error: String(error).slice(0, 200), path: await b.evaluate('location.pathname'), focusMode: await ev('__v.focusMode()'),
        ids: await b.evaluate(`[...new Set([...document.querySelectorAll('[data-testid]')].map((e) => e.dataset.testid))].join(',')`),
      };
      await b.screenshot('public-import-missing');
      return;
    }
    await b.waitFor(LOADED, 60000).catch(() => undefined);
    await sleep(1500);
  };
  const clean = async () => {
    const r = await rect('button[title="Clean"]');
    if (r) await b.click(r);
    await sleep(1500);
  };
  await loadLocal();
  life.publicLoaded = await at();
  await clean();
  life.publicCleaned = await at();
  // After Clean the import's result stays: its Series is opened again from
  // it (the viewer's replacement path: reset, then the files again).
  const reopen = await rect('[data-testid="local-import-series"] button');
  if (reopen) {
    await b.click(reopen);
    await b.waitFor(LOADED, 60000).catch(() => undefined);
    await sleep(1500);
  } else life.publicReopenMissing = true;
  life.publicReloaded = await at();
  await clean();
  life.publicCleanedAgain = await at();
  await go('/no-viewer-82');
  life.noViewer2 = await at();
  await go(SERIES_ROUTE);
  await b.waitFor(LOADED, 60000).catch(() => undefined);
  await sleep(1500);
  life.privateAgain = await at();
  await go('/no-viewer-82');
  life.noViewer3 = await at();
  out.extra.lifecycle = life;
  record({ kind: 'lifecycle', name: 'viewers / dwv window keydown listeners', life });
}

out.console = b.consoleLog;
out.votesTotal = await trace();
writeFileSync(resolve(outDir, `accept-82.2.2-dpr${dpr}${HEADED ? '-headed' : ''}.json`), JSON.stringify(out, null, 2));
console.log('written');
process.exit(0); // the CDP socket keeps node alive; 'exit' closes Chrome
