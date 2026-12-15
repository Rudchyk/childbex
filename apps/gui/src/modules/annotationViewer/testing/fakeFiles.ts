/**
 * Issue #81, tests only: files behind `XMLHttpRequest`, and object URLs
 * (jsdom has neither a server nor `URL.createObjectURL`). Serves the
 * viewer's own downloads and dwv's loader alike.
 */
export interface FileRequest {
  url: string;
  headers: Record<string, string>;
}

export interface FakeFiles {
  /** URL → bytes, or an HTTP status to fail with. */
  files: Map<string, ArrayBuffer | number>;
  /** Requests sent, in order (object URLs too). */
  requests: FileRequest[];
  /** Requests answered neither yet nor aborted: now and at most. */
  running: { now: number; max: number };
  /** Awaited before an answer is delivered. */
  beforeRespond: null | ((url: string) => Promise<void> | void);
  /** URLs whose answer never ends: with no byte at all, or after the first ones. */
  stalled: Map<string, 'silent' | 'partial'>;
  /** Object URLs created and not revoked. */
  objectUrls: Map<string, Blob>;
  uninstall(): void;
}

const readBlob = (blob: Blob) =>
  new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });

export const installFakeFiles = (): FakeFiles => {
  const previous = {
    xhr: globalThis.XMLHttpRequest,
    create: URL.createObjectURL,
    revoke: URL.revokeObjectURL,
  };
  let next = 0;
  const fake: FakeFiles = {
    files: new Map(),
    requests: [],
    running: { now: 0, max: 0 },
    beforeRespond: null,
    stalled: new Map(),
    objectUrls: new Map(),
    uninstall() {
      globalThis.XMLHttpRequest = previous.xhr;
      URL.createObjectURL = previous.create;
      URL.revokeObjectURL = previous.revoke;
    },
  };
  URL.createObjectURL = (blob: Blob) => {
    next += 1;
    const url = `blob:synthetic/${next}`;
    fake.objectUrls.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    fake.objectUrls.delete(url);
  };

  class FakeXhr {
    status = 0;
    statusText = '';
    response: ArrayBuffer | null = null;
    responseType = '';
    withCredentials = false;
    onload: ((event: object) => void) | null = null;
    onloadend: ((event: object) => void) | null = null;
    onerror: ((event: object) => void) | null = null;
    onabort: ((event: object) => void) | null = null;
    onprogress: ((event: object) => void) | null = null;
    ontimeout: ((event: object) => void) | null = null;
    private url = '';
    private headers: Record<string, string> = {};
    private state: 'new' | 'sent' | 'done' = 'new';
    open(_method: string, url: string) {
      this.url = url;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    getResponseHeader() {
      return null;
    }
    private finish(handler: 'onload' | 'onerror' | 'onabort') {
      if (this.state !== 'sent') return;
      this.state = 'done';
      fake.running.now -= 1;
      this[handler]?.({ target: this, type: handler.slice(2) });
      this.onloadend?.({ target: this, type: 'loadend' });
    }
    send() {
      this.state = 'sent';
      fake.requests.push({ url: this.url, headers: this.headers });
      fake.running.now += 1;
      fake.running.max = Math.max(fake.running.max, fake.running.now);
      void this.answer();
    }
    private async answer() {
      await fake.beforeRespond?.(this.url);
      const stalled = fake.stalled.get(this.url);
      if (stalled === 'partial' && this.state === 'sent')
        this.onprogress?.({ target: this, type: 'progress', loaded: 1, total: 2 });
      if (stalled) return;
      const blob = fake.objectUrls.get(this.url);
      const file = blob ? await readBlob(blob) : fake.files.get(this.url) ?? 404;
      if (this.state !== 'sent') return;
      if (this.url.startsWith('blob:') && !blob) {
        this.finish('onerror');
        return;
      }
      this.status = typeof file === 'number' ? file : 200;
      this.response = typeof file === 'number' ? null : file;
      this.finish('onload');
    }
    abort() {
      this.finish('onabort');
    }
  }
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  return fake;
};
