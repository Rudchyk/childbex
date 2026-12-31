/**
 * Issue #81 (DESIGN-81.md §13, F24): whether the project review Viewer stores
 * annotations. Independent of `VITE_CHILDBEX_API_MODE`: switching it off rolls
 * back annotation persistence only. Off unless a deployment enables it, and
 * never used by the public `/dwv`, the read-only or the legacy Viewer.
 */
export type AnnotationPersistenceMode = 'ENABLED' | 'DISABLED';

export const parseAnnotationPersistence = (
  value: string | undefined
): AnnotationPersistenceMode => {
  if (value === undefined || value === 'DISABLED') return 'DISABLED';
  if (value === 'ENABLED') return value;
  throw new Error('Invalid VITE_CHILDBEX_ANNOTATION_PERSISTENCE');
};

// Vite replaces the expression at build time (and refuses any other value).
export const isAnnotationPersistenceEnabled = () =>
  parseAnnotationPersistence(
    process.env.VITE_CHILDBEX_ANNOTATION_PERSISTENCE
  ) === 'ENABLED';
