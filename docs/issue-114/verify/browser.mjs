// Issue #114: Chrome with its own profile, including the windows a page opens.
import { join } from 'node:path';
import { launch, sleep } from '../../issue-80/verify/cdp.mjs';
import { until } from './environment.mjs';

const SIGN_IN = `location.host === 'auth.childbex.com' && !!document.querySelector('#password') && !!document.querySelector('#kc-login')`;

/** A second CDP connection, for a window opened by the page. */
export const attach = async (url) => {
  const listeners = [];
  const ws = new WebSocket(url);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); for (const l of listeners) l(m); pending.get(m.id)?.(m); pending.delete(m.id); };
  ws.onclose = () => { for (const done of pending.values()) done({ error: { message: 'the window closed' } }); };
  const send = (method, params = {}) => new Promise((done, fail) => {
    if (ws.readyState !== WebSocket.OPEN) { fail(new Error('the window closed')); return; }
    const own = ++id;
    pending.set(own, (m) => (m.error ? fail(new Error(m.error.message)) : done(m.result)));
    ws.send(JSON.stringify({ id: own, method, params }));
  });
  return {
    send, listeners, open: () => ws.readyState === WebSocket.OPEN, close: () => ws.close(),
    evaluate: async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result.value;
    },
  };
};

/** Types an account into Keycloak's own page, in a page or window. */
export const typeAccount = async (t, user, password) => {
  await until('the sign-in page of Keycloak', () => t.evaluate(SIGN_IN), 40);
  for (const [field, value] of [['username', user], ['password', password]]) {
    await t.evaluate(`(() => { const e = document.querySelector('#${field}'); e.focus(); e.select(); })()`);
    await t.send('Input.insertText', { text: value });
  }
  await t.evaluate(`document.querySelector('#kc-login').click()`).catch(() => undefined);
};

export const openBrowser = async (env, out, name, port) => {
  const b = await launch(join(out, 'chrome', name), { port, width: 1200, height: 800, args: env.chromeArgs });
  const documents = [];
  const exceptions = [];
  /** Statuses of Keycloak's answers to token requests (refreshes). */
  const tokenAnswers = [];
  let slow = null;
  /** Tabs and windows already attached to. */
  const known = new Set();
  const w = {
    b, documents, exceptions, tokenAnswers, leave: true, asked: 0,
    ev: (x) => b.evaluate(x),
    open: (url) => b.send('Page.navigate', { url }),
    text: () => b.evaluate('document.body.innerText'),
    shot: (x) => b.screenshot(x),
    says: (text, seconds = 20) => until(`the page says "${text}"`, async () => (await w.text()).includes(text), seconds),
    signIn: (user) => typeAccount(b, user, env.keycloak.users[user].password),
    onSignInPage: () => b.evaluate(SIGN_IN).catch(() => false),
    /** A real click on the visible button or link with this name. */
    async press(label, seconds = 10) {
      const find = `(() => { const e = [...document.querySelectorAll('button,a')].find((x) => x.offsetParent && !x.disabled && (x.textContent.trim() === ${JSON.stringify(label)} || x.getAttribute('aria-label') === ${JSON.stringify(label)})); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`;
      await until(`a button ${label}`, async () => !!(await b.evaluate(find)), seconds);
      await b.click(await b.evaluate(find));
    },
    /** Every navigation whose URL matches is sent on only after `ms`: a slow network. */
    async slowNavigation(pattern, ms) {
      slow = pattern ? { pattern, ms } : null;
      if (pattern) await b.send('Fetch.enable', { patterns: [{ urlPattern: pattern, requestStage: 'Request' }] });
      else await b.send('Fetch.disable');
    },
    /** The other window of this browser (a page opened it). */
    async window(seconds = 15) {
      let target;
      await until('a second window', async () => {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const own = await b.evaluate('location.href');
        target = list.find((t) => t.type === 'page' && t.url !== own && !known.has(t.id));
        return !!target;
      }, seconds);
      return w.attachTo(target.id);
    },
    async attachTo(id) {
      known.add(id);
      const t = await attach(`ws://127.0.0.1:${port}/devtools/page/${id}`);
      return { ...t, signIn: (user) => typeAccount(t, user, env.keycloak.users[user].password), gone: () => until('the window closes', () => !t.open()) };
    },
    /** Another tab of the same browser. */
    async tab(url) {
      const { targetId } = await b.send('Target.createTarget', { url });
      return w.attachTo(targetId);
    },
    windows: async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((t) => t.type === 'page').length,
    close: () => b.close(),
  };
  b.listeners.push((m) => {
    if (m.method === 'Page.javascriptDialogOpening') { w.asked += 1; void b.send('Page.handleJavaScriptDialog', { accept: w.leave }); }
    if (m.method === 'Runtime.exceptionThrown') exceptions.push((m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 300));
    if (m.method === 'Network.requestWillBeSent' && m.params.type === 'Document')
      documents.push({ url: m.params.request.url, at: m.params.timestamp });
    if (m.method === 'Network.responseReceived' && /openid-connect\/token$/.test(m.params.response.url))
      tokenAnswers.push(m.params.response.status);
    if (m.method === 'Fetch.requestPaused')
      void sleep(slow?.ms ?? 0).then(() => b.send('Fetch.continueRequest', { requestId: m.params.requestId })).catch(() => undefined);
  });
  await b.send('Network.enable');
  return w;
};
