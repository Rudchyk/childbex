// Issue #80 Phase 80.3: opens one scenario of the manifest in a visible
// Chrome window for the owner's hands-on acceptance (synthetic DICOM only).
// It generates the scenario's files, loads them into the public viewer (or
// points the private viewer's mock API at them) and leaves the window open
// to the owner: no instrumentation, no emulation, real DPR and fullscreen.
// Usage: node open.mjs <baseUrl> <outDir> <scenario> [dpr] [port]
//   baseUrl: serve.mjs, started on <outDir>/dicom as its fixtures root.
import { execFileSync, spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { FAKE_KEYCLOAK, importFiles, sleep } from './cdp.mjs';
import { SCENARIOS } from './manifest.mjs';

const [base, outDir, name, dprArg = '1', portArg = '9800'] = process.argv.slice(2);
const sc = SCENARIOS.find((s) => s.name === name);
if (!sc) throw new Error(`no scenario ${name}: ${SCENARIOS.map((s) => s.name).join(', ')}`);
const HERE = import.meta.dirname;
const dir = resolve(outDir, 'dicom', sc.name);
execFileSync(process.execPath, [resolve(HERE, 'make-dicom.mjs'), dir, JSON.stringify({ root: `80.3.${SCENARIOS.indexOf(sc) + 1}`, slices: sc.slices })]);
const files = readdirSync(dir).sort().map((f) => resolve(dir, f));
const ROUTE = '/patients/11111111-1111-4111-8111-111111111111/studies/44444444-4444-4444-8444-444444444444/series/55555555-5555-4555-8555-555555555555';

const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = Number(portArg);
spawn(CHROME, [
  `--force-device-scale-factor=${dprArg}`, `--remote-debugging-port=${port}`,
  `--user-data-dir=${resolve(outDir, 'owner', `profile-${port}`)}`, '--no-first-run', '--no-default-browser-check',
  '--window-size=1400,900', 'about:blank',
], { stdio: 'ignore', detached: true }).unref();

let wsUrl;
for (let i = 0; i < 60 && !wsUrl; i++) {
  try {
    wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl;
  } catch { /* starting */ }
  if (!wsUrl) await sleep(200);
}
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise((res) => { pending.set(++id, res); ws.send(JSON.stringify({ id, method, params })); });
const b = {
  send,
  waitFor: async (expression, timeout = 20000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (r?.result?.value) return;
      await sleep(150);
    }
    throw new Error(`timeout: ${expression}`);
  },
};
await send('Page.enable');
await send('Runtime.enable');
// Local only: the app's sign-in check and web fonts never leave the machine.
await send('Network.enable');
await send('Network.setBlockedURLs', { urls: ['*://*.childbex.com/*', '*://fonts.googleapis.com/*', '*://fonts.gstatic.com/*'] });
if (sc.viewer === 'private') {
  await send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_KEYCLOAK });
  await fetch(`${base}/__series?dir=${sc.name}`);
  await fetch(`${base}/__files?delays=${(sc.delays ?? []).join(',')}&fail=${(sc.fail ?? []).join(',')}`);
  await send('Page.navigate', { url: `${base}${ROUTE}` });
} else {
  await send('Page.navigate', { url: `${base}/dwv` });
  await sleep(800);
  await importFiles(b, sc.subset ? sc.subset.map((i) => files[i]) : files);
}
await send('Page.bringToFront');
console.log(`${sc.name} (${sc.viewer} viewer, DPR ${dprArg}) is open. Expected: ${sc.expect.status === 'verified' ? sc.expect.toolbar : sc.expect.codes.join(' | ')}`);
ws.close();
