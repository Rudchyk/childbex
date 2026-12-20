import type { RequestHandler } from 'express';

export const API_MODE_ENV = 'CHILDBEX_API_MODE';
export type ApiMode = 'LEGACY' | 'PROJECT_SCOPED';

/**
 * Issue #85 (Blind Review, Phase 85.2, OD-1/OD-7): Blind Review is guaranteed
 * only in PROJECT_SCOPED mode, where every legacy clinical route returns 410.
 * A deployment that requires Blind Review sets CHILDBEX_BLIND_REVIEW=REQUIRED;
 * the server then refuses to start in LEGACY mode, and CHILDBEX_API_MODE must
 * be set explicitly (no silent fallback to the LEGACY default). Unset means
 * NOT_REQUIRED: the existing behaviour, including the LEGACY default for
 * non-clinical development. Any other value fails startup.
 *
 * This is a startup configuration guard only. It does not by itself make a
 * clinical activation irreversible; durable activation and rollback
 * enforcement belong to the later #85 phases.
 */
export const BLIND_REVIEW_ENV = 'CHILDBEX_BLIND_REVIEW';
export type BlindReviewRequirement = 'REQUIRED' | 'NOT_REQUIRED';

export const readBlindReviewRequirement = (
  value = process.env[BLIND_REVIEW_ENV]
): BlindReviewRequirement => {
  if (value === undefined) return 'NOT_REQUIRED';
  if (value === 'REQUIRED' || value === 'NOT_REQUIRED') return value;
  throw new Error(`${BLIND_REVIEW_ENV} must be REQUIRED or NOT_REQUIRED.`);
};

/** Fails when Blind Review is required and the mode is not PROJECT_SCOPED. */
export const assertClinicalMode = (
  mode: ApiMode,
  requirement: BlindReviewRequirement = readBlindReviewRequirement()
): ApiMode => {
  if (requirement === 'REQUIRED' && mode !== 'PROJECT_SCOPED')
    throw new Error(
      `${BLIND_REVIEW_ENV}=REQUIRED needs ${API_MODE_ENV}=PROJECT_SCOPED; LEGACY discloses peer review evidence.`
    );
  return mode;
};

/** Read once while building the server; invalid explicit values fail startup. */
export const readApiMode = (
  value = process.env[API_MODE_ENV],
  blindReview = process.env[BLIND_REVIEW_ENV]
): ApiMode => {
  const requirement = readBlindReviewRequirement(blindReview);
  if (value === undefined) {
    if (requirement === 'REQUIRED')
      throw new Error(
        `${API_MODE_ENV} must be set to PROJECT_SCOPED when ${BLIND_REVIEW_ENV}=REQUIRED; it does not default to LEGACY.`
      );
    return 'LEGACY';
  }
  if (value !== 'LEGACY' && value !== 'PROJECT_SCOPED')
    throw new Error(`${API_MODE_ENV} must be LEGACY or PROJECT_SCOPED.`);
  return assertClinicalMode(value, requirement);
};

export type ApiRouteScope = 'legacy' | 'project' | 'shared';

/** Exhaustive classification of the registered clinical/archive families. */
export const apiRouteScope = (path: string): ApiRouteScope => {
  if (path === '/projects' || path.startsWith('/projects/')) return 'project';
  if (
    path === '/review/freeze' ||
    path === '/review/unfreeze' ||
    path === '/security/config' ||
    path === '/security/verify' ||
    path === '/llm/health'
  )
    return 'shared';
  // A newly registered route remains unavailable in project mode until it is
  // deliberately classified. No unscoped clinical path can fail open.
  return 'legacy';
};

export const apiModeGate =
  (mode: ApiMode, scope: ApiRouteScope): RequestHandler =>
  (_request, response, next) => {
    if (
      (mode === 'LEGACY' && scope === 'project') ||
      (mode === 'PROJECT_SCOPED' && scope === 'legacy')
    ) {
      response.setHeader('Cache-Control', 'private, no-store');
      response.status(410).json({
        code: 'API_MODE_RETIRED',
        message: 'This API route is unavailable in the current clinical mode.',
      });
      return;
    }
    next();
  };
