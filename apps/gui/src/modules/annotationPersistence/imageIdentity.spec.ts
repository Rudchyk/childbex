/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: image identity, SHA-256 content version and
// geometry binding (DESIGN §4, F1).
import { createHash, randomUUID } from 'node:crypto';
import {
  createLoadIndex,
  encodeForSave,
  imageFactsFromHeader,
  imageFingerprint,
  sha256Hex,
} from './imageIdentity';
import { FP, ROOT, SOP_CLASS_CR } from './testing/fakeAnnotationServer';

const SOP = `${ROOT}.3.1`;
const SHA = '1'.repeat(64);
const header = (over: Record<string, string[] | undefined> = {}) => ({
  sopInstanceUid: [SOP],
  sopClassUid: [SOP_CLASS_CR],
  rows: ['256'],
  columns: ['256'],
  ...over,
});
const pt = (x: number, y: number) => ({ getX: () => x, getY: () => y });
const annotation = (end = pt(3, 4)) => ({
  referencedSopInstanceUID: SOP,
  referencedSopClassUID: SOP_CLASS_CR,
  mathShape: { getBegin: () => pt(1, 2), getEnd: () => end },
  textExpr: '{length}',
  colour: '#ffff80',
});
const kindOf = () => 'length' as const;

describe('sha256Hex: the content version is the SHA-256 of the exact bytes decoded', () => {
  it('equals the SHA-256 of the bytes, for a buffer and for a view into a larger buffer', async () => {
    const bytes = new Uint8Array([0x44, 0x49, 0x43, 0x4d, 0, 1, 2, 255]);
    const expected = createHash('sha256').update(bytes).digest('hex');
    expect(await sha256Hex(bytes.buffer)).toBe(expected);
    const larger = new Uint8Array(32);
    larger.set(bytes, 8);
    expect(await sha256Hex(larger.subarray(8, 16))).toBe(expected);
    expect(await sha256Hex(new Uint8Array(0))).toBe(createHash('sha256').digest('hex'));
  });

  it('one changed byte (same SOP UIDs and headers) is another content version', async () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 5]);
    expect(await sha256Hex(a)).not.toBe(await sha256Hex(b));
  });
});

describe('imageFingerprint (descriptive only, OD-15)', () => {
  it('changes with geometry-defining attributes only', async () => {
    const h = { ...header(), pixelSpacing: ['0.8', '0.5'], modality: ['CR'] };
    const a = await imageFingerprint(h);
    expect(a).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(await imageFingerprint({ ...h, modality: ['DX'] })).toBe(a);
    expect(await imageFingerprint({ ...h, pixelSpacing: ['0.6', '0.6'] })).not.toBe(a);
    expect(await imageFingerprint({ ...h, rows: ['512'] })).not.toBe(a);
  });

  it('is the canonical form of the spike (fingerprints stay comparable across phases)', async () => {
    const canonical = JSON.stringify(
      ['sopInstanceUid', 'sopClassUid', 'rows', 'columns', 'numberOfFrames', 'pixelSpacing', 'imagerPixelSpacing',
        'nominalScannedPixelSpacing', 'pixelAspectRatio', 'calibrationType', 'calibrationDescription',
        'imageOrientation', 'imagePosition'].map((t) => [t, (header() as Record<string, string[]>)[t] ?? null])
    );
    expect(await imageFingerprint(header())).toBe(`v1:${createHash('sha256').update(canonical).digest('hex')}`);
  });
});

describe('imageFactsFromHeader: strict, single-frame only', () => {
  it('reads one SOP Instance/Class UID and positive integer rows and columns', () => {
    expect(imageFactsFromHeader(header())).toEqual({ sopInstanceUid: SOP, sopClassUid: SOP_CLASS_CR, rows: 256, columns: 256 });
    expect(imageFactsFromHeader(header({ numberOfFrames: ['1'] }))).not.toBeUndefined();
  });

  it('refuses anything ambiguous or unsupported', () => {
    for (const over of [
      { rows: ['256', '256'] },
      { rows: ['0'] },
      { rows: ['2.5'] },
      { columns: ['abc'] },
      { columns: undefined },
      { sopInstanceUid: ['1.02'] },
      { sopInstanceUid: [SOP, SOP] },
      { sopClassUid: undefined },
      { numberOfFrames: ['2'] },
      { numberOfFrames: [''] },
    ]) {
      expect([over, imageFactsFromHeader(header(over))]).toEqual([over, undefined]);
    }
  });
});

describe('createLoadIndex and encodeForSave: the binding is the image of this load and its bytes', () => {
  const imageId = randomUUID();
  const loaded = (over = {}) => ({ patientImageId: imageId, header: header(), sha256: SHA, fingerprint: FP, ...over });

  it('binds an annotation to the image id, the SHA-256 and the fingerprint of the loaded file', () => {
    const load = createLoadIndex({ images: [loaded()], sliceUids: new Set([SOP]) });
    const r = encodeForSave(annotation(), load, kindOf);
    expect(r).toMatchObject({ ok: true, payload: { patientImageId: imageId, imageSha256: SHA, imageFingerprint: FP } });
  });

  it('fails closed: unverified slice, malformed image id, ambiguous SOP, multi-frame, unknown bytes', () => {
    const cases: [Parameters<typeof createLoadIndex>[0], string][] = [
      [{ images: [loaded()], sliceUids: new Set() }, 'imageUnknown'],
      [{ images: [loaded({ patientImageId: 'not-a-uuid' })], sliceUids: new Set([SOP]) }, 'imageUnknown'],
      [{ images: [loaded(), loaded({ patientImageId: randomUUID() })], sliceUids: new Set([SOP]) }, 'ambiguousImage'],
      [{ images: [loaded({ header: header({ numberOfFrames: ['3'] }) })], sliceUids: new Set([SOP]) }, 'imageNotAnnotatable'],
      [{ images: [loaded({ sha256: null })], sliceUids: new Set([SOP]) }, 'imageVersionUnknown'],
      [{ images: [loaded({ fingerprint: null })], sliceUids: new Set([SOP]) }, 'imageVersionUnknown'],
      [{ images: [loaded({ sha256: 'ABC' })], sliceUids: new Set([SOP]) }, 'imageVersionUnknown'],
    ];
    for (const [input, code] of cases) {
      const r = encodeForSave(annotation(), createLoadIndex(input), kindOf);
      expect([code, r.ok, !r.ok && r.code]).toEqual([code, false, code]);
    }
    // An ambiguous SOP (two files) binds nothing.
    const twice = createLoadIndex({ images: [loaded(), loaded({ patientImageId: randomUUID() })], sliceUids: new Set([SOP]) });
    expect(twice.binding(SOP)).toEqual({ ok: false, code: 'ambiguousImage' });
    // A multi-frame image is not annotatable.
    const multi = createLoadIndex({ images: [loaded({ header: header({ numberOfFrames: ['3'] }) })], sliceUids: new Set([SOP]) });
    expect(multi.binding(SOP)).toEqual({ ok: false, code: 'imageNotAnnotatable' });
  });

  it('geometry outside the image: "not saved" with the local geometry (OD-12, F8)', () => {
    const load = createLoadIndex({ images: [loaded()], sliceUids: new Set([SOP]) });
    const r = encodeForSave(annotation(pt(900, 10)), load, kindOf);
    expect(r).toMatchObject({ ok: false, code: 'outOfBounds' });
    expect(!r.ok && r.local?.geometry.points[1]).toEqual([900, 10]);
  });
});
