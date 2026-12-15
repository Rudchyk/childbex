/** Issue #81, tests only: browser parts jsdom lacks. Imported first, for its effect. */
import { webcrypto } from 'node:crypto';
import { TextDecoder, TextEncoder } from 'node:util';

// The private Viewer stores annotations only where the deployment enables it (F24).
process.env.VITE_CHILDBEX_ANNOTATION_PERSISTENCE = 'ENABLED';

Object.assign(globalThis, {
  TextDecoder,
  TextEncoder,
  // React Router builds one per navigation.
  Request: class {
    readonly method = 'GET';
    readonly signal?: AbortSignal;
    constructor(readonly url: string, init?: { signal?: AbortSignal }) {
      this.signal = init?.signal;
    }
  },
  // Enough for annotation payloads (plain JSON values).
  structuredClone: (value: unknown) => JSON.parse(JSON.stringify(value)),
});
Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
for (const name of ['offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight'])
  Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => 320 });
window.matchMedia = ((media: string) => ({
  matches: false,
  media,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  addListener: () => undefined,
  removeListener: () => undefined,
})) as never;
