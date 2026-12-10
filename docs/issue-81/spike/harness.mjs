// Issue #81 Phase 81.1 spike: local harness. Serves, on localhost only:
//   /page/…        this spike's page and shims
//   /lib/…         this spike's browser modules (codec, adapter, models)
//   /prod/*.mjs    PRODUCTION #80 modules, type-stripped at start, unchanged:
//                  DicomViewer.measurementPolicy.ts, DicomViewer.loadAccount.ts
//   /nm/…          dwv, konva, jszip, magic-wand-tool from node_modules
//   /dicom/<set>/<file>  synthetic fixtures (generated per run)
// Fixture responses can be delayed or failed per file (`setPlan`), to make
// out-of-order and partial loads deterministic. No patient data, no API.
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { extname, join, normalize, resolve } from 'node:path';

export const HERE = import.meta.dirname;
export const REPO = resolve(HERE, '..', '..', '..');
const NM = join(REPO, 'node_modules');
const NM_ALLOWED = ['dwv/', 'konva/', 'jszip/', 'magic-wand-tool/'];
const VIEWER_DIR = join(REPO, 'apps/gui/src/components/lib/DicomViewer');
/** Production modules served unchanged apart from type stripping (both pure). */
const PROD = {
  '/prod/policy.mjs': join(VIEWER_DIR, 'DicomViewer.measurementPolicy.ts'),
  '/prod/loadAccount.mjs': join(VIEWER_DIR, 'DicomViewer.loadAccount.ts'),
};
// Reuses the reviewed #80 synthetic generator (barcoded images, no PHI).
const MAKE_DICOM = join(REPO, 'docs/issue-80/verify/make-dicom.mjs');

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.dcm': 'application/dicom', '.json': 'application/json',
};

/** Generates one synthetic Series; returns its served URLs in file order. */
export function makeSeries(fixturesDir, name, spec) {
  execFileSync(process.execPath, [MAKE_DICOM, join(fixturesDir, name), JSON.stringify(spec)]);
  return readdirSync(join(fixturesDir, name)).sort().map((f) => `/dicom/${name}/${f}`);
}

export async function startServer(outDir, port) {
  const fixturesDir = resolve(outDir, 'dicom');
  mkdirSync(fixturesDir, { recursive: true });
  // The production modules, verbatim apart from removed type annotations.
  const prodJs = Object.fromEntries(
    Object.entries(PROD).map(([url, ts]) => [url, stripTypeScriptTypes(readFileSync(ts, 'utf8'), { mode: 'strip' })])
  );
  /** url -> { delay ms, status } */
  let plan = {};
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = normalize(decodeURIComponent(url.pathname)).replace(/\\/g, '/');
    try {
      if (p.includes('..')) throw new Error('not served');
      if (prodJs[p] !== undefined) {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end(prodJs[p]);
        return;
      }
      let file = null;
      if (p.startsWith('/nm/') && NM_ALLOWED.some((a) => p.slice(4).startsWith(a))) file = join(NM, p.slice(4));
      else if (p.startsWith('/page/')) file = join(HERE, 'page', p.slice(6));
      else if (p.startsWith('/lib/')) file = join(HERE, 'lib', p.slice(5));
      else if (p.startsWith('/dicom/')) {
        file = join(fixturesDir, p.slice(7));
        const rule = plan[p] ?? {};
        requests.push({ path: p, t: Date.now() });
        if (rule.delay) await new Promise((r) => setTimeout(r, rule.delay));
        if (rule.status && rule.status !== 200) {
          res.writeHead(rule.status);
          res.end();
          return;
        }
      }
      if (!file) throw new Error('not served');
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(port, 'localhost', r));
  return {
    fixturesDir,
    base: `http://localhost:${port}`,
    setPlan: (next) => { plan = next; },
    requests,
    close: () => server.close(),
  };
}
