// Issue #81 Phase 81.4a: one Chrome with its own profile, driven with actual
// mouse and keyboard input, for the acceptance scripts of this folder.
import { join } from 'node:path';
import { launch, sleep } from '../../docs/issue-80/verify/cdp.mjs';
import { attach, typeAccount } from '../../docs/issue-114/verify/browser.mjs';

export const until = async (what, test, seconds = 15) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(150)) if (await test()) return;
  throw new Error(`timeout: ${what}`);
};
export const PANEL = `(document.querySelector('[aria-label="Annotation save status"]')?.textContent ?? '')`;

/** One browser with its own profile: one workstation. */
export const openWorkstation = async (s, out, name, port, { dpr = 1 } = {}) => {
  const b = await launch(join(out, 'chrome', name), { port, width: 1500, height: 1400, dpr, args: s.chromeArgs });
  const requests = [];
  const exceptions = [];
  let fault = null;
  b.listeners.push((m) => {
    if (m.method === 'Page.javascriptDialogOpening') {
      w.unloadAsked = m.params.type;
      void b.send('Page.handleJavaScriptDialog', { accept: w.leave });
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const { text, exception } = m.params.exceptionDetails;
      exceptions.push(`${new Date().toISOString()} ${text} ${exception?.description ?? exception?.value ?? ''}`.slice(0, 400));
    }
    if (m.method === 'Network.requestWillBeSent' && m.params.request.url.startsWith(`${s.origin}/api/v1`))
      requests.push({
        id: m.params.requestId, method: m.params.request.method, path: m.params.request.url.slice(`${s.origin}/api/v1`.length),
        key: m.params.request.headers['Idempotency-Key'] ?? m.params.request.headers['idempotency-key'],
        token: m.params.request.headers.Authorization ?? m.params.request.headers.authorization,
        body: m.params.request.postData, start: m.params.timestamp,
      });
    if (m.method === 'Network.responseReceived') {
      const r = requests.find((x) => x.id === m.params.requestId);
      if (r) r.status = m.params.response.status;
    }
    if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
      const r = requests.find((x) => x.id === m.params.requestId);
      if (r) { r.end = m.params.timestamp; if (m.method.endsWith('Failed')) r.failed = m.params.errorText; }
    }
    if (m.method === 'Fetch.requestPaused') {
      const { requestId, request, responseStatusCode } = m.params;
      const write = /^(PUT|DELETE)$/.test(request.method);
      // 'hold' (81.4b): the server commits, its answer waits for `release()`.
      if (write && fault === 'hold' && responseStatusCode !== undefined) { w.held.push(requestId); return; }
      // 'request': never reaches the server. 'response': the server commits, its answer is lost.
      const lost = write && ((fault === 'request' && responseStatusCode === undefined) || (fault === 'response' && responseStatusCode !== undefined));
      void b.send(lost ? 'Fetch.failRequest' : 'Fetch.continueRequest', { requestId, ...(lost ? { errorReason: 'ConnectionReset' } : {}) }).catch(() => undefined);
    }
  });
  await b.send('Network.enable');
  const w = {
    b, name, port, requests, exceptions, held: [], leave: false, unloadAsked: undefined,
    async release() { for (const requestId of w.held.splice(0)) await b.send('Fetch.continueRequest', { requestId }).catch(() => undefined); },
    ev: (x) => b.evaluate(x),
    async faults(mode) {
      fault = mode;
      if (mode) await b.send('Fetch.enable', { patterns: ['Request', 'Response'].map((requestStage) => ({ urlPattern: '*/annotations/*', requestStage })) });
      else await b.send('Fetch.disable');
    },
    shot: (x) => b.screenshot(x),
    open: (url) => b.send('Page.navigate', { url }),
    panel: () => b.evaluate(PANEL),
    says: (text, seconds = 20) => b.waitFor(`${PANEL}.includes(${JSON.stringify(text)})`, seconds * 1000).catch(async () => { throw new Error(`panel does not say "${text}" but "${await w.panel()}" at ${await b.evaluate('location.href').catch(() => '?')}`); }),
    saved: () => w.says('All changes saved'),
    text: () => b.evaluate('document.body.innerText'),
    /** Types the account into Keycloak's own sign-in page. */
    async signIn(user, password = s.keycloak.users[user].password) {
      await b.waitFor(`location.host === 'auth.childbex.com' && !!document.querySelector('#password') && !!document.querySelector('#kc-login')`, 30000);
      for (const [id, value] of [['username', user], ['password', password]]) {
        await b.evaluate(`(() => { const e = document.querySelector('#${id}'); e.focus(); e.select(); })()`);
        await b.send('Input.insertText', { text: value });
      }
      await b.evaluate(`document.querySelector('#kc-login').click()`);
    },
    /** Signs in in the separate window that `button` opens (#114). */
    async signInAgain(user, button = 'Sign in again') {
      await w.press(button);
      let target;
      await until('the sign-in window', async () => {
        const own = await b.evaluate('location.href');
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return !!(target = list.find((t) => t.type === 'page' && t.url !== own));
      });
      await typeAccount(await attach(target.webSocketDebuggerUrl), user, s.keycloak.users[user].password);
    },
    async press(label) {
      const find = `(() => { const e = [...document.querySelectorAll('button,a,[role=menuitem]')].find((x) => x.offsetParent && !x.disabled && (x.textContent.trim() === ${JSON.stringify(label)} || x.getAttribute('aria-label') === ${JSON.stringify(label)})); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`;
      await b.waitFor(`!!${find}`, 10000).catch(() => { throw new Error(`no button ${label}`); });
      await b.click(await b.evaluate(find));
    },
    image: () => b.evaluate(`(() => { const r = document.querySelector('#layerGroup0 canvas, [id^="layerGroup0-layer"] canvas').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`),
    async at(fx, fy) { const r = await w.image(); return { x: r.x + r.w * fx, y: r.y + r.h * fy }; },
    /** Drawings on the page; stages of a Viewer that was left are no longer in the document. */
    shapes: () => b.evaluate(`(() => (window.Konva?.stages ?? []).filter((s) => s.container().isConnected).flatMap((s) => s.find('.shape')).filter((n) => n.isVisible()).map((n) => ({ points: n.points?.(), at: n.position(), text: n.getParent()?.find('Text').map((t) => t.text()).join('|') })))()`),
    count: async (n) => until(`${n} drawings on screen`, async () => (await w.shapes()).length === n),
    /** A point on the first visible ruler's own line, confirmed by Konva's hit test. */
    async grip() {
      const p = await b.evaluate(`(() => {
        for (const stage of window.Konva.stages.filter((x) => x.container().isConnected)) for (const s of stage.find('.shape')) {
          if (!s.isVisible() || !s.points) continue;
          const c = stage.container().getBoundingClientRect(); const T = s.getAbsoluteTransform(); const q = s.points();
          for (const t of [0.25, 0.35, 0.15, 0.65, 0.75]) {
            const a = T.point({ x: q[0] + (q[2] - q[0]) * t, y: q[1] + (q[3] - q[1]) * t });
            // The stage counts device pixels, the mouse CSS pixels.
            if (stage.getIntersection(a) === s) return { x: c.left + a.x * c.width / stage.width(), y: c.top + a.y * c.height / stage.height() };
          }
        }
        return null; })()`);
      if (!p) throw new Error('no point on the ruler to take hold of');
      return p;
    },
    slice: async () => Number(/Instance #(\d+)\s*Your opinion/.exec(await b.evaluate('document.body.textContent'))?.[1]),
    async goTo(instance) {
      let delta = 120;
      for (let i = 0; i < 60; i++) {
        const now = await w.slice();
        if (now === instance) return;
        await b.wheel(await w.at(0.5, 0.5), delta);
        await sleep(150);
        if (Math.abs((await w.slice()) - instance) >= Math.abs(now - instance)) delta = -delta;
      }
      throw new Error(`slice ${instance} not reached, on ${await w.slice()}`);
    },
    async ruler(y = 0.4) { await w.press('Ruler (length)'); await b.drag(await w.at(0.3, y), await w.at(0.6, y + 0.1)); },
    async move(dx, dy) { await w.press('Ruler (length)'); const from = await w.grip(); await b.drag(from, { x: from.x + dx, y: from.y + dy }); },
    async erase() { await w.press('Ruler (length)'); await b.click(await w.grip()); await b.key('Delete', 'Delete', 46); },
    undo: () => b.key('z', 'KeyZ', 90, 2),
    redo: () => b.key('y', 'KeyY', 89, 2),
    writes: () => requests.filter((r) => r.method !== 'GET' && /annotations/.test(r.path)),
    crumb: (text) => w.press(text),
  };
  return w;
};
