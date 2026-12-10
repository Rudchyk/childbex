// Issue #81 Phase 81.1: the practical DWV roundtrip spike. Real dwv 0.35.1
// (unpatched) in headless Chrome over CDP, real mouse and keyboard input,
// synthetic DICOM only (docs/issue-80/verify/make-dicom.mjs). The PRODUCTION
// #80 policy and load accounting are served type-stripped (harness.mjs).
// Writes <outDir>/results-dpr<N>.json: every check with its evidence.
// Usage: node spike81.mjs <outDir> [dpr=1] [httpPort=4392] [cdpPort=9492]
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launch, sleep } from '../../issue-80/verify/cdp.mjs';
import { makeSeries, startServer } from './harness.mjs';

const [outArg, dprArg, httpArg, cdpArg] = process.argv.slice(2);
if (!outArg) throw new Error('usage: node spike81.mjs <outDir> [dpr] [httpPort] [cdpPort]');
const outDir = resolve(outArg);
const DPR = Number(dprArg ?? 1);
const srv = await startServer(outDir, Number(httpArg ?? 4392));

/* ------------------------------ fixtures -------------------------------- */
const ANISO = String.raw`0.8\0.5`; // row 0.8 mm, column 0.5 mm
const ISO = String.raw`0.7\0.7`;
const series = (name, root, slices) => ({ name, urls: makeSeries(srv.fixturesDir, name, { root, slices }) });
const FX = {
  aniso: series('aniso', '81.10', [0, 1, 2].map(() => ({ ps: ANISO }))),
  iso: series('iso', '81.11', [0, 1, 2].map(() => ({ ps: ISO }))),
  // File order s001..s005, but positions out of order: dwv's slice order differs.
  ooo: series('ooo', '81.12', [10, 0, 7.5, 2.5, 5].map((z) => ({ ps: ANISO, z }))),
  partial: series('partial', '81.13', [0, 1, 2].map(() => ({ ps: ANISO }))),
  multiframe: series('multiframe', '81.14', [{ ps: ANISO, frames: 3 }]),
  // The SAME UIDs as `aniso` (same root), different pixel spacing: a changed image.
  replaced: series('replaced', '81.10', [0, 1, 2].map(() => ({ ps: String.raw`0.6\0.6` }))),
};
// F1 (Phase 81.1.1): the SAME files as `aniso` (same SOP UIDs, same geometry
// headers, so the same header fingerprint) with different pixel bytes.
FX.repixel = (() => {
  const dir = join(srv.fixturesDir, 'repixel');
  mkdirSync(dir, { recursive: true });
  const files = readdirSync(join(srv.fixturesDir, 'aniso')).sort();
  for (const f of files) {
    const bytes = readFileSync(join(srv.fixturesDir, 'aniso', f));
    for (let i = bytes.length - 4096; i < bytes.length; i += 2) bytes[i] ^= 0x01; // last pixels, low byte
    writeFileSync(join(dir, f), bytes);
  }
  return { name: 'repixel', urls: files.map((f) => `/dicom/repixel/${f}`) };
})();
const SPACING = { aniso: { cs: 0.5, rs: 0.8 }, iso: { cs: 0.7, rs: 0.7 }, ooo: { cs: 0.5, rs: 0.8 } };
// The image id each URL is requested as (the private viewer's itemsMapping).
const imageIdByUrl = {};
for (const fx of Object.values(FX)) for (const u of fx.urls) imageIdByUrl[u] = randomUUID();
// `replaced` is the same images as `aniso` (same ids), changed in storage.
FX.replaced.urls.forEach((u, i) => { imageIdByUrl[u] = imageIdByUrl[FX.aniso.urls[i]]; });
FX.repixel.urls.forEach((u, i) => { imageIdByUrl[u] = imageIdByUrl[FX.aniso.urls[i]]; });
const scopes = {};
const scopeOf = (name) => (scopes[name] ??= { projectId: randomUUID(), patientId: randomUUID(), seriesId: randomUUID() });
scopes.replaced = scopeOf('aniso');

