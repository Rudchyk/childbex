import { parseAnnotationPersistence } from './annotationPersistence';

describe('annotation persistence switch (#81, F24)', () => {
  it('is off unless it is enabled explicitly', () => {
    expect(parseAnnotationPersistence(undefined)).toBe('DISABLED');
    expect(parseAnnotationPersistence('DISABLED')).toBe('DISABLED');
    expect(parseAnnotationPersistence('ENABLED')).toBe('ENABLED');
  });
  it.each(['', 'true', 'enabled', 'PROJECT_SCOPED'])('refuses %p', (value) => {
    expect(() => parseAnnotationPersistence(value)).toThrow(
      'Invalid VITE_CHILDBEX_ANNOTATION_PERSISTENCE'
    );
  });
});
