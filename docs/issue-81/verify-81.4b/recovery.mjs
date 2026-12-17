// Issue #81 Phase 81.4b: unsaved annotations when the session ends, end to end.
// Real: the production GUI and backend bundles, PostgreSQL 17, Keycloak (its
// sign-in page, tokens, sessions, refresh, logout) and Chrome, as in 81.4a
// (scripts/issue81-e2e-stack.js). Synthetic: users, patient, DICOM files.
// Faults: an answer lost or held in the browser's network, a maintenance
// freeze (real API), a session ended by the administrator (real API), and a
// paused Keycloak container (it accepts connections and never answers).
//
//   CHILDBEX_81_DISPOSABLE=1 node docs/issue-81/verify-81.4b/recovery.mjs <outDir> [enabled|before-81.4b] [R1,R2,...]
//
// before-81.4b: the GUI build of 81.4a, to show the old behaviour.
// Writes <outDir>/results.json and screenshots; exits 1 when a check fails.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sleep } from '../../issue-80/verify/cdp.mjs';
import { attach } from '../../issue-114/verify/browser.mjs';
import { openWorkstation, PANEL, until } from '../verify-81.4a/workstation.mjs';

const { withStack } = createRequire(import.meta.url)('../../../scripts/issue81-e2e-stack.js');
const out = resolve(process.argv[2] ?? 'tmp/81.4b');
const gui = process.argv[3] ?? 'enabled';
const only = process.argv[4] ? new Set(process.argv[4].split(',')) : null;
mkdirSync(out, { recursive: true });

const TOKEN_SECONDS = 20;
const NOTE = 'synthetic-unsaved-note';
const ENDED = 'Your session has ended';
const OTHER = 'Signed in with a different account';
const RULER = `!!document.querySelector('[aria-label="Ruler (length)"]:not([disabled])')`;
const results = [];
let current = '';
const check = (name, ok, info = '') => {
  results.push({ scenario: current, name, result: ok ? 'PASS' : 'FAIL', info: ok ? '' : (typeof info === 'string' ? info : JSON.stringify(info)).slice(0, 1200) });
  console.log(ok ? 'PASS' : 'FAIL', current, name, ok ? '' : results.at(-1).info);
  return ok;
};
/** Where a shape is, whether it was dragged or drawn again (as in 81.4a). */
const placed = (s) => JSON.stringify(s.points.map((v, i) => Number((v + (i % 2 ? s.at.y : s.at.x)).toFixed(6))));

