// Issue #81 Phase 81.3b.1 (F25): how the project review Viewer loads a Series
// of synthetic DICOM files, for any production build of the GUI: the accepted
// #100 baseline (dwv's own loader) and this branch (hashed loader). Real
// Chrome, local mock API, no backend, no database, no patient data.
//
//   node scripts/issue81-e2e/bench.mjs <dist/apps/gui> <label> <outDir> [port] [slices] [scenario,…]
//
// Writes <outDir>/<label>.json. It measures; it asserts nothing.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from '../../docs/issue-80/verify/cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.argv[2]);
const label = process.argv[3];
const out = resolve(process.argv[4]);
const port = Number(process.argv[5] ?? 4391);
const SLICES = Number(process.argv[6] ?? 361);
const ONLY = process.argv[7]?.split(',');
mkdirSync(out, { recursive: true });

// 512 × 512 × 16 bit, as a CT slice: the #80 generator (256 × 256) with its size changed.
const dicomDir = join(out, `dicom-${SLICES}`);
const generator = join(out, 'make-dicom-512.mjs');
writeFileSync(
  generator,
  readFileSync(join(here, '../../docs/issue-80/verify/make-dicom.mjs'), 'utf8')
    .replace('const ROWS = 256;', 'const ROWS = 512;')
    .replace('const COLS = 256;', 'const COLS = 512;')
);
const spec = { root: '81.91', slices: Array.from({ length: SLICES }, (_, i) => ({ instance: i + 1, ps: '0.5\\0.5', z: i * 1.25 })) };
// The generator reads its spec from the command line: 361 slices still fit.
execFileSync(process.execPath, [generator, dicomDir, JSON.stringify(spec)]);
const files = readdirSync(dicomDir).filter((f) => f.endsWith('.dcm')).sort().map((f) => readFileSync(join(dicomDir, f)));

const uuid = (n) => `81000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [PROJECT, PATIENT, STUDY, SERIES, SERIES2] = [1, 2, 3, 4, 5].map(uuid);
const imageId = (series, i) => uuid((series === SERIES ? 1000 : 5000) + i);
const base = `/projects/${PROJECT}/patients/${PATIENT}`;
const seriesPath = (id) => `${base}/studies/${STUDY}/series/${id}`;
const REVISION = 'a'.repeat(64);
const now = '2026-12-15T10:00:00.000Z';
const sizeOf = (id) => (id === SERIES ? SLICES : Math.min(SLICES, 20));
const summary = (id, number) => ({
  id, studyId: STUDY, seriesNumber: number, seriesDescription: `Synthetic ${number}`, modality: 'CT', imageType: null,
  convolutionKernel: null, sliceThickness: 1.25, imageCount: sizeOf(id), brokenCount: 0, orientationCount: 1,
  multiFrameImageCount: 0, geometryCount: 1, geometryIncompleteCount: 0, reviewable: true,
  currentImageSetRevision: REVISION, ownVotedCount: 0, ownCompletionCurrent: false,
});
const detail = (id, number) => ({
  projectId: PROJECT, patientId: PATIENT, studyId: STUDY, series: summary(id, number), currentImageSetRevision: REVISION,
  images: Array.from({ length: sizeOf(id) }, (_, i) => ({
    id: imageId(id, i), fileUrl: `/api/v1${base}/series/${id}/images/${imageId(id, i)}/file`, instanceNumber: i + 1,
    orientationGroup: 1, isBroken: false, brokenReason: null, ownVote: null, ownImplicitNormal: false,
  })),
  ownCompletion: null,
});

// The mock server: every file request, and how it ended.
const files_ = { running: 0, max: 0, sent: 0, finished: 0, cut: 0, cutAt: null, fault: () => null };
const reset = (fault = () => null) => Object.assign(files_, { running: 0, max: 0, sent: 0, finished: 0, cut: 0, cutAt: null, fault });
const api = async (req, res, path) => {
  const json = (value, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (path === '/projects') return json([]);
  if (path === `/projects/${PROJECT}`)
    return json({ id: PROJECT, slug: 'synthetic', name: 'Synthetic Project', description: null, status: 'ACTIVE', createdAt: now, updatedAt: now });
  if (path === base) return json({ id: PATIENT, slug: 'synthetic', name: 'Synthetic Phantom', studyCount: 1, seriesCount: 2, imageCount: SLICES });
  if (path === `${base}/studies`) return json([{ id: STUDY, studyDate: null, studyTime: null, seriesCount: 2, imageCount: SLICES }]);
  if (path === `${base}/studies/${STUDY}/series`) return json([summary(SERIES, 1), summary(SERIES2, 2)]);
  if (path === `${base}/series/${SERIES}`) return json(detail(SERIES, 1));
  if (path === `${base}/series/${SERIES2}`) return json(detail(SERIES2, 2));
  if (/\/annotations$/.test(path)) return json({ items: [] });
  const m = /\/series\/([^/]+)\/images\/([^/]+)\/file$/.exec(path);
  if (!m) return json({ message: 'not mocked' }, 404);
  const i = Number(m[2].slice(-12)) - (m[1] === SERIES ? 1000 : 5000);
  const own = files_.sent++;
  files_.running += 1;
  files_.max = Math.max(files_.max, files_.running);
  res.on('close', () => {
    files_.running -= 1;
    files_[res.writableFinished ? 'finished' : 'cut'] += 1;
    if (!res.writableFinished) files_.cutAt ??= Date.now();
  });
  const fault = m[1] === SERIES ? files_.fault(i, own) : null;
  if (typeof fault === 'number') return json({ message: 'synthetic' }, fault);
  if (fault === 'silent') return undefined;
  // The time a real API takes to find the file.
  await sleep(fault === 'slow' ? 500 : 15);
  if (res.destroyed) return undefined;
  res.writeHead(200, { 'content-type': 'application/dicom', 'content-length': files[i].length, 'cache-control': 'no-store' });
  if (fault === 'partial') return res.write(files[i].subarray(0, 1000));
  return res.end(files[i]);
};
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path.startsWith('/api/v1')) return api(req, res, path.slice('/api/v1'.length));
  let file = normalize(join(dist, path));
  if (!file.startsWith(dist) || !(await stat(file).then((s) => s.isFile(), () => false))) file = join(dist, 'index.html');
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
  return res.end(await readFile(file));
});
await new Promise((done) => server.listen(port, '127.0.0.1', done));

const payload = Buffer.from(JSON.stringify({ sub: 'synthetic-reviewer', name: 'Synthetic Reviewer', realm_access: { roles: ['doctor'] } })).toString('base64url');
// Page time of what the user sees, from the first file request on.
const PROBE = `window.keycloak = { authenticated: true, clientId: 'dashboard', token: 'h.${payload}.s',
  updateToken: async () => false, clearToken() {}, login() {}, logout() {}, isTokenExpired: () => false };
