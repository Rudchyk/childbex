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
  // Accelerated synthetic TTLs: one real second represents 10 token seconds.
  // An initially 90-second token expires during a deliberately slow series;
  // ordinary metadata reads request 30 seconds, whereas the viewer needs 240.
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    if (location.search.includes('expiry-')) {
      const kc = window.keycloak;
      const scale = 10;
      const setToken = (seconds) => {
        const exp = Date.now() / 1000 + seconds / scale;
        kc.tokenParsed = { ...kc.tokenParsed, exp };
        kc.token = 'h.' + btoa(JSON.stringify(kc.tokenParsed)) + '.s';
      };
      setToken(90);
      window.__expiry = { viewerRefreshes: 0 };
      kc.updateToken = async (minimum) => {
        if ((kc.tokenParsed.exp - Date.now() / 1000) * scale > minimum) return false;
        if (minimum === 240) {
          window.__expiry.viewerRefreshes++;
          if (location.search.includes('expiry-rejected')) throw new Error('Synthetic refresh unavailable');
        }
        setToken(300);
        return true;
      };
    }
  ` });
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
  for (const [name, fail] of [['cold', ''], ['failure', '100'], ['recovery', ''], ['expiry-refreshed', ''], ['expiry-rejected', '']]) {
    const expiry = name.startsWith('expiry-');
    const expectFailure = !!fail || name === 'expiry-rejected';
    await configure('/__files?delays=' + Array(count).fill(expiry ? 200 : 80).join(',') + '&fail=' + fail + '&enforceExpiry=' + (expiry ? '1' : '0'));
    await b.send('Page.navigate', { url: base + route + '?test=' + name });
    await b.waitFor(`location.search === "?test=${name}" && window.__seriesLoad?.finished === ${count}`, 120000);
    const button = `[...document.querySelectorAll('button')].find(e => /^Complete review/i.test(e.textContent.trim()))`;
    const settled = expectFailure ? `!!document.querySelector('[title="Errored Items"]') && !!(${button})?.disabled` : `(${button})?.disabled === false`;
    await b.waitFor(settled, 30000);
    const result = await b.evaluate(`(() => {
      const { urls, ...r } = window.__seriesLoad;
      return { ...r, unique: new Set(urls).size, completeDisabled: (${button})?.disabled, expiry: window.__expiry };
    })()`);
    console.log(name, JSON.stringify(result));
    assert.equal(result.submitted, count);
    assert.equal(result.unique, count);
    assert.equal(result.finished, count);
    assert.equal(result.active, 0);
    assert.ok(result.max <= 8 && result.max > 1);
    if (name === 'expiry-rejected') {
      assert.ok(result.failed > 0 && result.failed < count, 'token must expire mid-load');
    } else {
      assert.equal(result.failed, fail ? 1 : 0);
    }
    if (expiry) assert.equal(result.expiry.viewerRefreshes, 1);
    assert.equal(result.completeDisabled, expectFailure);
  }
} finally {
  b.close();
}
