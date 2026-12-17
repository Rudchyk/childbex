// Issue #81 Phase 81.4a: automated end-to-end acceptance of annotation
// persistence. The production GUI and backend bundles, PostgreSQL 17, Keycloak
// and Chrome are real (scripts/issue81-e2e-stack.js); users, patient and DICOM
// files are synthetic. Nothing is mocked: what was stored is read from the
// database, and faults are injected in the browser's network or the server.
//
// Authentication is ACTUAL throughout: browser steps sign in on Keycloak's own
// page; API steps use access tokens Keycloak issues (password grant). The only
// made-up tokens are the forged ones of E1, which must be refused.
//
//   CHILDBEX_81_DISPOSABLE=1 node docs/issue-81/verify-81.4a/run.mjs <outDir> [E2,E5,...]
//
// Writes <outDir>/results.json and screenshots; exits 1 when a check fails.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { importFiles, sleep } from '../../issue-80/verify/cdp.mjs';
import { openWorkstation, PANEL, until } from './workstation.mjs';

const { withStack } = createRequire(import.meta.url)('../../../scripts/issue81-e2e-stack.js');
const out = resolve(process.argv[2] ?? 'tmp/81.4a');
const only = process.argv[3] ? new Set(process.argv[3].split(',')) : null;
mkdirSync(out, { recursive: true });

/** Where a shape is: after a drag Konva keeps the old points and an offset, redrawn it has new points. */
const placed = (s) => JSON.stringify(s.points.map((v, i) => Number((v + (i % 2 ? s.at.y : s.at.x)).toFixed(6))));
const results = [];
let current = '';
const check = (name, ok, info = '') => {
  results.push({ scenario: current, name, result: ok ? 'PASS' : 'FAIL', info: ok ? '' : (typeof info === 'string' ? info : JSON.stringify(info)).slice(0, 1200) });
  console.log(ok ? 'PASS' : 'FAIL', current, name, ok ? '' : results.at(-1).info);
};

