/**
 * @jest-environment node
 */
// Issue #81 Phase 81.3a: outcome classification and response validation
// (DESIGN §6, §7.2, §7.3; 81.2d). Ports the spike's classifyOutcome test.
import { randomUUID } from 'node:crypto';
import {
  NOT_COMMITTED_CODES,
  NOT_COMMITTED_STATUS,
  SAME_ATTEMPT_CODES,
  classifyWriteResult,
  parseWriteResponse,
  type Attempt,
} from './apiContract';
import { deepFreeze } from './util';
import { FP, ROOT, ruler } from './testing/fakeAnnotationServer';

const SOP = `${ROOT}.3.1`;
const ID = randomUUID();
const IMG = randomUUID();
const SHA = '1'.repeat(64);
const payload = (expression = '{length}') => ({
  patientImageId: IMG,
  imageSha256: SHA,
  imageFingerprint: FP,
  representation: ruler(SOP, expression),
});
const scope = { projectId: randomUUID(), patientId: randomUUID(), studyId: randomUUID(), seriesId: randomUUID() };
const attempt = (op: 'put' | 'delete', expectedRevision: number, p = payload()): Attempt =>
  deepFreeze({
    annotationId: ID,
    mutationId: randomUUID(),
    op,
    expectedRevision,
    payload: op === 'put' ? p : null,
    body: op === 'put' ? JSON.stringify(p) : null,
    scope,
    subject: 'synthetic-doctor-a',
  });
const view = (revision: number, over: Record<string, unknown> = {}) => ({
  id: ID,
  revision,
  deleted: false,
  purged: false,
  patientImageId: IMG,
  imageSha256: SHA,
  imageFingerprint: FP,
  calibrationBasis: null,
  representation: ruler(SOP),
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:01.000Z',
  ...over,
});
const tomb = (revision: number, over = {}) => view(revision, { deleted: true, representation: null, ...over });
const body = (revision: number, action: string, current: unknown, over = {}) => ({
  id: ID,
  revision,
  deleted: action === 'deleted' || (action === 'unchanged' && (current as { deleted?: boolean })?.deleted === true),
  action,
  replayed: false,
  current,
  ...over,
});
const response = (status: number, b: unknown) => ({ kind: 'response' as const, status, body: b });

describe('classifyWriteResult (§7.3)', () => {
  it('committed only for a 2xx with the contract body consistent with the attempt', () => {
    expect(classifyWriteResult(attempt('put', 0), response(201, body(1, 'created', view(1)))).kind).toBe('committed');
    expect(classifyWriteResult(attempt('put', 1), response(200, body(2, 'updated', view(2)))).kind).toBe('committed');
    expect(classifyWriteResult(attempt('delete', 2), response(200, body(3, 'deleted', tomb(3)))).kind).toBe('committed');
    for (const b of [{ revision: 1 }, null, undefined, '<html>', {}, body(1, 'created', null)]) {
      expect(classifyWriteResult(attempt('put', 0), response(201, b))).toEqual({
        kind: 'unknown',
        status: 201,
        code: 'MALFORMED_RESPONSE',
      });
    }
  });

  it('not committed only for a post-lookup code with its own status', () => {
    for (const code of NOT_COMMITTED_CODES) {
      const full = code === 'INVALID_ANNOTATION' ? 'INVALID_ANNOTATION:outOfBounds' : code;
      expect([full, classifyWriteResult(attempt('put', 1), response(NOT_COMMITTED_STATUS[code], { code: full, message: full })).kind]).toEqual([
        full,
        'notCommitted',
      ]);
      // The same code with another status is not that refusal.
      expect(classifyWriteResult(attempt('put', 1), response(500, { code: full }))).toEqual({ kind: 'unknown', status: 500, code: 'HTTP_500' });
    }
    expect(classifyWriteResult(attempt('put', 1), response(422, { code: 'INVALID_ANNOTATION' })).kind).toBe('unknown');
  });

  it('81.2d: REVIEW_FROZEN, REVIEW_LOCKED and MUTATION_OUTCOME_UNKNOWN are unknown outcomes (keep the key and body)', () => {
    expect(SAME_ATTEMPT_CODES).toEqual(['REVIEW_FROZEN', 'REVIEW_LOCKED', 'MUTATION_OUTCOME_UNKNOWN']);
    for (const code of SAME_ATTEMPT_CODES) {
      expect(NOT_COMMITTED_CODES).not.toContain(code);
      expect(classifyWriteResult(attempt('put', 1), response(409, { code, message: code }))).toEqual({ kind: 'unknown', status: 409, code });
    }
  });

  it('401, 403, 404, 5xx, timeouts, network errors and unknown codes are unknown', () => {
    for (const [status, b, code] of [
      [404, { code: 'NOT_FOUND', message: 'Not found.' }, 'NOT_FOUND'],
      [401, { code: 'UNAUTHENTICATED' }, 'UNAUTHENTICATED'],
      [403, { code: 'FORBIDDEN' }, 'FORBIDDEN'],
      [502, '<html>', 'HTTP_502'],
      [503, undefined, 'HTTP_503'],
      [408, null, 'HTTP_408'],
      [409, { code: 'SOMETHING_NEW' }, 'SOMETHING_NEW'],
      [400, { errors: [{ name: 'params' }] }, 'HTTP_400'],
      [409, { code: 'x'.repeat(500) }, 'HTTP_409'],
    ] as [number, unknown, string][]) {
      expect(classifyWriteResult(attempt('put', 1), response(status, b))).toEqual({ kind: 'unknown', status, code });
    }
    expect(classifyWriteResult(attempt('put', 1), { kind: 'failed', code: 'NETWORK' })).toEqual({ kind: 'unknown', status: null, code: 'NETWORK' });
    expect(classifyWriteResult(attempt('put', 1), { kind: 'failed', code: 'TIMEOUT' })).toEqual({ kind: 'unknown', status: null, code: 'TIMEOUT' });
  });

  it('REVISION_CONFLICT carries the server state only when it is a valid view of this annotation', () => {
    const ok = classifyWriteResult(attempt('put', 1), response(409, { code: 'REVISION_CONFLICT', current: view(3) }));
    expect(ok).toMatchObject({ kind: 'notCommitted', code: 'REVISION_CONFLICT', current: { revision: 3 } });
    for (const current of [undefined, { ...view(3), id: randomUUID() }, { ...view(3), representation: { kind: 'x' } }, view(0)]) {
      expect(classifyWriteResult(attempt('put', 1), response(409, { code: 'REVISION_CONFLICT', current }))).toMatchObject({
        kind: 'notCommitted',
        current: null,
      });
    }
  });
});

