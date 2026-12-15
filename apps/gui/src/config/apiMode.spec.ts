import { parseGuiApiMode } from './apiMode';

describe('explicit GUI clinical API mode', () => {
  it('preserves legacy as the default', () => {
    expect(parseGuiApiMode(undefined)).toBe('LEGACY');
    expect(parseGuiApiMode('LEGACY')).toBe('LEGACY');
  });
  it('accepts only explicit project mode', () => {
    expect(parseGuiApiMode('PROJECT_SCOPED')).toBe('PROJECT_SCOPED');
    expect(() => parseGuiApiMode('auto')).toThrow(
      'Invalid VITE_CHILDBEX_API_MODE'
    );
    expect(() => parseGuiApiMode('')).toThrow('Invalid VITE_CHILDBEX_API_MODE');
  });
});
