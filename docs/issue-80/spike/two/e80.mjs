// Case E: two real dwv Apps in one page (one JS realm), different
// calibration, each setting the module-global custom.labelTexts on load as
// ChildBEx's viewer does (index.html). Then the same with the per-layer guard
// prototype (../guard.mjs). Serves this folder, the repository's node_modules
// (dwv, konva, jszip, magic-wand-tool) and synthetic fixtures it generates.
// Usage: node e80.mjs <outDir> [dpr=1] [httpPort=4390] [cdpPort=9495]
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { launch, sleep } from '../cdp.mjs';
import { GUARD } from '../guard.mjs';

const [outArg, dprArg, httpArg, cdpArg] = process.argv.slice(2);
if (!outArg) throw new Error('usage: node e80.mjs <outDir> [dpr] [httpPort] [cdpPort]');
const outDir = resolve(outArg);
const DPR = Number(dprArg ?? 1);
const HTTP = Number(httpArg ?? 4390);
const HERE = import.meta.dirname;
const NM = resolve(HERE, '..', '..', '..', '..', 'node_modules');
const FIXTURES = resolve(outDir, 'dicom');
mkdirSync(outDir, { recursive: true });

// Viewer A: Pixel Spacing 0.8\0.5 (patient plane); viewer B: Imager Pixel Spacing only.
const make = (name, root, slice) =>
  execFileSync(process.execPath, [resolve(HERE, '..', 'make-dicom80.mjs'), join(FIXTURES, name), JSON.stringify({ root, slices: [slice, slice, slice] })]);
make('aniso', '80.101', { ps: String.raw`0.8\0.5` });
make('imager-e', '80.102', { imager: String.raw`0.2\0.3` });
const urls = (name) => readdirSync(join(FIXTURES, name)).sort().map((f) => `/dicom/${name}/${f}`);

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.dcm': 'application/dicom' };
const server = createServer(async (req, res) => {
  const p = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/\\/g, '/');
  const file = p.startsWith('/nm/') ? join(NM, p.slice(4)) : p.startsWith('/dicom/') ? join(FIXTURES, p.slice(7)) : p.startsWith('/two/') ? join(HERE, p.slice(5)) : null;
  try {
    if (!file || p.includes('..')) throw new Error('not served');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(HTTP, 'localhost', r));

const b = await launch(outDir, { port: Number(cdpArg ?? 9495), width: 1300, height: 700, dpr: DPR });
// Test instrumentation only: every string painted inside a viewer, with its phase.
await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__painted=[];const f=CanvasRenderingContext2D.prototype.fillText;CanvasRenderingContext2D.prototype.fillText=function(t,...r){const c=this.canvas;const v=c&&c.closest&&c.closest('.v');if(v)window.__painted.push(v.id+'|'+(window.__phase||'')+'|'+t);return f.call(this,t,...r)};` });
const run = async (withGuard) => {
  await b.send('Page.navigate', { url: `http://localhost:${HTTP}/two/index.html` });
  await b.waitFor('window.ready === true');
  await b.evaluate(`mount('layerA', ${JSON.stringify(urls('aniso'))})`);
  await b.evaluate(`mount('layerB', ${JSON.stringify(urls('imager-e'))})`);
  await sleep(800);
  if (withGuard) await b.evaluate(`(() => { ${GUARD}; for (const app of Object.values(apps)) __guard.install(app); return true; })()`);
  const box = (id) => b.evaluate(`(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
  const a = await box('layerA');
  const bb = await box('layerB');
  await b.evaluate(`window.__phase = 'drawA'`);
  await b.drag({ x: a.x + 200, y: a.y + 200 }, { x: a.x + 320, y: a.y + 360 });
  await b.evaluate(`window.__phase = 'drawB'`);
  await b.drag({ x: bb.x + 200, y: bb.y + 200 }, { x: bb.x + 320, y: bb.y + 360 });
  await b.evaluate(`window.__phase = ''`);
  await sleep(500);
  const state = await b.evaluate(`(() => {
    const out = {};
    for (const [div, app] of Object.entries(apps)) {
      const id = app.getDataIds()[0];
      const vc = app.getViewLayersByDataId(id)[0].getViewController();
      const anns = app.getDrawLayers().flatMap((dl) => dl.getDrawController().getAnnotationGroup().getList());
      const labels = app.getDrawLayers().flatMap((dl) => dl.getKonvaLayer().find('.text').map((t) => t.text()));
      out[div] = { ps: app.getMetaData(id)['00280030']?.value ?? null, imager: app.getMetaData(id)['00181164']?.value ?? null,
        spacing2D: vc.get2DSpacing(), anns: anns.map((x) => ({ textExpr: x.textExpr, text: x.getText(), quant: x.quantification?.length?.value })), labels };
    }
    const all = [...new Set(window.__painted)];
    return { lastSet: window.lastSet, labelTexts: dwv.custom.labelTexts, out, paintedAfterDraw: all.filter((p) => !p.includes('|draw')).slice(-12), paintedDuringDraw: all.filter((p) => p.includes('|draw')) };
  })()`);
  await b.screenshot(withGuard ? 'two-guard' : 'two-baseline');
  return state;
};
const result = { dpr: DPR, baseline: await run(false), guard: await run(true), console: b.consoleLog };
writeFileSync(resolve(outDir, `two-dpr${DPR}.json`), JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, null, 1).slice(0, 4000));
b.close();
server.close();
process.exit(0);
