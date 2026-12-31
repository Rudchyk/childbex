/**
 * Issue #81: the client side of the implemented annotation API contract
 * (DESIGN-81.md §6–§7, as implemented in Phases 81.2a–81.2c and amended by
 * the 81.2d client decision).
 *
 *   GET    /projects/:p/patients/:pt/series/:s/annotations
 *   PUT    /projects/:p/patients/:pt/studies/:st/series/:s/annotations/:id
 *   DELETE /projects/:p/patients/:pt/studies/:st/series/:s/annotations/:id
 *   Writes: `Idempotency-Key: <lowercase UUIDv4>`, `If-Match: "<expected revision>"`.
 *   Errors: `{ code, message, current? }`.
 *
 * Outcome classes (§7.3):
 * - committed: a 2xx whose body is the contract body AND is consistent with
 *   the attempt (the applied revision follows from the expected revision);
 * - not committed: a code the server produces only after its idempotency
 *   lookup found nothing committed for the key, with that code's status;
 * - unknown: everything else, including REVIEW_FROZEN, REVIEW_LOCKED and
 *   MUTATION_OUTCOME_UNKNOWN (81.2d: the attempt keeps its key and body),
 *   network errors, timeouts, 401/403/404, 5xx and malformed bodies.
 *
 * This supersedes the 81.1.1 spike contract (`spike/lib/apiContract.mjs`),
 * which still lists the maintenance codes as not committed.
 */
import {
  validateRepresentation,
  type AnnotationRepresentation,
} from './representation';
import {
  CALIBRATION_BASIS,
  deepFreeze,
  isFingerprint,
  isObject,
  isSha256,
  isUuid,
  sameJson,
} from './util';

/** The request scope of one queue; every attempt carries it (F3). */
export interface AnnotationScope {
  readonly projectId: string;
  readonly patientId: string;
  readonly studyId: string;
  readonly seriesId: string;
}

/** The body of a PUT, without the headers. */
export interface AnnotationPayload {
  readonly patientImageId: string;
  readonly imageSha256: string;
  readonly imageFingerprint: string;
  readonly representation: AnnotationRepresentation;
  /** Descriptive audit value only (never a measurement); omitted when undefined. */
  readonly calibrationBasis?: string | null;
}

/**
 * One immutable request. Built once; a retry of an unknown outcome sends
 * exactly this object again: the same key, expected revision, scope,
 * subject and body bytes.
 */
export interface Attempt {
  readonly annotationId: string;
  readonly mutationId: string;
  readonly op: 'put' | 'delete';
  readonly expectedRevision: number;
  readonly payload: AnnotationPayload | null;
  /** The exact JSON body sent (null for DELETE). */
  readonly body: string | null;
  readonly scope: AnnotationScope;
  /** The user (token `sub`) the attempt was made for; never sent with another user's token. */
  readonly subject: string;
}

