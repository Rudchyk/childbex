/** Issue #81 Phase 81.2a: the server-side v1 representation rules (no database). */
import {
  canonicalJson,
  parseExpectedRevision,
  parseIdempotencyKey,
  requestHash,
  validateRepresentation,
} from './annotation-representation';

const image = { rows: 256, columns: 256 };
const ruler = (patch: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  kind: 'ruler',
  image: {
    sopInstanceUid: '1.2.826.0.1.3680043.10.9999.81.1',
    sopClassUid: '1.2.840.10008.5.1.4.1.1.7',
    frame: null,
  },
  geometry: { points: [[40.25, 60.5], [150.75, 120.25]] },
  label: { expression: '{length}\nLesion A (synthetic)', position: [177.834, 130.987] },
  style: { colour: '#ffff80' },
  ...patch,
});
const codeOf = (rep: unknown) => {
  const result = validateRepresentation(rep, image);
  return result.ok ? 'ok' : result.code;
};

describe('validateRepresentation (schema v1)', () => {
  it('accepts a valid ruler and a normalised rectangle', () => {
    expect(codeOf(ruler())).toBe('ok');
    expect(
      codeOf(ruler({ kind: 'rectangle', geometry: { points: [[1, 2], [3, 4]] } }))
    ).toBe('ok');
  });

  it('refuses non-objects, missing and extra keys, and explicit nulls', () => {
    for (const rep of [null, 'x', 1, [], {}]) expect(codeOf(rep)).toBe('shape');
    const missing: Record<string, unknown> = ruler();
    delete missing.style;
    expect(codeOf(missing)).toBe('shape');
    expect(codeOf({ ...ruler(), measurement: { length: 12.3 } })).toBe('shape');
    expect(codeOf(ruler({ image: null }))).toBe('shape');
    expect(codeOf(ruler({ geometry: null }))).toBe('shape');
    expect(codeOf(ruler({ label: null }))).toBe('shape');
    expect(codeOf(ruler({ style: null }))).toBe('badStyle');
    expect(codeOf(ruler({ kind: null }))).toBe('unsupportedKind');
    expect(codeOf(ruler({ schemaVersion: null }))).toBe('unsupportedVersion');
    expect(
      codeOf(ruler({ image: { sopInstanceUid: null, sopClassUid: '1.2', frame: null } }))
    ).toBe('badUid');
    expect(
      codeOf(ruler({ label: { expression: null, position: null } }))
    ).toBe('badLabel');
  });

  it('never stores measured values, calibration or dwv metadata (exact keys at every level)', () => {
    expect(
      codeOf(ruler({ geometry: { points: [[1, 1], [2, 2]], pixelSpacing: [0.7, 0.7] } }))
    ).toBe('shape');
    expect(
      codeOf(ruler({ label: { expression: '', position: null, value: 12.5 } }))
    ).toBe('shape');
    expect(
      codeOf(ruler({ image: { sopInstanceUid: '1.2', sopClassUid: '1.2', frame: null, patientName: 'X' } }))
    ).toBe('shape');
  });

  it('refuses unsupported versions, kinds, frames and malformed UIDs', () => {
    expect(codeOf(ruler({ schemaVersion: 2 }))).toBe('unsupportedVersion');
    expect(codeOf(ruler({ kind: 'ellipse' }))).toBe('unsupportedKind');
    expect(
      codeOf(ruler({ image: { sopInstanceUid: '1.2', sopClassUid: '1.2', frame: 1 } }))
    ).toBe('unsupportedFrame');
    for (const uid of ['01.2', '1..2', '1.2.', 'a.b', '1'.repeat(65)])
      expect(
        codeOf(ruler({ image: { sopInstanceUid: uid, sopClassUid: '1.2', frame: null } }))
      ).toBe('badUid');
  });

  it('refuses malformed geometry and a rectangle not in (min, max) form', () => {
    for (const points of [[[1, 1]], [[1, 1], [2]], [[1, 1], ['2', 2]], [[1, 1], [2, 2], [3, 3]]])
      expect(codeOf(ruler({ geometry: { points } }))).toBe('badGeometry');
    expect(
      codeOf(ruler({ kind: 'rectangle', geometry: { points: [[3, 4], [1, 2]] } }))
    ).toBe('badGeometry');
  });

  it('OD-12: measurement points must lie on the image (never clamped); the label may lie one image size outside', () => {
    expect(codeOf(ruler({ geometry: { points: [[0, 0], [256, 256]] } }))).toBe('ok');
    expect(codeOf(ruler({ geometry: { points: [[-0.01, 0], [1, 1]] } }))).toBe('outOfBounds');
    expect(codeOf(ruler({ geometry: { points: [[1, 1], [256, 256.01]] } }))).toBe('outOfBounds');
    expect(
      codeOf(ruler({ label: { expression: '', position: [-256, 512] } }))
    ).toBe('ok');
    expect(
      codeOf(ruler({ label: { expression: '', position: [-256.5, 0] } }))
    ).toBe('outOfBounds');
    const rep = ruler({ geometry: { points: [[-5, 0], [1, 1]] } });
    validateRepresentation(rep, image);
    expect(rep.geometry).toEqual({ points: [[-5, 0], [1, 1]] });
  });

  it('label notes: up to 1000 characters, TAB/LF/CR allowed, other control characters refused', () => {
    expect(codeOf(ruler({ label: { expression: 'a\tb\r\nc', position: null } }))).toBe('ok');
    expect(codeOf(ruler({ label: { expression: 'x'.repeat(1000), position: null } }))).toBe('ok');
    expect(codeOf(ruler({ label: { expression: 'x'.repeat(1001), position: null } }))).toBe('badLabel');
    for (const c of ['\u0000', '\u0007', '\u001b', '\u007f'])
      expect(codeOf(ruler({ label: { expression: `a${c}b`, position: null } }))).toBe('badLabel');
  });

  it('colour is lowercase #rrggbb', () => {
    for (const colour of ['#FFFF80', 'yellow', '#fff', null])
      expect(codeOf(ruler({ style: { colour } }))).toBe('badStyle');
  });

  it('refuses images without usable dimensions', () => {
    expect(validateRepresentation(ruler(), { rows: 0, columns: 256 })).toEqual({
      ok: false,
      code: 'badImage',
    });
  });
});

