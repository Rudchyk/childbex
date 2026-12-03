// Issue #80 diagnostic (not an acceptance test): drawings dwv keeps on the
// canvas without an annotation ("orphans", seen in the 80.1 spike after
// slice changes in the R4 cases). Draws on the first slice, moves through
// the slices and back, and compares the shape groups on the canvas with
// dwv's annotation list. Diagnosis only: it reads dwv's App through React's
// internals, which no acceptance check (check.mjs) does.
// Usage: node orphans.mjs <baseUrl> <outDir> <cdpPort> [scenario,...]
import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { importFiles, launch, LOADED, sleep } from './cdp.mjs';
import { SCENARIOS } from './manifest.mjs';

const [base, outDir, portArg, onlyArg] = process.argv.slice(2);
const names = (onlyArg ?? 'patient,dupInstance,dupInstanceMixed,noInstance,mixed').split(',');
const HERE = import.meta.dirname;
mkdirSync(resolve(outDir, 'dicom'), { recursive: true });

const PROBE = `(() => {
  const el = document.querySelector('[data-testid="dicom-viewer"]');
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
  let app = null;
  for (let f = el[key]; f && !app; f = f.return)
    for (let h = f.memoizedState; h && typeof h === 'object' && 'next' in h; h = h.next) {
      const v = h.memoizedState; if (v && v.current && typeof v.current.getDrawLayers === 'function') { app = v.current; break; }
    }
  const vp = document.querySelector('[data-testid="dicom-viewport"]');
  const stages = (window.Konva?.stages ?? []).filter((s) => vp.contains(s.container()));
  const annotations = app.getDrawLayers().flatMap((dl) => {
    const d = app.getData(dl.getDataId());
    return (d?.annotationGroup?.getList() ?? []).map((a) => ({ uid: a.trackingUid, ref: a.referencedSopInstanceUID, origin: a.planeOrigin?.toString?.() }));
  });
  const groups = stages.flatMap((s) => s.find('.ruler-group, .rectangle-group, #tmpShapeGroup').map((g) => ({
    id: g.id(), parent: g.getParent()?.name(), position: g.getParent()?.id(), visible: g.isVisible(), text: g.findOne('.text')?.text(),
  })));
  const uids = new Set(annotations.map((a) => a.uid));
  const vc = app.getViewLayersByDataId(app.getDataIds().find((d) => app.getData(d)?.image))?.[0]?.getViewController();
  return { slice: vc?.getCurrentIndex().getValues()[2], slices: vc?.getImageSize().get(2), annotations, groups,
    orphans: groups.filter((g) => !uids.has(g.id)), positions: stages.flatMap((s) => s.find('.position-group').map((p) => ({ id: p.id(), visible: p.isVisible(), children: p.getChildren().length }))) };
})()`;

const out = {};
for (const name of names) {
  const sc = SCENARIOS.find((s) => s.name === name);
  const dir = resolve(outDir, 'dicom', `orphan-${name}`);
  execFileSync(process.execPath, [resolve(HERE, 'make-dicom.mjs'), dir, JSON.stringify({ root: `80.9.${names.indexOf(name) + 1}`, slices: sc.slices })]);
  const files = readdirSync(dir).sort().map((f) => resolve(dir, f));
  const b = await launch(resolve(outDir, 'chrome'), { port: Number(portArg ?? 9600) + names.indexOf(name), width: 1366, height: 768 });
  const rec = (out[name] = { steps: [] });
  try {
    await b.send('Page.navigate', { url: `${base}/dwv` });
    await sleep(800);
    await importFiles(b, files);
    await b.waitFor(LOADED, 30000);
    await sleep(1200);
    const rect = (selector) => b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, top: r.top, left: r.left }; })()`);
    await b.click(await rect('button[aria-label="Actual pixels 1:1"]'));
    await b.click(await rect('button[aria-label="Ruler (length)"]'));
    const vp = await rect('[data-testid="dicom-viewport"]');
    const c = { x: Math.round(vp.x), y: Math.round(vp.y) };
    await b.drag(c, { x: c.x + 60, y: c.y + 45 });
    await sleep(500);
    rec.steps.push({ at: 'drawn', ...(await b.evaluate(PROBE)) });
    for (const [label, keyName, code] of [['up', 'ArrowUp', 38], ['up', 'ArrowUp', 38], ['down', 'ArrowDown', 40], ['down', 'ArrowDown', 40], ['down', 'ArrowDown', 40]]) {
      await b.key(keyName, keyName, code, 2 | 8);
      await sleep(500);
      rec.steps.push({ at: label, ...(await b.evaluate(PROBE)) });
    }
    // Draw on another slice too, then move again.
    await b.key('ArrowUp', 'ArrowUp', 38, 2 | 8);
    await sleep(400);
    await b.drag({ x: c.x - 80, y: c.y + 60 }, { x: c.x, y: c.y + 60 });
    await sleep(500);
    rec.steps.push({ at: 'drawn-2', ...(await b.evaluate(PROBE)) });
    for (const [keyName, code] of [['ArrowDown', 40], ['ArrowUp', 38], ['ArrowUp', 38]]) {
      await b.key(keyName, keyName, code, 2 | 8);
      await sleep(500);
      rec.steps.push({ at: keyName, ...(await b.evaluate(PROBE)) });
    }
    // A plain click with the draw tool (as a "focus" click would be): dwv
    // starts a drawing that has no annotation yet.
    await b.click({ x: c.x - 100, y: c.y - 100 });
    await sleep(500);
    rec.steps.push({ at: 'click', ...(await b.evaluate(PROBE)) });
    await b.key('ArrowDown', 'ArrowDown', 40, 2 | 8);
    await sleep(500);
    rec.steps.push({ at: 'click-then-key', ...(await b.evaluate(PROBE)) });
  } catch (error) {
    rec.error = String(error).slice(0, 400);
  }
  b.close();
  const orphanSteps = rec.steps.filter((s) => s.orphans.length);
  console.log(name, JSON.stringify({ error: rec.error, slices: rec.steps[0]?.slices, annotations: rec.steps.at(-1)?.annotations.length, groups: rec.steps.at(-1)?.groups.length,
    orphanSteps: orphanSteps.map((s) => ({ at: s.at, slice: s.slice, orphans: s.orphans })) }));
  await sleep(400);
}
writeFileSync(resolve(outDir, 'orphans.json'), JSON.stringify(out, null, 1));
process.exit(0);
