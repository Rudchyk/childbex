// Issue #80 verification: a minimal Chrome DevTools Protocol driver
// (headless Chrome, no Puppeteer). Chrome: $CHROME, else the default
// Windows install location.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fake signed-in doctor (keycloak.ts reuses window.keycloak). */
export const FAKE_KEYCLOAK = `window.keycloak = {
  // A JWT like Keycloak's ({"sub":"synthetic-doctor"}; only the payload is read).
  authenticated: true, clientId: 'dashboard', token: 'h.eyJzdWIiOiJzeW50aGV0aWMtZG9jdG9yIiwibmFtZSI6IlN5bnRoZXRpYyBEb2N0b3IiLCJyZWFsbV9hY2Nlc3MiOnsicm9sZXMiOlsiZG9jdG9yIl19fQ.s',
  tokenParsed: { sub: 'synthetic-doctor', name: 'Synthetic Doctor', realm_access: { roles: ['doctor'] } },
  updateToken: async () => false, login() {}, logout() {}, isTokenExpired: () => false,
};`;

/**
 * Phase 80.3: HEADED=1 runs a visible Chrome window. Its device pixel ratio
 * is real (--force-device-scale-factor), not CDP emulation, and the page
 * keeps the browser's own Fullscreen API.
 */
export const HEADED = process.env.HEADED === '1';

// `args`: extra Chrome switches (default none, as before), e.g. #82's probe
// keeps a covered headed window from being throttled.
export async function launch(outDir, { port = 9400, width = 1366, height = 768, dpr = 1, args = [] } = {}) {
  mkdirSync(outDir, { recursive: true });
  const chrome = spawn(CHROME, [
    ...(HEADED ? [`--force-device-scale-factor=${dpr}`, '--window-position=0,0'] : ['--headless=new']),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${resolve(outDir, `profile-${port}`)}`, '--no-first-run', '--no-default-browser-check',
    `--window-size=${width},${height}`, ...args, 'about:blank',
  ], { stdio: 'ignore' });
  let wsUrl;
  for (let i = 0; i < 60 && !wsUrl; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl;
    } catch { /* starting */ }
    if (!wsUrl) await sleep(200);
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  const consoleLog = [];
  const listeners = [];
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.method === 'Runtime.exceptionThrown') consoleLog.push('EXC ' + JSON.stringify(msg.params.exceptionDetails).slice(0, 500));
    if (msg.method === 'Runtime.consoleAPICalled' && /error|warn/.test(msg.params.type)) consoleLog.push(msg.params.type + ' ' + msg.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 300));
    if (msg.method) for (const l of listeners) l(msg);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(`${p.method}: ${msg.error.message}`));
      else p.res(msg.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const msgId = ++id;
      // Never wait forever (e.g. a page blocked or a crashed renderer).
      const timer = setTimeout(() => {
        pending.delete(msgId);
        rej(new Error(`${method}: no answer in 30 s`));
      }, 30000);
      pending.set(msgId, {
        res: (v) => { clearTimeout(timer); res(v); },
        rej: (e) => { clearTimeout(timer); rej(e); },
        method,
      });
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${JSON.stringify(r.exceptionDetails).slice(0, 400)}`);
    return r.result.value;
  };
  const waitFor = async (expression, timeout = 20000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await evaluate(expression).catch(() => false)) return;
      await sleep(150);
    }
    throw new Error(`timeout: ${expression}`);
  };
  const metrics = (w, h, scale = dpr) =>
    send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: scale, mobile: false });
  const mouse = (type, x, y, extra = {}) =>
    send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
  const click = async (p) => {
    await mouse('mouseMoved', p.x, p.y, { button: 'none' });
    await mouse('mousePressed', p.x, p.y);
    await mouse('mouseReleased', p.x, p.y);
    await sleep(250);
  };
  const drag = async (from, to) => {
    await mouse('mouseMoved', from.x, from.y, { button: 'none' });
    await mouse('mousePressed', from.x, from.y);
    for (let i = 1; i <= 8; i++) {
      await mouse('mouseMoved', from.x + ((to.x - from.x) * i) / 8, from.y + ((to.y - from.y) * i) / 8, { buttons: 1 });
      await sleep(25);
    }
    await mouse('mouseReleased', to.x, to.y);
    await sleep(250);
  };
  const key = async (k, code, keyCode, modifiers = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: keyCode, modifiers });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: keyCode, modifiers });
    await sleep(300);
  };
  const wheel = async (p, deltaY) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY });
    await sleep(300);
  };
  let shot = 0;
  const screenshot = async (name) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(outDir, `${String(++shot).padStart(2, '0')}-${name}.png`), Buffer.from(data, 'base64'));
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('DOM.enable');
  // Headed: the window's own size and the real device scale factor.
  if (!HEADED) await metrics(width, height);
  // Headed: the window in front, or the browser refuses real fullscreen
  // ("not granted") even to a trusted click.
  else await send('Page.bringToFront');
  /** Resizes the page: the real window when headed, else the emulated viewport. */
  // Headed: the window is sized so that the page's own viewport (inside the
  // browser's tab strip and address bar) is w × h CSS px, as headless.
  const resize = async (w, h) => {
    if (!HEADED) return metrics(w, h);
    const { windowId } = await send('Browser.getWindowForTarget');
    await send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => undefined);
    for (let i = 0; i < 3; i++) {
      const inner = (await send('Runtime.evaluate', { expression: '[innerWidth, innerHeight]', returnByValue: true })).result.value;
      if (inner[0] === w && inner[1] === h) break;
      const { bounds } = await send('Browser.getWindowBounds', { windowId });
      await send('Browser.setWindowBounds', { windowId, bounds: { width: bounds.width + w - inner[0], height: bounds.height + h - inner[1] } });
      await sleep(300);
    }
  };
  if (HEADED) await resize(width, height);
  const close = () => { try { ws.close(); } catch { /* closed */ } chrome.kill(); };
  return { send, evaluate, waitFor, metrics, resize, mouse, click, drag, key, wheel, screenshot, consoleLog, listeners, close };
}

/** Loads local files into the standalone viewer's import. */
export async function importFiles(b, files) {
  await b.waitFor(`!!document.querySelector('[data-testid="local-import-files-input"]')`);
  const { root } = await b.send('DOM.getDocument');
  const { nodeId } = await b.send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-testid="local-import-files-input"]' });
  await b.send('DOM.setFileInputFiles', { nodeId, files });
}

export const LOADED = `!!window.Konva && !!document.querySelector('[aria-label="Ruler (length)"]') && !document.querySelector('[aria-label="Ruler (length)"]').disabled`;

/** Layout of the viewer in the page (CSS px). */
export const MEASURE = `(() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
  const vp = document.querySelector('[data-testid="dicom-viewport"]');
  const canvas = vp && [...vp.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const se = document.scrollingElement;
  return {
    inner: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    viewport: r(vp),
    canvasPx: canvas ? { w: canvas.width, h: canvas.height } : null,
    pageScroll: se.scrollHeight - innerHeight,
    hScroll: se.scrollWidth - innerWidth,
    scrollY: Math.round(scrollY),
    fullscreen: !!document.fullscreenElement,
  };
})()`;
