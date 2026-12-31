/** @jest-environment jsdom */
// Issue #81 Phase 81.3a: annotation drafts stay in memory only (DESIGN §8.5)
// and no measured value is ever sent (#80 stays the only display authority).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { TextDecoder as NodeTextDecoder } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import { createHydrationLoad, hydrateSeries } from './hydration';
import { encodeForSave } from './imageIdentity';
import { createRig, DOCTOR_A } from './testing/rig';

// jsdom does not expose structuredClone or TextDecoder (browsers and Node do):
// provide them for this environment only; production code is unchanged.
if (typeof globalThis.TextDecoder !== 'function') {
  globalThis.TextDecoder = NodeTextDecoder as unknown as typeof TextDecoder;
}
if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = (<T>(value: T): T => deserialize(serialize(value))) as typeof structuredClone;
}

const MODULE_DIR = __dirname;

describe('memory only: no browser storage', () => {
  it('no production module of the core refers to browser storage', () => {
    const sources = readdirSync(MODULE_DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    expect(sources.length).toBeGreaterThanOrEqual(9);
    for (const file of sources) {
      const text = readFileSync(join(MODULE_DIR, file), 'utf8');
      expect([file, /localStorage|sessionStorage|indexedDB|IDBFactory|document\.cookie|caches\.|serviceWorker/.test(text)]).toEqual([
        file,
        false,
      ]);
    }
  });

  it('a full flow (save, unknown, retry, conflict, hydrate, discard) writes nothing to browser storage', async () => {
    const setItem = jest.spyOn(Storage.prototype, 'setItem');
    const open = jest.fn();
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: { open } });
    const cookie = jest.spyOn(document, 'cookie', 'set');
    try {
      const rig = createRig();
      const id = randomUUID();
      rig.fault('dropResponse');
      await rig.queue.submit(id, { deleted: false, payload: rig.payload('a synthetic note') });
      await rig.settle();
      expect(rig.queue.snapshot().find((e) => e.id === id)?.unknown).toBe(true);
      await rig.queue.retry(id);
      await rig.settle();
      expect(rig.queue.status(id)).toBe('saved');
      await rig.server.writeAs(DOCTOR_A, id, 1, rig.payload('other').representation);
      await rig.queue.submit(id, { deleted: false, payload: rig.payload('mine') });
      await rig.settle();
      expect(rig.queue.status(id)).toBe('conflict');
      await rig.queue.keepMine(id);
      await rig.settle();
      await hydrateSeries({
        transport: rig.transport,
        queue: rig.queue,
        load: createHydrationLoad(rig.loadIndex()),
        isCurrent: () => true,
        build: (accepted) => ({ restored: accepted.map((a) => a.id), refused: [] }),
      });
      expect(rig.queue.status(id)).toBe('saved');
      // The dropped response was committed; the retry replays the same key;
      // the other tab writes directly (not through fetch); then conflict, keep mine.
      const writes = rig.server.writes();
      expect(writes.map((r) => r.outcome)).toEqual(['committed', 'replayed', 'refused:409', 'committed']);
      expect(writes[1].idempotencyKey).toBe(writes[0].idempotencyKey);
      expect(writes[1].body).toBe(writes[0].body);
      rig.registry.discard(DOCTOR_A);
      expect(setItem).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(cookie).not.toHaveBeenCalled();
      expect(window.localStorage.length).toBe(0);
      expect(window.sessionStorage.length).toBe(0);
    } finally {
      setItem.mockRestore();
      cookie.mockRestore();
    }
  });
});

describe('no measured value is persisted (the #80 policy is the only authority)', () => {
  it('a dwv annotation with a quantification: the PUT body carries geometry only', async () => {
    const rig = createRig();
    const pt = (x: number, y: number) => ({ getX: () => x, getY: () => y });
    const annotation = {
      referencedSopInstanceUID: rig.image.sopInstanceUid,
      referencedSopClassUID: rig.image.sopClassUid,
      mathShape: { getBegin: () => pt(10, 20), getEnd: () => pt(110.5, 20) },
      textExpr: '{length}',
      colour: '#ffff80',
      quantification: { length: { value: 80.4, unit: 'mm' } },
    };
    const candidate = encodeForSave(annotation, rig.loadIndex(), () => 'length');
    expect(candidate.ok).toBe(true);
    if (!candidate.ok) return;
    const id = randomUUID();
    await rig.queue.submit(id, { deleted: false, payload: candidate.payload });
    await rig.settle();
    expect(rig.queue.status(id)).toBe('saved');
    const body = rig.server.writes()[0].body ?? '';
    expect(body).not.toMatch(/80\.4|quantification|"unit"|"value"|mm/);
    expect(Object.keys(JSON.parse(body)).sort()).toEqual(['imageFingerprint', 'imageSha256', 'patientImageId', 'representation']);
    expect(JSON.parse(body).representation.label.expression).toBe('{length}');
  });
});
