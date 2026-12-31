/**
 * Issue #114: who owns work that is not saved yet and lives only in this
 * tab's memory. The sign-in code uses it to never leave the page by itself
 * while there is any, and to let only its owner continue with it. It knows
 * owners (token `sub`), never content.
 */
export interface UnsavedWorkSource {
  /** The owner of every unsaved item now, including one whose save is still in progress. */
  subjects(): Iterable<string>;
  /** Gives everything unsaved up. Called only after the user confirmed it. */
  discard(): void;
}

const sources = new Set<UnsavedWorkSource>();

export const registerUnsavedWork = (source: UnsavedWorkSource) => {
  sources.add(source);
  return () => {
    sources.delete(source);
  };
};

export const unsavedWorkSubjects = (): Set<string> =>
  new Set([...sources].flatMap((source) => [...source.subjects()]));

export const discardUnsavedWork = () => {
  for (const source of [...sources]) source.discard();
};
