// Issue #81 Phase 81.4a: persistence disabled (the default), against the same
// real backend, PostgreSQL and Keycloak as run.mjs, and the loading behaviour
// of #83 and #100. The #100 build (e596e3b) is the baseline: the disabled
// build must load as it does. The enabled build is measured beside them, not
// judged: its non-progressive loading is an accepted limitation.
//
//   CHILDBEX_81_DISPOSABLE=1 node docs/issue-81/verify-81.4a/disabled.mjs <outDir>
//
// Writes <outDir>/results.json and screenshots; exits 1 when a check fails.
import { createRequire } from 'node:module';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sleep } from '../../issue-80/verify/cdp.mjs';
import { openWorkstation, until } from './workstation.mjs';

const { withStack } = createRequire(import.meta.url)('../../../scripts/issue81-e2e-stack.js');
const out = resolve(process.argv[2] ?? 'tmp/81.4a-disabled');
mkdirSync(out, { recursive: true });
const FILES = 361;
const NOTICE = 'Annotations in this viewer are temporary and are not saved.';
const READY = `!!document.querySelector('[aria-label="Ruler (length)"]:not([disabled])')`;
const IMAGE = `!!document.querySelector('[id^="layerGroup0-layer"] canvas')`;
const COMPLETE = `(() => { const e = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Complete Review'); return e ? !e.disabled : null; })()`;

const results = [];
const measured = {};
let current = '';
const check = (name, ok, info = '') => {
  results.push({ scenario: current, name, result: ok ? 'PASS' : 'FAIL', info: ok ? '' : (typeof info === 'string' ? info : JSON.stringify(info)).slice(0, 1200) });
  console.log(ok ? 'PASS' : 'FAIL', current, name, ok ? '' : results.at(-1).info);
};
const isFile = (r) => r.method === 'GET' && /\/images\/[^/]+\/file$/.test(r.path);
const expiry = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).exp;

