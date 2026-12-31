/**
 * Issue #81 Phase 81.2a: annotation routes without a database. The service is
 * mocked; this proves the HTTP contract around it: authentication and roles,
 * header and body syntax (refused before any database work), the single
 * uniform 404 (F6), the not-committed error codes, and the API-mode gate.
 */
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HTTPError } from 'fets';
import { setupAPIRoutes } from '../api';
import type { ApiMode } from '../api-mode';
import { ReviewError } from '../../../services/review.service';
import {
  AnnotationError,
  deleteAnnotation,
  listAnnotations,
  putAnnotation,
} from '../../../services/annotations/annotation.service';

jest.mock('../../../services/logger.service', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../services/annotations/annotation.service', () => {
  const actual = jest.requireActual('../../../services/annotations/annotation.service');
  return {
    ...actual,
    listAnnotations: jest.fn(),
    putAnnotation: jest.fn(),
    deleteAnnotation: jest.fn(),
  };
});

const list = listAnnotations as jest.MockedFunction<typeof listAnnotations>;
const put = putAnnotation as jest.MockedFunction<typeof putAnnotation>;
const remove = deleteAnnotation as jest.MockedFunction<typeof deleteAnnotation>;

const PROJECT = '81818181-8181-4181-8181-000000000001';
const PATIENT = '81818181-8181-4181-8181-000000000002';
const STUDY = '81818181-8181-4181-8181-000000000003';
const SERIES = '81818181-8181-4181-8181-000000000004';
const IMAGE = '81818181-8181-4181-8181-000000000005';
const ID = '81818181-8181-4181-8181-000000000006';
const KEY = '81818181-8181-4181-8181-000000000007';
const SHA = 'a'.repeat(64);
const FP = `v1:${'b'.repeat(64)}`;
const writePath = `/api/v1/projects/${PROJECT}/patients/${PATIENT}/studies/${STUDY}/series/${SERIES}/annotations/${ID}`;
const listPath = `/api/v1/projects/${PROJECT}/patients/${PATIENT}/series/${SERIES}/annotations`;
const body = {
  patientImageId: IMAGE,
  imageSha256: SHA,
  imageFingerprint: FP,
  representation: { synthetic: true },
};
const current = {
  id: ID,
  revision: 1,
  deleted: false,
  purged: false,
  patientImageId: IMAGE,
  imageSha256: SHA,
  imageFingerprint: FP,
  calibrationBasis: null,
  representation: { synthetic: true },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const protect =
  () =>
  (request: express.Request, response: express.Response, next: express.NextFunction) => {
    const user = request.header('x-test-user');
    if (!user) return void response.status(401).json({ code: 'UNAUTHENTICATED' });
    (request as unknown as { kauth: unknown }).kauth = {
      grant: {
        access_token: {
          content: {
            sub: `sub-${user}`,
            realm_access: { roles: (request.header('x-test-roles') ?? 'doctor').split(',') },
            resource_access: {
              dashboard: { roles: (request.header('x-test-dashboard') ?? '').split(',') },
              unrelated: { roles: ['doctor', 'principle'] },
            },
          },
        },
      },
    };
    next();
  };

const start = async (mode: ApiMode) => {
  const app = express();
  setupAPIRoutes(app, { protect } as never, mode);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};
const stop = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe('Issue #81 annotation routes (no database)', () => {
  let server: Server;
  let origin: string;
  beforeAll(async () => ({ server, origin } = await start('PROJECT_SCOPED')));
  afterAll(() => stop(server));
  beforeEach(() => jest.resetAllMocks());

  const send = (
    method: string,
    path: string,
    {
      user = 'r1',
      roles,
      dashboard,
      headers = {},
      json,
    }: {
      user?: string | null;
      roles?: string;
      dashboard?: string;
      headers?: Record<string, string>;
      json?: unknown;
    } = {}
  ) =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        ...(user ? { 'x-test-user': user } : {}),
        ...(roles !== undefined ? { 'x-test-roles': roles } : {}),
        ...(dashboard ? { 'x-test-dashboard': dashboard } : {}),
        ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
  const writeHeaders = { 'idempotency-key': KEY, 'if-match': '"0"' };

  it('requires authentication and doctor/principle from trusted sources; a dashboard admin is refused', async () => {
    expect((await send('GET', listPath, { user: null })).status).toBe(401);
    expect((await send('GET', listPath, { roles: 'user' })).status).toBe(403);
    // doctor only on an unrelated client is not trusted (OD-17).
    expect((await send('GET', listPath, { roles: 'offline_access' })).status).toBe(403);
    expect((await send('PUT', writePath, { dashboard: 'admin', headers: writeHeaders, json: body })).status).toBe(403);
    expect(list).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('refuses malformed headers and bodies with 400 INVALID_REQUEST before any service call', async () => {
    const cases: [Record<string, string>, unknown][] = [
      [{ 'if-match': '"0"' }, body],
      [{ 'idempotency-key': KEY }, body],
      [{ 'idempotency-key': '7F9E2C1A-5B3D-4E8F-A6C7-0D1E2F3A4B5C', 'if-match': '"0"' }, body],
      [{ 'idempotency-key': KEY, 'if-match': '0' }, body],
      [{ 'idempotency-key': KEY, 'if-match': '"-1"' }, body],
      [writeHeaders, { ...body, imageSha256: 'A'.repeat(64) }],
      [writeHeaders, { ...body, imageFingerprint: 'v2:x' }],
      [writeHeaders, { ...body, ownerId: 'someone-else' }],
      [writeHeaders, { ...body, measurement: 12.5 }],
      [writeHeaders, { ...body, patientImageId: 'not-a-uuid' }],
      [writeHeaders, { patientImageId: IMAGE, imageFingerprint: FP, representation: {} }],
      [writeHeaders, null],
    ];
    for (const [headers, json] of cases) {
      const response = await send('PUT', writePath, { headers, json });
      expect({ headers, json, status: response.status }).toEqual({ headers, json, status: 400 });
      expect(await response.json()).toEqual({ code: 'INVALID_REQUEST', message: 'Invalid request.' });
    }
    const deleteZero = await send('DELETE', writePath, { headers: writeHeaders });
    expect(deleteZero.status).toBe(400);
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('F6: every not-found reason answers one identical 404 (service, #99 resolver, review scope)', async () => {
    const reasons: (() => Error)[] = [
      () => new AnnotationError(404, 'NOT_FOUND'),
      () => new ReviewError('SERIES_NOT_FOUND', 'Not found.'),
      () => new HTTPError(404, 'Not found', {}, { message: 'Not found.' }),
    ];
    const answers = new Set<string>();
    for (const reason of reasons) {
      put.mockRejectedValueOnce(reason());
      remove.mockRejectedValueOnce(reason());
      list.mockRejectedValueOnce(reason());
      for (const response of [
        await send('PUT', writePath, { headers: writeHeaders, json: body }),
        await send('DELETE', writePath, { headers: { ...writeHeaders, 'if-match': '"1"' } }),
        await send('GET', listPath),
      ]) {
        expect(response.status).toBe(404);
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        answers.add(await response.text());
      }
    }
    expect([...answers]).toEqual([JSON.stringify({ code: 'NOT_FOUND', message: 'Not found.' })]);
  });

  it('maps not-committed refusals with their codes, and a revision conflict with the current row', async () => {
    const cases: [AnnotationError | ReviewError, number, string][] = [
      [new AnnotationError(409, 'IMAGE_VERSION_MISMATCH'), 409, 'IMAGE_VERSION_MISMATCH'],
      [new AnnotationError(409, 'IMAGE_CHANGED'), 409, 'IMAGE_CHANGED'],
      [new AnnotationError(409, 'IMAGE_BINDING_IMMUTABLE'), 409, 'IMAGE_BINDING_IMMUTABLE'],
      [new AnnotationError(409, 'ANNOTATION_KIND_IMMUTABLE'), 409, 'ANNOTATION_KIND_IMMUTABLE'],
      [new AnnotationError(410, 'ANNOTATION_PURGED'), 410, 'ANNOTATION_PURGED'],
      [new AnnotationError(422, 'MUTATION_ID_REUSED'), 422, 'MUTATION_ID_REUSED'],
      [new AnnotationError(422, 'INVALID_ANNOTATION:outOfBounds'), 422, 'INVALID_ANNOTATION:outOfBounds'],
      [new ReviewError('REVIEW_FROZEN', 'frozen'), 409, 'REVIEW_FROZEN'],
      [new ReviewError('REVIEW_LOCKED', 'locked'), 409, 'REVIEW_LOCKED'],
    ];
    for (const [error, status, code] of cases) {
      put.mockRejectedValueOnce(error);
      const response = await send('PUT', writePath, { headers: writeHeaders, json: body });
      expect({ code, status: response.status }).toEqual({ code, status });
      expect((await response.json()).code).toBe(code);
    }
    put.mockRejectedValueOnce(new AnnotationError(409, 'REVISION_CONFLICT', current));
    const conflict = await send('PUT', writePath, { headers: writeHeaders, json: body });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      code: 'REVISION_CONFLICT',
      message: 'REVISION_CONFLICT',
      current,
    });
  });

  it('passes only the token subject, the path scope and parsed headers to the service; 201 on create', async () => {
    put.mockResolvedValueOnce({
      status: 201,
      body: { id: ID, revision: 1, deleted: false, action: 'created', replayed: false, current },
    });
    const response = await send('PUT', writePath, {
      headers: { ...writeHeaders, 'x-owner': 'forged' },
      json: { ...body, calibrationBasis: 'pixelSpacing' },
    });
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(put).toHaveBeenCalledTimes(1);
    const [, scope, id, key, expected, sent] = put.mock.calls[0];
    expect(scope).toEqual({ projectId: PROJECT, patientId: PATIENT, studyId: STUDY, seriesId: SERIES });
    expect([id, key, expected]).toEqual([ID, KEY, 0]);
    expect(sent).toEqual({ ...body, calibrationBasis: 'pixelSpacing' });
  });
});

describe('Issue #81 annotation routes in LEGACY mode', () => {
  it('are retired (410 API_MODE_RETIRED) and never reach the service', async () => {
    jest.clearAllMocks();
    const { server, origin } = await start('LEGACY');
    try {
      for (const [method, path] of [
        ['GET', listPath],
        ['PUT', writePath],
        ['DELETE', writePath],
      ]) {
        const response = await fetch(`${origin}${path}`, {
          method,
          headers: { 'x-test-user': 'r1', 'idempotency-key': KEY, 'if-match': '"1"' },
        });
        expect(response.status).toBe(410);
        expect((await response.json()).code).toBe('API_MODE_RETIRED');
      }
      expect(list).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      await stop(server);
    }
  });
});