/** A row as the server shows it (`current`, list items). */
export interface AnnotationView {
  readonly id: string;
  readonly revision: number;
  readonly deleted: boolean;
  readonly purged: boolean;
  readonly patientImageId: string;
  readonly imageSha256: string;
  readonly imageFingerprint: string;
  readonly calibrationBasis: string | null;
  /** null for a tombstone. */
  readonly representation: AnnotationRepresentation | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type WriteAction = 'created' | 'updated' | 'deleted' | 'restored' | 'unchanged';

/** A validated 2xx write body: what THIS request applied, and the row now. */
export interface WriteResponse {
  readonly id: string;
  /** The revision this request applied (the acknowledgement). */
  readonly revision: number;
  readonly deleted: boolean;
  readonly action: WriteAction;
  readonly replayed: boolean;
  /** The row now; its revision may be later than the applied one (F2). */
  readonly current: AnnotationView;
}

/** Codes that prove "not committed", with the only status that carries each. */
export const NOT_COMMITTED_STATUS: Readonly<Record<string, number>> = Object.freeze({
  INVALID_REQUEST: 400,
  REVISION_CONFLICT: 409,
  IMAGE_VERSION_MISMATCH: 409,
  IMAGE_CHANGED: 409,
  IMAGE_BINDING_IMMUTABLE: 409,
  ANNOTATION_KIND_IMMUTABLE: 409,
  /** Only if the optional project dataset freeze is ever enabled (OD-7). */
  PROJECT_FROZEN: 409,
  ANNOTATION_PURGED: 410,
  MUTATION_ID_REUSED: 422,
  IMAGE_NOT_ANNOTATABLE: 422,
  IMAGE_IDENTITY_MISMATCH: 422,
  /** A prefix: `INVALID_ANNOTATION:<validator code>`. */
  INVALID_ANNOTATION: 422,
});
export const NOT_COMMITTED_CODES = Object.freeze(Object.keys(NOT_COMMITTED_STATUS));

/**
 * 81.2d: refusals after which the SAME attempt (key and body) must be kept
 * and retried later. They prove only that this request wrote nothing; an
 * earlier request with the same key may still commit.
 */
export const SAME_ATTEMPT_CODES = Object.freeze([
  'REVIEW_FROZEN',
  'REVIEW_LOCKED',
  'MUTATION_OUTCOME_UNKNOWN',
] as const);
/** Maintenance (freeze or snapshot lock): shown as "saving paused". */
export const PAUSED_CODES = Object.freeze(['REVIEW_FROZEN', 'REVIEW_LOCKED'] as const);
/** The image file is not the one the annotation belongs to: reload. */
export const IMAGE_VERSION_CODES = Object.freeze(['IMAGE_VERSION_MISMATCH', 'IMAGE_CHANGED'] as const);

const ACTIONS: readonly WriteAction[] = ['created', 'updated', 'deleted', 'restored', 'unchanged'];
/** A server code worth reporting (bounded; never an arbitrary string). */
const REPORTABLE_CODE = /^[A-Z][A-Z_]{0,63}(:[A-Za-z]{1,32})?$/;

/** Validates a server view strictly; a frozen copy of the known fields, or null. */
export const parseAnnotationView = (value: unknown): AnnotationView | null => {
  if (!isObject(value)) return null;
  const v = value;
  if (
    !isUuid(v.id) ||
    !Number.isInteger(v.revision) ||
    (v.revision as number) < 1 ||
    typeof v.deleted !== 'boolean' ||
    typeof v.purged !== 'boolean' ||
    (v.purged && !v.deleted) ||
    !isUuid(v.patientImageId) ||
    !isSha256(v.imageSha256) ||
    !isFingerprint(v.imageFingerprint) ||
    !(v.calibrationBasis === null || (typeof v.calibrationBasis === 'string' && CALIBRATION_BASIS.test(v.calibrationBasis))) ||
    typeof v.createdAt !== 'string' ||
    typeof v.updatedAt !== 'string'
  )
    return null;
  let representation: AnnotationRepresentation | null = null;
  if (v.deleted) {
    if (v.representation !== null) return null;
  } else {
    const valid = validateRepresentation(v.representation);
    if (!valid.ok) return null;
    representation = structuredClone(valid.value);
  }
  return deepFreeze({
    id: v.id,
    revision: v.revision as number,
    deleted: v.deleted,
    purged: v.purged,
    patientImageId: v.patientImageId,
    imageSha256: v.imageSha256,
    imageFingerprint: v.imageFingerprint,
    calibrationBasis: v.calibrationBasis as string | null,
    representation,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  });
};

/** The server stores an absent calibration basis as null. */
export const normalizedCalibrationBasis = (value: unknown) => (value === undefined ? null : value);

/**
 * F19: the one payload equality, used for the applied response, the later
 * current state, acknowledged states and hydration: the image id, the file
 * SHA-256, the image fingerprint, the normalized calibration basis and the
 * representation (canonical JSON), exactly as the server compares them.
 */
export const samePayload = (
  a: Partial<Record<keyof AnnotationPayload, unknown>> | null | undefined,
  b: Partial<Record<keyof AnnotationPayload, unknown>> | null | undefined
) =>
  !!a &&
  !!b &&
  a.patientImageId === b.patientImageId &&
  a.imageSha256 === b.imageSha256 &&
  a.imageFingerprint === b.imageFingerprint &&
  normalizedCalibrationBasis(a.calibrationBasis) === normalizedCalibrationBasis(b.calibrationBasis) &&
  a.representation !== undefined &&
  sameJson(a.representation, b.representation);

/** The payload a live server view stands for (null for a tombstone). */
export const payloadOfView = (view: AnnotationView): AnnotationPayload | null =>
  view.deleted || !view.representation
    ? null
    : {
        patientImageId: view.patientImageId,
        imageSha256: view.imageSha256,
        imageFingerprint: view.imageFingerprint,
        calibrationBasis: view.calibrationBasis,
        representation: view.representation,
      };

/** True when the server state is exactly the payload (every field of `samePayload`). */
export const viewMatchesPayload = (view: AnnotationView, payload: AnnotationPayload) =>
  !view.deleted && samePayload(payloadOfView(view), payload);

/**
 * Validates a 2xx body against the attempt it answers. The APPLIED revision
 * is checked against the attempt's expected revision; the CURRENT revision
 * separately (it may be later, never earlier). Anything inconsistent is
 * null: the outcome is then unknown, never "saved".
 */
export const parseWriteResponse = (
  attempt: Attempt,
  status: number,
  body: unknown
): WriteResponse | null => {
  if (!isObject(body)) return null;
  const { id, revision, deleted, action, replayed } = body;
  if (
    id !== attempt.annotationId ||
    !Number.isInteger(revision) ||
    typeof deleted !== 'boolean' ||
    typeof replayed !== 'boolean' ||
    !ACTIONS.includes(action as WriteAction)
  )
    return null;
  const applied = revision as number;
  const E = attempt.expectedRevision;
  // The applied outcome follows from the request (a replay records the same one).
  const consistent =
    attempt.op === 'put'
      ? !deleted &&
        ((action === 'created' && E === 0 && applied === 1) ||
          ((action === 'updated' || action === 'restored') && E >= 1 && applied === E + 1) ||
          (action === 'unchanged' && E >= 1 && applied === E))
      : deleted &&
        ((action === 'deleted' && E >= 1 && applied === E + 1) ||
          (action === 'unchanged' && E >= 1 && applied === E));
  if (!consistent || (status === 201) !== (action === 'created') || (status !== 200 && status !== 201))
    return null;
  const current = parseAnnotationView(body.current);
  if (!current || current.id !== attempt.annotationId || current.revision < applied) return null;
  if (current.revision === applied) {
    // The row is still exactly this request's result.
    if (current.deleted !== deleted) return null;
    if (attempt.op === 'put' && (!attempt.payload || !viewMatchesPayload(current, attempt.payload)))
      return null;
  }
  return deepFreeze({
    id: attempt.annotationId,
    revision: applied,
    deleted,
    action: action as WriteAction,
    replayed,
    current,
  });
};

/** What the transport learned about one attempt. */
export type SendResult =
  | { kind: 'committed'; status: 200 | 201; response: WriteResponse }
  | { kind: 'notCommitted'; status: number; code: string; current: AnnotationView | null }
  | { kind: 'unknown'; status: number | null; code: string }
  /**
   * Never left the client: the signed-in user is not the attempt's (81.3
   * safety rule), or the queue was discarded before the request started (F16).
   */
  | { kind: 'notSent'; code: 'SESSION_CHANGED' | 'QUEUE_DISCARDED' };

/** The raw result of one HTTP exchange. */
export type HttpResult =
  | { kind: 'response'; status: number; body: unknown }
  | { kind: 'failed'; code: 'NETWORK' | 'TIMEOUT' };

const baseCode = (code: unknown) =>
  typeof code === 'string' && REPORTABLE_CODE.test(code) ? code : null;

/** Classifies the answer to an attempt (§7.3). Only a consistent contract body is "committed". */
export const classifyWriteResult = (attempt: Attempt, result: HttpResult): SendResult => {
  if (result.kind === 'failed') return { kind: 'unknown', status: null, code: result.code };
  const { status, body } = result;
  if (status === 200 || status === 201) {
    const response = parseWriteResponse(attempt, status, body);
    return response
      ? { kind: 'committed', status, response }
      : { kind: 'unknown', status, code: 'MALFORMED_RESPONSE' };
  }
  const code = isObject(body) ? baseCode(body.code) : null;
  const name = code?.split(':')[0];
  const isInvalidAnnotation = name === 'INVALID_ANNOTATION' && code !== name;
  if (
    code &&
    name &&
    Object.prototype.hasOwnProperty.call(NOT_COMMITTED_STATUS, name) &&
    NOT_COMMITTED_STATUS[name] === status &&
    (name !== 'INVALID_ANNOTATION' || isInvalidAnnotation)
  ) {
    const current =
      name === 'REVISION_CONFLICT' && isObject(body) ? parseAnnotationView(body.current) : null;
    return {
      kind: 'notCommitted',
      status,
      code,
      current: current && current.id === attempt.annotationId ? current : null,
    };
  }
  // A definite code with another status is not that refusal: report the status only.
  const definite = !!name && Object.prototype.hasOwnProperty.call(NOT_COMMITTED_STATUS, name);
  return { kind: 'unknown', status, code: code && !definite ? code : `HTTP_${status}` };
};
