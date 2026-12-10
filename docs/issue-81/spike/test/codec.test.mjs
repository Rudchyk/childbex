// Issue #81 Phase 81.1: the v1 representation and image identity helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRecord, trackingUidFor, imageFingerprint, encodeAnnotation } from '../lib/codec.mjs';
import { ruler, ROOT } from './fixtures.mjs';

const SOP = `${ROOT}.3.1`;
const image = { sopInstanceUid: SOP, sopClassUid: '1.2.840.10008.5.1.4.1.1.1', rows: 256, columns: 256 };

test('a valid v1 ruler and rectangle pass', () => {
  assert.deepEqual(validateRecord(ruler(SOP), image), { ok: true });
  assert.deepEqual(validateRecord(ruler(SOP, { kind: 'rectangle', geometry: { points: [[1, 2], [3, 4]] } }), image), { ok: true });
});

test('strict shape: unknown or missing keys, other versions and kinds are refused', () => {
  const cases = [
    [{ ...ruler(SOP), extra: 1 }, 'shape'],
    [{ ...ruler(SOP), schemaVersion: 2 }, 'unsupportedVersion'],
    [{ ...ruler(SOP), kind: 'ellipse' }, 'unsupportedKind'],
    [ruler(SOP, { image: { sopInstanceUid: SOP, sopClassUid: '1.2', frame: null, extra: 1 } }), 'shape'],
    [ruler(SOP, { image: { sopInstanceUid: 'abc', sopClassUid: '1.2', frame: null } }), 'badUid'],
    [ruler(SOP, { image: { sopInstanceUid: '1.02', sopClassUid: '1.2', frame: null } }), 'badUid'],
    [ruler(SOP, { image: { sopInstanceUid: SOP, sopClassUid: '1.2', frame: 1 } }), 'unsupportedFrame'],
    [ruler(SOP, { geometry: { points: [[1, 2]] } }), 'badGeometry'],
    [ruler(SOP, { geometry: { points: [[1, NaN], [3, 4]] } }), 'badGeometry'],
    [ruler(SOP, { geometry: { points: [[1, '2'], [3, 4]] } }), 'badGeometry'],
    [ruler(SOP, { kind: 'rectangle', geometry: { points: [[5, 2], [3, 4]] } }), 'badGeometry'],
    [ruler(SOP, { label: { expression: 'x'.repeat(1001), position: null } }), 'badLabel'],
    [ruler(SOP, { label: { expression: 'a\u0007b', position: null } }), 'badLabel'],
    [ruler(SOP, { label: { expression: 'ok', position: [1] } }), 'badLabel'],
    [ruler(SOP, { style: { colour: 'yellow' } }), 'badStyle'],
    [ruler(SOP, { style: { colour: '#FFFF80' } }), 'badStyle'],
  ];
  for (const [rep, code] of cases) assert.equal(validateRecord(rep, image).code, code, JSON.stringify(rep));
});

test('notes may contain line breaks and tabs; other control characters are refused', () => {
  assert.equal(validateRecord(ruler(SOP, { label: { expression: '{length}\nnote\tA\r', position: null } }), image).ok, true);
});

test('bounds (OD-12, PENDING): measurement points must lie on the image (81.1.1 proposal); the 81.1 tolerance remains an option', () => {
  // 81.1.1: the proposal follows the reviewer's recommendation (refuse, never clamp).
  assert.equal(validateRecord(ruler(SOP, { geometry: { points: [[0, 0], [256, 256]] } }), image).ok, true);
  assert.equal(validateRecord(ruler(SOP, { geometry: { points: [[-0.01, 0], [1, 1]] } }), image).code, 'outOfBounds');
  assert.equal(validateRecord(ruler(SOP, { geometry: { points: [[1, 1], [256, 256.01]] } }), image).code, 'outOfBounds');
  // The Phase 81.1 proposal ('tolerateOutside'): up to one image size beyond the edges.
  assert.equal(validateRecord(ruler(SOP, { geometry: { points: [[-256, -256], [512, 512]] } }), image, { geometry: 'tolerateOutside' }).ok, true);
  assert.equal(validateRecord(ruler(SOP, { geometry: { points: [[-256.5, 0], [1, 1]] } }), image, { geometry: 'tolerateOutside' }).code, 'outOfBounds');
  assert.equal(validateRecord(ruler(SOP, { label: { expression: '', position: [9999, 0] } }), image).code, 'outOfBounds');
  assert.equal(validateRecord(ruler(SOP), { rows: 0, columns: 256 }).code, 'badImage');
});

test('tracking UID: 2.25 form of the UUID (the DICOM PS3.5 §B.2 example), deterministic, ≤ 64 chars', () => {
  const id = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6'; // PS3.5 §B.2's own example UUID
  const uid = trackingUidFor(id);
  assert.equal(uid, '2.25.329800735698586629295641978511506172918');
  assert.equal(trackingUidFor(id), uid);
  assert.ok(uid.length <= 64);
  assert.throws(() => trackingUidFor('nope'));
});

test('image fingerprint: changes with geometry-defining attributes, not with others', async () => {
  const h = { sopInstanceUid: [SOP], sopClassUid: ['1.2'], rows: ['256'], columns: ['256'], pixelSpacing: ['0.8', '0.5'], patientName: ['SYNTHETIC^PHANTOM'] };
  const a = await imageFingerprint(h);
  assert.match(a, /^v1:[0-9a-f]{64}$/);
  assert.equal(await imageFingerprint({ ...h, patientName: ['OTHER'] }), a, 'identity attributes are not part of it');
  assert.notEqual(await imageFingerprint({ ...h, pixelSpacing: ['0.6', '0.6'] }), a);
  assert.notEqual(await imageFingerprint({ ...h, rows: ['512'] }), a);
});

test('encode fails closed: frames, other views, other images, unreadable', () => {
  const kindOf = () => 'length';
  const base = { referencedSopInstanceUID: SOP, referencedSopClassUID: image.sopClassUid, mathShape: { getBegin: () => ({ getX: () => 1, getY: () => 2 }), getEnd: () => ({ getX: () => 3, getY: () => 4 }) }, textExpr: '{length}', colour: '#FFFF80' };
  assert.equal(encodeAnnotation(base, { kindOf, image }).ok, true);
  assert.equal(encodeAnnotation(base, { kindOf, image }).value.style.colour, '#ffff80');
  assert.equal(encodeAnnotation({ ...base, referencedFrameNumber: 2 }, { kindOf, image }).code, 'unsupportedFrame');
  assert.equal(encodeAnnotation({ ...base, planePoints: [] }, { kindOf, image }).code, 'unsupportedView');
  assert.equal(encodeAnnotation({ ...base, referencedSopInstanceUID: '1.2.3' }, { kindOf, image }).code, 'imageMismatch');
  assert.equal(encodeAnnotation({ ...base, mathShape: null }, { kindOf, image }).code, 'unreadable');
  assert.equal(encodeAnnotation(base, { kindOf: () => undefined, image }).code, 'unsupportedKind');
});
