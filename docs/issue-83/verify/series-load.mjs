// Real DWV + production GUI, synthetic DICOM only. Reuses the #80 mock API
// and CDP harness. Measures submitted requests, not just server concurrency
// (HTTP/1.1 itself can reduce the number of active server requests).
// Usage: CHROME=/path/to/chrome node docs/issue-83/verify/series-load.mjs <baseUrl> <outDir> [cdpPort]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { FAKE_KEYCLOAK, launch } from '../../issue-80/verify/cdp.mjs';

const [base, outDir, port = '9483'] = process.argv.slice(2);
const count = 361;
const route = '/patients/11111111-1111-4111-8111-111111111111/studies/44444444-4444-4444-8444-444444444444/series/55555555-5555-4555-8555-555555555555';
const fixture = 'large-series-83';
mkdirSync(resolve(outDir, 'dicom'), { recursive: true });
execFileSync(process.execPath, [
  resolve(import.meta.dirname, '../../issue-80/verify/make-dicom.mjs'),
  resolve(outDir, 'dicom', fixture),
  JSON.stringify({ root: '83.1', slices: Array.from({ length: count }, () => ({ ps: '0.5\\0.5' })) }),
]);

const configure = async (path) => {
  const response = await fetch(base + path);
  assert.ok(response.ok, path);
};
await configure('/__series?dir=' + fixture);

const b = await launch(resolve(outDir, 'chrome'), { port: Number(port) });
try {
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_KEYCLOAK });
  await b.send('Network.enable');
  await b.send('Network.setBlockedURLs', { urls: ['*://*.childbex.com/*', '*://fonts.googleapis.com/*', '*://fonts.gstatic.com/*'] });
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const open = XMLHttpRequest.prototype.open;
    const send = XMLHttpRequest.prototype.send;
    const files = new WeakMap();
    window.__seriesLoad = { active: 0, max: 0, submitted: 0, finished: 0, failed: 0, urls: [] };
    XMLHttpRequest.prototype.open = function(method, url, ...args) {
      if (method.toUpperCase() === 'GET' && /\\/images\\/[^/]+\\/file$/.test(String(url))) {
        files.set(this, String(url));
        this.addEventListener('loadend', () => {
          const r = window.__seriesLoad;
          r.active--;
          r.finished++;
          if (this.status !== 200) r.failed++;
        }, { once: true });
      }
      return open.call(this, method, url, ...args);
    };
    XMLHttpRequest.prototype.send = function(...args) {
      if (files.has(this)) {
        const r = window.__seriesLoad;
        r.submitted++;
        r.active++;
        r.max = Math.max(r.max, r.active);
        r.urls.push(files.get(this));
      }
      return send.apply(this, args);
    };
  ` });
  for (const [name, fail] of [['cold', ''], ['failure', '100'], ['recovery', '']]) {
    await configure('/__files?delays=' + Array(count).fill(80).join(',') + '&fail=' + fail);
    await b.send('Page.navigate', { url: base + route + '?test=' + name });
    await b.waitFor(`location.search === "?test=${name}" && window.__seriesLoad?.finished === ${count}`, 120000);
    const button = `[...document.querySelectorAll('button')].find(e => /^Complete review/i.test(e.textContent.trim()))`;
    const settled = fail ? `!!document.querySelector('[title="Errored Items"]') && !!(${button})?.disabled` : `(${button})?.disabled === false`;
    await b.waitFor(settled, 30000);
    const result = await b.evaluate(`(() => {
      const { urls, ...r } = window.__seriesLoad;
      return { ...r, unique: new Set(urls).size, completeDisabled: (${button})?.disabled };
    })()`);
    console.log(name, JSON.stringify(result));
    assert.equal(result.submitted, count);
    assert.equal(result.unique, count);
    assert.equal(result.finished, count);
    assert.equal(result.active, 0);
    assert.ok(result.max <= 8 && result.max > 1);
    assert.equal(result.failed, fail ? 1 : 0);
    assert.equal(result.completeDisabled, !!fail);
  }
} finally {
  b.close();
}