/* ------------------------------ harness --------------------------------- */
const results = { dpr: DPR, startedAt: new Date().toISOString(), checks: [], evidence: {} };
const check = (id, name, pass, detail) => {
  results.checks.push({ id, name, result: pass ? 'PASS' : 'FAIL', detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${pass ? '' : ` — ${JSON.stringify(detail).slice(0, 300)}`}`);
};
const b = await launch(outDir, { port: Number(cdpArg ?? 9492), width: 1100, height: 760, dpr: DPR });
const ev = (expr) => b.evaluate(expr);
results.browser = await b.send('Browser.getVersion').then((v) => v.product);
const evidenceDpr = async () => (results.devicePixelRatio = await ev('devicePixelRatio'));

const open = async (fx, { plan = {}, waitVerified = true } = {}) => {
  srv.setPlan(plan);
  await b.send('Page.navigate', { url: `${srv.base}/page/index.html` });
  await b.waitFor('window.ready === true && window.spike?.ready === true');
  await ev(`mountViewer(${JSON.stringify(fx.urls)}).then(() => true)`);
  await b.waitFor(`(() => { const s = viewer.tracker?.summary(); return !!s && s.ended && s.settled; })()`, 30000);
  if (waitVerified) await b.waitFor(`volume().status === 'verified'`, 10000);
  await evidenceDpr();
};
const begin = (name) => ev(`spike.begin(${JSON.stringify({ scope: scopeOf(name), imageIdByUrl })})`);
const setTool = (shape) => ev(`(() => {
  const app = viewer.app;
  if (${JSON.stringify(shape)} === 'ZoomAndPan') { app.setTool('ZoomAndPan'); app.getActiveLayerGroup().setActiveLayer(0); return true; }
  app.setTool('Draw'); app.setToolFeatures({ shapeName: ${JSON.stringify(shape)} });
  const lg = app.getActiveLayerGroup(); const dl = lg.getDrawLayers()[0];
  if (dl) lg.setActiveLayerById(dl.getId());
  return true; })()`);
/** Screen (CSS) point of an image-pixel point, through dwv's own mapping (undefined off-canvas: refused). */
const toScreen = async (x, y) => {
  const p = await ev(`(() => {
  const vl = viewer.app.getActiveLayerGroup().getBaseViewLayer();
  const d = vl.planePosToDisplay(new dwv.Point2D(${x}, ${y}));
  const r = document.getElementById('v').getBoundingClientRect();
  return { x: r.left + d.getX(), y: r.top + d.getY() }; })()`);
  if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y)) throw new Error(`toScreen(${x}, ${y}) = ${JSON.stringify(p)}`);
  return p;
};
/** Image-pixel point of a screen point, through dwv's own mapping. */
const toImage = (p) => ev(`(() => {
  const vl = viewer.app.getActiveLayerGroup().getBaseViewLayer();
  const r = document.getElementById('v').getBoundingClientRect();
  const q = vl.displayToPlanePos(new dwv.Point2D(${p.x} - r.left, ${p.y} - r.top));
  return [q.getX(), q.getY()]; })()`);
/** Image pixels per CSS pixel at the current view (the drawing resolution). */
const imagePxPerCss = async () => {
  const a = await toImage({ x: 250, y: 250 });
  const c = await toImage({ x: 350, y: 350 });
  return Math.max(Math.abs(c[0] - a[0]) / 100, Math.abs(c[1] - a[1]) / 100);
};
/** The middle of the viewer, always over the image area. */
const VIEW_CENTRE = { x: 300, y: 300 };
const goSlice = (i) => ev(`(() => { const vc = window.vc(); const v = vc.getCurrentIndex().getValues(); v[2] = ${i}; vc.setCurrentIndex(new dwv.Index(v)); return true; })()`);
const currentSop = () => ev(`(() => { const vc = window.vc(); return viewer.app.getData(viewer.dataId).image.getImageUid(vc.getCurrentIndex()); })()`);
const snap = () => ev('spike.snapshot()');
const submits = () => ev('spike.submits.length');
const idle = async () => { await sleep(80); await ev('spike.queue.idle().then(() => true)'); await sleep(30); };
const serverRow = (id) => ev(`(() => { const r = spike.server.db.annotations.get(${JSON.stringify(id)}); return r ? JSON.parse(JSON.stringify(r)) : null; })()`);
const history = () => ev('JSON.parse(JSON.stringify(spike.server.db.history))');
const undoState = () => ev('spike.undoState()');
const dwvLog = () => ev('dwvLog.slice()');
const nodeCenter = (uid, selector) => ev(`(() => {
  const dl = viewer.app.getDrawLayers()[0]; const g = dl.getKonvaLayer().findOne('#' + ${JSON.stringify(uid)});
  const n = ${JSON.stringify(selector)} === 'group' ? g : g?.findOne(${JSON.stringify(selector)});
  if (!n) return null;
  const c = dl.getKonvaStage().container().getBoundingClientRect(); const r = n.getClientRect();
  return { x: c.left + r.x + r.width / 2, y: c.top + r.y + r.height / 2 }; })()`);
/**
 * A screen point ON the annotation's own stroke (not its bbox centre, which
 * dwv's dashed label connector can cover), confirmed by Konva's hit test.
 */
const grabShape = async (uid) => {
  const p = await ev(`(() => {
    const dl = viewer.app.getDrawLayers()[0]; const stage = dl.getKonvaStage();
    const g = dl.getKonvaLayer().findOne('#' + ${JSON.stringify(uid)}); const s = g?.findOne('.shape');
    if (!s) return { missing: true };
    const c = stage.container().getBoundingClientRect(); const T = s.getAbsoluteTransform();
    const box = s.getClientRect({ skipStroke: true }); // absolute (stage) box
    const along = (t) => {
      if (s.points) { const q = s.points(); return T.point({ x: q[0] + (q[2] - q[0]) * t, y: q[1] + (q[3] - q[1]) * t }); }
      return { x: box.x + box.width * t, y: box.y }; // the rectangle's top edge
    };
    const tried = [];
    for (const t of [0.25, 0.35, 0.65, 0.75, 0.15, 0.85]) {
      const a = along(t);
      const hit = stage.getIntersection(a);
      if (hit === s) return { x: c.left + a.x, y: c.top + a.y, t };
      tried.push([t, a, hit ? hit.className + ':' + hit.name() : null]);
    }
    return { tried, visible: g.isVisible(), layers: viewer.app.getDrawLayers().length }; })()`);
  if (!Number.isFinite(p?.x)) throw new Error(`no grabbable point on the shape of ${uid}: ${JSON.stringify(p)}`);
  return p;
};
const moveShape = async (uid, dx, dy) => { const p = await grabShape(uid); await b.drag(p, { x: p.x + dx, y: p.y + dy }); };
const anchorCenters = (uid) => ev(`(() => {
  const dl = viewer.app.getDrawLayers()[0]; const g = dl.getKonvaLayer().findOne('#' + ${JSON.stringify(uid)});
  const c = dl.getKonvaStage().container().getBoundingClientRect();
  return (g?.find('.anchor') ?? []).map((a) => { const r = a.getClientRect(); return { x: c.left + r.x + r.width / 2, y: c.top + r.y + r.height / 2 }; }); })()`);
const dblclick = async (p) => {
  await b.mouse('mouseMoved', p.x, p.y, { button: 'none' });
  for (const clickCount of [1, 2]) {
    await b.mouse('mousePressed', p.x, p.y, { clickCount });
    await b.mouse('mouseReleased', p.x, p.y, { clickCount });
  }
  await sleep(250);
};
const CTRL = 2;
const oracleLength = ([[x0, y0], [x1, y1]], { cs, rs }) => Math.hypot((x1 - x0) * cs, (y1 - y0) * rs);
const oracleAreaCm2 = ([[x0, y0], [x1, y1]], { cs, rs }) => (Math.abs(x1 - x0) * cs * Math.abs(y1 - y0) * rs) / 100;
const close = (a, b2, tol = 1e-9) => Math.abs(a - b2) <= tol * Math.max(1, Math.abs(b2));
const ptClose = (p, q, tol) => Math.abs(p[0] - q[0]) <= tol && Math.abs(p[1] - q[1]) <= tol;
const repsById = (s) => Object.fromEntries(s.filter((a) => a.id).map((a) => [a.id, a.rep]));

/* ============ A + B: draw, edit label, roundtrip, DPR/zoom/pan/fullscreen ============ */
for (const name of ['aniso', 'iso']) {
  const fx = FX[name];
  const sp = SPACING[name];
  await open(fx);
  await begin(name);
  const first = await ev('spike.hydrateFromServer()');
  check(`A0-${name}`, 'empty Series: nothing restored', first.status === 'hydrated' && first.restored.length === 0, first);
  await goSlice(1);
  const sop1 = await currentSop();
  // Ruler between chosen image points, with the real mouse.
  await setTool('Ruler');
  const target = [[40.25, 60.5], [150.75, 120.25]];
  const p0 = await toScreen(...target[0]);
  const p1 = await toScreen(...target[1]);
  await b.drag(p0, p1);
  await setTool('Rectangle');
  const r0 = await toScreen(170, 150);
  const r1 = await toScreen(110, 200); // dragged up-left: dwv normalises
  await b.drag(r0, r1);
  await idle();
  let s = await snap();
  const ruler = s.find((a) => a.rep?.kind === 'ruler');
  const rect = s.find((a) => a.rep?.kind === 'rectangle');
  const drawTol = (await imagePxPerCss()) + 1e-6;
  check(`A1-${name}`, 'Ruler stored in image pixels where the mouse was (not CSS/device px)',
    !!ruler && ptClose(ruler.rep.geometry.points[0], target[0], drawTol) && ptClose(ruler.rep.geometry.points[1], target[1], drawTol),
    { stored: ruler?.rep.geometry.points, target, tolImagePx: drawTol, dpr: DPR });
  check(`A2-${name}`, 'Rectangle stored normalised (min, max) in image pixels',
    !!rect && rect.rep.geometry.points[0][0] <= rect.rep.geometry.points[1][0] && rect.rep.geometry.points[0][1] <= rect.rep.geometry.points[1][1],
    { stored: rect?.rep.geometry.points });
  check(`A3-${name}`, 'both bound to the SOP Instance UID on screen, frame null',
    !!ruler && !!rect && ruler.sop === sop1 && rect.sop === sop1 && ruler.rep.image.frame === null, { sop1, r: ruler?.sop, q: rect?.sop });

  // Label position (real drag of dwv's label) and note (dwv's ROI dialog hook).
  const labelAt = await nodeCenter(ruler.trackingUid, '.label');
  await b.drag(labelAt, { x: labelAt.x + 40, y: labelAt.y + 25 });
  await ev(`dwv.custom.openRoiDialog = (annotation, onSave) => { annotation.textExpr = annotation.textExpr + '\\nLesion A (synthetic)'; onSave(annotation); }; true`);
  await dblclick(await grabShape(ruler.trackingUid));
  await idle();
  s = await snap();
  const ruler2 = s.find((a) => a.id === ruler.id);
  check(`A4-${name}`, 'label position and note are captured', !!ruler2?.rep.label.position && ruler2.rep.label.expression === '{length}\nLesion A (synthetic)',
    { label: ruler2?.rep.label });

  // B: zoom, pan, "fullscreen" (larger container, refit) change no stored geometry and save nothing.
  const before = JSON.stringify(repsById(s));
  const submitsBefore = await submits();
  await setTool('ZoomAndPan');
  const centre = VIEW_CENTRE;
  await b.wheel(centre, -300);
  await b.wheel(centre, -300);
  await b.drag(centre, { x: centre.x + 60, y: centre.y - 40 });
  await ev(`document.getElementById('wrap').classList.add('full'); viewer.app.fitToContainer(); true`);
  await sleep(200);
  await ev(`document.getElementById('wrap').classList.remove('full'); viewer.app.fitToContainer(); true`);
  await sleep(200);
  const zoomed = await ev(`viewer.app.getActiveLayerGroup().getScale().x`);
  s = await snap();
  check(`B1-${name}`, 'zoom, pan and container resize leave persisted geometry unchanged',
    JSON.stringify(repsById(s)) === before, { relativeZoomAfter: zoomed });
  check(`B2-${name}`, 'view changes create no persistence boundary', (await submits()) === submitsBefore, { submitsBefore, after: await submits() });
  // Draw at a different zoom: still image pixels.
  await setTool('ZoomAndPan');
  await b.wheel(VIEW_CENTRE, -400);
  await setTool('Ruler');
  const zScale = await ev(`viewer.app.getActiveLayerGroup().getScale().x`);
  const zTol = (await imagePxPerCss()) + 1e-6;
  // Two image points on screen at this zoom: around the view centre.
  const zc = await toImage(VIEW_CENTRE);
  const zt = [[zc[0] - 20.25, zc[1] - 10.5], [zc[0] + 15.75, zc[1] + 12.25]];
  await b.drag(await toScreen(...zt[0]), await toScreen(...zt[1]));
  await idle();
  s = await snap();
  const zr = s.find((a) => a.rep?.kind === 'ruler' && a.id !== ruler.id);
  check(`B3-${name}`, 'a Ruler drawn while zoomed is stored in image pixels',
    !!zr && zTol < drawTol && ptClose(zr.rep.geometry.points[0], zt[0], zTol) && ptClose(zr.rep.geometry.points[1], zt[1], zTol),
    { stored: zr?.rep.geometry.points, target: zt, relativeZoom: zScale, tolImagePx: zTol, unzoomedTol: drawTol });

  const session1 = await snap();
  const exported = await ev('spike.exportServer()');
  results.evidence[`server-${name}-dpr${DPR}`] = JSON.parse(exported).annotations.map((r) => ({ id: r.id, revision: r.revision, deleted: r.deleted, kind: r.rep.kind, keys: Object.keys(r) }));
  check(`A5-${name}`, 'stored rows contain no measured value', !/quantif|"length"|"surface"|"value"/.test(exported), { bytes: exported.length });

  // Full page reload: a new page, a new dwv App, the server state through JSON.
  await open(fx);
  await ev(`spike.importServer(${JSON.stringify(exported)})`);
  await begin(name);
  const undo0 = await undoState();
  const logStart = (await dwvLog()).length;
  const h = await ev('spike.hydrateFromServer()');
  const logAfter = (await dwvLog()).slice(logStart);
  const restored = await snap();
  check(`A6-${name}`, 'every stored annotation restored after reload', h.status === 'hydrated' && h.restored.length === session1.length && h.refused.length === 0, h);
  const s1 = repsById(session1);
  const s2 = repsById(restored);
  check(`A7-${name}`, 'exact geometry, label, position, colour and image binding survive (bit-identical numbers)',
    JSON.stringify(Object.keys(s1).sort().map((k) => s1[k])) === JSON.stringify(Object.keys(s1).sort().map((k) => s2[k])), { ids: Object.keys(s1) });
  check(`A8-${name}`, 'identity: same ids; tracking UID derived from the id (2.25)',
    restored.every((a) => s1[a.id] && a.trackingUid === `2.25.${BigInt('0x' + a.id.replace(/-/g, '')).toString(10)}`), restored.map((a) => [a.id, a.trackingUid]));
  // #80: values are dwv's recomputation through the production policy, equal to the independent oracle.
  const measured = restored.map((a) => {
    const g = a.rep.geometry.points;
    const expected = a.rep.kind === 'ruler' ? oracleLength(g, sp) : oracleAreaCm2(g, sp);
    return { id: a.id, kind: a.rep.kind, expected, dwv: a.readout.value, text: a.readout.text, readout: a.readout, quantification: a.quantification, label: a.label, session1: session1.find((x) => x.id === a.id)?.readout.value };
  });
  check(`A9-${name}`, 'restored values recomputed (production #80 policy) = independent oracle = session 1',
    measured.every((m) => close(m.dwv, m.expected) && close(m.session1, m.expected)), measured);
  check(`A10-${name}`, 'canvas label text through the policy: value + note line',
    measured.some((m) => m.label.includes('\nNote: Lesion A (synthetic)')) && measured.every((m) => /^\d/.test(m.label)), measured.map((m) => m.label));
  check(`A11-${name}`, 'Konva shapes drawn at the stored image coordinates',
    restored.filter((a) => a.rep.kind === 'ruler').every((a) => JSON.stringify(a.konva?.points) === JSON.stringify(a.rep.geometry.points.flat())),
    restored.map((a) => ({ k: a.konva?.points, g: a.rep.geometry.points })));
  check(`H1-${name}`, 'hydration adds no undo history', JSON.stringify(await undoState()) === JSON.stringify(undo0) && undo0.size === 0,
    { before: undo0, after: await undoState() });
  check(`H2-${name}`, 'hydration emits no undo events and no persistence submit',
    !logAfter.some((e) => ['undoadd', 'undo', 'redo'].includes(e.type)) && (await submits()) === 0,
    { events: logAfter.map((e) => e.type), submits: await submits() });
  await sleep(200);
  check(`H3-${name}`, 'restored annotations are saved state (no autosave echo)',
    Object.values(await ev('spike.queue.summary()')).every((e) => e.status === 'saved') && (await history()).length === JSON.parse(exported).history.length,
    await ev('spike.queue.summary()'));
  // Visible only on their own slice.
  await goSlice(1);
  await sleep(100);
  const on1 = (await snap()).every((a) => a.konva?.visible);
  await goSlice(0);
  await sleep(100);
  const on0 = (await snap()).some((a) => a.konva?.visible);
  check(`A12-${name}`, 'shown on their image only', on1 && !on0, { on1, on0 });
  // Ctrl+Z right after restoring: nothing to undo, nothing changes.
  await goSlice(1);
  await b.key('z', 'KeyZ', 90, CTRL);
  await idle();
  check(`H4-${name}`, 'Ctrl+Z after restore removes nothing and saves nothing',
    (await snap()).length === restored.length && (await submits()) === 0, { n: (await snap()).length, submits: await submits() });
  results.evidence[`restored-${name}-dpr${DPR}`] = measured;
}

/* ============ F + G: persistence boundaries, undo/redo, #82 ============ */
{
  await open(FX.aniso);
  await begin('aniso'); // its server is fresh (new page): an empty Series again
  await ev('spike.hydrateFromServer()');
  await goSlice(2);
  await setTool('Ruler');
  const a0 = await toScreen(30, 30);
  const a1 = await toScreen(90, 70);
  // F1: a preview never saves: pointer down, several moves, check, then release.
  await b.mouse('mouseMoved', a0.x, a0.y, { button: 'none' });
  await b.mouse('mousePressed', a0.x, a0.y);
  for (let i = 1; i <= 6; i++) { await b.mouse('mouseMoved', a0.x + ((a1.x - a0.x) * i) / 6, a0.y + ((a1.y - a0.y) * i) / 6, { buttons: 1 }); await sleep(30); }
  const midSubmits = await submits();
  const midLog = (await dwvLog()).filter((e) => e.type.startsWith('undo') || e.type.startsWith('annotation')).length;
  await b.mouse('mouseReleased', a1.x, a1.y);
  await idle();
  const created = (await snap())[0];
  check('F1', 'a drawing in progress (preview) creates no annotation event and no save', midSubmits === 0 && midLog === 0, { midSubmits, midLog });
  check('F2', 'completed creation: exactly one create, revision 1', (await submits()) === 1 && (await serverRow(created.id))?.revision === 1,
    { submits: await submits(), row: await serverRow(created.id) });

  // F3: anchor edit — nothing during the drag, one update after it.
  await setTool('Ruler');
  await b.click(await grabShape(created.trackingUid));
  const anchors = await anchorCenters(created.trackingUid);
  const an = anchors[1];
  await b.mouse('mouseMoved', an.x, an.y, { button: 'none' });
  await b.mouse('mousePressed', an.x, an.y);
  for (let i = 1; i <= 5; i++) { await b.mouse('mouseMoved', an.x + 6 * i, an.y + 4 * i, { buttons: 1 }); await sleep(30); }
  const midEdit = await submits();
  await b.mouse('mouseReleased', an.x + 30, an.y + 20);
  await idle();
  const afterEdit = (await snap()).find((a) => a.id === created.id);
  check('F3', 'anchor drag: no save while dragging, one update at release (revision 2)',
    anchors.length === 2 && midEdit === 1 && (await submits()) === 2 && (await serverRow(created.id)).revision === 2 &&
    JSON.stringify((await serverRow(created.id)).rep) === JSON.stringify(afterEdit.rep), { anchors: anchors.length, midEdit, submits: await submits() });

  // F4: move the whole shape.
  await moveShape(created.trackingUid, +25, +10);
  await idle();
  check('F4', 'shape move: one update (revision 3)', (await submits()) === 3 && (await serverRow(created.id)).revision === 3, { submits: await submits() });

  // F5: Delete key on the selected shape → tombstone.
  await b.click(await grabShape(created.trackingUid));
  await b.key('Delete', 'Delete', 46);
  await idle();
  let row = await serverRow(created.id);
  check('F5', 'Delete: one delete; server keeps a tombstone (revision 4)', (await snap()).length === 0 && row.deleted === true && row.revision === 4, row && { rev: row.revision, deleted: row.deleted });
  // F6/F7: undo restores the same id; redo deletes it again.
  await b.key('z', 'KeyZ', 90, CTRL);
  await idle();
  row = await serverRow(created.id);
  const back = (await snap())[0];
  check('F6', 'Ctrl+Z of the delete restores the SAME annotation (same id, revision 5)',
    !!back && back.id === created.id && row.deleted === false && row.revision === 5 && JSON.stringify(row.rep) === JSON.stringify(back.rep), { id: back?.id, rev: row.revision });
  await b.key('y', 'KeyY', 89, CTRL);
  await idle();
  row = await serverRow(created.id);
  check('F7', 'Ctrl+Y re-deletes (revision 6)', (await snap()).length === 0 && row.deleted && row.revision === 6, { rev: row.revision, deleted: row.deleted });
  await b.key('z', 'KeyZ', 90, CTRL);
  await idle();
  // F8: undo of a creation deletes; redo restores the same id.
  await setTool('Rectangle');
  await b.drag(await toScreen(150, 150), await toScreen(200, 190));
  await idle();
  const rect = (await snap()).find((a) => a.rep.kind === 'rectangle');
  await b.key('z', 'KeyZ', 90, CTRL);
  await idle();
  const rRow1 = await serverRow(rect.id);
  await b.key('y', 'KeyY', 89, CTRL);
  await idle();
  const rRow2 = await serverRow(rect.id);
  check('F8', 'undo of a creation tombstones it; redo restores the same id',
    rRow1.deleted && rRow1.revision === 2 && !rRow2.deleted && rRow2.revision === 3 && (await snap()).some((a) => a.id === rect.id), { rRow1: rRow1.revision, rRow2: rRow2.revision });
  // Server = dwv after the whole sequence.
  const live = await snap();
  const rows = await ev('JSON.parse(JSON.stringify([...spike.server.db.annotations.values()]))');
  check('F9', 'final server state equals dwv state (live rows = live annotations, exact)',
    rows.filter((r) => !r.deleted).length === live.length && live.every((a) => JSON.stringify(rows.find((r) => r.id === a.id)?.rep) === JSON.stringify(a.rep)),
    { live: live.map((a) => a.id), rows: rows.map((r) => [r.id, r.revision, r.deleted]) });
  results.evidence.history = (await history()).map((h2) => [h2.annotationId.slice(0, 8), h2.action, h2.revisionBefore, h2.revisionAfter]);
  check('F10', 'history: one entry per completed command, no duplicates',
    (await history()).length === new Set((await history()).map((x) => `${x.annotationId}|${x.mutationId}`)).size, results.evidence.history);

  // G: #82 — with dwv's shortcuts suspended, keys change nothing and save nothing.
  const target = live.find((a) => a.rep.kind === 'ruler') ?? live[0];
  await setTool(target.rep.kind === 'ruler' ? 'Ruler' : 'Rectangle');
  await b.click(await grabShape(target.trackingUid));
  await ev('viewer.app.getToolboxController().enableShortcuts(false); true');
  const sBefore = await submits();
  const repBefore = JSON.stringify(repsById(await snap()));
  for (const [k, code, kc, mod] of [['Delete', 'Delete', 46, 0], ['Backspace', 'Backspace', 8, 0], ['z', 'KeyZ', 90, CTRL], ['y', 'KeyY', 89, CTRL]]) await b.key(k, code, kc, mod);
  await idle();
  check('G1', '#82: shortcuts suspended → Delete/Backspace/Ctrl+Z/Ctrl+Y change nothing, save nothing',
    (await submits()) === sBefore && JSON.stringify(repsById(await snap())) === repBefore, { submits: (await submits()) - sBefore });
  await ev('viewer.app.getToolboxController().enableShortcuts(true); true');
  await b.key('Delete', 'Delete', 46);
  await idle();
  check('G2', '#82: shortcuts restored → Delete works and is saved once', (await submits()) === sBefore + 1 && (await serverRow(target.id)).deleted,
    { submits: (await submits()) - sBefore });
  await b.key('z', 'KeyZ', 90, CTRL);
  await idle();

  // Q: network and session semantics through the real bridge.
  const q = (await snap())[0];
  await setTool(q.rep.kind === 'ruler' ? 'Ruler' : 'Rectangle');
  const histLen = (await history()).length;
  await ev(`spike.faults.push('dropResponse'); true`);
  await moveShape(q.trackingUid, +12, 0);
  await idle();
  const st1 = await ev(`spike.queue.status(${JSON.stringify(q.id)})`);
  await ev(`spike.queue.retry(${JSON.stringify(q.id)}).then(() => true)`);
  await idle();
  const st2 = await ev(`spike.queue.status(${JSON.stringify(q.id)})`);
  check('Q1', 'committed but response lost: "error", never "saved"; retry with the same mutation id reconciles; one history entry',
    st1 === 'error' && st2 === 'saved' && (await history()).length === histLen + 1, { st1, st2, added: (await history()).length - histLen });
  // Another tab changes the same annotation: this tab's next change conflicts, its draft is kept.
  const other = await ev(`(() => { const r = spike.server.db.annotations.get(${JSON.stringify(q.id)});
    const rep = JSON.parse(JSON.stringify(r.rep)); rep.label.expression = 'other tab';
    return spike.server.put({ sub: spike.subject, roles: ['doctor'] }, spike.scope, { id: r.id, mutationId: crypto.randomUUID(), expectedRevision: r.revision,
      patientImageId: r.patientImageId, representation: rep, imageFingerprint: r.imageFingerprint, imageSha256: r.imageSha256 }).status; })()`);
  await moveShape(q.trackingUid, -12, 0);
  await idle();
  const st3 = await ev(`spike.queue.status(${JSON.stringify(q.id)})`);
  const serverAfterConflict = await serverRow(q.id);
  check('Q2', 'concurrent change in another tab: "conflict", no silent overwrite, local draft kept',
    other === 200 && st3 === 'conflict' && serverAfterConflict.rep.label.expression === 'other tab' && (await ev('spike.queue.hasUnsaved()')),
    { other, st3, server: serverAfterConflict.rep.label.expression });
  await ev(`spike.queue.keepMine(${JSON.stringify(q.id)}).then(() => true)`);
  await idle();
  const mine = (await snap()).find((a) => a.id === q.id);
  check('Q3', 'explicit "keep mine" saves the draft over the CURRENT revision',
    (await ev(`spike.queue.status(${JSON.stringify(q.id)})`)) === 'saved' && JSON.stringify((await serverRow(q.id)).rep) === JSON.stringify(mine.rep), {});
  // User switch: never sent with another user's session.
  await ev(`spike.subject = 'synthetic-doctor-b'; true`);
  const hl = (await history()).length;
  await moveShape(q.trackingUid, +8, 0);
  await idle();
  check('Q4', 'user switched: the change is held ("blocked"), nothing is sent',
    (await ev(`spike.queue.status(${JSON.stringify(q.id)})`)) === 'blocked' && (await history()).length === hl && (await ev('spike.queue.hasUnsaved()')), {});
  await ev(`spike.subject = 'synthetic-doctor-a'; true`);
}

/* ============ C: out-of-order and partial loading ============ */
{
  const fx = FX.ooo;
  // Arrival order reversed (last file first).
  const reversed = Object.fromEntries(fx.urls.map((u, i) => [u, { delay: 60 * (fx.urls.length - i) }]));
  await open(fx, { plan: reversed });
  await begin('ooo');
  await ev('spike.hydrateFromServer()');
  const sliceUids = await ev('sliceUids()');
  const fileOrderSops = await ev(`viewer.headers.map((h) => h.sopInstanceUid[0])`);
  const fileSops = fx.urls.map((u) => u); // file order s001..s005
  results.evidence.ooo = { sliceUids, arrivalOrderSops: fileOrderSops, files: fileSops };
  check('C0', 'fixture really out of order: dwv slice order ≠ file order ≠ arrival order',
    JSON.stringify(sliceUids) !== JSON.stringify([...sliceUids].sort()) && JSON.stringify(fileOrderSops) !== JSON.stringify(sliceUids), results.evidence.ooo);
  // Draw on slice index 1 (whatever SOP that is).
  await goSlice(1);
  const sop = await currentSop();
  await setTool('Ruler');
  await b.drag(await toScreen(50, 50), await toScreen(120, 90));
  await idle();
  const a = (await snap())[0];
  check('C1', 'annotation bound to the SOP UID on screen, not to a file ordinal', a.sop === sop && a.rep.image.sopInstanceUid === sop, { sop, file: fx.urls.findIndex((u) => u.endsWith(`s00${Number(sop.split('.').pop())}.dcm`)) });
  const exported = await ev('spike.exportServer()');
  // Reload with ANOTHER arrival order, and ask to restore before the load is complete.
  const shuffled = Object.fromEntries(fx.urls.map((u, i) => [u, { delay: [400, 50, 250, 10, 120][i] }]));
  srv.setPlan(shuffled);
  await b.send('Page.navigate', { url: `${srv.base}/page/index.html` });
  await b.waitFor('window.ready === true && window.spike?.ready === true');
  await ev(`spike.importServer(${JSON.stringify(exported)}); mountViewer(${JSON.stringify(fx.urls)}); true`);
  await b.waitFor(`!!window.viewer?.dataId && (window.viewer.tracker?.summary().stored ?? 0) >= 1`, 10000);
  const early = await ev(`(async () => { const v = volume(); return { volume: v.status, code: v.code ?? null }; })()`);
  const earlyBegin = await ev(`(() => { try { return spike.bridge ? 'old' : 'none'; } catch { return 'err'; } })()`);
  await b.waitFor(`(() => { const s = viewer.tracker?.summary(); return !!s && s.ended && s.settled; })()`, 30000);
  await b.waitFor(`volume().status === 'verified'`, 10000);
  check('C2', 'while files are still arriving the volume is not verified (hydration gate closed)', early.volume !== 'verified', { early, earlyBegin });
  await begin('ooo');
  const h = await ev('spike.hydrateFromServer()');
  const uids2 = await ev('sliceUids()');
  const j = uids2.indexOf(sop);
  await goSlice(j);
  await sleep(100);
  const vis = (await snap())[0]?.konva?.visible;
  const others = [];
  for (let k = 0; k < uids2.length; k++) if (k !== j) { await goSlice(k); await sleep(60); others.push((await snap())[0]?.konva?.visible); }
  check('C3', 'after a different arrival order the annotation is restored on its SOP UID only',
    h.restored.length === 1 && (await snap())[0].sop === sop && vis === true && others.every((v) => v === false), { j, vis, others, h });

  // Partial load: one file fails → volume unavailable → nothing restored.
  const pfx = FX.partial;
  await open(FX.partial);
  await begin('partial');
  await setTool('Ruler');
  await b.drag(await toScreen(40, 40), await toScreen(90, 80));
  await idle();
  const pExported = await ev('spike.exportServer()');
  await open(pfx, { plan: { [pfx.urls[1]]: { status: 404 } }, waitVerified: false });
  await ev(`spike.importServer(${JSON.stringify(pExported)})`);
  const pv = await ev('volume()');
  await begin('partial');
  const ph = await ev('spike.hydrateFromServer()');
  check('C4', 'partial load (one file failed): volume unavailable, hydration refused, nothing restored',
    pv.status === 'unavailable' && ph.status === 'volumeNotVerified' && (await snap()).length === 0, { volume: pv, ph });
}

/* ============ D + E: identity negatives, duplicates, stale callbacks ============ */
{
  // Seed a server with a Ruler (slice 0) and a Rectangle (slice 1, another image) on `aniso`.
  await open(FX.aniso);
  await begin('aniso');
  await ev('spike.hydrateFromServer()');
  await goSlice(0);
  await setTool('Ruler');
  await b.drag(await toScreen(20, 20), await toScreen(80, 60));
  await goSlice(1);
  await setTool('Rectangle');
  await b.drag(await toScreen(100, 100), await toScreen(140, 150));
  await idle();
  const seed = await ev('spike.exportServer()');
  const ids = JSON.parse(seed).annotations.map((r) => r.id);

  // D1: a changed image (same UIDs, other geometry) → fingerprint mismatch, all refused.
  await open(FX.replaced);
  await ev(`spike.importServer(${JSON.stringify(seed)})`);
  await begin('replaced');
  const d1 = await ev('spike.hydrateFromServer()');
  check('D1', 'same SOP UIDs but changed image geometry → every record refused (fingerprintMismatch)',
    d1.restored.length === 0 && d1.refused.length === 2 && d1.refused.every((x) => x.code === 'fingerprintMismatch') && (await snap()).length === 0, d1);

  // D2..D9: tampered records, each alone, against the real loaded image.
  const tamper = async (label, mutate) => {
    await open(FX.aniso);
    await ev(`spike.importServer(${JSON.stringify(seed)})`);
    await begin('aniso');
    await ev(`(() => { const r = spike.server.db.annotations.get(${JSON.stringify(ids[0])}); (${mutate})(r, spike.server.db); return true; })()`);
    const res2 = await ev('spike.hydrateFromServer()');
    return { label, ...res2, live: (await snap()).length };
  };
  const cases = [
    ['D2', 'SOP Instance UID not in this Series', `(r) => { r.rep.image.sopInstanceUid = '1.2.826.0.1.3680043.10.9999.81.99.3.1'; }`, 'imageNotLoaded'],
    ['D3', 'record names another image id than the one this SOP was loaded from', `(r, db) => { db.annotations.set(r.id, { ...r, patientImageId: '${randomUUID()}' }); }`, 'imageIdMismatch'],
    ['D4', 'SOP Class UID differs', `(r) => { r.rep.image.sopClassUid = '1.2.840.10008.5.1.4.1.1.4'; }`, 'imageIdentityMismatch'],
    ['D5', 'frame reference (multi-frame) is unsupported', `(r) => { r.rep.image.frame = 2; }`, 'unsupportedFrame'],
    ['D6', 'unknown schema version', `(r) => { r.rep.schemaVersion = 2; }`, 'unsupportedVersion'],
    ['D7', 'extra field (e.g. a stored measurement) is refused', `(r) => { r.rep.quantification = { length: { value: 999, unit: 'unit.mm' } }; }`, 'shape'],
    ['D8', 'non-finite / missing coordinate', `(r) => { r.rep.geometry.points[0][0] = null; }`, 'badGeometry'],
    ['D9', 'coordinates far outside the image', `(r) => { r.rep.geometry.points[1] = [5000, 5000]; }`, 'outOfBounds'],
    ['D10', 'control characters in the label', `(r) => { r.rep.label.expression = 'a\\u0000b'; }`, 'badLabel'],
    ['D11', 'image file changed in storage since it was annotated', `(r, db) => { db.images.get(r.patientImageId).fileSha256 = '0'.repeat(64); }`, 'imageChanged'],
  ];
  for (const [id, name, mutate, code] of cases) {
    const r = await tamper(name, mutate);
    check(id, `${name} → refused (${code}); the other record is still restored`,
      r.refused.length === 1 && r.refused[0].code === code && r.refused[0].id === ids[0] && r.restored.length === 1 && r.live === 1, r);
  }

  // D12: multi-frame image: a drawing on it is never persisted (fail closed).
  await open(FX.multiframe, { waitVerified: false });
  const mfVolume = await ev('volume()');
  await begin('multiframe');
  const mh = await ev('spike.hydrateFromServer()');
  await setTool('Ruler');
  await b.drag(await toScreen(40, 40), await toScreen(90, 80));
  await idle();
  check('D12', 'multi-frame image: volume unavailable, no hydration, a drawing is not saved',
    mfVolume.status !== 'verified' && mh.status === 'volumeNotVerified' && (await submits()) === 0 && (await ev('JSON.stringify([...spike.server.db.annotations.values()])')) === '[]',
    { mfVolume, mh, submits: await submits(), ignored: await ev('spike.bridge.stats') });

  // E1/E2: repeated restoration and duplicate records do not duplicate annotations.
  await open(FX.aniso);
  await ev(`spike.importServer(${JSON.stringify(seed)})`);
  await begin('aniso');
  const e1a = await ev('spike.hydrateFromServer()');
  const e1b = await ev('spike.hydrateFromServer()');
  check('E1', 'second hydration of the same load is refused; no duplicates',
    e1a.restored.length === 2 && e1b.status === 'alreadyHydrated' && (await snap()).length === 2, { e1a: e1a.restored.length, e1b: e1b.status, live: (await snap()).length });
  await open(FX.aniso);
  await ev(`spike.importServer(${JSON.stringify(seed)})`);
  await begin('aniso');
  const dupe = await ev(`(() => { const items = spike.server.list({ sub: spike.subject, roles: ['doctor'] }, spike.scope).body.items;
    return spike.bridge.hydrate(JSON.parse(JSON.stringify([...items, items[0]]))); })()`);
  check('E2', 'an id listed twice in one response is refused in every copy (fail closed); the other record is restored; nothing duplicated',
    dupe.restored.length === 1 && dupe.restored[0] === ids[1] && dupe.refused.length === 2 && dupe.refused.every((x) => x.code === 'duplicate' && x.id === ids[0]) &&
    (await snap()).length === 1, { restored: dupe.restored, refused: dupe.refused, live: (await snap()).length });
  // E3: a slow response for a load replaced in the meantime (same Series reloaded) is dropped.
  await open(FX.aniso);
  await ev(`spike.importServer(${JSON.stringify(seed)})`);
  await begin('aniso');
  await ev(`window.__slow = spike.hydrateFromServer({ delayMs: 1500 }); true`);
  await ev(`mountViewer(${JSON.stringify(FX.aniso.urls)}).then(() => true)`);
  await b.waitFor(`volume().status === 'verified'`, 15000);
  await begin('aniso');
  const slow = await ev('window.__slow');
  const fresh = await ev('spike.hydrateFromServer()');
  check('E3', 'stale hydration callback (replaced load) is ignored; the current load restores exactly once',
    slow.status === 'stale' && fresh.restored.length === 2 && (await snap()).length === 2, { slow: slow.status, fresh: fresh.restored.length, live: (await snap()).length });
  // E4: another user's annotations are never listed or restored.
  await open(FX.aniso);
  await ev(`spike.importServer(${JSON.stringify(seed)})`);
  await begin('aniso');
  const otherUser = await ev(`spike.hydrateFromServer({ subject: 'synthetic-doctor-b' })`);
  check('E4', "another user's request restores none of these annotations", otherUser.restored.length === 0 && (await snap()).length === 0, otherUser);

  /* ============ R: Phase 81.1.1 review hardening (F1–F4, OD-12 / OD-14) ============ */
  const freshLoad = async () => {
    await open(FX.aniso);
    await ev(`spike.importServer(${JSON.stringify(seed)})`);
    await begin('aniso');
  };
  const summaryOf = async (id) => (await ev('spike.queue.summary()'))[id];
  const otherTabPut = (id, expression) => ev(`(() => { const r = spike.server.db.annotations.get(${JSON.stringify(id)});
    const rep = JSON.parse(JSON.stringify(r.rep)); rep.label.expression = ${JSON.stringify(expression)};
    return spike.server.put({ sub: spike.subject, roles: ['doctor'] }, spike.scope, { id: r.id, mutationId: crypto.randomUUID(), expectedRevision: r.revision,
      patientImageId: r.patientImageId, representation: rep, imageFingerprint: r.imageFingerprint, imageSha256: r.imageSha256 }).status; })()`);

  // R1 (F1): identical SOP UIDs and geometry headers, different pixel bytes.
  for (const catalog of ['keep', 'refresh']) {
    await open(FX.repixel);
    await ev(`spike.importServer(${JSON.stringify(seed)})`);
    await ev(`spike.begin(${JSON.stringify({ scope: scopeOf('aniso'), imageIdByUrl, catalog })})`);
    const r = await ev('spike.hydrateFromServer()');
    check(`R1-${catalog}`, `same SOP UIDs and geometry headers, different pixel bytes (server catalog ${catalog === 'keep' ? 'still names the old file' : 'replaced by the new file'}) → every record refused as imageVersionMismatch (the header fingerprint matched)`,
      r.restored.length === 0 && r.refused.length === 2 && r.refused.every((x) => x.code === 'imageVersionMismatch') && (await snap()).length === 0, r);
  }

  // R2 (F1): stale client. The stored file is replaced while this page shows the old bytes.
  await freshLoad();
  const h2 = await ev('spike.hydrateFromServer()');
  await goSlice(0);
  const t2 = (await snap()).find((a) => a.id === ids[0]);
  await ev(`(() => { const r = spike.server.db.annotations.get(${JSON.stringify(ids[0])}); spike.server.db.images.get(r.patientImageId).fileSha256 = 'e'.repeat(64); return true; })()`);
  const rev2 = (await serverRow(ids[0])).revision;
  await setTool('Ruler');
  await moveShape(t2.trackingUid, 10, 0);
  await idle();
  const s2 = await summaryOf(ids[0]);
  check('R2', 'stale client: the stored file was replaced while this page shows the old bytes → the edit is refused (IMAGE_VERSION_MISMATCH), not retryable, never "saved", nothing written',
    h2.restored.length === 2 && s2?.status === 'error' && s2.code === 'IMAGE_VERSION_MISMATCH' && !s2.retryable && (await serverRow(ids[0])).revision === rev2 && (await ev('spike.queue.hasUnsaved()')), { s2 });

  // R3 (F3): an ambiguous HTTP failure after the commit (a proxy's 502).
  await freshLoad();
  await ev('spike.hydrateFromServer()');
  await goSlice(0);
  const t3 = (await snap()).find((a) => a.id === ids[0]);
  await setTool('Ruler');
  const hl3 = (await history()).length;
  await ev(`spike.faults.push('http502AfterCommit'); true`);
  await moveShape(t3.trackingUid, 10, 0);
  await idle();
  const s3a = await summaryOf(ids[0]);
  await ev(`spike.queue.retry(${JSON.stringify(ids[0])}).then(() => true)`);
  await idle();
  const s3b = await summaryOf(ids[0]);
  const log3 = await ev('spike.transportLog.slice(-2)');
  check('R3', 'ambiguous HTTP failure (502 after the commit): outcome unknown, never "saved"; the retry re-sends the same mutation id and is answered by replay; one history entry',
    s3a.status === 'error' && s3a.unknown && s3a.code.startsWith('UNKNOWN_502') && s3b.status === 'saved' && !s3b.unknown &&
    log3[0].mutationId === log3[1].mutationId && (await history()).length === hl3 + 1, { s3a, s3b, added: (await history()).length - hl3 });

  // R4 (F3): the reviewer's ghost — unknown create, account switch, local delete.
  await freshLoad();
  await ev('spike.hydrateFromServer()');
  await goSlice(2);
  await setTool('Ruler');
  await ev(`spike.faults.push('dropResponse'); true`);
  await b.drag(await toScreen(30, 30), await toScreen(90, 70));
  await idle();
  const ghost = (await snap()).find((a) => !ids.includes(a.id));
  const g1 = await summaryOf(ghost.id);
  await ev(`spike.subject = 'synthetic-doctor-b'; true`);
  await b.click(await grabShape(ghost.trackingUid));
  await b.key('Delete', 'Delete', 46);
  await idle();
  await ev(`spike.queue.retry(${JSON.stringify(ghost.id)}).then(() => true)`);
  await idle();
  const g2 = await summaryOf(ghost.id);
  const guard = await ev('spike.registry.unsaved()');
  await ev(`spike.subject = 'synthetic-doctor-a'; true`);
  await ev(`spike.queue.retry(${JSON.stringify(ghost.id)}).then(() => true)`);
  await idle();
  const g3 = await summaryOf(ghost.id);
  const gRow = await serverRow(ghost.id);
  const gHist = (await history()).filter((h) => h.annotationId === ghost.id).map((h) => h.action);
  check('R4', 'unknown create → account switch → local delete: never "saved" while unresolved (blocked, the attempt kept, guard warns); back as the author the create is reconciled, then tombstoned: no ghost',
    g1.status === 'error' && g1.unknown && g2.status === 'blocked' && g2.unknown && guard.some((q) => q.unknown.includes(ghost.id)) &&
    g3.status === 'saved' && gRow?.deleted === true && JSON.stringify(gHist) === '["created","deleted"]' && (await snap()).every((a) => a.id !== ghost.id),
    { g1, g2, g3, gHist });

  // R5 (F2): the committed-but-lost edit was followed by another tab's edit; the replay must not acknowledge it as current.
  await freshLoad();
  await ev('spike.hydrateFromServer()');
  await goSlice(0);
  const t5 = (await snap()).find((a) => a.id === ids[0]);
  await setTool('Ruler');
  await ev(`spike.faults.push('dropResponse'); true`);
  await moveShape(t5.trackingUid, 10, 0);
  await idle();
  const other5 = await otherTabPut(ids[0], 'other tab');
  await ev(`spike.queue.retry(${JSON.stringify(ids[0])}).then(() => true)`);
  await idle();
  const s5 = await summaryOf(ids[0]);
  const row5 = await serverRow(ids[0]);
  check('R5', 'replay after a later change elsewhere: acknowledged at the revision it applied, then "conflict" (CHANGED_SINCE) with the server state, never "saved" at the newer revision',
    other5 === 200 && s5.status === 'conflict' && s5.code === 'CHANGED_SINCE' && s5.revision === row5.revision - 1 && row5.rep.label.expression === 'other tab',
    { s5, serverRevision: row5.revision });

  // R6 (F3): the same Series loaded again in this page while a change is unresolved (503).
  await freshLoad();
  await ev('spike.hydrateFromServer()');
  await goSlice(1);
  const t6 = (await snap()).find((a) => a.id === ids[1]);
  await setTool('Rectangle');
  await ev(`spike.faults.push('http503BeforeCommit'); true`);
  await moveShape(t6.trackingUid, 15, 0);
  await idle();
  const draft6 = (await snap()).find((a) => a.id === ids[1]).rep;
  const server6 = (await serverRow(ids[1])).rep;
  await ev(`mountViewer(${JSON.stringify(FX.aniso.urls)}).then(() => true)`);
  await b.waitFor(`volume().status === 'verified'`, 15000);
  await begin('aniso');
  const h6 = await ev('spike.hydrateFromServer()');
  await goSlice(1);
  const shown6 = (await snap()).find((a) => a.id === ids[1]);
  const s6 = await summaryOf(ids[1]);
  await ev(`spike.queue.retry(${JSON.stringify(ids[1])}).then(() => true)`);
  await idle();
  const s6b = await summaryOf(ids[1]);
  check('R6', 'reload of the Series with an unresolved change: the local draft is drawn (not the server copy), not adopted, still unsaved; the kept attempt then saves it',
    h6.local.includes(ids[1]) && !h6.adopted.includes(ids[1]) && JSON.stringify(shown6?.rep) === JSON.stringify(draft6) && JSON.stringify(draft6) !== JSON.stringify(server6) &&
    s6.status === 'error' && s6.unknown && s6b.status === 'saved' && JSON.stringify((await serverRow(ids[1])).rep) === JSON.stringify(draft6),
    { h6: { restored: h6.restored, local: h6.local, adopted: h6.adopted }, s6, s6b });

  // R7 (F4): malformed and unbuildable records among valid ones.
  await freshLoad();
  const h7 = await ev(`(() => { const items = spike.server.list({ sub: spike.subject, roles: ['doctor'] }, spike.scope).body.items;
    const bad = JSON.parse(JSON.stringify(items[0])); bad.id = 'not-a-uuid';
    const odd = JSON.parse(JSON.stringify(items[0])); odd.id = crypto.randomUUID(); odd.representation.label.position = [-0, 10];
    const r = spike.bridge.hydrate([bad, ...JSON.parse(JSON.stringify(items)), odd, null]);
    return { restored: r.restored, refused: r.refused, oddId: odd.id }; })()`);
  const codes7 = h7.refused.map((x) => x.code).sort();
  check('R7', 'a malformed id, a record dwv cannot rebuild exactly and a null entry are each refused on their own; the valid records are restored',
    h7.restored.length === 2 && ids.every((id) => h7.restored.includes(id)) && JSON.stringify(codes7) === '["badId","badRecord","dwvMismatch"]' &&
    h7.refused.find((x) => x.code === 'dwvMismatch')?.id === h7.oddId && (await snap()).length === 2, h7);

  // R8/R9 (F4): undo/redo after a conflict resolved by "take server".
  await freshLoad();
  await ev('spike.hydrateFromServer()');
  await goSlice(0);
  const t8 = (await snap()).find((a) => a.id === ids[0]);
  await setTool('Ruler');
  await moveShape(t8.trackingUid, 10, 0);
  await idle();
  await otherTabPut(ids[0], 'server wins');
  await moveShape(t8.trackingUid, 10, 0);
  await idle();
  const c8 = await summaryOf(ids[0]);
  const took = await ev(`spike.takeServer(${JSON.stringify(ids[0])})`);
  const afterTake = (await snap()).find((a) => a.id === ids[0]);
  const hl8 = (await history()).length;
  const sub8 = await submits();
  const u8 = await undoState();
  await b.key('z', 'KeyZ', 90, CTRL);
  await idle();
  const afterUndo = (await snap()).find((a) => a.id === ids[0]);
  check('R8', 'after "take server", Ctrl+Z of an edit made before the resolution is refused before dwv runs it: the server state stays on screen, nothing is written',
    c8.status === 'conflict' && took.ok && afterTake?.rep?.label.expression === 'server wins' && JSON.stringify(afterUndo?.rep) === JSON.stringify(afterTake.rep) &&
    (await history()).length === hl8 && (await submits()) === sub8 && JSON.stringify(await undoState()) === JSON.stringify(u8) &&
    (await ev('spike.bridge.stats.refusedUndo')) >= 1 && (await summaryOf(ids[0])).status === 'saved',
    { c8, took, undo: u8, refusedUndo: await ev('spike.bridge.stats.refusedUndo') });
  const t9 = (await snap()).find((a) => a.id === ids[0]);
  await moveShape(t9.trackingUid, 0, 12);
  await idle();
  const moved9 = (await serverRow(ids[0])).rep;
  await b.key('z', 'KeyZ', 90, CTRL);
  await idle();
  const row9 = await serverRow(ids[0]);
  check('R9', 'an edit made after the resolution is undone normally: one OCC write back to the server state',
    JSON.stringify(moved9) !== JSON.stringify(afterTake.rep) && JSON.stringify(row9.rep) === JSON.stringify(afterTake.rep) && (await summaryOf(ids[0])).status === 'saved', { rev: row9.revision });

  // R10 (OD-12 / OD-14): a measurement drawn partly outside the image.
  await freshLoad();
  await ev('spike.hydrateFromServer()');
  await goSlice(2);
  await setTool('ZoomAndPan');
  await b.drag(VIEW_CENTRE, { x: VIEW_CENTRE.x + 200, y: VIEW_CENTRE.y });
  const leftEdge = await ev(`(() => { const r = document.getElementById('v').getBoundingClientRect(); return { x: r.left + 10, y: r.top + r.height / 2 }; })()`);
  const outside = await toImage(leftEdge);
  await setTool('Ruler');
  const sb10 = await submits();
  const hl10 = (await history()).length;
  await b.drag(await toScreen(40, outside[1]), leftEdge);
  await idle();
  const out10 = (await snap()).find((a) => !ids.includes(a.id));
  const s10 = out10?.id ? await summaryOf(out10.id) : null;
  check('R10', 'a ruler ending outside the image: refused (outOfBounds), never clamped, shown as "not saved"; nothing sent; the guard counts it',
    outside[0] < 0 && out10?.encodeError === 'outOfBounds' && s10?.status === 'notSaved' && s10.code === 'outOfBounds' &&
    (await submits()) === sb10 && (await history()).length === hl10 && (await ev('spike.queue.hasUnsaved()')),
    { outsideImagePoint: outside, s10, encodeError: out10?.encodeError });
}

results.console = b.consoleLog.filter((l) => !/Cannot view annotation|DWV v0.34/.test(l)).slice(0, 50);
results.finishedAt = new Date().toISOString();
const summary = { pass: results.checks.filter((c) => c.result === 'PASS').length, fail: results.checks.filter((c) => c.result === 'FAIL').length };
results.summary = summary;
writeFileSync(resolve(outDir, `results-dpr${DPR}.json`), JSON.stringify(results, null, 1));
console.log(`DPR ${DPR}: ${summary.pass} PASS, ${summary.fail} FAIL → ${resolve(outDir, `results-dpr${DPR}.json`)}`);
b.close();
srv.close();
process.exit(summary.fail ? 1 : 0);