const stackResult = await withStack({ gui, tokenSeconds: TOKEN_SECONDS }, async (s) => {
  const q = async (sql, replacements = {}) => (await s.db.query(sql, { replacements }))[0];
  const rows = (project = 'A', key = 'main') => q('SELECT * FROM project_image_annotations WHERE "projectId" = :p AND "seriesId" = :s ORDER BY "createdAt"', { p: s.projects[project], s: s.seriesId(key) });
  const everything = async () => JSON.stringify([await q('SELECT * FROM project_image_annotations ORDER BY id'), await q('SELECT * FROM project_image_annotation_mutations ORDER BY "createdAt", "mutationId"')]);
  const endSessions = (user) => s.keycloak.admin('POST', `/users/${s.keycloak.users[user].id}/logout`);
  const sessions = async (user) => (await s.keycloak.admin('GET', `/users/${s.keycloak.users[user].id}/sessions`)).body.length;
  const all = [];
  let port = 9850;
  const workstation = async (name) => { const w = await openWorkstation(s, out, name, port++); all.push(w); return w; };

  const says = (w, text, seconds = 45) => w.b.waitFor(`document.body.innerText.includes(${JSON.stringify(text)})`, seconds * 1000);
  const back = (w) => w.b.waitFor(`!!${PANEL}`, 40000);
  const slice = async (w, n) => { await w.b.waitFor(`!!${PANEL} && !/Loading/.test(${PANEL}) && ${RULER}`, 40000); await w.goTo(n); };
  const enter = async (name, user = 'reviewer1') => {
    const w = await workstation(name);
    await w.open(s.url('A', 'main'));
    await w.signIn(user);
    await w.saved();
    return w;
  };
  /** Nothing of the page, the work or its owner: neither as text nor in the document. */
  const nothingShown = async (w, what) => {
    const page = await w.ev('document.title + document.documentElement.outerHTML');
    const found = ['Synthetic Phantom', 'Synthetic project', 'Synthetic main', 'ReviewerOne', 'reviewer1', NOTE, s.keycloak.users.reviewer1.id, s.projects.A, s.PATIENT, s.STUDY, s.seriesId('main'), s.imageId('main', 4)].filter((x) => page.includes(x));
    const drawings = (await w.shapes()).length;
    const viewer = await w.ev(`!!document.querySelector('[id^="layerGroup0"]') || !!${PANEL}`);
    check(`${what}: no image, drawing, note, project, patient, Series or owner is in the page`, found.length === 0 && drawings === 0 && !viewer, { found, drawings, viewer });
  };
  const nothingKept = async (w, what) => {
    const kept = await w.ev(`(async () => JSON.stringify({ local: Object.entries(localStorage), session: Object.entries(sessionStorage), cookie: document.cookie, db: (await indexedDB.databases()).map((d) => d.name) }))()`);
    check(`${what}: no annotation data in localStorage, sessionStorage, IndexedDB or cookies`, !new RegExp(`${NOTE}|geometry|imageSha256|fingerprint|representation`, 'i').test(kept), kept);
  };
  /** The session is ended in Keycloak; the page notices when its token expires. */
  const sessionEnds = async (w, user = 'reviewer1') => {
    const at = await w.ev('location.href');
    w.unloadAsked = undefined;
    await endSessions(user);
    await says(w, ENDED).catch(() => undefined);
    const text = await w.text().catch(() => '');
    const where = await w.ev('location.href').catch(() => '?');
    return check('the session ends: the page stays where it is, hides the content and offers to sign in again; the browser asks nothing', text.includes(ENDED) && where === at && w.unloadAsked === undefined, { asked: w.unloadAsked, stayed: where === at, text: text.slice(0, 200) });
  };
  /** The old build, after "stay": sign in as it asks, and look for the drawing. */
  const lookForIt = async (w, n, mine) => {
    await w.shot(`${current}-after-stay`);
    w.leave = true;
    await w.open(s.url('A', 'main'));
    await w.signIn('reviewer1');
    await back(w);
    await slice(w, n);
    await sleep(2000);
    const shown = (await w.shapes()).map(placed);
    check('after signing in again the same user finds the unsaved drawing', shown.includes(placed(mine)), { drawingsOnTheSlice: shown.length });
  };
  const scenario = async (id, title, work) => {
    if (only && !only.has(id)) return;
    current = id;
    console.log(`--- ${id} ${title}`);
    try {
      await work();
    } catch (error) {
      check('the scenario ran to its end', false, error.message);
      for (const w of all) await w.shot(`${id}-failure-${w.name}`).catch(() => undefined);
    }
    for (const w of all.splice(0)) w.b.close();
    await s.api('POST', '/review/unfreeze', { user: 'admin' });
    for (const user of ['reviewer1', 'reviewer2', 'reader']) await endSessions(user);
  };

  /** Ways to have work that is not confirmed as saved; each draws a new ruler. */
  const KINDS = {
    async unsaved(w) {
      await s.api('POST', '/review/freeze', { user: 'admin', json: { reason: 'Synthetic maintenance' } });
      await w.ruler();
      await w.says('Saving paused (maintenance)');
      await s.api('POST', '/review/unfreeze', { user: 'admin' });
    },
    async unknown(w) {
      await w.faults('response');
      await w.ruler();
      await w.says('May or may not be saved');
      await w.faults(null);
    },
    async inFlight(w) {
      await w.faults('hold');
      await w.ruler();
      await until('the held answer', () => w.held.length === 1);
      if (!/Saving/.test(await w.panel())) throw new Error(`not saving: ${await w.panel()}`);
    },
  };

  /** The whole way for one kind: the end, the same user, nothing sent, Retry. */
  const sameUser = async (w, n, kind) => {
    await slice(w, n);
    const before = (await rows()).length;
    const from = w.writes().length;
    await KINDS[kind](w);
    const mine = (await w.shapes()).at(-1);
    const inDatabase = (await rows()).length - before;
    const sent = w.writes().slice(from);
    check(`before the end: one request, ${kind === 'unsaved' ? 'not stored' : 'stored, its answer not received'}, not called saved`, sent.length === 1 && inDatabase === (kind === 'unsaved' ? 0 : 1) && !(await w.panel()).includes('All changes saved'), { sent: sent.length, inDatabase, panel: await w.panel() });
    if (!(await sessionEnds(w))) {
      await w.release();
      await w.faults(null);
      await lookForIt(w, n, mine);
      return;
    }
    await nothingShown(w, 'ended');
    await nothingKept(w, 'ended');
    await w.shot(`${current}-ended`);
    if (kind === 'inFlight') {
      const waiting = w.held.length;
      await w.release();
      await w.faults(null);
      await sleep(1500);
      check('the answer arrives after the session ended: the page does not change and nothing is sent', waiting === 1 && (await w.text()).includes(ENDED) && w.writes().length === from + 1, { waiting, writes: w.writes().length - from });
    }
    await w.signInAgain('reviewer1');
    await back(w);
    await slice(w, n);
    await sleep(3000);
    const shown = (await w.shapes()).map(placed);
    check('the same user signs in again: the same page, the drawing is there once, in the same place', (await w.ev('location.href')) === s.url('A', 'main') && shown.filter((x) => x === placed(mine)).length === 1, { mine: placed(mine), shown });
    // What had failed before the end keeps its reason; what was in flight was cut off by it.
    const state = { unsaved: 'Saving paused (maintenance)', unknown: 'May or may not be saved', inFlight: 'Not confirmed as saved: the session changed' }[kind];
    check(`it is not called saved but "${state}"`, (await w.panel()).includes(state) && !(await w.panel()).includes('All changes saved'), await w.panel());
    check('nothing was sent by itself', w.writes().length === from + 1, w.writes().slice(from).map((r) => [r.method, r.status]));
    await w.shot(`${current}-recovered`);
    await w.press('Retry');
    await w.saved();
    const [first, again, ...more] = w.writes().slice(from);
    check('Retry: one request with the same key and exactly the same body, under the new sign-in', more.length === 0 && !!first.key && again.key === first.key && !!first.body && again.body === first.body && again.token !== first.token, w.writes().slice(from).map((r) => [r.key, r.status]));
    const after = await rows();
    const [history] = await q('SELECT count(*)::int AS n FROM project_image_annotation_mutations WHERE "annotationId" = :id', { id: after.at(-1).id });
    check('stored exactly once, for its owner, on its image', after.length === before + 1 && after.at(-1).revision === 1 && history.n === 1 && after.at(-1).ownerId === s.keycloak.users.reviewer1.id && after.at(-1).patientImageId === s.imageId('main', n - 1), after.at(-1));
  };

  /** A stored ruler whose new note could not be saved. */
  const withNote = async (w, n) => {
    await slice(w, n);
    const before = (await rows()).length;
    await w.ruler();
    await until('the annotation', async () => (await rows()).length === before + 1);
    await w.saved();
    await w.faults('request');
    const label = await w.ev(`(() => { const s = window.Konva.stages.filter((x) => x.container().isConnected).at(-1); const t = s.find('Text').filter((x) => x.isVisible()).at(-1); const r = t.getClientRect(); const c = s.container().getBoundingClientRect(); return { x: c.x + r.x + r.width / 2, y: c.y + r.y + r.height / 2 }; })()`);
    for (const clickCount of [1, 2]) { await w.b.mouse('mousePressed', label.x, label.y, { clickCount }); await w.b.mouse('mouseReleased', label.x, label.y, { clickCount }); }
    await w.press('Edit label');
    await w.b.waitFor(`!!document.querySelector('[role=dialog] textarea, [role=dialog] input')`);
    await w.ev(`document.querySelector('[role=dialog] textarea, [role=dialog] input').focus()`);
    await w.b.send('Input.insertText', { text: ` ${NOTE}` });
    await w.press('Save label');
    await w.b.waitFor(`/Not saved|May or may not be saved/.test(${PANEL})`);
    await w.faults(null);
    const mine = (await w.shapes()).find((x) => x.text.includes(NOTE));
    if (!mine) throw new Error('the note is not on the drawing');
    return mine;
  };
  const noted = async (w) => (await w.shapes()).filter((x) => x.text.includes(NOTE));

  await scenario('R1', 'an ordinary unsaved annotation, the same user', async () => sameUser(await enter('r1'), 2, 'unsaved'));
  await scenario('R2', 'a save whose outcome is unknown, the same user', async () => sameUser(await enter('r2'), 3, 'unknown'));
  await scenario('R3', 'a save in flight, answered after the session ended, the same user', async () => sameUser(await enter('r3'), 4, 'inFlight'));

  await scenario('R4', 'another account signs in, then the owner returns', async () => {
    const w = await enter('r4');
    const mine = await withNote(w, 6);
    const stored = await everything();
    const first = w.writes().at(-1);
    if (!(await sessionEnds(w))) return;
    const from = w.requests.length;
    await w.signInAgain('reviewer2');
    await says(w, OTHER);
    await nothingShown(w, 'another account');
    await nothingKept(w, 'another account');
    await w.shot('R4-another-account');
    await sleep(3000);
    check('the tab keeps no token of that account and sends nothing at all', !(await w.ev('!!window.keycloak?.token')) && w.requests.length === from, w.requests.slice(from).map((r) => r.path));
    await w.press('I have signed in');
    await sleep(3000);
    check('asking again changes nothing', (await w.text()).includes(OTHER) && w.requests.length === from);
    await w.signInAgain('reviewer1', 'Sign in with that account');
    await back(w);
    await slice(w, 6);
    await sleep(2000);
    const shown = await noted(w);
    check('the owner signs in: the same drawing with its note is there, not sent by itself', shown.length === 1 && placed(shown[0]) === placed(mine) && w.writes().at(-1) === first && (await everything()) === stored, shown);
    await w.press('Retry');
    await w.saved();
    const again = w.writes().at(-1);
    const row = (await rows()).at(-1);
    check('Retry: the same key and body; stored for the owner', again !== first && again.key === first.key && again.body === first.body && row.revision === 2 && JSON.stringify(row.representation).includes(NOTE) && row.ownerId === s.keycloak.users.reviewer1.id);
    const [other] = await q('SELECT count(*)::int AS n FROM project_image_annotation_mutations WHERE "actorId" = :id', { id: s.keycloak.users.reviewer2.id });
    check('the other account wrote nothing', other.n === 0);
  });

  await scenario('R5', 'another account discards the work after a confirmation', async () => {
    const w = await enter('r5');
    await withNote(w, 7);
    const stored = await everything();
    if (!(await sessionEnds(w))) return;
    await w.signInAgain('reviewer2');
    await says(w, OTHER);
    const from = w.writes().length;
    await w.press('Discard unsaved work');
    await says(w, 'Discard the unsaved work?');
    await w.press('Keep it');
    await sleep(500);
    check('"Keep it" keeps it', (await w.text()).includes(OTHER));
    await w.press('Discard unsaved work');
    await says(w, 'Discard the unsaved work?');
    await w.shot('R5-confirm');
    await w.press('Discard and leave');
    await w.b.waitFor(`location.pathname === '/' && !!window.keycloak?.token`, 30000);
    await sleep(3000);
    check('the page starts afresh without a question; nothing was sent and the database did not change', w.unloadAsked === undefined && w.writes().length === from && (await everything()) === stored, { asked: w.unloadAsked });
    await w.open(s.url('A', 'main'));
    await w.saved();
    await slice(w, 7);
    check('that account then sees no annotation of the owner', (await w.shapes()).length === 0 && !(await w.ev('document.documentElement.outerHTML')).includes(NOTE));
    const owner = await enter('r5-owner');
    await slice(owner, 7);
    await owner.count(1);
    check('the owner later finds the last saved state, without the discarded note', (await noted(owner)).length === 0);
  });

  await scenario('R6', 'the token refresh stalls; its answer comes late', async () => {
    const w = await enter('r6');
    const answers = [];
    w.b.listeners.push((m) => { if (m.method === 'Network.responseReceived' && /openid-connect\/token$/.test(m.params.response.url)) answers.push(m.params.response.status); });
    await slice(w, 8);
    const before = (await rows()).length;
    const from = w.writes().length;
    await w.faults('request');
    await w.ruler(0.3);
    await w.says('May or may not be saved');
    await w.faults(null);
    const lost = w.writes().at(-1);
    const expires = await w.ev('window.keycloak.tokenParsed.exp * 1000');
    execFileSync('docker', ['pause', s.keycloak.name]);
    let paused = true;
    try {
      // Made while the request for a new token waits.
      await w.ruler(0.6);
      const drawn = (await w.shapes()).map(placed).sort();
      await says(w, ENDED, 60);
      const closed = Date.now() - expires;
      check('closed 10 s after the token expired (allowing 4 s for clocks and measuring)', drawn.length === 2 && closed < 14_000 && w.unloadAsked === undefined, { ms: closed, drawn: drawn.length });
      await nothingShown(w, 'stalled');
      const asked = answers.length;
      execFileSync('docker', ['unpause', s.keycloak.name]);
      paused = false;
      await until('the late answer', () => answers.length > asked, 30);
      await sleep(3000);
      check('the late answer restores nothing and sends nothing', answers.at(-1) === 200 && (await w.text()).includes(ENDED) && !(await w.ev('!!window.keycloak?.token')) && w.writes().length === from + 1, { answers, writes: w.writes().length - from });
      // Keycloak's own session is still open: it asks for no password.
      await w.press('Sign in again');
      await back(w);
      await slice(w, 8);
      await sleep(2000);
      check('signed in again: both drawings are there, nothing was sent by itself', JSON.stringify((await w.shapes()).map(placed).sort()) === JSON.stringify(drawn) && w.writes().length === from + 1, { shown: (await w.shapes()).length });
    } finally {
      if (paused) execFileSync('docker', ['unpause', s.keycloak.name]);
    }
    await w.press('Retry all');
    await w.saved();
    const sent = w.writes().slice(from);
    check('Retry all: the lost request again with its key and body, the waiting one for the first time', sent.length === 3 && sent.filter((r) => r.key === lost.key && r.body === lost.body).length === 2 && (await rows()).length === before + 2, sent.map((r) => [r.key, r.status]));
  });

  await scenario('R7', 'logging out with an unsaved annotation', async () => {
    const w = await enter('r7');
    await withNote(w, 10);
    const stored = await everything();
    // The last attempt before a logout must not save it here.
    await w.faults('request');
    await w.press('logout');
    await says(w, 'Log out with unsaved annotations?');
    await w.press('Stay signed in');
    await sleep(500);
    check('"Stay signed in": signed in, the drawing is there', (await w.ev('!!window.keycloak.token')) && (await noted(w)).length === 1 && (await sessions('reviewer1')) === 1);

    // Logged out in another tab of the same browser: the recovery of #114.
    await w.faults(null);
    w.unloadAsked = undefined;
    const from = w.writes().length;
    const { targetId } = await w.b.send('Target.createTarget', { url: `${s.origin}/about` });
    const tab = await attach(`ws://127.0.0.1:${w.port}/devtools/page/${targetId}`);
    await until('the other tab is signed in', () => tab.evaluate('!!window.keycloak?.token').catch(() => false), 30);
    await tab.evaluate(`document.querySelector('button[aria-label="logout"]').click()`).catch(() => undefined);
    await until('Keycloak has no session', async () => (await sessions('reviewer1')) === 0);
    await w.b.send('Target.closeTarget', { targetId });
    await says(w, ENDED);
    check('logged out in another tab: this tab hides the content, stays and sends nothing', w.unloadAsked === undefined && w.writes().length === from, { asked: w.unloadAsked });
    await w.signInAgain('reviewer1');
    await back(w);
    await slice(w, 10);
    check('the owner signs in again: the drawing is there, not sent', (await noted(w)).length === 1 && w.writes().length === from);

    await w.faults('request');
    await w.press('logout');
    await says(w, 'Log out with unsaved annotations?');
    const last = w.writes().length;
    await w.press('Log out and discard');
    await until('Keycloak has no session', async () => (await sessions('reviewer1')) === 0);
    await sleep(3000);
    check('"Log out and discard": signed out in Keycloak and here, no question, nothing sent or stored', !(await w.ev('!!window.keycloak?.token')) && w.unloadAsked === undefined && w.writes().length === last && (await everything()) === stored, { asked: w.unloadAsked, writes: w.writes().length - last });
  });

  await scenario('R8', 'Series and project navigation after the recovery', async () => {
    const w = await enter('r8');
    const mine = await withNote(w, 12);
    if (!(await sessionEnds(w))) return;
    await w.signInAgain('reviewer1');
    await back(w);
    await slice(w, 12);
    const from = w.writes().length;
    const pathOf = (project, key) => new URL(s.url(project, key)).pathname;
    const arrive = async (path) => {
      await sleep(600);
      if ((await w.text()).includes('Leave with unsaved annotations?')) await w.press('Leave');
      await w.b.waitFor(`location.pathname === ${JSON.stringify(path)}`, 15000);
    };
    /** The page's own links, within one page lifetime. */
    const follow = async (path) => {
      const link = `[...document.querySelectorAll('a')].find((a) => a.getAttribute('href') === ${JSON.stringify(path)})`;
      await w.b.waitFor(`!!${link}`, 20000).catch(async () => { throw new Error(`no link to ${path}, but ${await w.ev(`[...document.querySelectorAll('a')].map((a) => a.getAttribute('href')).join(' ')`)}`); });
      await w.ev(`${link}.click()`);
      await arrive(path);
    };
    const study = (project) => pathOf(project, 'main').replace(/\/series\/.*/, '');
    const patient = (project) => study(project).replace(/\/studies\/.*/, '');
    const openOwn = async () => {
      await w.press('Open the Series with 1 unsaved annotation');
      await arrive(pathOf('A', 'main'));
      await back(w);
      await slice(w, 12);
      return noted(w);
    };

    await follow(study('A'));
    await follow(pathOf('A', 'second'));
    await back(w);
    await slice(w, 12);
    check('another Series: none of the drawing; it says that work in another Series is not saved', (await w.shapes()).length === 0 && /Other Series in this tab: 1 annotation not saved yet/.test(await w.panel()), await w.panel());
    let shown = await openOwn();
    check('back in its own Series: the same drawing, still not called saved', shown.length === 1 && placed(shown[0]) === placed(mine) && !(await w.panel()).includes('All changes saved'), await w.panel());

    // The same Series in project B.
    await follow('/projects');
    await follow(`/projects/${s.projects.B}/patients`);
    await follow(patient('B'));
    await follow(study('B'));
    await follow(pathOf('B', 'main'));
    await back(w);
    await slice(w, 12);
    check('the same Series in another project: none of the drawing', (await w.shapes()).length === 0, await w.shapes());
    shown = await openOwn();
    check('back in project A: the same drawing; nothing was sent on the way', shown.length === 1 && placed(shown[0]) === placed(mine) && w.writes().length === from);
    await w.press('Retry');
    await w.saved();
    check('Retry stores it in its own project and Series only', JSON.stringify((await rows()).at(-1).representation).includes(NOTE) && (await rows('B')).length === 0 && (await rows('A', 'second')).length === 0);
  });

  await scenario('R9', 'the read-only project Viewer', async () => {
    const stored = await everything();
    const w = await workstation('r9-reader');
    await w.open(s.url('A', 'main'));
    await w.signIn('reader');
    await w.b.waitFor(RULER, 40000);
    const text = await w.text();
    check('it says that annotations are temporary; no save status, no review', text.includes('Annotations in this viewer are temporary and are not saved.') && (await w.panel()) === '' && !/Your opinion|Complete Review/.test(text), text.slice(0, 300));
    check('it shows no stored annotation', (await w.shapes()).length === 0);
    await w.ruler();
    await w.count(1);
    await w.move(20, 20);
    await w.erase();
    await w.undo();
    await w.count(1);
    await w.shot('R9-read-only');
    await w.b.send('Page.reload');
    await sleep(1000);
    await w.b.waitFor(RULER, 40000);
    check('a drawing lasts for this load only: no question at a reload, and it is gone', w.unloadAsked === undefined && (await w.shapes()).length === 0);
    await w.ruler();
    await w.count(1);
    await endSessions('reader');
    await w.b.waitFor(`location.host === 'auth.childbex.com'`, 45000);
    check('the session ends: on to the sign-in page; a temporary drawing holds nothing back', w.unloadAsked === undefined);
    const wrong = w.requests.filter((r) => /annotations/.test(r.path) || r.method !== 'GET');
    check('not one annotation request in the whole visit; the database did not change', w.requests.length > 0 && wrong.length === 0 && (await everything()) === stored, wrong.map((r) => [r.method, r.path]));
  });

  current = 'log';
  const log = s.backendLog();
  check('the backend log holds no note, geometry or token', !new RegExp(`${NOTE}|"geometry"|eyJ[A-Za-z0-9_-]{20}`).test(log));
  check('no server error (5xx)', !/^(GET|PUT|POST|DELETE|PATCH) \S+ 5\d\d /m.test(log));
}).catch((error) => {
  check('the environment ran to its end', false, error.message);
  return null;
});

current = 'environment';
if (stackResult) check('every database connection: childbex_81_tester in childbex_81_disposable; none refused; nothing left behind', stackResult.problems.length === 0 && stackResult.refused.length === 0, stackResult);
writeFileSync(join(out, 'results.json'), `${JSON.stringify({ phase: '81.4b', gui, authentication: 'actual (Keycloak 26.4)', connections: stackResult?.connections, results }, null, 2)}\n`);
const failed = results.filter((r) => r.result === 'FAIL').length;
console.log(`${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
