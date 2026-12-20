/**
 * Issue #81 Phase 81.2a: project-scoped, owner-only annotation API
 * (DESIGN-81.md §6). PROJECT_SCOPED mode only: under `/projects`, so the #99
 * API-mode gate retires these routes in LEGACY mode (410).
 */
import { HTTPError, Response } from 'fets';
import { apiRoutes } from '@libs/constants';
import {
  ProjectAnnotationListResponseSchema,
  ProjectAnnotationParamsSchema,
  ProjectAnnotationPutBodySchema,
  ProjectAnnotationWriteResponseSchema,
  ProjectSeriesAnnotationsParamsSchema,
  Value,
} from '@libs/schemas';
import { router } from '../apiRouter';
import { defaultResponses, unauthorizedResponse } from '../schemas/schemas';
import { getKeycloakSecurity } from '../lib/security.service';
import { getReviewHttpError, readJsonBody } from '../lib/helpers';
import type { Ctx } from '../lib/types';
import { Tags } from '../lib/tags.service';
import { requireProjectClinicalReviewer } from '../../../services/project-access.service';
import { ReviewError } from '../../../services/review.service';
import {
  AnnotationError,
  deleteAnnotation,
  listAnnotations,
  putAnnotation,
} from '../../../services/annotations/annotation.service';
import {
  UUID_V4,
  parseExpectedRevision,
  parseIdempotencyKey,
} from '../../../services/annotations/annotation-representation';

const tags = [Tags.PATIENTS];
const security = getKeycloakSecurity();
const responses = { ...unauthorizedResponse, ...defaultResponses };
/** A fresh object per response: the Response implementation adds to it. */
const privateHeaders = (): Record<string, string> => ({
  'Cache-Control': 'private, no-store',
  Vary: 'Authorization',
});

/** The one 404 of this API: identical for every reason (F6). */
const notFoundError = () =>
  new HTTPError(404, 'Not found', privateHeaders(), {
    code: 'NOT_FOUND',
    message: 'Not found.',
  });
const invalidRequest = () =>
  new HTTPError(400, 'Invalid request', privateHeaders(), {
    code: 'INVALID_REQUEST',
    message: 'Invalid request.',
  });

/** Maps service, #99 resolver and review-freeze errors to HTTP responses. */
const run = async <T>(action: () => Promise<T>) => {
  try {
    return await action();
  } catch (error) {
    if (error instanceof AnnotationError) {
      if (error.status === 404) throw notFoundError();
      throw new HTTPError(
        error.status,
        error.status === 409 ? 'Conflict' : error.status === 410 ? 'Gone' : 'Invalid request',
        privateHeaders(),
        {
          code: error.code,
          message: error.code,
          ...(error.current ? { current: error.current } : {}),
        }
      );
    }
    if (error instanceof ReviewError) {
      // #99 scope refusals (SERIES_NOT_FOUND etc.) become the uniform 404;
      // REVIEW_FROZEN / REVIEW_LOCKED keep #99's codes (not committed).
      if (error.status === 404) throw notFoundError();
      throw getReviewHttpError(error);
    }
    if (error instanceof HTTPError && error.status === 404) throw notFoundError();
    throw error;
  }
};

/** Annotation id and Idempotency-Key: lowercase UUIDv4; If-Match: "<revision>". */
const writeHeaders = (
  request: { headers: Headers },
  annotationId: string,
  minRevision: number
) => {
  const mutationId = parseIdempotencyKey(request.headers.get('idempotency-key'));
  const expected = parseExpectedRevision(request.headers.get('if-match'));
  if (
    !UUID_V4.test(annotationId) ||
    !mutationId ||
    expected === null ||
    expected < minRevision
  )
    throw invalidRequest();
  return { mutationId, expected };
};

router
  .route({
    method: 'GET',
    path: apiRoutes.projectSeriesAnnotations,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectSeriesAnnotationsParamsSchema },
      responses: { 200: ProjectAnnotationListResponseSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectClinicalReviewer(ctx as Ctx);
      const result = await run(() => listAnnotations(ctx as Ctx, request.params));
      return Response.json(result, { status: 200, headers: privateHeaders() });
    },
  })
  .route({
    method: 'PUT',
    path: apiRoutes.projectAnnotation,
    tags,
    ...security,
    schemas: {
      request: {
        params: ProjectAnnotationParamsSchema,
        json: ProjectAnnotationPutBodySchema,
      },
      responses: {
        200: ProjectAnnotationWriteResponseSchema,
        201: ProjectAnnotationWriteResponseSchema,
        ...responses,
      },
    },
    async handler(request, ctx) {
      requireProjectClinicalReviewer(ctx as Ctx);
      const { annotationId, ...scope } = request.params;
      const { mutationId, expected } = writeHeaders(request, annotationId, 0);
      const body = await readJsonBody(request);
      if (
        !Value.Check(ProjectAnnotationPutBodySchema, body) ||
        !UUID_V4.test(body.patientImageId)
      )
        throw invalidRequest();
      const result = await run(() =>
        putAnnotation(ctx as Ctx, scope, annotationId, mutationId, expected, body)
      );
      return result.status === 201
        ? Response.json(result.body, { status: 201, headers: privateHeaders() })
        : Response.json(result.body, { status: 200, headers: privateHeaders() });
    },
  })
  .route({
    method: 'DELETE',
    path: apiRoutes.projectAnnotation,
    tags,
    ...security,
    schemas: {
      request: { params: ProjectAnnotationParamsSchema },
      responses: { 200: ProjectAnnotationWriteResponseSchema, ...responses },
    },
    async handler(request, ctx) {
      requireProjectClinicalReviewer(ctx as Ctx);
      const { annotationId, ...scope } = request.params;
      const { mutationId, expected } = writeHeaders(request, annotationId, 1);
      const result = await run(() =>
        deleteAnnotation(ctx as Ctx, scope, annotationId, mutationId, expected)
      );
      // A delete key is only ever recorded with 200 (a key first used for a
      // create has another request digest: 422 MUTATION_ID_REUSED).
      return Response.json(result.body, { status: 200, headers: privateHeaders() });
    },
  });
