// Issue #114: sign-in regression checks with a real Keycloak and real Chrome.
// What is real and what is simulated: environment.mjs.
//
//   npx nx build gui                                              # dist/apps/gui
//   npx vite build -c docs/issue-114/verify/harness/vite.config.ts   # dist/114/harness
//   node docs/issue-114/verify/run.mjs dist/apps/gui <outDir> [A1,H1,...] [test page build]
//
// Scenarios A* use the production GUI build. Scenarios H* need unsaved work,
// which nothing on `main` registers yet: they use the same sign-in code in the
// test page of harness/. Writes <outDir>/results.json and screenshots; exits 1
// when a check fails.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sleep } from '../../issue-80/verify/cdp.mjs';
import { until, withEnvironment } from './environment.mjs';
import { openBrowser } from './browser.mjs';

const build = resolve(process.argv[2]);
const out = resolve(process.argv[3]);
const only = process.argv[4] && process.argv[4] !== 'all' ? new Set(process.argv[4].split(',')) : null;
const testPage = process.argv[5] ?? 'dist/114/harness';
mkdirSync(out, { recursive: true });
const results = [];
let current = '';
const check = (name, ok, info = '') => {
  results.push({ scenario: current, name, result: ok ? 'PASS' : 'FAIL', info: ok ? '' : JSON.stringify(info).slice(0, 1200) });
  console.log(ok ? 'PASS' : 'FAIL', current, name, ok ? '' : results.at(-1).info);
};

