import { HTTPError } from 'fets';
import type { ArchiveError } from '../../../services/archive/archive.errors';
import type { UploadSessionError } from '../../../services/upload-sessions/upload-session.errors';
import type { ReviewError } from '../../../services/review.service';
import type { DatasetSnapshotError } from '../../../services/dataset-snapshot/snapshot.service';

export const getSecurityServiceUnavailableError = () =>
  new HTTPError(
    503,
    'Service Unavailable',
    {},
    {
      message: 'Security service is not initialized',
    }
  );

export const getUnauthorizedError = () =>
  new HTTPError(
    401,
    'Unauthorized',
    {},
    {
      message: 'Authorization Required',
    }
  );

export const getNotFoundError = (name?: string) =>
  new HTTPError(
    404,
    'Not found',
    {},
    {
      message: `Not found. This ${name ?? 'resource'} does not exist.`,
    }
  );

export const getInternalServerRequestError = (msg?: string) =>
  new HTTPError(
    500,
    'Internal Server Error',
    {},
    {
      message: msg ?? 'Internal Server Error',
    }
  );

export const getPayloadTooLargeError = (msg?: string, code?: string) =>
  new HTTPError(
    413,
    'Payload Too Large',
    {},
    {
      message: msg ?? 'The request payload is too large.',
      code,
    }
  );

/** Maps an archive validation error to a client-safe HTTP error. */
export const getArchiveHttpError = (error: ArchiveError) => {
  const details = { message: error.message, code: error.code };
  switch (error.code) {
    case 'UPLOAD_TOO_LARGE':
    case 'LIMIT_EXCEEDED':
      return getPayloadTooLargeError(error.message, error.code);
    case 'EXTRACTION_FAILED':
      return new HTTPError(500, 'Internal Server Error', {}, details);
    default:
      return new HTTPError(400, 'Invalid request', {}, details);
  }
};

/** Maps an upload session error to a client-safe HTTP error. */
export const getUploadSessionHttpError = (error: UploadSessionError) =>
  new HTTPError(
    error.status,
    error.name,
    {},
    {
      message: error.message,
      code: error.code,
      ...(error.details ?? {}),
    }
  );

/** Maps a review error to a client-safe HTTP error (409 REVIEW_FROZEN, ...). */
export const getReviewHttpError = (error: ReviewError) =>
  new HTTPError(
    error.status,
    error.status === 404
      ? 'Not found'
      : error.status === 409
        ? 'Conflict'
        : error.status === 428
          ? 'Precondition required'
          : 'Invalid request',
    {},
    { message: error.message, code: error.code }
  );

/** Maps a dataset snapshot error to a client-safe HTTP error (ids / names only). */
export const getDatasetSnapshotHttpError = (error: DatasetSnapshotError) =>
  new HTTPError(
    error.status,
    error.status === 404
      ? 'Not found'
      : error.status === 409
        ? 'Conflict'
        : error.status === 422
          ? 'Unprocessable'
          : 'Invalid request',
    {},
    { message: error.message, code: error.code, ...(error.details ?? {}) }
  );

/**
 * The JSON request body, or null when there is none (or it is `{}`, or it
 * is not JSON). An empty body is never read: behind express.json() reading
 * it would wait forever.
 */
export const readJsonBody = async (request: {
  headers: Headers;
  json(): Promise<unknown>;
}): Promise<unknown> => {
  const contentLength = request.headers.get('content-length');
  if (!contentLength || +contentLength <= 2) return null;
  return request.json().catch(() => null);
};

export const getInvalidRequestError = (msg?: string) =>
  new HTTPError(
    400,
    'Invalid request',
    {},
    {
      message:
        msg ??
        'Invalid request. The request parameters are incorrect or missing.',
    }
  );