(() => {
  const t = (window.__bench = { firstRequest: null, firstImage: null, complete: null, open: 0, maxOpen: 0 });
  const send = XMLHttpRequest.prototype.send, open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) { this.__file = /\\/file$/.test(u); if (this.__file) for (const end of ['load', 'error', 'abort', 'timeout']) this.addEventListener(end, () => { t.open -= 1; }); return open.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () { if (this.__file) { if (t.firstRequest === null) t.firstRequest = performance.now(); t.open += 1; t.maxOpen = Math.max(t.maxOpen, t.open); } return send.apply(this, arguments); };
  const painted = () => {
    const c = document.querySelector('[id^="layerGroup0-layer"] canvas');
    if (!c || !c.width) return false;
    const d = c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
    return d[3] > 0;
  };
  const tick = () => {
    if (t.firstImage === null && painted()) t.firstImage = performance.now();
    if (t.complete === null) {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Complete Review');
      if (b && !b.disabled) t.complete = performance.now();
    }
    if (t.firstImage === null || t.complete === null) setTimeout(tick, 50);
  };
  setTimeout(tick, 50);
})();`;

/** Private memory of every Chrome process of this run (blobs live in the browser process). */
const watchMemory = (profile) => {
  const script = `$p='${profile.replaceAll('\\', '\\\\')}'; while ($true) { $ids = Get-CimInstance Win32_Process -Filter "name='chrome.exe'" | Where-Object { $_.CommandLine -like ('*' + '${profile}' + '*') } | ForEach-Object { $_.ProcessId }; $s = 0; foreach ($i in $ids) { try { $s += (Get-Process -Id $i -ErrorAction Stop).PrivateMemorySize64 } catch {} }; [Console]::Out.WriteLine([int]($s / 1MB)); [Console]::Out.Flush(); Start-Sleep -Milliseconds 300 }`;
  const child = spawn('powershell.exe', ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const samples = [];
  child.stdout.on('data', (d) => { for (const line of String(d).split('\n')) if (Number(line) > 0) samples.push(Number(line)); });
  return { samples, stop: () => child.kill() };
};

let cdpPort = port + 5000;
const results = { label, slices: SLICES, bytesPerFile: files[0].length, totalMB: Math.round(files.reduce((n, f) => n + f.length, 0) / 2 ** 20), scenarios: {} };
const scenario = async (name, { fault, network, limit = 150_000, watch = 'complete' }, act) => {
  if (ONLY && !ONLY.includes(name)) return;
  reset(fault);
  const own = join(out, `run-${label}-${name}`);
  const b = await launch(own, { port: ++cdpPort, width: 1500, height: 1000 });
  const memory = watchMemory(`profile-${cdpPort}`);
  const r = { network: network ?? 'local, not throttled' };
  try {
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
    if (network) {
      await b.send('Network.enable');
      await b.send('Network.emulateNetworkConditions', { offline: false, latency: network.latencyMs, downloadThroughput: (network.mbit * 1e6) / 8, uploadThroughput: 1e6 });
    }
    await b.send('Page.navigate', { url: `http://127.0.0.1:${port}${seriesPath(SERIES)}` });
    await b.waitFor('window.__bench?.firstRequest !== null', 60_000);
    if (act) await act(b, r);
    else {
      const end = Date.now() + limit;
      while (Date.now() < end && !(await b.evaluate(`window.__bench.${watch} !== null`))) await sleep(250);
      const t = await b.evaluate('window.__bench');
      const since = (v) => (v === null ? null : Math.round(v - t.firstRequest));
      Object.assign(r, { firstImageMs: since(t.firstImage), completeMs: since(t.complete) });
      await sleep(1500);
      await b.send('HeapProfiler.collectGarbage');
      await sleep(4000);
      r.settledPrivateMB = memory.samples.at(-1);
      r.peakPrivateMB = Math.max(...memory.samples);
      r.jsHeapMB = Math.round((await b.send('Runtime.getHeapUsage')).usedSize / 2 ** 20);
    }
  } catch (error) {
    r.error = error.message;
  }
  r.maxOpenInPage = await b.evaluate('window.__bench.maxOpen').catch(() => null);
  Object.assign(r, { maxConcurrentAtServer: files_.max, requests: files_.sent, finished: files_.finished, cut: files_.cut });
  memory.stop();
  b.close();
  await sleep(800);
  for (let i = 0; i < 5; i++) { try { rmSync(own, { recursive: true, force: true }); break; } catch { await sleep(500); } }
  results.scenarios[name] = r;
  console.log(label, name, JSON.stringify(r));
};

