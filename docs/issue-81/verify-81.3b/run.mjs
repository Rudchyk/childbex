// Issue #81 Phase 81.3b: focused browser smoke test of annotation persistence
// in the project-aware private Viewer: the production build, real Chrome, the
// real dwv 0.35.1, real mouse and keyboard input, synthetic DICOM files and an
// in-memory mock API. No backend, no database, no patient data.
//
//   VITE_CHILDBEX_ANNOTATION_PERSISTENCE=ENABLED VITE_CHILDBEX_API_MODE=PROJECT_SCOPED npx nx build gui --skip-nx-cache
//   node docs/issue-81/verify-81.3b/run.mjs <outDir> [port]
//
// Phase 81.3b.1: also locating an annotation (F23), an origin without secure
// context (F22) and, with PERSISTENCE=DISABLED, a build without annotation
// persistence (F24). DIST=<folder>: another build than dist/apps/gui.
//
// Writes <outDir>/results.json and screenshots; exits 1 when a check fails.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importFiles, launch, sleep } from '../../issue-80/verify/cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const dist = resolve(process.env.DIST ?? join(repo, 'dist/apps/gui'));
const DISABLED = process.env.PERSISTENCE === 'DISABLED';
const out = resolve(process.argv[2] ?? join(repo, 'tmp/81.3b'));
const port = Number(process.argv[3] ?? 4381);
mkdirSync(out, { recursive: true });

// Synthetic files.
const SLICES = 20;
const dicomDir = join(out, 'dicom');
execFileSync(process.execPath, [
  join(repo, 'docs/issue-80/verify/make-dicom.mjs'),
  dicomDir,
  JSON.stringify({
    root: '81.90',
    slices: Array.from({ length: SLICES }, (_, i) => ({ instance: i + 1, ps: '0.5\\0.5', z: i * 2.5 })),
  }),
]);
const files = readdirSync(dicomDir).filter((f) => f.endsWith('.dcm')).sort().map((f) => readFileSync(join(dicomDir, f)));
const sha = files.map((f) => createHash('sha256').update(f).digest('hex'));

