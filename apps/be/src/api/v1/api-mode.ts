import type { RequestHandler } from 'express';

export const API_MODE_ENV = 'CHILDBEX_API_MODE';
export type ApiMode = 'LEGACY' | 'PROJECT_SCOPED';

/** Read once while building the server; invalid explicit values fail startup. */
export const readApiMode = (value = process.env[API_MODE_ENV]): ApiMode => {
  if (value === undefined) return 'LEGACY';
  if (value === 'LEGACY' || value === 'PROJECT_SCOPED') return value;
  throw new Error(`${API_MODE_ENV} must be LEGACY or PROJECT_SCOPED.`);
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