const stackResult = await withStack({ gui: 'enabled' }, async (s) => {
  const all = [];
  const workstation = async (name, options) => { const w = await openWorkstation(s, out, name, 9810 + all.length, options); all.push(w); return w; };
  const q = async (sql, replacements = {}) => (await s.db.query(sql, { replacements }))[0];
  const rows = (project, key, owner) => q(
    `SELECT * FROM project_image_annotations WHERE "projectId" = :p AND "seriesId" = :series ${owner ? 'AND "ownerId" = :owner' : ''} ORDER BY "createdAt"`,
    { p: s.projects[project], series: s.seriesId(key), owner: owner ? s.keycloak.users[owner].id : null });
  const ledger = (id) => q(`SELECT action, "revisionBefore", "revisionAfter", "responseStatus", "mutationId", "actorId" FROM project_image_annotation_mutations WHERE "annotationId" = :id ORDER BY "revisionAfter", "createdAt"`, { id });
  const row = async (id) => (await q('SELECT * FROM project_image_annotations WHERE id = :id', { id }))[0];
  const revision = (id, n) => until(`revision ${n} of the annotation`, async () => (await row(id))?.revision === n);
  const stored = (project, key, owner, n) => until(`${n} stored annotations`, async () => (await rows(project, key, owner)).length === n);
  const ids = {};

  const scenario = async (id, title, work) => {
    if (only && !only.has(id) && id !== 'E2') return;
    current = id;
    console.log(`--- ${id} ${title}`);
    try {
      await work();
    } catch (error) {
      check('the scenario ran to its end', false, error.message);
      for (const w of all) await w.shot(`${id}-failure-${w.name}`).catch(() => undefined);
    }
    // Each scenario starts from a working project, whatever the one before left.
    await s.api('POST', `/projects/${s.projects.A}/restore`, { user: 'admin' });
    await s.api('POST', '/review/unfreeze', { user: 'admin' });
    for (const w of all) { await w.faults(null).catch(() => undefined); w.leave = false; w.unloadAsked = undefined; }
  };

  const w1 = await workstation('reviewer1');

  await scenario('E1', 'actual authentication and roles', async () => {
    await w1.open(s.url('A', 'main'));
    await w1.b.waitFor(`location.host === 'auth.childbex.com' && !!document.querySelector('#kc-login')`, 30000);
    check('without a session the Series leads to the Keycloak sign-in page; nothing clinical is requested', w1.requests.length === 0, w1.requests.map((r) => r.path));
    await w1.shot('E1-sign-in');
    await w1.signIn('reviewer1', 'not-the-password');
    await w1.b.waitFor(`/Invalid username or password/.test(document.body.textContent)`);
    check('a wrong password is refused by Keycloak', true);
    await w1.signIn('reviewer1');
    await w1.saved();
    const claims = await w1.ev(`window.keycloak.token.split('.').slice(0, 2).map((x) => JSON.parse(atob(x.replace(/-/g, '+').replace(/_/g, '/'))))`);
    check('signed in with a token Keycloak signed (RS256) for this user', claims[0].alg === 'RS256' && claims[1].iss === 'https://auth.childbex.com/realms/childbex' && claims[1].sub === s.keycloak.users.reviewer1.id, claims);

    const list = `${s.seriesPath('A', 'main')}/annotations`;
    const token = await s.keycloak.token('reviewer1');
    const [head, payload, signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), sub: randomUUID() })).toString('base64url');
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const status = async (options) => (await s.api('GET', list, options)).status;
    check('API: own token 200', (await status({ token })) === 200);
    check('API: no token, changed claims, or an unsigned token: 401', (await status({})) === 401 && (await status({ token: `${head}.${forged}.${signature}` })) === 401 && (await status({ token: `${none}.${payload}.` })) === 401);
    check('API: a reader and a technical administrator: 403', (await status({ user: 'reader' })) === 403 && (await status({ user: 'admin' })) === 403);
  });
  if (only && !only.has('E1')) { await w1.open(s.url('A', 'main')); await w1.signIn('reviewer1'); await w1.saved(); }

  await scenario('E2', 'persistence', async () => {
    const before = await s.api('GET', s.seriesPath('A', 'main'), { user: 'reviewer1' });
    await w1.goTo(5);
    await w1.ruler();
    await stored('A', 'main', 'reviewer1', 1);
    await w1.saved();
    const [made] = await rows('A', 'main', 'reviewer1');
    ids.ruler = made.id;
    check('a ruler is stored once, for this user, this image and the SHA-256 of its file', made.patientImageId === s.imageId('main', 4) && made.imageSha256 === s.files.main[4].sha && made.ownerId === s.keycloak.users.reviewer1.id && made.revision === 1, made);
    check('no measured value is stored', !/quantif|"value"|"unit"|\d mm/i.test(JSON.stringify(made.representation)), made.representation);
    await w1.goTo(9);
    await w1.press('Area (rectangle)');
    await w1.b.drag(await w1.at(0.3, 0.3), await w1.at(0.5, 0.45));
    await stored('A', 'main', 'reviewer1', 2);
    await w1.saved();
    const rectangle = (await rows('A', 'main', 'reviewer1'))[1];
    check('a rectangle on another slice is stored on that image', rectangle.kind === 'rectangle' && rectangle.patientImageId === s.imageId('main', 8), rectangle);
    const rectangleShown = (await w1.shapes())[0];

    await w1.goTo(5);
    await w1.move(30, 40);
    await revision(ids.ruler, 2);
    const label = await w1.ev(`(() => { const s = window.Konva.stages.at(-1); const t = s.find('Text').find((n) => n.isVisible()); const r = t.getClientRect(); const c = s.container().getBoundingClientRect(); return { x: c.x + r.x + r.width / 2, y: c.y + r.y + r.height / 2 }; })()`);
    for (const clickCount of [1, 2]) { await w1.b.mouse('mousePressed', label.x, label.y, { clickCount }); await w1.b.mouse('mouseReleased', label.x, label.y, { clickCount }); }
    await w1.press('Edit label');
    await w1.b.waitFor(`!!document.querySelector('[role=dialog] textarea, [role=dialog] input')`);
    await w1.ev(`document.querySelector('[role=dialog] textarea, [role=dialog] input').focus()`);
    await w1.b.send('Input.insertText', { text: ' synthetic note' });
    await w1.press('Save label');
    await revision(ids.ruler, 3);
    check('a note is stored with its {length} token, not with a value', /synthetic note/.test((await row(ids.ruler)).representation.label.expression) && /\{length\}/.test((await row(ids.ruler)).representation.label.expression));
    await w1.b.key('Escape', 'Escape', 27);
    await w1.saved();
    const content = JSON.stringify((await row(ids.ruler)).representation);
    await w1.erase();
    await revision(ids.ruler, 4);
    const deleted = await row(ids.ruler);
    await w1.undo();
    await revision(ids.ruler, 5);
    await w1.redo();
    await revision(ids.ruler, 6);
    await w1.undo();
    await revision(ids.ruler, 7);
    await w1.saved();
    const steps = await ledger(ids.ruler);
    check('delete is a tombstone; undo and redo restore and delete the same annotation', deleted.deleted && !(await row(ids.ruler)).deleted && JSON.stringify((await row(ids.ruler)).representation) === content);
    check('the history has every step once, without gaps, by this user', steps.length === 7 && steps.every((x, i) => x.revisionBefore === i && x.revisionAfter === i + 1 && x.actorId === s.keycloak.users.reviewer1.id), steps);
    ids.shown = (await w1.shapes())[0];
    await w1.shot('E2-stored');

    await w1.b.send('Page.reload');
    await sleep(500);
    await w1.saved();
    await w1.goTo(5);
    await w1.count(1);
    const again = (await w1.shapes())[0];
    const same = (a, b) => JSON.stringify(a.points) === JSON.stringify(b.points) && a.text === b.text && JSON.stringify(a.at) === JSON.stringify(b.at);
    check('after a full reload: same place, same measurement and note', same(again, ids.shown), [ids.shown, again]);
    await w1.goTo(9);
    await w1.count(1);
    check('the rectangle too, on its own slice', (await w1.shapes())[0].text === rectangleShown.text, [rectangleShown, (await w1.shapes())[0]]);
    const after = await s.api('GET', s.seriesPath('A', 'main'), { user: 'reviewer1' });
    check('the Series, its images, votes and completion answer byte for byte as before the annotations', JSON.stringify(before.body) === JSON.stringify(after.body));
    check('restoring wrote nothing', (await ledger(ids.ruler)).length === 7);
    ids.rectangle = rectangle.id;
  });

  const w2 = await workstation('reviewer1-second-workstation', { dpr: 2 });
  await w2.open(s.url('A', 'main'));
  await w2.signIn('reviewer1');

  await scenario('E3', 'another workstation, the same account, DPR 2', async () => {
    await w2.saved();
    await w2.goTo(5);
    await w2.count(1);
    const shown = (await w2.shapes())[0];
    check('the annotation is there, same geometry, measurement and note', JSON.stringify(shown.points) === JSON.stringify(ids.shown.points) && shown.text === ids.shown.text, [ids.shown, shown]);
    await w2.shot('E3-second-workstation');
  });

  await scenario('E4', 'ownership: another radiologist', async () => {
    const w3 = await workstation('reviewer2');
    await w3.open(s.url('A', 'main'));
    await w3.signIn('reviewer2');
    await w3.saved();
    await w3.goTo(5);
    check('sees none of the first reviewer’s annotations', (await w3.shapes()).length === 0);
    await w3.ruler(0.6);
    await stored('A', 'main', 'reviewer2', 1);
    await w3.saved();
    const [other] = await rows('A', 'main', 'reviewer2');
    check('own annotation stored under the own account; the other’s unchanged', other.ownerId === s.keycloak.users.reviewer2.id && (await row(ids.ruler)).revision === 7);
    const listed = await s.api('GET', `${s.seriesPath('A', 'main')}/annotations`, { user: 'reviewer2' });
    check('the API lists only the own one', listed.body.items.length === 1 && listed.body.items[0].id === other.id, listed);
    const mine = await row(ids.ruler);
    const body = { patientImageId: mine.patientImageId, imageSha256: mine.imageSha256, imageFingerprint: mine.imageFingerprint, representation: mine.representation };
    const write = (method, project, key, id, n, json, user = 'reviewer2') => s.api(method, `${s.studySeriesPath(project, key)}/annotations/${id}`, { user, json, headers: { 'idempotency-key': randomUUID(), 'if-match': `"${n}"` } });
    const answers = [
      await write('PUT', 'A', 'main', ids.ruler, 7, body),
      await write('DELETE', 'A', 'main', ids.ruler, 7),
      await write('DELETE', 'A', 'main', randomUUID(), 1),
      // The owner, but through another project or another Series.
      await write('DELETE', 'B', 'main', ids.ruler, 7, undefined, 'reviewer1'),
      await write('DELETE', 'A', 'second', ids.ruler, 7, undefined, 'reviewer1'),
    ];
    check('changing or deleting it through the API, or under another project or Series: the same 404 as for an unknown id', answers.every((a) => a.status === 404 && JSON.stringify(a.body) === JSON.stringify(answers[0].body)), answers);
    check('nothing changed', (await row(ids.ruler)).revision === 7 && (await ledger(ids.ruler)).length === 7);
  });

  await scenario('E5', 'project isolation: the same Series in another project', async () => {
    await w1.open(s.url('B', 'main'));
    await sleep(500);
    await w1.saved();
    await w1.goTo(5);
    check('project B shows none of project A’s annotations', (await w1.shapes()).length === 0);
    await w1.ruler(0.55);
    await stored('B', 'main', 'reviewer1', 1);
    await w1.saved();
    check('drawn in B, stored in B only', (await rows('A', 'main', 'reviewer1')).length === 2);
    await w1.open(s.url('A', 'main'));
    await sleep(500);
    await w1.saved();
    await w1.goTo(5);
    await w1.count(1);
    check('project A shows its own one only', (await w1.shapes())[0].text === ids.shown.text);
  });

  await scenario('E6', 'conflicts between two workstations', async () => {
    const both = async () => {
      for (const w of [w1, w2]) { await w.open(s.url('A', 'main')); await sleep(500); await w.saved(); await w.goTo(5); await w.count(1); }
      return (await row(ids.ruler)).revision;
    };
    let n = await both();
    await w2.move(25, 10);
    await revision(ids.ruler, n + 1);
    const theirs = JSON.stringify((await row(ids.ruler)).representation);
    await w1.move(-20, 30);
    await w1.says('Conflict: this annotation was changed elsewhere');
    check('the second change is not stored over the first; a conflict is shown, not "saved"', JSON.stringify((await row(ids.ruler)).representation) === theirs && !(await w1.panel()).includes('All changes saved'), await w1.panel());
    await w1.shot('E6-conflict');
    await w1.press('Use saved version');
    await w1.saved();
    check('"Use saved version" draws the other workstation’s version and writes nothing', placed((await w1.shapes())[0]) === placed((await w2.shapes())[0]) && (await row(ids.ruler)).revision === n + 1, [await w1.shapes(), await w2.shapes()]);

    n = await both();
    await w2.move(10, 10);
    await revision(ids.ruler, n + 1);
    await w1.move(-30, -20);
    await w1.says('Conflict: this annotation was changed elsewhere');
    const mine = (await w1.shapes())[0];
    await w1.press('Keep mine');
    await revision(ids.ruler, n + 2);
    await w1.saved();
    await both();
    check('"Keep mine" stores the own version on top of theirs; the other workstation then shows it', placed((await w2.shapes())[0]) === placed(mine), [mine, (await w2.shapes())[0]]);

    n = (await row(ids.ruler)).revision;
    await w2.erase();
    await revision(ids.ruler, n + 1);
    await w1.move(15, 15);
    await w1.says('Conflict: this annotation was changed elsewhere');
    check('deleted there, changed here: a conflict, the tombstone stays until the user decides', (await row(ids.ruler)).deleted === true);
    await w1.press('Keep mine');
    await revision(ids.ruler, n + 2);
    await w1.saved();
    check('"Keep mine" restores the same annotation', (await row(ids.ruler)).deleted === false);
  });

  await scenario('E7', 'retries: lost request, lost answer, server down, maintenance', async () => {
    let n = (await row(ids.ruler)).revision;
    await w1.faults('request');
    await w1.move(10, -10);
    await w1.b.waitFor(`/Not saved|May or may not be saved/.test(${PANEL})`);
    check('request lost: not called saved; nothing stored; the drawing stays', (await row(ids.ruler)).revision === n && !(await w1.panel()).includes('All changes saved') && (await w1.shapes()).length === 1, await w1.panel());
    await w1.faults(null);
    await w1.press('Retry');
    await w1.saved();
    check('"Retry" stores it once', (await row(ids.ruler)).revision === n + 1);

    n = (await row(ids.ruler)).revision;
    const from = w1.writes().length;
    await w1.faults('response');
    await w1.move(10, -10);
    await w1.b.waitFor(`/May or may not be saved/.test(${PANEL})`);
    check('answer lost after the commit: stored, shown as "May or may not be saved"', (await row(ids.ruler)).revision === n + 1);
    await w1.shot('E7-unknown');
    await w1.faults(null);
    await w1.press('Retry');
    await w1.saved();
    const sent = w1.writes().slice(from);
    check('"Retry" repeats the identical request; the server recognises it and stores nothing twice', (await row(ids.ruler)).revision === n + 1 && new Set(sent.map((r) => r.key)).size === 1 && new Set(sent.map((r) => r.body)).size === 1 && sent.length >= 2, sent.map((r) => [r.key, r.status]));

    n = (await row(ids.ruler)).revision;
    await s.stopBackend();
    await w1.move(-10, 10);
    await w1.b.waitFor(`/Not saved|May or may not be saved/.test(${PANEL})`);
    check('backend down: the change is kept and not called saved', (await w1.shapes()).length === 1 && !(await w1.panel()).includes('All changes saved'));
    await s.startBackend();
    await w1.press('Retry');
    await w1.saved();
    check('backend restarted: "Retry" stores it', (await row(ids.ruler)).revision === n + 1);

    n = (await row(ids.ruler)).revision;
    const frozen = await s.api('POST', '/review/freeze', { user: 'admin', json: { reason: 'Synthetic maintenance' } });
    await w1.move(10, 10);
    await w1.says('Saving paused (maintenance)');
    check('maintenance freeze (real API): saving is paused, nothing stored', frozen.status === 200 && (await row(ids.ruler)).revision === n);
    await w1.shot('E7-maintenance');
    await s.api('POST', '/review/unfreeze', { user: 'admin' });
    await w1.press('Retry');
    await w1.saved();
    check('after the freeze "Retry" stores it', (await row(ids.ruler)).revision === n + 1);
    const steps = await ledger(ids.ruler);
    check('the history is still without gaps or duplicates', steps.every((x, i) => x.revisionAfter === i + 1) && new Set(steps.map((x) => x.mutationId)).size === steps.length, steps);
  });

  await scenario('E8', 'temporary drafts: a Series that cannot be verified', async () => {
    await w1.open(s.url('A', 'second'));
    await sleep(500);
    await w1.saved();
    await w1.goTo(4);
    await w1.ruler();
    await stored('A', 'second', 'reviewer1', 1);
    await w1.saved();
    const [kept] = await rows('A', 'second', 'reviewer1');
    const missing = join(s.uploads, 'synthetic', 'second', '0012.dcm');
    renameSync(missing, `${missing}.away`);
    const from = w1.writes().length;
    await w1.open(s.url('A', 'second'));
    await w1.says('Not saved: temporary', 60);
    check('one file missing on the server: the Viewer says that annotations are temporary', /Nothing you draw, change or delete here is sent/.test(await w1.panel()), await w1.panel());
    await w1.ruler(0.6);
    await until('a temporary drawing', async () => (await w1.shapes()).length >= 1);
    await w1.erase();
    await w1.undo();
    await w1.redo();
    await w1.undo();
    await sleep(1500);
    check('drawing, deleting, undo and redo send nothing', w1.writes().length === from, w1.writes().slice(from).map((r) => [r.method, r.path]));
    check('the stored annotation is untouched', (await row(kept.id)).revision === kept.revision && (await rows('A', 'second', 'reviewer1')).length === 1);
    await w1.shot('E8-temporary');
    renameSync(`${missing}.away`, missing);
    w1.leave = true;
    await w1.open(s.url('A', 'second'));
    await sleep(800);
    await w1.saved();
    await w1.goTo(4);
    await w1.count(1);
    check('file back, Series reopened: the stored annotation is shown again', true);
  });

  await scenario('E9', 'navigation with an unsaved annotation', async () => {
    await w1.open(s.url('A', 'main'));
    await sleep(500);
    await w1.saved();
    await w1.goTo(5);
    await w1.count(1);
    const n = (await row(ids.ruler)).revision;
    await w1.faults('request');
    await w1.move(12, 12);
    await w1.b.waitFor(`/Not saved|May or may not be saved/.test(${PANEL})`);
    const mine = (await w1.shapes())[0];
    await w1.b.send('Page.reload').catch(() => undefined);
    await until('the question before a reload', () => w1.unloadAsked === 'beforeunload');
    check('a reload asks first; "stay" keeps the drawing', (await w1.shapes()).length === 1);
    await w1.crumb('Synthetic Phantom');
    await w1.b.waitFor(`/Leave with unsaved annotations\\?/.test(document.body.textContent)`);
    await w1.shot('E9-leave');
    await w1.press('Stay');
    await sleep(500);
    check('leaving through a link asks first; "Stay" stays', (await w1.ev('location.href')) === s.url('A', 'main') && (await w1.shapes()).length === 1);
    await w1.press('logout');
    await w1.b.waitFor(`/Log out with unsaved annotations\\?/.test(document.body.textContent)`, 20000);
    await w1.shot('E9-logout');
    await w1.press('Stay signed in');
    await sleep(500);
    check('logging out asks first; "Stay signed in" stays', (await w1.ev('location.href')) === s.url('A', 'main') && (await w1.ev('!!window.keycloak.token')));
    await w1.crumb('Synthetic Phantom');
    await w1.b.waitFor(`/Leave with unsaved annotations\\?/.test(document.body.textContent)`);
    const buttons = await w1.ev(`[...document.querySelectorAll('[role=dialog] button')].map((x) => x.textContent.trim())`);
    await w1.press(buttons.find((x) => x !== 'Stay' && /leave/i.test(x)) ?? buttons.at(-1));
    await w1.b.waitFor(`!location.pathname.includes('/series/')`);
    await w1.faults(null);
    // Back through the pages' own links, within the same page lifetime.
    await w1.ev(`[...document.querySelectorAll('a')].find((a) => /\\/studies\\//.test(a.getAttribute('href')) && !/\\/series\\//.test(a.getAttribute('href'))).click()`);
    await w1.b.waitFor(`[...document.querySelectorAll('a')].some((a) => a.getAttribute('href')?.endsWith(${JSON.stringify(s.seriesId('main'))}))`);
    await w1.ev(`[...document.querySelectorAll('a')].find((a) => a.getAttribute('href')?.endsWith(${JSON.stringify(s.seriesId('main'))})).click()`);
    await w1.b.waitFor(`!!${PANEL}`);
    await w1.b.waitFor(`/Not saved|May or may not be saved|All changes saved/.test(${PANEL}) && !!document.querySelector('[id^="layerGroup0-layer"] canvas')`, 30000);
    await w1.goTo(5);
    await w1.count(1);
    const back = (await w1.shapes())[0];
    const panel = await w1.panel();
    check(`left with "${buttons.join('" / "')}", came back: the own version is shown, its state said truthfully`, placed(back) === placed(mine) && ((await row(ids.ruler)).revision === n + 1) === panel.includes('All changes saved'), { panel, back, mine, row: (await row(ids.ruler)).revision, n });
    if (!panel.includes('All changes saved')) await w1.press('Retry');
    await w1.saved();
    check('and stored after "Retry"', (await row(ids.ruler)).revision === n + 1);
  });

  await scenario('E10', 'archived project', async () => {
    const n = (await row(ids.ruler)).revision;
    const archived = await s.api('POST', `/projects/${s.projects.A}/archive`, { user: 'admin' });
    await w1.move(-12, -12);
    await w1.b.waitFor(`/Not saved|May or may not be saved/.test(${PANEL})`);
    check('archived while open (real API): the change is refused, kept, and not called saved', archived.status === 200 && (await row(ids.ruler)).revision === n && !(await w1.panel()).includes('All changes saved'), await w1.panel());
    await w1.shot('E10-archived');
    const listed = await s.api('GET', `${s.seriesPath('A', 'main')}/annotations`, { user: 'reviewer1' });
    check('the API answers 404 for an archived project', listed.status === 404, listed);
    await w2.open(s.url('A', 'main'));
    await sleep(4000);
    check('another workstation cannot open the Series', (await w2.panel()) === '' && !(await w2.ev(`!!document.querySelector('[aria-label="Ruler (length)"]')`)), (await w2.text()).slice(0, 300));
    await w2.shot('E10-unavailable');
    const restored = await s.api('POST', `/projects/${s.projects.A}/restore`, { user: 'admin' });
    await w1.press('Retry');
    await w1.saved();
    check('restored: "Retry" stores the kept change', restored.status === 200 && (await row(ids.ruler)).revision === n + 1);
    await w2.open(s.url('A', 'main'));
    await sleep(500);
    await w2.saved();
    await w2.goTo(5);
    await w2.count(1);
    check('and the annotations are there again', true);
  });

  await scenario('E11', 'image identity: the stored file is replaced', async () => {
    await w1.open(s.url('A', 'identity'));
    await sleep(500);
    await w1.saved();
    await w1.goTo(2);
    await w1.ruler();
    await stored('A', 'identity', 'reviewer1', 1);
    await w1.goTo(3);
    await w1.ruler();
    await stored('A', 'identity', 'reviewer1', 2);
    await w1.saved();
    const [onTwo, onThree] = await rows('A', 'identity', 'reviewer1');
    await s.replaceImage('identity', 2);
    await w1.move(20, 20);
    await w1.says('the image file has changed');
    check('changed while open: a change drawn on the old image is refused and said so', (await row(onThree.id)).revision === 1, await w1.panel());
    await w1.shot('E11-changed-while-open');
    w1.leave = true;
    await w1.open(s.url('A', 'identity'));
    await sleep(800);
    await w1.b.waitFor(`/could not be shown|annotation note/.test(${PANEL})`, 30000);
    await w1.goTo(3);
    check('reopened: the annotation of the old image is not drawn on the new one, and reported', (await w1.shapes()).length === 0 && /1 annotation could not be shown/.test(await w1.panel()), await w1.panel());
    await w1.shot('E11-reported');
    await w1.goTo(2);
    await w1.count(1);
    const listed = await s.api('GET', `${s.seriesPath('A', 'identity')}/annotations`, { user: 'reviewer1' });
    check('the one on an unchanged image is drawn; the API marks only the other as changed; no row is lost', listed.body.items.find((x) => x.id === onThree.id).imageChanged === true && listed.body.items.find((x) => x.id === onTwo.id).imageChanged === false && (await rows('A', 'identity', 'reviewer1')).length === 2);

    await w1.open(s.url('A', 'unverified'));
    await sleep(800);
    await w1.b.waitFor(`!!${PANEL} && !/Loading/.test(${PANEL})`, 30000);
    await w1.goTo(2);
    await w1.ruler();
    await w1.b.waitFor(`/Not saved/.test(${PANEL})`);
    check('a file that differs from the hash the server stored: nothing is stored, and said so', (await rows('A', 'unverified')).length === 0 && /image file has changed|temporary/.test(await w1.panel()), await w1.panel());
  });

  await scenario('E12', 'votes and completion next to annotations', async () => {
    w1.leave = true;
    await w1.open(s.url('A', 'main'));
    await sleep(800);
    await w1.saved();
    await w1.goTo(5);
    const n = (await row(ids.ruler)).revision;
    await w1.ev(`document.querySelector('input[type=radio]').click()`);
    await w1.press('Save vote');
    await until('the vote', async () => (await q('SELECT count(*)::int AS n FROM project_image_review_votes'))[0].n === 1);
    await w1.press('Complete Review');
    await sleep(1000);
    await w1.shot('E12-complete');
    const confirm = await w1.ev(`[...document.querySelectorAll('[role=dialog] button')].map((x) => x.textContent.trim())`);
    const yes = confirm.find((x) => /complete|confirm/i.test(x));
    if (yes) await w1.ev(`[...document.querySelectorAll('[role=dialog] button')].find((x) => x.textContent.trim() === ${JSON.stringify(yes)}).click()`);
    await until('the completion', async () => (await q('SELECT count(*)::int AS n FROM project_series_review_completions'))[0].n === 1);
    check('a vote and a completed review are stored; the annotations do not change', (await row(ids.ruler)).revision === n);
  });

  await scenario('E13', 'what the browser keeps; public /dwv', async () => {
    const storage = await w1.ev(`(async () => JSON.stringify({ local: Object.entries(localStorage), session: Object.entries(sessionStorage), cookie: document.cookie, db: (await indexedDB.databases()).map((d) => d.name) }))()`);
    check('no annotation content in localStorage, sessionStorage, IndexedDB or cookies', !/synthetic note|\{length\}|geometry|imageSha256|fingerprint/i.test(storage), storage);
    w1.leave = true;
    await w1.open(`${s.origin}/dwv`);
    await w1.b.waitFor(`/temporary and are not saved/.test(document.body.textContent)`);
    const from = w1.requests.length;
    await importFiles(w1.b, [1, 2].map((i) => join(s.uploads, 'synthetic', 'main', `000${i}.dcm`)));
    await w1.b.waitFor(`!!document.querySelector('[aria-label="Ruler (length)"]') && !document.querySelector('[aria-label="Ruler (length)"]').disabled`);
    await w1.ruler();
    await w1.count(1);
    check('/dwv, signed in: the notice is shown, drawing sends no API request', w1.requests.length === from, w1.requests.slice(from).map((r) => r.path));
  });

  await scenario('E14', 'token refresh and an ended session', async () => {
    const lifetime = (seconds) => s.keycloak.admin('GET', '').then(({ body }) => s.keycloak.admin('PUT', '', { ...body, accessTokenLifespan: seconds }));
    check('Keycloak now issues tokens for 45 seconds', (await lifetime(45)).status === 204);
    w2.leave = true;
    await w2.open(s.url('A', 'main'));
    await sleep(800);
    await w2.saved();
    await w2.goTo(5);
    await w2.count(1);
    const first = await w2.ev('window.keycloak.token');
    const exp = await w2.ev('window.keycloak.tokenParsed.exp * 1000');
    await sleep(Math.max(0, exp - Date.now()) + 3000);
    let n = (await row(ids.ruler)).revision;
    await w2.move(8, 8);
    await revision(ids.ruler, n + 1);
    await w2.saved();
    const second = await w2.ev('window.keycloak.token');
    check('after the first token expired, a change is stored with a refreshed token, without a new sign-in', (await row(ids.ruler)).revision === n + 1 && second !== first && !w2.writes().some((r) => r.status === 401), w2.writes().slice(-2).map((r) => r.status));

    // An administrator ends this user's sessions in Keycloak.
    n = (await row(ids.ruler)).revision;
    const ended = await s.keycloak.admin('POST', `/users/${s.keycloak.users.reviewer1.id}/logout`);
    w2.leave = false;
    w2.unloadAsked = undefined;
    const before = w2.writes().length;
    const exp2 = await w2.ev('window.keycloak.tokenParsed.exp * 1000');
    await w2.move(8, 8);
    await sleep(1500);
    // Keycloak access tokens stay valid until they expire (stateless): that change may be stored.
    const duringLife = (await row(ids.ruler)).revision;
    await sleep(Math.max(0, exp2 - Date.now()) + 6000);
    const where = await w2.ev('location.host + location.pathname');
    const asked = w2.unloadAsked;
    await w2.shot('E14-session-ended');
    check('session ended by an administrator: once the token has expired, the user must sign in again', ended.status === 204 && where.startsWith('auth.childbex.com'), { where, asked, text: (await w2.text()).slice(0, 200) });
    check('nothing was stored after the session had ended for good', (await row(ids.ruler)).revision === duringLife && duringLife - n <= 1, { n, duringLife, writes: w2.writes().slice(before).map((r) => r.status) });
    await lifetime(300);
    if (where.startsWith('auth.childbex.com')) {
      await w2.signIn('reviewer1');
      await w2.saved();
      await w2.goTo(5);
      await w2.count(1);
      check('signed in again: the stored annotations are shown', true);
    }

    // The same, with a change that could not be stored before the session ended.
    await lifetime(45);
    await w2.b.send('Page.reload');
    await sleep(800);
    await w2.saved();
    await w2.goTo(5);
    await w2.count(1);
    n = (await row(ids.ruler)).revision;
    await w2.faults('request');
    await w2.move(-8, -8);
    await w2.b.waitFor(`/Not saved|May or may not be saved/.test(${PANEL})`);
    const unsaved = (await w2.shapes())[0];
    await s.keycloak.admin('POST', `/users/${s.keycloak.users.reviewer1.id}/logout`);
    w2.unloadAsked = undefined;
    await sleep(Math.max(0, (await w2.ev('window.keycloak.tokenParsed.exp * 1000')) - Date.now()) + 6000);
    const left = await w2.ev('location.host');
    await w2.shot('E14-session-ended-unsaved');
    // 81.4b: until #114 the page left for the sign-in here, so the browser asked,
    // and "stay" showed a dead page (REPORT-81.4a, finding 2). Now it stays by itself.
    check('session ended with an unsaved change: the page stays, hides the content and says so; nothing is stored', w2.unloadAsked === undefined && left === new URL(s.origin).host && (await w2.text()).includes('Your session has ended') && (await w2.shapes()).length === 0 && (await row(ids.ruler)).revision === n, { asked: w2.unloadAsked, left, page: (await w2.text()).slice(0, 200) });
    await lifetime(300);
    await w2.faults(null);
    await w2.signInAgain('reviewer1');
    await w2.b.waitFor(`/Not saved|May or may not be saved/.test(${PANEL}) && !!document.querySelector('[aria-label="Ruler (length)"]:not([disabled])')`, 40000);
    await w2.goTo(5);
    check('after "Sign in again" the unsaved drawing is on the page, and not sent by itself', (await w2.shapes()).length === 1 && placed((await w2.shapes())[0]) === placed(unsaved) && (await row(ids.ruler)).revision === n, await w2.shapes());
    await w2.press('Retry');
    await w2.saved();
    check('"Retry" stores it', (await row(ids.ruler)).revision === n + 1);
  });

  await scenario('E15', 'logout and another account in the same browser', async () => {
    const sessions = async () => (await s.keycloak.admin('GET', `/users/${s.keycloak.users.reviewer1.id}/sessions`)).body.length;
    const series = async () => {
      await w2.open(s.url('A', 'main'));
      await w2.b.waitFor(`(location.host === 'auth.childbex.com' && !!document.querySelector('#kc-login')) || ${PANEL}.includes('All changes saved')`, 40000);
      if ((await w2.ev('location.host')) === 'auth.childbex.com') await w2.signIn('reviewer1');
      await w2.saved();
    };
    const state = async () => ({ at: await w2.ev('location.host + location.pathname'), signedIn: await w2.ev('!!window.keycloak?.token'), sessions: await sessions() });
    w2.leave = true;
    // From a public page.
    await series();
    await w2.open(`${s.origin}/about`);
    await w2.b.waitFor('!!window.keycloak?.token', 20000);
    await w2.press('logout');
    await sleep(5000);
    const about = await state();
    check('logout on a public page ends the session', !about.signedIn && about.sessions === 0, about);
    // From a page that needs a session. The outcome is a race (REPORT-81.4a, finding 1), so one attempt proves nothing.
    const attempts = [];
    for (let i = 0; i < 8; i++) {
      await series();
      await sleep(1000 + i * 300);
      await w2.press('logout');
      await sleep(5000);
      attempts.push(await state());
      if (attempts.at(-1).signedIn) await w2.shot('E15-still-signed-in');
    }
    const ended = attempts.filter((x) => !x.signedIn && x.sessions === 0).length;
    check('logout on the Series page ends the session, 8 attempts of 8', ended === 8, { ended, of: 8, notEnded: attempts.filter((x) => x.signedIn || x.sessions) });

    // Whatever the attempts left: end the session for the next account.
    await s.keycloak.admin('POST', `/users/${s.keycloak.users.reviewer1.id}/logout`);
    await w2.open(s.url('A', 'main'));
    await w2.signIn('reviewer2');
    await w2.saved();
    await w2.goTo(5);
    const shown = await w2.shapes();
    const own = await rows('A', 'main', 'reviewer2');
    check('another account in the same browser sees only its own annotations', shown.length === own.filter((r) => r.patientImageId === s.imageId('main', 4)).length && !shown.some((x) => x.text === ids.shown.text), shown);
  });

  await scenario('E17', 'the sign-in server answers late', async () => {
    const w4 = await workstation('late-sign-in');
    execFileSync('docker', ['pause', s.keycloak.name]);
    await w4.open(s.url('A', 'main'));
    await sleep(15000);
    execFileSync('docker', ['unpause', s.keycloak.name]);
    const SIGN_IN = `location.host === 'auth.childbex.com' && !!document.querySelector('#kc-login')`;
    const arrived = () => w4.b.waitFor(SIGN_IN, 30000).then(() => true, () => false);
    const alone = await arrived();
    await w4.shot('E17-late-sign-in');
    check('no answer for 15 s: the page reaches the sign-in on its own, or says what is wrong', alone || (await w4.text()).trim() !== '', { text: await w4.text(), bar: await w4.ev(`!!document.querySelector('[role=progressbar]')`), exceptions: w4.exceptions });
    if (!alone) {
      await w4.b.send('Page.reload');
      check('a manual reload reaches the sign-in', await arrived());
    }
  });

  current = 'E16';
  if (!only) {
    const log = s.backendLog();
    check('the backend log holds no note, geometry, token or key', !/synthetic note|\{length\}|"geometry"|eyJ[A-Za-z0-9_-]{20}/.test(log));
    const failures = log.split('\n').filter((l) => /^(GET|PUT|POST|DELETE|PATCH) \S+ 5\d\d /.test(l));
    check('no server error (5xx) in the whole run', failures.length === 0, failures.slice(0, 5));
    const gaps = await q(`SELECT a.id FROM project_image_annotations a WHERE a.revision <> (SELECT count(*) FROM project_image_annotation_mutations m WHERE m."annotationId" = a.id AND m.action <> 'unchanged')`);
    check('every stored annotation has exactly its revisions in the history', gaps.length === 0, gaps);
  }
  const exceptions = all.flatMap((w) => w.exceptions.map((l) => `${w.name}: ${l}`));
  writeFileSync(join(out, 'page-exceptions.txt'), exceptions.join('\n'));
  console.log(`page exceptions: ${exceptions.length}`);
  for (const w of all) w.b.close();
}).catch((error) => {
  check('the environment ran to its end', false, error.message);
  return null;
});

current = 'environment';
if (stackResult) {
  check('every database connection: childbex_81_tester in childbex_81_disposable; none refused; nothing left behind', stackResult.problems.length === 0 && stackResult.refused.length === 0, stackResult);
}
writeFileSync(join(out, 'results.json'), `${JSON.stringify({ phase: '81.4b', authentication: 'actual (Keycloak 26.4)', connections: stackResult?.connections, results }, null, 2)}\n`);
const failed = results.filter((r) => r.result === 'FAIL').length;
console.log(`${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