// The mock API.
const uuid = (n) => `81000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [PROJECT, PATIENT, STUDY, SERIES, SERIES2] = [1, 2, 3, 4, 5].map(uuid);
const imageId = (series, i) => uuid(series === SERIES ? 100 + i : 500 + i);
const ME = 'synthetic-reviewer';
const base = `/projects/${PROJECT}/patients/${PATIENT}`;
const requests = [];
const rows = new Map();
const ledger = new Map();
const mode = { frozen: false, running: 0, maxRunning: 0 };
const REVISION = 'a'.repeat(64);
const summary = (id, number) => ({
  id, studyId: STUDY, seriesNumber: number, seriesDescription: `Synthetic ${number}`, modality: 'CT', imageType: null,
  convolutionKernel: null, sliceThickness: 2.5, imageCount: SLICES, brokenCount: 0, orientationCount: 1,
  multiFrameImageCount: 0, geometryCount: 1, geometryIncompleteCount: 0, reviewable: true,
  currentImageSetRevision: REVISION, ownVotedCount: 0, ownCompletionCurrent: false,
});
const detail = (id, number) => ({
  projectId: PROJECT, patientId: PATIENT, studyId: STUDY, series: summary(id, number), currentImageSetRevision: REVISION,
  images: files.map((_, i) => ({
    id: imageId(id, i), fileUrl: `/api/v1${base}/series/${id}/images/${imageId(id, i)}/file`, instanceNumber: i + 1,
    orientationGroup: 1, isBroken: false, brokenReason: null, ownVote: null, ownImplicitNormal: false,
  })),
  ownCompletion: null,
});
const view = (row) => ({
  id: row.id, revision: row.revision, deleted: row.deleted, purged: false, patientImageId: row.patientImageId,
  imageSha256: row.imageSha256, imageFingerprint: row.imageFingerprint, calibrationBasis: null,
  representation: row.deleted ? null : row.representation, createdAt: row.createdAt, updatedAt: row.updatedAt,
});
const body = (req) => new Promise((done) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => done(s)); });
const now = () => '2026-12-15T10:00:00.000Z';
const api = async (req, res, path) => {
  const json = (value, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  const entry = { method: req.method, path, key: req.headers['idempotency-key'] ?? null, body: null };
  requests.push(entry);
  if (!req.headers.authorization?.startsWith('Bearer ')) return json({ message: 'no token' }, 401);
  let m;
  if (path === '/projects') return json([]);
  if (path === `/projects/${PROJECT}`)
    return json({ id: PROJECT, slug: 'synthetic', name: 'Synthetic Project', description: null, status: 'ACTIVE', createdAt: now(), updatedAt: now() });
  if (path === base) return json({ id: PATIENT, slug: 'synthetic', name: 'Synthetic Phantom', studyCount: 1, seriesCount: 2, imageCount: 2 * SLICES });
  if (path === `${base}/studies`) return json([{ id: STUDY, studyDate: null, studyTime: null, seriesCount: 2, imageCount: 2 * SLICES }]);
  if (path === `${base}/studies/${STUDY}/series`) return json([summary(SERIES, 1), summary(SERIES2, 2)]);
  if (path === `${base}/series/${SERIES}`) return json(detail(SERIES, 1));
  if (path === `${base}/series/${SERIES2}`) return json(detail(SERIES2, 2));
  if ((m = /\/series\/([^/]+)\/images\/([^/]+)\/file$/.exec(path))) {
    const i = files.findIndex((_, k) => imageId(m[1], k) === m[2]);
    mode.running += 1;
    mode.maxRunning = Math.max(mode.maxRunning, mode.running);
    await sleep(15);
    mode.running -= 1;
    res.writeHead(200, { 'content-type': 'application/dicom' });
    return res.end(files[i]);
  }
  if ((m = /\/series\/([^/]+)\/annotations$/.exec(path)))
    return json({ items: [...rows.values()].filter((r) => r.seriesId === m[1] && !r.deleted).map((r) => ({ ...view(r), imageChanged: false })) });
  if ((m = /\/series\/([^/]+)\/annotations\/([^/]+)$/.exec(path))) {
    const text = await body(req);
    entry.body = text ? JSON.parse(text) : null;
    const [, seriesId, id] = m;
    const key = `${id}|${entry.key}`;
    const answer = (row, status, action, replayed) =>
      json({ id, revision: row.revision, deleted: row.deleted, action, replayed, current: view(row) }, status);
    if (ledger.has(key)) return answer(rows.get(id), ledger.get(key), 'created', true);
    if (mode.frozen) return json({ code: 'REVIEW_FROZEN', message: 'frozen' }, 409);
    const expected = Number(String(req.headers['if-match']).replaceAll('"', ''));
    const row = rows.get(id);
    if (row && row.revision !== expected) return json({ code: 'REVISION_CONFLICT', message: 'conflict', current: view(row) }, 409);
    const next = {
      ...(row ?? { id, seriesId, createdAt: now() }), ...(entry.body ?? {}),
      revision: expected + 1, deleted: req.method === 'DELETE', updatedAt: now(),
    };
    rows.set(id, next);
    ledger.set(key, row ? 200 : 201);
    return answer(next, row ? 200 : 201, req.method === 'DELETE' ? 'deleted' : row ? 'updated' : 'created', false);
  }
  return json({ message: 'not mocked' }, 404);
};
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path.startsWith('/api/v1')) return api(req, res, path.slice('/api/v1'.length));
  let file = normalize(join(dist, path));
  if (!file.startsWith(dist) || !(await stat(file).then((s) => s.isFile(), () => false))) file = join(dist, 'index.html');
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
  res.end(await readFile(file));
});
await new Promise((done) => server.listen(port, '127.0.0.1', done));

// The browser.
const payload = Buffer.from(JSON.stringify({ sub: ME, name: 'Synthetic Reviewer', realm_access: { roles: ['doctor'] } })).toString('base64url');
const KEYCLOAK = `window.keycloak = { authenticated: true, clientId: 'dashboard', token: 'h.${payload}.s',
  updateToken: async () => false, clearToken() { this.token = undefined; }, login() {}, logout() { window.__loggedOut = (window.__loggedOut ?? 0) + 1; }, isTokenExpired: () => false };`;
const b = await launch(out, {
  port: port + 5000, width: 1500, height: 1000,
  // A plain http origin: no secure context, unlike 127.0.0.1.
  args: ['--host-resolver-rules=MAP viewer.test 127.0.0.1'],
});
await b.send('Page.addScriptToEvaluateOnNewDocument', { source: KEYCLOAK });
b.listeners.push((msg) => {
  // The browser's own "leave site?" question (a reload with unsaved drafts).
  if (msg.method === 'Page.javascriptDialogOpening') {
    b.unloadAsked = msg.params.type;
    void b.send('Page.handleJavaScriptDialog', { accept: b.leave === true });
  }
});

const results = [];
const check = (name, ok, info = '') => {
  results.push({ name, result: ok ? 'PASS' : 'FAIL', info: ok ? '' : String(info) });
  console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : info);
};
const url = (series) => `http://127.0.0.1:${port}/projects/${PROJECT}/patients/${PATIENT}/studies/${STUDY}/series/${series}`;
const open = async (address) => { await b.send('Page.navigate', { url: address }); };
const PANEL = `document.querySelector('[aria-label="Annotation save status"]')?.textContent ?? ''`;
const says = (text) => b.waitFor(`(${PANEL}).includes(${JSON.stringify(text)})`);
const saved = () => says('All changes saved');
const press = async (label) => {
  const at = await b.evaluate(`(() => { const e = [...document.querySelectorAll('button,[role=menuitem]')].find((x) => x.offsetParent && (x.textContent.trim() === ${JSON.stringify(label)} || x.getAttribute('aria-label') === ${JSON.stringify(label)})); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!at) throw new Error(`no button ${label}`);
  await b.click(at);
};
const image = () => b.evaluate(`(() => { const r = document.querySelector('#layerGroup0 canvas, [id^="layerGroup0-layer"] canvas').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
const at = async (fx, fy) => { const r = await image(); return { x: r.x + r.w * fx, y: r.y + r.h * fy }; };
/** Annotation shapes dwv shows on the slice on screen. */
const SHAPES = `(() => (window.Konva?.stages ?? []).flatMap((s) => s.find('.shape')).filter((n) => n.isVisible()).map((n) => ({ points: n.points?.(), at: n.getAbsolutePosition(), box: n.getClientRect(), text: n.getParent()?.find('Text').map((t) => t.text()).join('|') })))()`;
const shapes = () => b.evaluate(SHAPES);
/**
 * A screen point on the first visible shape's own stroke, confirmed by Konva's
 * hit test. Not the middle of its box: dwv's dashed label connector starts
 * there and covers it.
 */
const grip = async () => {
  const p = await b.evaluate(`(() => {
    for (const stage of window.Konva.stages) for (const s of stage.find('.shape')) {
      if (!s.isVisible() || !s.points) continue;
      const c = stage.container().getBoundingClientRect(); const T = s.getAbsoluteTransform(); const q = s.points();
      for (const t of [0.25, 0.35, 0.15, 0.65, 0.75]) {
        const a = T.point({ x: q[0] + (q[2] - q[0]) * t, y: q[1] + (q[3] - q[1]) * t });
        if (stage.getIntersection(a) === s) return { x: c.left + a.x, y: c.top + a.y };
      }
    }
    return null; })()`);
  if (!p) throw new Error('no point on the shape to take hold of');
  return p;
};
const slice = async () => Number(/Instance #(\d+)Your opinion/.exec(await b.evaluate('document.body.textContent'))?.[1]);
/**
 * Scrolls to a slice with the mouse wheel. dwv opens a Series on whichever
 * file it decoded first, so the slice on screen after a load is not fixed.
 */
const goTo = async (instance) => {
  let delta = 120;
  for (let i = 0; i < 3 * SLICES; i++) {
    const now = await slice();
    if (now === instance) return;
    await b.wheel(await at(0.5, 0.5), delta);
    await sleep(150);
    if (Math.abs((await slice()) - instance) >= Math.abs(now - instance)) delta = -delta;
  }
  throw new Error(`slice ${instance} not reached, on ${await slice()}`);
};
const writes = () => requests.filter((r) => r.method === 'PUT' || r.method === 'DELETE');
const row = () => [...rows.values()][0];
const until = async (what, test) => {
  for (let i = 0; i < 80; i++) { if (await test()) return; await sleep(100); }
  throw new Error(`timeout: ${what}`);
};

/** F23: from another slice, "Show annotation 2"; what its frame holds. */
const locate = async () => {
  await goTo(8);
  await press('Show annotation 2');
  await until('marker', () => b.evaluate(`!!document.querySelector('[data-testid="annotation-marker"]')`));
  await sleep(200);
  return b.evaluate(`(() => {
    const m = document.querySelector('[data-testid="annotation-marker"]'); const f = m.getBoundingClientRect();
    const inside = window.Konva.stages.flatMap((s) => { const c = s.container().getBoundingClientRect(); return s.find('.shape').filter((n) => n.isVisible()).map((n) => { const r = n.getClientRect(); return { x: c.x + r.x, y: c.y + r.y, right: c.x + r.x + r.width, bottom: c.y + r.y + r.height }; }); })
      .filter((r) => r.x >= f.x && r.y >= f.y && r.right <= f.right && r.bottom <= f.bottom).length;
    return { text: m.textContent, inside, x: f.x, right: f.right }; })()`);
};
const notSaved = `document.body.textContent.includes('Annotations in this viewer are temporary and are not saved.')`;
const runDisabled = async () => {
  await open(url(SERIES));
  await b.waitFor(`[...document.querySelectorAll('button')].some((x) => x.textContent.trim() === 'Complete Review' && !x.disabled)`);
  check('disabled: the Series is loaded, reviewable and says that annotations are not saved', await b.evaluate(notSaved));
  check('disabled: no save status', !(await b.evaluate(PANEL)));
  await goTo(5);
  await press('Ruler (length)');
  await b.drag(await at(0.3, 0.4), await at(0.6, 0.5));
  await until('drawn', async () => (await shapes()).length === 1);
  await b.key('z', 'KeyZ', 90, 2);
  await until('undone', async () => (await shapes()).length === 0);
  await b.key('y', 'KeyY', 89, 2);
  await until('redone', async () => (await shapes()).length === 1);
  await b.evaluate(`document.querySelector('input[type=radio]').click()`);
  await b.waitFor(`[...document.querySelectorAll('button')].some((x) => x.textContent.trim() === 'Save vote' && !x.disabled)`);
  check('disabled: drawing, undo and redo work; a vote can be given', true);
  check('disabled: no annotation request at all', !requests.some((r) => /annotations/.test(r.path)), JSON.stringify(requests.filter((r) => /annotations/.test(r.path))));
  await b.screenshot('persistence-disabled');
};

try {
  if (DISABLED) await runDisabled();
  else {
  await open(url(SERIES));
  await saved();
  check('restored (nothing stored yet): "All changes saved", Ruler enabled', await b.evaluate(`!document.querySelector('[aria-label="Ruler (length)"]').disabled`));
  const downloads = requests.filter((r) => r.path.endsWith('/file'));
  check(`${SLICES} files downloaded once each, at most 8 at a time`, downloads.length === SLICES && new Set(downloads.map((r) => r.path)).size === SLICES && mode.maxRunning <= 8, `${downloads.length} / ${mode.maxRunning}`);

  // Create with the mouse.
  await goTo(5);
  await press('Ruler (length)');
  await b.drag(await at(0.3, 0.4), await at(0.6, 0.5));
  await until('created', () => rows.size === 1);
  await saved();
  const i = files.findIndex((_, k) => imageId(SERIES, k) === row().patientImageId);
  check('the first drawing is saved once, with the SHA-256 of the file itself', writes().length === 1 && i === 4 && row().imageSha256 === sha[i], JSON.stringify(row()));
  check('no measured value is sent', !/quantif|"value"|"unit"/i.test(JSON.stringify(writes()[0].body)));
  const [shown] = await shapes();
  check('the measurement is computed and shown by the viewer', /mm/.test(shown?.text ?? ''), JSON.stringify(shown));
  await b.screenshot('drawn-and-saved');

  // Move the shape with the mouse.
  const before = JSON.stringify(row().representation.geometry);
  const from = await grip();
  await b.drag(from, { x: from.x + 30, y: from.y + 40 });
  await until('moved', () => row().revision === 2);
  await saved();
  check('moving the shape saves one new revision of the same annotation', rows.size === 1 && JSON.stringify(row().representation.geometry) !== before && writes().length === 2);

  // Note, through the viewer's own dialog.
  await b.evaluate(`document.activeElement?.blur?.()`);
  const label = await b.evaluate(`(() => { const s = window.Konva.stages.at(-1); const t = s.find('Text').find((n) => n.isVisible()); const r = t.getClientRect(); const c = s.container().getBoundingClientRect(); return { x: c.x + r.x + r.width / 2, y: c.y + r.y + r.height / 2 }; })()`);
  for (const clickCount of [1, 2]) {
    await b.mouse('mousePressed', label.x, label.y, { clickCount });
    await b.mouse('mouseReleased', label.x, label.y, { clickCount });
  }
  await b.waitFor(`!!document.querySelector('[data-testid="measurement-label"]')`);
  await press('Edit label');
  await b.waitFor(`!!document.querySelector('[data-testid="measurement-label-hint"]')`);
  check('the note editor says that notes are stored and not for identifiers', /Do not enter patient names/.test(await b.evaluate(`document.querySelector('[data-testid="measurement-label-hint"]').textContent`)));
  await b.screenshot('note-dialog');
  await b.evaluate(`document.querySelector('[role=dialog] textarea, [role=dialog] input').focus()`);
  await b.send('Input.insertText', { text: ' synthetic note' });
  const save = await b.evaluate(`[...document.querySelectorAll('[role=dialog] button')].map((x) => x.textContent.trim())`);
  await press(save.find((t) => /^(save|apply|ok)/i.test(t)) ?? save.at(-1));
  await until('note', () => row().revision === 3);
  await saved();
  check('the note is saved with its token, not with a value', /synthetic note/.test(row().representation.label.expression) && /\{length\}/.test(row().representation.label.expression), row().representation.label.expression);

  // Reload: everything comes back.
  const stored = JSON.stringify(row().representation);
  const drawnBefore = (await shapes())[0];
  await open(url(SERIES));
  await b.waitFor(`document.readyState === 'complete'`);
  await saved();
  await goTo(5);
  await until('restored', async () => (await shapes()).length === 1);
  const drawnAfter = (await shapes())[0];
  check('after a full reload the annotation is drawn at the same place, same label', JSON.stringify(drawnBefore.points) === JSON.stringify(drawnAfter.points) && drawnBefore.text === drawnAfter.text, JSON.stringify([drawnBefore, drawnAfter]));
  check('restoring writes nothing', writes().length === 3 && JSON.stringify(row().representation) === stored);
  await b.screenshot('restored');

  // Other slices.
  await goTo(6);
  check('not shown on another slice', (await shapes()).length === 0, JSON.stringify(await shapes()));
  await goTo(5);
  await until('back on the slice', async () => (await shapes()).length === 1);

  // Delete, undo, redo, undo by keyboard.
  await press('Ruler (length)');
  await b.click(await grip());
  await b.key('Delete', 'Delete', 46);
  await until('deleted', () => row().deleted && row().revision === 4);
  await b.key('z', 'KeyZ', 90, 2);
  await until('undone', () => !row().deleted && row().revision === 5);
  await b.key('y', 'KeyY', 89, 2);
  await until('redone', () => row().deleted && row().revision === 6);
  await b.key('z', 'KeyZ', 90, 2);
  await until('undone again', () => !row().deleted && row().revision === 7);
  await saved();
  check('Delete, Ctrl+Z, Ctrl+Y, Ctrl+Z: one write each, the same id', rows.size === 1 && writes().length === 7 && JSON.stringify(row().representation) === stored);

  // Maintenance: an unknown outcome, the guards, the retry.
  mode.frozen = true;
  await press('Ruler (length)');
  await b.drag(await at(0.2, 0.53), await at(0.4, 0.6));
  await says('Saving paused (maintenance)');
  await b.screenshot('paused');
  const drawn2 = await locate();
  check('"Show annotation 2": its slice, its frame around one of the two drawings', (await slice()) === 5 && drawn2.text === 'Annotation 2' && drawn2.inside === 1 && (await shapes()).length === 2, JSON.stringify([await slice(), drawn2]));
  await b.screenshot('located-drawn');
  await b.send('Page.reload').catch(() => undefined);
  await until('reload question', () => b.unloadAsked === 'beforeunload');
  check('a reload asks first', true);
  const address = await b.evaluate('location.pathname');
  await b.evaluate(`[...document.querySelectorAll('a')].find((a) => /Synthetic Phantom/.test(a.textContent)).click()`);
  await b.waitFor(`/Leave with unsaved annotations\\?/.test(document.body.textContent)`);
  await b.screenshot('leave-dialog');
  await press('Stay');
  check('leaving is held; "Stay" keeps the page and the drawing', (await b.evaluate('location.pathname')) === address && (await shapes()).length === 2);
  await press('logout');
  await b.waitFor(`/Log out with unsaved annotations\\?/.test(document.body.textContent)`);
  await b.screenshot('logout-dialog');
  await press('Stay signed in');
  check('logout is held; "Stay signed in" does not log out', !(await b.evaluate('window.__loggedOut')));
  mode.frozen = false;
  await sleep(400);
  await press('Retry');
  await saved();
  const attempts = writes().filter((w) => w.path.endsWith([...rows.keys()][1]));
  check('the retry is the same request (key and body)', attempts.length >= 2 && new Set(attempts.map((a) => a.key)).size === 1 && new Set(attempts.map((a) => JSON.stringify(a.body))).size === 1);

  // A conflict.
  const second = [...rows.values()][1];
  const server2 = structuredClone(second.representation);
  server2.geometry.points = [[40, 40], [120, 60]];
  rows.set(second.id, { ...second, representation: server2, revision: second.revision + 1 });
  await b.key('z', 'KeyZ', 90, 2);
  await says('Conflict: this annotation was changed elsewhere');
  await b.screenshot('conflict');
  // F23: it was deleted here (the undo), so its saved version is located.
  const saved2 = await locate();
  const r = await image();
  const near = (value, expected) => Math.abs(value - expected) < 12;
  check('"Show annotation 2", deleted here: the saved version is framed at its place on its slice', (await slice()) === 5 && saved2.text === 'Annotation 2 (saved version)' && saved2.inside === 0
    && near(saved2.x, r.x + (40 / 256) * r.w) && near(saved2.right, r.x + (120 / 256) * r.w), JSON.stringify([await slice(), saved2, r]));
  await b.screenshot('located-saved');
  await press('Use saved version');
  await saved();
  check('"Use saved version" draws the server state', (await shapes()).length === 2);
  const sent = writes().length;
  await b.key('y', 'KeyY', 89, 2);
  await sleep(400);
  check('redo does not go past it, nothing is sent', writes().length === sent && (await b.evaluate(PANEL)).includes('Undo and redo stop here'));
  await b.screenshot('resolved');

  // Another Series (browser Back and Forward are covered by the Jest integration tests).
  await open(url(SERIES2));
  await b.waitFor(`location.pathname.endsWith(${JSON.stringify(SERIES2)})`);
  await saved();
  check('another Series shows none of them', (await shapes()).length === 0);

  const storage = await b.evaluate(`(async () => ({ local: Object.entries(localStorage), session: Object.entries(sessionStorage), cookie: document.cookie, db: (await indexedDB.databases()).length }))()`);
  check('no annotation data in localStorage, sessionStorage, IndexedDB or cookies', !/synthetic note|\{length\}|geometry|imageSha256/.test(JSON.stringify(storage)) && storage.db === 0 && storage.cookie === '', JSON.stringify(storage));

  // F22: no secure context, so no Web Crypto and no randomUUID.
  const before22 = writes().length;
  await open(url(SERIES).replace('127.0.0.1', 'viewer.test'));
  await says('Not saved');
  check('no secure context: temporary, and said so', await b.evaluate(`!isSecureContext && !crypto.subtle && !crypto.randomUUID`) && /temporary|not saved/i.test(await b.evaluate(PANEL)), await b.evaluate(PANEL));
  await goTo(6);
  await press('Ruler (length)');
  await b.drag(await at(0.3, 0.4), await at(0.6, 0.5));
  await until('drawn without secure context', async () => (await shapes()).length === 1);
  await b.click(await grip());
  await b.key('Delete', 'Delete', 46);
  await b.key('z', 'KeyZ', 90, 2);
  await until('undone without secure context', async () => (await shapes()).length === 1);
  await sleep(400);
  check('no secure context: draw, delete and undo send nothing', writes().length === before22 && /Annotation 1/.test(await b.evaluate(PANEL)), await b.evaluate(PANEL));
  await b.screenshot('no-secure-context');

  // Public /dwv (leaving the unsaved drawing is confirmed).
  b.leave = true;
  requests.length = 0;
  await open(`http://127.0.0.1:${port}/dwv`);
  await b.waitFor(`/temporary and are not saved/.test(document.body.textContent)`);
  await importFiles(b, readdirSync(dicomDir).filter((f) => f.endsWith('.dcm')).slice(0, 2).map((f) => join(dicomDir, f)));
  await b.waitFor(`!!document.querySelector('[aria-label="Ruler (length)"]') && !document.querySelector('[aria-label="Ruler (length)"]').disabled`);
  await press('Ruler (length)');
  await b.drag(await at(0.3, 0.4), await at(0.6, 0.5));
  await until('drawn on /dwv', async () => (await shapes()).length === 1);
  check('/dwv: the notice is shown, drawing works, no API request', requests.length === 0, JSON.stringify(requests));
  await b.screenshot('public-dwv');
  }
} catch (error) {
  check('the run completed', false, `${error.message} | panel: ${await b.evaluate(PANEL).catch(() => '')}`);
  await b.screenshot('failure').catch(() => undefined);
}
check('no uncaught page errors', !b.consoleLog.some((l) => l.startsWith('EXC')), b.consoleLog.filter((l) => l.startsWith('EXC')).join('\n'));
writeFileSync(join(out, 'results.json'), JSON.stringify({ results }, null, 2));
b.close();
server.close();
server.closeAllConnections();
const failed = results.filter((r) => r.result === 'FAIL').length;
console.log(`${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