await withEnvironment({ gui: { dir: build, port: 4820 }, ...(only && ![...only].some((id) => id.startsWith('H')) ? {} : { harness: { dir: testPage, port: 4821 } }) }, async (env) => {
  const { keycloak, servers } = env;
  const gui = servers.gui;
  let port = 9840;
  const browsers = [];
  const browser = async (name) => { const w = await openBrowser(env, out, name, port++); browsers.push(w); return w; };
  const scenario = async (id, title, work) => {
    if (only && !only.has(id)) return;
    current = id;
    console.log(`--- ${id} ${title}`);
    try {
      await work();
    } catch (error) {
      check('the scenario ran to its end', false, error.message);
      for (const w of browsers) await w.shot(`${id}-failure`).catch(() => undefined);
    }
    for (const w of browsers.splice(0)) w.close();
    for (const user of Object.keys(keycloak.users)) await keycloak.revoke(user);
    await keycloak.realm({ accessTokenLifespan: 300 });
  };
  const signedIn = (w) => w.ev('!!window.keycloak?.token').catch(() => false);
  /** Opens a protected page and signs in when asked. */
  const enter = async (w, user = 'alpha', url = `${gui.origin}/patients`) => {
    await w.open(url);
    await until('a session or the sign-in page', async () => (await signedIn(w)) || (await w.onSignInPage()), 40);
    const asked = await w.onSignInPage();
    if (asked) await w.signIn(user);
    await until('a session in the application', () => signedIn(w), 40);
    return asked;
  };
  const after = async (w) => ({ at: await w.ev('location.host + location.pathname'), signedIn: await signedIn(w), sessions: await keycloak.sessions('alpha') });

  await scenario('A1', 'logout from a protected page', async () => {
    const w = await browser('a1');
    const left = [];
    for (let i = 0; i < 10; i++) {
      const asked = await enter(w);
      await sleep(300 + i * 150);
      const before = await keycloak.sessions('alpha');
      await w.press('logout');
      await sleep(4000);
      const state = await after(w);
      if (!asked || before !== 1 || state.signedIn || state.sessions) left.push({ asked, before, ...state });
    }
    check('10 of 10: signed out in the application, no session left in Keycloak, and the next visit asks for the password', left.length === 0, { notEnded: left.length, left });
  });

  await scenario('A2', 'logout on a slow connection', async () => {
    const w = await browser('a2');
    await enter(w);
    await sleep(1000);
    await w.slowNavigation('*/protocol/openid-connect/logout*', 1500);
    w.documents.length = 0;
    await w.press('logout');
    await sleep(700);
    await w.shot('A2-signing-out');
    await sleep(6000);
    const state = await after(w);
    const signIns = w.documents.filter((d) => /openid-connect\/auth/.test(d.url) && !/prompt=none/.test(d.url)).length;
    check('signed out in the application and in Keycloak', !state.signedIn && state.sessions === 0, state);
    check('no sign-in was started meanwhile', signIns === 0, { signIns });
  });

  await scenario('A3', 'Keycloak does not answer when the page loads', async () => {
    const w = await browser('a3');
    keycloak.pause();
    try {
      await w.open(`${gui.origin}/patients`);
      await sleep(25000);
      await w.shot('A3-no-answer');
      const text = await w.text();
      check('the page says that signing in is unavailable', /sign-in/i.test(text), { text });
      check('the failure is handled: no uncaught error', w.exceptions.length === 0, w.exceptions);
    } finally {
      keycloak.unpause();
    }
    await w.press('Try again');
    await until('the sign-in page', () => w.onSignInPage(), 30);
    await w.signIn('alpha');
    await until('a session in the application', () => signedIn(w), 30);
    check('after "Try again", without a reload, the user signs in and the page opens', (await w.ev('location.pathname')) === '/patients');
  });

  await scenario('A4', 'Keycloak stops answering just after the password was accepted', async () => {
    const w = await browser('a4');
    await w.open(`${gui.origin}/patients`);
    await w.slowNavigation(`${gui.origin}/patients*`, 2500);
    await w.signIn('alpha');
    await until('the way back to the application', () => w.documents.some((d) => d.url.startsWith(gui.origin) && d.at > 0 && w.documents.indexOf(d) > 0), 20);
    keycloak.pause();
    try {
      await w.says('did not answer', 45);
      await w.shot('A4-no-answer-after-password');
      // The one-time code in the address is valid for a minute.
      await sleep(62000);
    } finally {
      keycloak.unpause();
    }
    await w.slowNavigation(null);
    w.documents.length = 0;
    await w.press('Try again');
    await until('a session in the application', () => signedIn(w), 45);
    check('"Try again" signs in although the code has expired, without a reload', !w.documents.some((d) => d.url.startsWith(`${gui.origin}/patients`)), w.documents);
  });

  await scenario('A5', 'session revoked by an administrator, nothing unsaved; another account follows', async () => {
    await keycloak.realm({ accessTokenLifespan: 20 });
    const w = await browser('a5');
    await enter(w);
    const first = await w.ev('window.keycloak.token');
    await until('a refreshed token', async () => (await w.ev('window.keycloak?.token')) !== first, 40);
    check('a running session refreshes its token and stays', (await signedIn(w)) && (await w.ev('location.pathname')) === '/patients');
    await keycloak.revoke('alpha');
    await until('the sign-in page', () => w.onSignInPage(), 45);
    check('the page leaves for the sign-in page', (await keycloak.sessions('alpha')) === 0);
    const from = gui.api.length;
    await w.signIn('beta');
    await until('a session in the application', () => signedIn(w), 30);
    await sleep(1500);
    const later = gui.api.slice(from).filter((r) => r.status === 200);
    check('from then on every request is made as the other account', later.length > 0 && later.every((r) => r.subject === keycloak.users.beta.id) && (await w.ev('window.keycloak.tokenParsed.sub')) === keycloak.users.beta.id, later);
  });

  await scenario('A6', 'logout in another tab', async () => {
    const w = await browser('a6');
    await enter(w);
    const tab = await w.tab(`${gui.origin}/patients`);
    await until('a session in the second tab', () => tab.evaluate('!!window.keycloak?.token'), 30);
    await tab.evaluate(`document.querySelector('button[aria-label="logout"]').click()`);
    await until('the first tab to leave', () => w.onSignInPage(), 30);
    check('the other tab ends too, and Keycloak holds no session', (await keycloak.sessions('alpha')) === 0);
  });

  await scenario('A7', 'session revoked right after the sign-in, on a page that sends no request', async () => {
    await keycloak.realm({ accessTokenLifespan: 20 });
    const w = await browser('a7');
    // The dashboard needs a session and calls no API (a request would refresh the token).
    await enter(w, 'alpha', `${gui.origin}/dashboard`);
    await keycloak.revoke('alpha');
    const left = await until('the sign-in page', () => w.onSignInPage(), 45).then(() => true, () => false);
    check('the idle page notices the end of the session when its first token expires', left, { at: await w.ev('location.href'), text: await w.text() });
  });

  /** F114-1: how long after the expiry of an access token the page may take to close. */
  const LIMIT_MS = 10_000;
  /** Keycloak stops answering 3 s before the access token of this page expires. */
  const stallBeforeExpiry = async (w) => {
    let expiry = 0;
    await until('a token with some life left', async () => {
      expiry = (await w.ev('(window.keycloak.tokenParsed.exp + window.keycloak.timeSkew) * 1000')) || 0;
      return expiry - Date.now() > 8000;
    }, 40);
    await sleep(expiry - Date.now() - 3000);
    keycloak.pause();
    return expiry;
  };
  /** Milliseconds after the expiry at which `test` became true. */
  const closedAfter = async (expiry, test) => {
    const closed = await until('the page to close', test, 45).then(() => true, () => false);
    return closed ? Date.now() - expiry : null;
  };
  // 1.5 s more: the polling and the rendering.
  const inTime = (ms) => ms !== null && ms > 0 && ms <= LIMIT_MS + 1500;

  await scenario('A8', 'Keycloak stops answering just before the token expires, nothing unsaved', async () => {
    await keycloak.realm({ accessTokenLifespan: 20 });
    const w = await browser('a8');
    await enter(w, 'alpha', `${gui.origin}/dashboard`);
    await w.ev('window.sameDocument = true');
    const first = await w.ev('window.keycloak.token');
    await until('a refreshed token', async () => (await w.ev('window.keycloak?.token')) !== first, 40);
    check('a normal refresh keeps the session and the page', (await signedIn(w)) && (await w.ev('window.sameDocument === true')));
    // The closed page leaves for the sign-in at once, and Chrome runs no script of
    // the tools while that waits for an answer: the page notes the time itself.
    await w.ev(`void setInterval(() => {
      if (!localStorage.closedAt && !window.keycloak?.token && /Redirecting to login/.test(document.body.innerText)) localStorage.closedAt = Date.now();
    }, 100)`);
    const expiry = await stallBeforeExpiry(w);
    try {
      await sleep(expiry + LIMIT_MS + 3000 - Date.now());
    } finally {
      keycloak.unpause();
    }
    await until('a session again', () => signedIn(w), 40);
    const closedAt = Number(await w.ev('localStorage.closedAt ?? 0'));
    check('the page closed within the limit after the expiry', inTime(closedAt ? closedAt - expiry : null), { ms: closedAt ? closedAt - expiry : null });
    check('when Keycloak answers again, the user is back on the page', (await w.ev('location.pathname')) === '/dashboard');
  });

  // ------------------------------------------------------------ unsaved work
  const harness = servers.harness;
  const SECRET = /synthetic-secret/;
  /** alpha with one change whose request was refused (503): an unresolved request. */
  const withDraft = async (name) => {
    const w = await browser(name);
    await enter(w, 'alpha', `${harness.origin}/draft`);
    harness.state.failWrites = true;
    harness.api.length = 0;
    await w.press('Change');
    await w.says('Not saved: {"note":"synthetic-secret-0"}');
    await until('the first attempt', () => harness.api.some((r) => r.method === 'PUT' && r.status === 503));
    await w.ev('window.sameDocument = true');
    w.leave = false;
    w.asked = 0;
    return { w, first: harness.api.find((r) => r.method === 'PUT') };
  };
  const ended = (w) => w.says('Your session has ended', 60);
  const hidden = async (w) => ({
    html: SECRET.test(await w.ev('document.documentElement.outerHTML')),
    stored: SECRET.test(await w.ev('JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie])')),
    databases: await w.ev('indexedDB.databases().then((x) => x.length)'),
    token: await signedIn(w),
  });
  const isHidden = (x) => !x.html && !x.stored && x.databases === 0 && !x.token;
  const writes = () => harness.api.filter((r) => r.method === 'PUT');
  /** The draft is back, nothing was sent by itself; Retry sends the same request. */
  const continues = async (w, first) => {
    await w.says('synthetic-secret-0', 40);
    await sleep(1500);
    check('the owner continues in the same page, which was never unloaded', (await w.ev('window.sameDocument === true')) && w.asked === 0, { asked: w.asked });
    check('nothing was sent by itself', writes().length === 1, writes());
    harness.state.failWrites = false;
    await w.press('Retry');
    await w.says('Nothing unsaved');
    const again = writes().at(-1);
    check('Retry sends the original key and the original bytes, as the owner', writes().length === 2 && again.status === 200 && again.key === first.key && again.body === first.body && again.subject === keycloak.users.alpha.id, { first, again });
  };

  await scenario('H1', 'revoked session with unsaved work, the same user signs in again', async () => {
    await keycloak.realm({ accessTokenLifespan: 20 });
    const { w, first } = await withDraft('h1');
    await keycloak.revoke('alpha');
    await ended(w);
    await w.shot('H1-session-ended');
    const state = await hidden(w);
    check('the work is hidden, in no browser storage, and this tab has no token', isHidden(state), state);
    await w.press('Sign in again');
    const window = await w.window();
    await window.signIn('alpha');
    await window.gone();
    check('the sign-in window closed by itself', (await w.windows()) === 1);
    await continues(w, first);
    await w.shot('H1-continued');
  });

  await scenario('H2', 'expired session with unsaved work; Keycloak is down at first', async () => {
    await keycloak.realm({ accessTokenLifespan: 20, ssoSessionMaxLifespan: 35 });
    try {
      const { w, first } = await withDraft('h2');
      await ended(w);
      check('the session ended by its own time limit', (await keycloak.sessions('alpha')) === 0);
      await keycloak.realm({ accessTokenLifespan: 300, ssoSessionMaxLifespan: 36000 });
      await w.press('I have signed in');
      await w.says('You are not signed in yet', 40);
      keycloak.pause();
      try {
        await w.press('I have signed in');
        await w.says('did not answer', 40);
        await w.shot('H2-no-answer');
      } finally {
        keycloak.unpause();
      }
      const state = await hidden(w);
      check('failed attempts change nothing: still hidden, nothing sent', isHidden(state) && writes().length === 1, state);
      await w.press('Sign in again');
      const window = await w.window();
      await window.signIn('alpha');
      await window.gone();
      await continues(w, first);
    } finally {
      await keycloak.realm({ ssoSessionMaxLifespan: 36000 });
    }
  });

  /** The page with a draft closes although the refresh is never answered. Keycloak stays paused. */
  const closesWhileStalled = async (w) => {
    const expiry = await stallBeforeExpiry(w);
    w.tokenAnswers.length = 0;
    // A request the user starts now has to wait for the refresh.
    await w.press('Retry');
    const ms = await closedAfter(expiry, async () => (await w.text()).includes('Your session has ended'));
    check('the page closes within the limit after the expiry', inTime(ms), { ms });
    const state = await hidden(w);
    check('the work is hidden and kept, this tab has no token, and the waiting request was not sent', isHidden(state) && writes().length === 1 && w.asked === 0, { state, writes: writes().length });
  };
  /** The answer to the stalled refresh arrives now; it must change nothing. */
  const lateAnswer = async (w) => {
    keycloak.unpause();
    await until('the late answer of the refresh', () => w.tokenAnswers.length > 0, 40);
    await sleep(3000);
    const state = await hidden(w);
    check('the late answer of the refresh restores nothing', w.tokenAnswers[0] === 200 && isHidden(state) && writes().length === 1 && (await w.text()).includes('Your session has ended'), { answers: w.tokenAnswers, state });
  };

  /** The tab still holds the work, hidden, and nothing of it was sent. */
  const waitsForOwner = async (w) => isHidden(await hidden(w)) && (await w.text()).includes('belongs to another account') && (await w.ev('window.sameDocument === true')) && w.asked === 0 && writes().length === 1;

  await scenario('H5', 'Keycloak stops answering just before the token expires, unsaved work, same user', async () => {
    await keycloak.realm({ accessTokenLifespan: 20 });
    const { w, first } = await withDraft('h5');
    try {
      await closesWhileStalled(w);
      await w.shot('H5-closed');
      await lateAnswer(w);
    } finally {
      await Promise.resolve().then(keycloak.unpause).catch(() => undefined);
    }
    await w.press('I have signed in');
    await continues(w, first);
  });

  await scenario('H6', 'as H5, but another account signs in, then the owner comes back', async () => {
    await keycloak.realm({ accessTokenLifespan: 20 });
    const { w, first } = await withDraft('h6');
    try {
      await closesWhileStalled(w);
      await lateAnswer(w);
    } finally {
      await Promise.resolve().then(keycloak.unpause).catch(() => undefined);
    }
    await keycloak.realm({ accessTokenLifespan: 300 });
    await keycloak.revoke('alpha');
    await w.press('Sign in again');
    const beta = await w.window();
    await beta.signIn('beta');
    await beta.gone();
    await w.says('belongs to another account', 40);
    check('the other account sees and sends nothing', await waitsForOwner(w));

    await w.press('Sign in with that account');
    const owner = await w.window();
    await owner.signIn('alpha');
    await owner.gone();
    await continues(w, first);
  });

  /** The session of alpha ends in another tab, and beta signs in there. */
  const betaSignsIn = async (w) => {
    const tab = await w.tab(`${gui.origin}/patients`);
    await until('a session in the second tab', () => tab.evaluate('!!window.keycloak?.token'), 30);
    await tab.evaluate(`document.querySelector('button[aria-label="logout"]').click()`);
    await ended(w);
    await until('the second tab is signed out', async () => (await keycloak.sessions('alpha')) === 0);
    await w.press('Sign in again');
    const window = await w.window();
    await window.signIn('beta');
    await window.gone();
    await w.says('belongs to another account', 40);
    return tab;
  };

  await scenario('H3', 'another account signs in, then the owner comes back', async () => {
    const { w, first } = await withDraft('h3');
    await betaSignsIn(w);
    await sleep(1500);
    await w.shot('H3-other-account');
    const state = await hidden(w);
    const text = await w.text();
    check('the other account sees neither the work nor its owner, and this tab keeps no token', isHidden(state) && !/alpha|Synthetic/.test(text), { state, text });
    check('nothing was sent under the other account', writes().length === 1 && !harness.api.some((r) => r.subject === keycloak.users.beta.id), harness.api);
    check('the other account is really signed in at Keycloak', (await keycloak.sessions('beta')) === 1);
    await w.press('Sign in with that account');
    const window = await w.window();
    await window.signIn('alpha');
    await window.gone();
    check('switching back ended the session of the other account in Keycloak', (await keycloak.sessions('beta')) === 0 && (await keycloak.sessions('alpha')) === 1);
    await continues(w, first);
  });

  await scenario('H4', 'the work of another account is discarded only after a confirmation', async () => {
    const { w } = await withDraft('h4');
    await betaSignsIn(w);
    await w.press('Discard unsaved work');
    await w.press('Keep it');
    await sleep(500);
    check('"Keep it" discards nothing', (await w.ev('window.sameDocument === true')) && (await w.text()).includes('belongs to another account'));
    await w.press('Discard unsaved work');
    await w.press('Discard and leave');
    await until('a fresh page', async () => (await w.ev('location.pathname')) === '/' && !(await w.ev('!!window.sameDocument')));
    check('confirmed: a new, empty page, without a browser question', w.asked === 0, { asked: w.asked });
    await enter(w, 'beta', `${harness.origin}/draft`);
    await w.says('Nothing unsaved');
    check('the other account then works normally and finds nothing; nothing was sent', writes().length === 1 && (await w.ev('window.keycloak.tokenParsed.sub')) === keycloak.users.beta.id, writes());
  });

  await scenario('H7', 'switching accounts: the sign-out of the other account is aborted, then stalls', async () => {
    const { w, first } = await withDraft('h7');
    await betaSignsIn(w);
    // The window the button will use, opened early so that its requests can be held.
    // Chrome lets no script of the tools run in a window whose navigation waits
    // for an answer: its page (same origin) is read through the waiting tab.
    await w.ev("void (window.signInWindow = window.open('about:blank', 'childbex-sign-in', 'popup,width=520,height=720'))");
    const window = await w.window();
    const text = () => w.ev('window.signInWindow.document.body.innerText');
    const button = "[...window.signInWindow.document.querySelectorAll('button')].find((x) => x.textContent === 'Sign out again')";
    const says = (what, seconds) => until(`the window says "${what}"`, async () => (await text()).includes(what), seconds);
    const again = () => w.ev(`void ${button}.click()`);
    const offered = () => w.ev(`!!${button}`);
    const asked = { logout: 0, signIn: 0 };
    window.listeners.push((m) => {
      if (m.method === 'Network.requestWillBeSent' && m.params.type === 'Document' && /openid-connect\/auth/.test(m.params.request.url) && !/prompt=none/.test(m.params.request.url)) asked.signIn += 1;
      if (m.method !== 'Fetch.requestPaused') return;
      asked.logout += 1;
      const { requestId } = m.params;
      // 1st: the navigation is aborted. 2nd: Keycloak stops answering. Later: normal.
      if (asked.logout === 1) void window.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
      else {
        if (asked.logout === 2) keycloak.pause();
        void window.send('Fetch.continueRequest', { requestId });
      }
    });
    await window.send('Network.enable');
    await window.send('Fetch.enable', { patterns: [{ urlPattern: '*/protocol/openid-connect/logout*', requestStage: 'Request' }] });
    try {
      await w.press('Sign in with that account');
      const saysStuck = () => says('You may still be signed in', 30).then(() => true, () => false);
      const stuck = await saysStuck();
      check('a sign-out that was aborted is explained in the window', stuck && asked.logout === 1, { asked, text: await text() });
      if (!stuck) return;
      await again();
      await sleep(1500);
      check('while the second attempt runs, no other one is offered', asked.logout === 2 && !(await offered()), asked);
      check('a sign-out that stalls is explained too', await saysStuck(), asked);
      const image = await window.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(out, 'H7-sign-out-stalled.png'), Buffer.from(image.data, 'base64'));
      check('no sign-in was started meanwhile, and the waiting tab is unchanged', asked.signIn === 0 && (await waitsForOwner(w)), asked);
      await again();
      await until('the third attempt', () => asked.logout === 3);
    } finally {
      await Promise.resolve().then(keycloak.unpause).catch(() => undefined);
    }
    await window.signIn('alpha');
    await window.gone();
    check('then one sign-out and one sign-in follow, and the other account has no session in Keycloak', asked.logout === 3 && asked.signIn === 1 && (await keycloak.sessions('beta')) === 0 && (await keycloak.sessions('alpha')) === 1, asked);
    await continues(w, first);
  });
});
current = 'environment';
writeFileSync(join(out, 'results.json'), `${JSON.stringify({ authentication: 'actual (Keycloak 26.4)', backend: 'simulated', build: process.argv[2], results }, null, 2)}\n`);
const failed = results.filter((r) => r.result === 'FAIL').length;
console.log(`${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
