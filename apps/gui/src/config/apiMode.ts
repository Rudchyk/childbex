/** Must be deployed together with the backend CHILDBEX_API_MODE. */
export type GuiApiMode = 'LEGACY' | 'PROJECT_SCOPED';

export const parseGuiApiMode = (value: string | undefined): GuiApiMode => {
  if (value === undefined || value === 'LEGACY') return 'LEGACY';
  if (value === 'PROJECT_SCOPED') return value;
  throw new Error('Invalid VITE_CHILDBEX_API_MODE');
};

// Vite replaces this expression at build time; Jest can exercise the same parser.
export const guiApiMode = parseGuiApiMode(process.env.VITE_CHILDBEX_API_MODE);
