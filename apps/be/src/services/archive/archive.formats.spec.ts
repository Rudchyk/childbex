import { setImmediate } from 'node:timers/promises';
import type { ExtractionSink } from './archive.entries';
import { extractZip } from './archive.formats';

type Probe = {
  releaseOpen?: (handle: {
    close: () => Promise<void>;
    stat: () => Promise<{ size: number }>;
  }) => void;
  closed: number;
  readerClosed: number;
};
const probe: Probe = { closed: 0, readerClosed: 0 };

jest.mock('node:fs/promises', () => ({
  ...jest.requireActual('node:fs/promises'),
  open: jest.fn(
    () =>
      new Promise((resolve) => {
        probe.releaseOpen = resolve;
      })
  ),
}));
jest.mock('node-stream-zip', () => ({
  __esModule: true,
  default: {
    async: class {
      on() {
        return this;
      }
      get entriesCount() {
        return Promise.reject(new Error('early ZIP reader rejection'));
      }
      async close() {
        probe.readerClosed++;
      }
    },
  },
}));

describe('strict ZIP reader lifecycle', () => {
  it('observes an early reader rejection while the second open is pending and closes both handles', async () => {
    probe.closed = 0;
    probe.readerClosed = 0;
    const work = extractZip(
      'synthetic.zip',
      { strict: true } as ExtractionSink,
      new AbortController().signal
    );
    // If the reader promise is left unobserved, this turn causes Jest to
    // report an unhandled rejection before the delayed open can resolve.
    await setImmediate();
    expect(probe.releaseOpen).toBeDefined();
    probe.releaseOpen?.({
      close: async () => {
        probe.closed++;
      },
      stat: async () => ({ size: 0 }),
    });
    await expect(work).rejects.toThrow('early ZIP reader rejection');
    expect(probe.closed).toBe(1);
    expect(probe.readerClosed).toBe(1);
  });
});
