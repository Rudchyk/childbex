import { webcrypto } from 'crypto';
import { installFakeFiles, type FakeFiles } from '../../../modules/annotationViewer/testing/fakeFiles';
import { sha256Hex } from '../../../modules/annotationPersistence';
import { downloadHashed, isDownloaded } from './DicomViewer.hashedDownload';

const STALL = 120;
const headers = { authorization: 'Bearer synthetic' };
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('hashed download of a load (#81, F25)', () => {
  let fake: FakeFiles;
  let urls: string[];
  const files = (count: number) => {
    urls = Array.from({ length: count }, (_, index) => `http://synthetic/${index}`);
    urls.forEach((url, index) => fake.files.set(url, new Uint8Array([index % 256, 1, 2, index >> 8]).buffer));
  };
  const load = (options: Partial<Parameters<typeof downloadHashed>[0]> = {}) =>
    downloadHashed({ urls, headers, batchSize: 8, stallMs: STALL, ...options });
  const kinds = (results: Awaited<ReturnType<typeof load>['done']>) =>
    results?.map((result) => (isDownloaded(result) ? 'file' : result.error ?? result.type));

  beforeAll(() => {
    if (!globalThis.crypto?.subtle)
      Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  });
  beforeEach(() => {
    fake = installFakeFiles();
  });
  afterEach(() => fake.uninstall());

  it('361 files: each requested once, at most 8 at a time, hashed and kept as its own bytes', async () => {
    files(361);
    const progress: number[] = [];
    const results = (await load({ onProgress: (n) => progress.push(n) }).done) ?? [];
    expect(fake.requests.map((r) => r.url)).toEqual(urls);
    expect(fake.requests.every((r) => r.headers.authorization === headers.authorization)).toBe(true);
    expect(fake.running).toEqual({ now: 0, max: 8 });
    expect(results.map((r) => r.source)).toEqual(urls);
    expect(progress).toEqual(urls.map((_, index) => index + 1));
    for (const index of [0, 7, 300, 360]) {
      const result = results[index];
      if (!isDownloaded(result)) throw new Error('not downloaded');
      expect(result.sha256).toBe(await sha256Hex(fake.files.get(urls[index]) as ArrayBuffer));
      expect(fake.objectUrls.get(result.objectUrl)?.size).toBe(4);
    }
  });

  it('a response that stops arriving fails alone; the rest is downloaded', async () => {
    files(12);
    fake.stalled.set(urls[2], 'partial');
    const results = await load().done;
    expect(kinds(results)).toEqual(urls.map((_, i) => (i === 2 ? 'Download stalled' : 'file')));
    expect(fake.running.now).toBe(0);
  });

  it('a request without any response waits as long as other files arrive, and not longer', async () => {
    files(10);
    fake.stalled.set(urls[0], 'silent');
    // One at a time next to it, altogether longer than the limit.
    fake.beforeRespond = () => wait(STALL / 3);
    const started = Date.now();
    const results = await load({ batchSize: 2 }).done;
    expect(kinds(results)).toEqual(urls.map((_, i) => (i === 0 ? 'Download stalled' : 'file')));
    expect(Date.now() - started).toBeGreaterThanOrEqual(STALL * 3);
  });

  it('a server that stopped answering fails the load once, not file by file', async () => {
    files(361);
    for (const url of urls.slice(4)) fake.stalled.set(url, 'silent');
    const started = Date.now();
    const results = await load().done;
    expect(Date.now() - started).toBeLessThan(STALL * 8);
    expect(kinds(results)).toEqual(urls.map((_, i) => (i < 4 ? 'file' : 'Download stalled')));
    expect(fake.requests).toHaveLength(12);
    expect(fake.running.now).toBe(0);
  });

  it('failed requests (also an expired authorization) are that input only, with its status', async () => {
    files(4);
    fake.files.set(urls[1], 500);
    fake.files.set(urls[3], 401);
    expect(kinds(await load().done)).toEqual([
      'file',
      `GET ${urls[1]} 500 ()`,
      'file',
      `GET ${urls[3]} 401 ()`,
    ]);
    // Never repeated on its own.
    expect(fake.requests).toHaveLength(4);
  });

  it('aborted: no result, nothing left running, every object URL released', async () => {
    files(30);
    for (const url of urls.slice(6)) fake.stalled.set(url, 'partial');
    const download = load();
    await wait(STALL / 3);
    expect(fake.objectUrls.size).toBe(6);
    download.abort();
    expect(await download.done).toBeUndefined();
    expect(fake.running.now).toBe(0);
    expect(fake.objectUrls.size).toBe(0);
    const sent = fake.requests.length;
    await wait(STALL * 1.5);
    expect(fake.requests).toHaveLength(sent);
  });
});