const stackResult = await withStack({ gui: 'enabled' }, async (s) => {
  const q = async (sql, replacements = {}) => (await s.db.query(sql, { replacements }))[0];
  const annotationState = () => q('SELECT a.*, (SELECT count(*)::int FROM project_image_annotation_mutations m WHERE m."annotationId" = a.id) AS history FROM project_image_annotations a ORDER BY id');
  const lifetime = (seconds) => s.keycloak.admin('GET', '').then(({ body }) => s.keycloak.admin('PUT', '', { ...body, accessTokenLifespan: seconds }));
  const scenario = async (id, work, w) => {
    current = id;
    console.log(`--- ${id}`);
    try {
      await work();
    } catch (error) {
      check('the scenario ran to its end', false, error.message);
      await w?.shot('failure-' + id.replace(/\W+/g, '-')).catch(() => undefined);
    }
  };

  // An annotation from a time when persistence was on.
  const first = await openWorkstation(s, out, 'before', 9830);
  await first.open(s.url('A', 'main'));
  await first.signIn('reviewer1');
  await first.saved();
  await first.goTo(5);
  await first.ruler();
  await until('the annotation', async () => (await annotationState()).length === 1);
  await first.saved();
  first.b.close();
  const kept = JSON.stringify(await annotationState());

  let port = 9831;
  for (const gui of ['baseline100', 'disabled', 'enabled']) {
    await s.startBackend(gui);
    const w = await openWorkstation(s, out, gui, port++);
    const m = (measured[gui] = {});
    await w.open(`${s.origin}/projects`);
    await w.b.waitFor(`location.host === 'auth.childbex.com' || !!window.keycloak?.token`, 30000);
    await w.signIn('reviewer1');
    await w.b.waitFor(`location.host !== 'auth.childbex.com' && !!window.keycloak?.token`, 30000);

    if (gui === 'disabled')
      await scenario('D1 persistence disabled', async () => {
        await w.open(s.url('A', 'main'));
        await sleep(500);
        await w.b.waitFor(READY, 30000);
        check('the notice says that annotations are temporary', (await w.text()).includes(NOTICE));
        check('no save status', (await w.panel()) === '');
        await w.goTo(5);
        check('an annotation stored before is not shown', (await w.shapes()).length === 0);
        await w.ruler();
        await w.count(1);
        await w.move(20, 20);
        await w.erase();
        await w.undo();
        await w.count(1);
        await w.shot('D1-disabled');
        await w.ev(`document.querySelector('input[type=radio]').click()`);
        await w.press('Save vote');
        await until('the vote', async () => (await q('SELECT count(*)::int AS n FROM project_image_review_votes'))[0].n === 1);
        await w.press('Complete Review');
        await sleep(1000);
        await w.ev(`[...document.querySelectorAll('[role=dialog] button')].find((x) => /complete|confirm/i.test(x.textContent))?.click()`);
        await until('the completion', async () => (await q('SELECT count(*)::int AS n FROM project_series_review_completions'))[0].n === 1);
        check('voting and completing the review work', true);
        await w.b.send('Page.reload');
        await sleep(800);
        await w.b.waitFor(READY, 30000);
        await w.goTo(5);
        check('after a reload the temporary drawing is gone, as the notice says', (await w.shapes()).length === 0);
      }, w);

    await scenario(`D2 361 slices, ${gui}`, async () => {
      m.runs = [];
      for (let i = 0; i < 2; i++) {
        await w.open('about:blank');
        await sleep(300);
        const from = w.requests.length;
        await w.open(s.url('A', 'large'));
        await w.b.waitFor(`location.pathname.endsWith(${JSON.stringify(s.seriesId('large'))}) && ${IMAGE}`, 90000);
        const atFirstImage = w.requests.slice(from).filter((r) => isFile(r) && r.end).length;
        await until('every file', () => w.requests.slice(from).filter((r) => isFile(r) && r.end).length >= FILES, 120);
        await w.b.waitFor(`${COMPLETE} === true`, 60000);
        const files = w.requests.slice(from).filter(isFile);
        const edges = files.flatMap((r) => [[r.start, 1], [r.end, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        let open = 0;
        let most = 0;
        for (const [, d] of edges) most = Math.max(most, (open += d));
        m.runs.push({
          files: files.length, distinct: new Set(files.map((r) => r.path)).size, mostAtOnce: most,
          status200: files.filter((r) => r.status === 200 && !r.failed).length, authorized: files.filter((r) => /^Bearer /.test(r.token ?? '')).length,
          finishedWhenFirstImageAppeared: atFirstImage, downloadSeconds: Number((Math.max(...files.map((r) => r.end)) - Math.min(...files.map((r) => r.start))).toFixed(2)),
          paths: files.map((r) => r.path).sort(),
        });
      }
      const each = (test) => m.runs.every(test);
      check('each file requested exactly once, with the session token, all answered', each((r) => r.files === FILES && r.distinct === FILES && r.status200 === FILES && r.authorized === FILES), m.runs.map((r) => ({ ...r, paths: undefined })));
      check('never more than 8 file requests at once (#83)', each((r) => r.mostAtOnce <= 8), m.runs.map((r) => r.mostAtOnce));
      if (gui !== 'enabled') check('the first image appears while files are still loading', each((r) => r.finishedWhenFirstImageAppeared < FILES), m.runs.map((r) => r.finishedWhenFirstImageAppeared));
      if (gui === 'disabled') check('exactly the requests of the #100 build', JSON.stringify(m.runs[0].paths) === JSON.stringify(measured.baseline100.runs?.[0].paths));
    }, w);

    await scenario(`D3 token before the queued loading (#83), ${gui}`, async () => {
      // The loader wants 240 s of validity. This token has less when the Series is opened by a link.
      await lifetime(250);
      await w.open(s.url('A', 'large').replace(/\/series\/.*$/, ''));
      await w.b.waitFor(`[...document.querySelectorAll('a')].some((a) => a.getAttribute('href')?.endsWith(${JSON.stringify(s.seriesId('large'))}))`, 30000);
      const old = await w.ev('window.keycloak.token');
      await sleep(Math.max(0, expiry(old) * 1000 - Date.now() - 232000));
      const same = (await w.ev('window.keycloak.token')) === old;
      const from = w.requests.length;
      await w.ev(`[...document.querySelectorAll('a')].find((a) => a.getAttribute('href')?.endsWith(${JSON.stringify(s.seriesId('large'))})).click()`);
      await until('every file', () => w.requests.slice(from).filter((r) => isFile(r) && r.end).length >= FILES, 120);
      const files = w.requests.slice(from).filter(isFile);
      const tokens = new Set(files.map((r) => r.token));
      check('a token with less than 240 s left is refreshed first; all files use the new one; no 401', same && tokens.size === 1 && !tokens.has(`Bearer ${old}`) && files.every((r) => r.status === 200), { same, tokens: tokens.size, usedOld: tokens.has(`Bearer ${old}`) });
      await lifetime(300);
    }, w);

    await scenario(`D4 a file that fails, ${gui}`, async () => {
      const file = join(s.uploads, 'synthetic', 'second', '0012.dcm');
      renameSync(file, `${file}.away`);
      try {
        const from = w.requests.length;
        await w.open(s.url('A', 'second'));
        await until('every answer', () => w.requests.slice(from).filter((r) => isFile(r) && r.status).length >= 12, 60);
        await w.b.waitFor(IMAGE, 30000);
        await sleep(2000);
        check('the other slices are shown, the failure is said, the review cannot be completed', (await w.ev(COMPLETE)) !== true && /could not be loaded|failed|incomplete|error/i.test(await w.text()), { complete: await w.ev(COMPLETE), text: (await w.text()).slice(0, 600) });
        await w.shot('D4-failed-file');
      } finally {
        renameSync(`${file}.away`, file);
      }
      await w.open(s.url('A', 'second'));
      await sleep(800);
      await w.b.waitFor(`${COMPLETE} === true`, 60000);
      check('a new load without the failure recovers', true);
    }, w);

    if (gui !== 'enabled') {
      current = `D5 whole session, ${gui}`;
      check('not one annotation request', !w.requests.some((r) => /annotations/.test(r.path)), w.requests.filter((r) => /annotations/.test(r.path)).map((r) => r.path));
      check('the stored annotation and its history are untouched', JSON.stringify(await annotationState()) === kept);
    }
    w.b.close();
  }

  current = 'D6 persistence switched on again';
  const last = await openWorkstation(s, out, 'after', port);
  await scenario(current, async () => {
    await last.open(s.url('A', 'main'));
    await last.signIn('reviewer1');
    await last.saved();
    await last.goTo(5);
    await last.count(1);
    check('the annotation stored before is shown again', JSON.stringify(await annotationState()) === kept);
  }, last);
  last.b.close();
}).catch((error) => {
  check('the environment ran to its end', false, error.message);
  return null;
});

current = 'environment';
if (stackResult) check('every database connection: childbex_81_tester in childbex_81_disposable; none refused; nothing left behind', stackResult.problems.length === 0 && stackResult.refused.length === 0, stackResult);
for (const m of Object.values(measured)) for (const r of m.runs ?? []) delete r.paths;
writeFileSync(join(out, 'results.json'), `${JSON.stringify({ phase: '81.4a', authentication: 'actual (Keycloak 26.4)', measured, results }, null, 2)}\n`);
const failed = results.filter((r) => r.result === 'FAIL').length;
console.log(JSON.stringify(measured, null, 1));
console.log(`${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