/** How the page ends when the load cannot be complete. */
const outcome = (limitMs) => async (b, r) => {
  const started = Date.now();
  const LOADING = `!!document.querySelector('[role=progressbar]')`;
  const text = () => b.evaluate('document.body.textContent');
  let ended = null;
  while (Date.now() - started < limitMs) {
    const t = await text();
    if (/loaded only|not completely|incomplete|could not be displayed|not all images|images? (?:is|are) missing/i.test(t)) { ended = Date.now() - started; break; }
    await sleep(250);
  }
  const t = await b.evaluate('window.__bench');
  r.reportedIncompleteMs = ended;
  r.firstImageMs = t.firstImage === null ? null : Math.round(t.firstImage - t.firstRequest);
  r.complete = t.complete !== null;
  r.progressBarShown = await b.evaluate(LOADING);
  r.openInPageAtEnd = t.open;
  r.alerts = await b.evaluate(`[...document.querySelectorAll('[role=alert]')].map((e) => e.textContent.slice(0, 160))`);
  await b.screenshot('end').catch(() => undefined);
};

const THROTTLED = { mbit: 50, latencyMs: 20 };
await scenario('normal', {});
await scenario('normal2', {});
await scenario('throttled', { network: THROTTLED });
await scenario('stalled-one', { fault: (i) => (i === 100 ? 'partial' : null) }, outcome(75_000));
await scenario('stalled-server', { fault: (_i, n) => (n >= 50 ? 'silent' : null) }, outcome(75_000));
await scenario('failed-one', { fault: (i) => (i === 100 ? 500 : null) }, outcome(75_000));
await scenario('expired-401', { fault: (_i, n) => (n >= 50 ? 401 : null) }, outcome(75_000));
await scenario('replaced', { fault: () => 'slow' }, async (b, r) => {
  // Another Series through the app's own navigation, in the middle of the load.
  await sleep(3000);
  Object.assign(r, { sentBefore: files_.sent });
  const at = Date.now();
  await b.evaluate(`history.pushState({ idx: 1 }, '', ${JSON.stringify(seriesPath(SERIES2))}); dispatchEvent(new PopStateEvent('popstate', { state: { idx: 1 } }))`);
  await sleep(300);
  const leave = await b.evaluate(`document.body.textContent.includes('Leave')`);
  r.leaveAsked = leave;
  while (files_.cut === 0 && Date.now() - at < 10_000) await sleep(20);
  r.firstCancelledAfterMs = files_.cutAt === null ? null : files_.cutAt - at;
  await b.evaluate('window.__bench.complete = null');
  await b.waitFor(`(() => { const x = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Complete Review'); return x && !x.disabled; })()`, 60_000);
  r.otherSeriesCompleteMs = Date.now() - at;
  r.requestedOfReplacedAfterwards = files_.sent - r.sentBefore - sizeOf(SERIES2);
});

writeFileSync(join(out, `${label}.json`), JSON.stringify(results, null, 2));
server.close();
server.closeAllConnections();
process.exit(0);