describe('parseWriteResponse: the applied revision is validated apart from the current one (F2)', () => {
  it('a replay may report a later current revision; the ack stays the applied one', () => {
    const r = parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', view(5, { representation: ruler(SOP, 'later') }), { replayed: true }));
    expect(r).toMatchObject({ revision: 2, replayed: true, current: { revision: 5 } });
  });

  it('refuses an applied revision that does not follow from the expected revision', () => {
    expect(parseWriteResponse(attempt('put', 1), 200, body(3, 'updated', view(3)))).toBeNull();
    expect(parseWriteResponse(attempt('put', 1), 200, body(1, 'updated', view(1)))).toBeNull();
    expect(parseWriteResponse(attempt('put', 0), 201, body(2, 'created', view(2)))).toBeNull();
    expect(parseWriteResponse(attempt('put', 2), 200, body(3, 'created', view(3)))).toBeNull();
    expect(parseWriteResponse(attempt('delete', 2), 200, body(4, 'deleted', tomb(4)))).toBeNull();
    expect(parseWriteResponse(attempt('put', 2), 200, body(2, 'unchanged', view(2)))).not.toBeNull();
    expect(parseWriteResponse(attempt('put', 2), 200, body(3, 'unchanged', view(3)))).toBeNull();
    expect(parseWriteResponse(attempt('delete', 3), 200, body(3, 'unchanged', tomb(3)))).not.toBeNull();
  });

  it('refuses a current revision before the applied one, another id, or a 201 that is not a create', () => {
    expect(parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', view(1)))).toBeNull();
    expect(parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', { ...view(2), id: randomUUID() }))).toBeNull();
    expect(parseWriteResponse(attempt('put', 1), 200, { ...body(2, 'updated', view(2)), id: randomUUID() })).toBeNull();
    expect(parseWriteResponse(attempt('put', 1), 201, body(2, 'updated', view(2)))).toBeNull();
    expect(parseWriteResponse(attempt('put', 0), 200, body(1, 'created', view(1)))).toBeNull();
  });

  it('refuses a deleted flag that contradicts the operation or the current row at the applied revision', () => {
    expect(parseWriteResponse(attempt('put', 1), 200, { ...body(2, 'updated', view(2)), deleted: true })).toBeNull();
    expect(parseWriteResponse(attempt('delete', 1), 200, { ...body(2, 'deleted', tomb(2)), deleted: false })).toBeNull();
    expect(parseWriteResponse(attempt('delete', 1), 200, body(2, 'deleted', view(2)))).toBeNull();
  });

  it('at the applied revision, the current row must be exactly what this request sent', () => {
    expect(parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', view(2, { representation: ruler(SOP, 'other') })))).toBeNull();
    expect(parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', view(2, { imageSha256: '2'.repeat(64) })))).toBeNull();
    expect(parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', view(2, { patientImageId: randomUUID() })))).toBeNull();
  });

  it('refuses malformed current views (purged but live, live without representation, tombstone with one)', () => {
    expect(parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', view(2, { purged: true })))).toBeNull();
    expect(parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', view(2, { representation: null })))).toBeNull();
    expect(parseWriteResponse(attempt('delete', 1), 200, body(2, 'deleted', tomb(2, { representation: ruler(SOP) })))).toBeNull();
    expect(parseWriteResponse(attempt('put', 1), 200, body(2, 'updated', view(2, { revision: 2.5 })))).toBeNull();
  });

  it('a validated response is a frozen copy', () => {
    const r = parseWriteResponse(attempt('put', 0), 201, body(1, 'created', view(1)));
    expect(r && Object.isFrozen(r.current.representation?.geometry.points)).toBe(true);
  });
});