describe('request digest (ledger)', () => {
  it('is independent of key order and is a digest, never the content', () => {
    const a = { op: 'put', expectedRevision: 0, representation: ruler() };
    const b = JSON.parse(canonicalJson(a));
    const reordered = { representation: b.representation, expectedRevision: 0, op: 'put' };
    expect(requestHash(a)).toBe(requestHash(reordered));
    expect(requestHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(requestHash(a)).not.toContain('Lesion');
    expect(requestHash({ ...a, expectedRevision: 1 })).not.toBe(requestHash(a));
  });
});

describe('write headers', () => {
  it('If-Match is a quoted non-negative integer', () => {
    expect(parseExpectedRevision('"0"')).toBe(0);
    expect(parseExpectedRevision('"12"')).toBe(12);
    for (const value of [null, '0', '"-1"', '"01"', 'W/"1"', '"1.5"', '"9999999999"'])
      expect(parseExpectedRevision(value)).toBeNull();
  });

  it('Idempotency-Key is a lowercase UUIDv4', () => {
    expect(parseIdempotencyKey('7f9e2c1a-5b3d-4e8f-a6c7-0d1e2f3a4b5c')).toBe(
      '7f9e2c1a-5b3d-4e8f-a6c7-0d1e2f3a4b5c'
    );
    for (const value of [
      null,
      '',
      '7F9E2C1A-5B3D-4E8F-A6C7-0D1E2F3A4B5C',
      '7f9e2c1a-5b3d-1e8f-a6c7-0d1e2f3a4b5c',
    ])
      expect(parseIdempotencyKey(value)).toBeNull();
  });
});
