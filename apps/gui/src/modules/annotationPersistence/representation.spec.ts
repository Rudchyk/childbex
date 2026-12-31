/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: the v1 representation (port of the approved spike's
// codec.test.mjs, OD-12 'insideImage' only, plus the production additions).
import {
  encodeAnnotation,
  trackingUidFor,
  validateRepresentation,
  type ImageFacts,
} from './representation';
import { ROOT, SOP_CLASS_CR, ruler } from './testing/fakeAnnotationServer';

const SOP = `${ROOT}.3.1`;
const image: ImageFacts = { sopInstanceUid: SOP, sopClassUid: SOP_CLASS_CR, rows: 256, columns: 256 };
const pt = (x: number, y: number) => ({ getX: () => x, getY: () => y });
const live = (over: Record<string, unknown> = {}) => ({
  referencedSopInstanceUID: SOP,
  referencedSopClassUID: SOP_CLASS_CR,
  mathShape: { getBegin: () => pt(1, 2), getEnd: () => pt(3, 4) },
  textExpr: '{length}',
  colour: '#FFFF80',
  ...over,
});
const kindOf = () => 'length' as const;

describe('validateRepresentation (schema v1, DESIGN §3)', () => {
  it('accepts a valid ruler and rectangle', () => {
    expect(validateRepresentation(ruler(SOP), image)).toEqual({ ok: true, value: ruler(SOP) });
    expect(
      validateRepresentation(ruler(SOP, '', { kind: 'rectangle', geometry: { points: [[1, 2], [3, 4]] } }), image).ok
    ).toBe(true);
  });

  it('refuses unknown or missing keys, other versions, kinds, UIDs, frames, geometry, labels and colours', () => {
    const cases: [unknown, string][] = [
      [{ ...ruler(SOP), extra: 1 }, 'shape'],
      [{ ...ruler(SOP), schemaVersion: 2 }, 'unsupportedVersion'],
      [{ ...ruler(SOP), kind: 'ellipse' }, 'unsupportedKind'],
      [ruler(SOP, '', { image: { sopInstanceUid: SOP, sopClassUid: '1.2', frame: null, extra: 1 } }), 'shape'],
      [ruler(SOP, '', { image: { sopInstanceUid: 'abc', sopClassUid: '1.2', frame: null } }), 'badUid'],
      [ruler(SOP, '', { image: { sopInstanceUid: '1.02', sopClassUid: '1.2', frame: null } }), 'badUid'],
      [ruler(SOP, '', { image: { sopInstanceUid: `1.${'2'.repeat(63)}`, sopClassUid: '1.2', frame: null } }), 'badUid'],
      [ruler(SOP, '', { image: { sopInstanceUid: SOP, sopClassUid: '1.2', frame: 1 } }), 'unsupportedFrame'],
      [ruler(SOP, '', { geometry: { points: [[1, 2]] } }), 'badGeometry'],
      [ruler(SOP, '', { geometry: { points: [[1, NaN], [3, 4]] } }), 'badGeometry'],
      [ruler(SOP, '', { geometry: { points: [[1, Infinity], [3, 4]] } }), 'badGeometry'],
      [ruler(SOP, '', { geometry: { points: [[1, '2'], [3, 4]] } }), 'badGeometry'],
      [ruler(SOP, '', { kind: 'rectangle', geometry: { points: [[5, 2], [3, 4]] } }), 'badGeometry'],
      [ruler(SOP, 'x'.repeat(1001)), 'badLabel'],
      [ruler(SOP, 'a\u0007b'), 'badLabel'],
      [ruler(SOP, 'a\u007fb'), 'badLabel'],
      [ruler(SOP, '', { label: { expression: 'ok', position: [1] } }), 'badLabel'],
      [ruler(SOP, '', { style: { colour: 'yellow' } }), 'badStyle'],
      [ruler(SOP, '', { style: { colour: '#FFFF80' } }), 'badStyle'],
      [null, 'shape'],
      [[], 'shape'],
      ['{"kind":"ruler"}', 'shape'],
    ];
    for (const [rep, code] of cases) {
      expect([JSON.stringify(rep), validateRepresentation(rep, image)]).toEqual([
        JSON.stringify(rep),
        { ok: false, code },
      ]);
    }
  });

  it('never accepts a measured value: a representation carrying one is refused (A5, D7)', () => {
    expect(validateRepresentation({ ...ruler(SOP), measurement: { value: 12.3, unit: 'mm' } }, image)).toEqual({
      ok: false,
      code: 'shape',
    });
    expect(
      validateRepresentation(ruler(SOP, '', { label: { expression: '{length}', position: null, value: 12.3 } }), image)
    ).toEqual({ ok: false, code: 'shape' });
  });

  it('notes may contain line breaks and tabs, up to 1000 characters', () => {
    expect(validateRepresentation(ruler(SOP, '{length}\nnote\tA\r'), image).ok).toBe(true);
    expect(validateRepresentation(ruler(SOP, 'x'.repeat(1000)), image).ok).toBe(true);
  });

  it('OD-12: measurement points lie on the image; the label up to one image size outside; never clamped', () => {
    const at = (points: number[][]) => ruler(SOP, '', { geometry: { points } });
    expect(validateRepresentation(at([[0, 0], [256, 256]]), image).ok).toBe(true);
    expect(validateRepresentation(at([[-0.01, 0], [1, 1]]), image)).toEqual({ ok: false, code: 'outOfBounds' });
    expect(validateRepresentation(at([[1, 1], [256, 256.01]]), image)).toEqual({ ok: false, code: 'outOfBounds' });
    expect(validateRepresentation(ruler(SOP, '', { label: { expression: '', position: [-256, 512] } }), image).ok).toBe(true);
    expect(validateRepresentation(ruler(SOP, '', { label: { expression: '', position: [9999, 0] } }), image)).toEqual({
      ok: false,
      code: 'outOfBounds',
    });
    expect(validateRepresentation(ruler(SOP), { rows: 0, columns: 256 })).toEqual({ ok: false, code: 'badImage' });
    // Without the image, only the shape is checked (a server view whose image is not loaded).
    expect(validateRepresentation(at([[-5, -5], [999, 999]])).ok).toBe(true);
  });
});

describe('trackingUidFor (PS3.5 §B.2)', () => {
  it('is the 2.25 form of the UUID, deterministic, at most 64 characters', () => {
    const id = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6';
    const uid = trackingUidFor(id);
    expect(uid).toBe('2.25.329800735698586629295641978511506172918');
    expect(trackingUidFor(id)).toBe(uid);
    expect(uid.length).toBeLessThanOrEqual(64);
    expect(() => trackingUidFor('nope')).toThrow();
  });
});

describe('encodeAnnotation', () => {
  it('encodes a live annotation, lowercasing the colour, deep-frozen', () => {
    const r = encodeAnnotation(live(), { kindOf, image });
    expect(r).toEqual({ ok: true, value: ruler(SOP, '{length}', { geometry: { points: [[1, 2], [3, 4]] } }) });
    expect(r.ok && Object.isFrozen(r.value.geometry.points[0])).toBe(true);
  });

  it('fails closed: frames, other views, other images, other kinds, unreadable', () => {
    expect(encodeAnnotation(live({ referencedFrameNumber: 2 }), { kindOf, image })).toMatchObject({ ok: false, code: 'unsupportedFrame', local: null });
    expect(encodeAnnotation(live({ planePoints: [] }), { kindOf, image })).toMatchObject({ ok: false, code: 'unsupportedView' });
    expect(encodeAnnotation(live({ referencedSopInstanceUID: '1.2.3' }), { kindOf, image })).toMatchObject({ ok: false, code: 'imageMismatch' });
    expect(encodeAnnotation(live({ referencedSopClassUID: '1.2.3' }), { kindOf, image })).toMatchObject({ ok: false, code: 'imageMismatch' });
    expect(encodeAnnotation(live(), { kindOf, image: undefined })).toMatchObject({ ok: false, code: 'imageMismatch' });
    expect(encodeAnnotation(live({ mathShape: null }), { kindOf, image })).toMatchObject({ ok: false, code: 'unreadable' });
    expect(encodeAnnotation(live(), { kindOf: () => undefined, image })).toMatchObject({ ok: false, code: 'unsupportedKind' });
  });

  it('geometry outside the image is not storable, but the local representation is kept for "not saved" (OD-12, F8)', () => {
    const r = encodeAnnotation(live({ mathShape: { getBegin: () => pt(1, 2), getEnd: () => pt(900, 10) } }), { kindOf, image });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('outOfBounds');
    expect(r.local?.geometry.points).toEqual([[1, 2], [900, 10]]);
  });

  it('never reads or stores a measured value (quantification is ignored)', () => {
    const annotation = live();
    Object.defineProperty(annotation, 'quantification', {
      get() {
        throw new Error('quantification must not be read');
      },
    });
    const r = encodeAnnotation(annotation, { kindOf, image });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/quantification|"unit"|measure/);
  });
});
