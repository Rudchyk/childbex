/** Test-only selection of a complete canonical migration history or a named prefix. */
import { migrations, type Migration } from '../migrations';

export type TestMigrationSelection =
  | { mode: 'full' }
  | { mode: 'through'; name: string };

export const selectTestMigrations = (
  selection: TestMigrationSelection
): Migration[] => {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection))
    throw Error('Explicit migration selection is required');
  if (selection.mode === 'full') {
    if (Object.keys(selection).length !== 1)
      throw Error('Ambiguous full migration selection');
    return [...migrations];
  }
  if (
    selection.mode !== 'through' ||
    Object.keys(selection).length !== 2 ||
    typeof selection.name !== 'string' ||
    !/^\d{12}-[a-z0-9-]+$/.test(selection.name)
  )
    throw Error('Invalid historical migration selection');
  const matches = migrations.flatMap((migration, index) =>
    migration.name === selection.name ? [index] : []
  );
  if (matches.length !== 1)
    throw Error('Unknown or ambiguous historical migration identifier');
  return migrations.slice(0, matches[0] + 1);
};
