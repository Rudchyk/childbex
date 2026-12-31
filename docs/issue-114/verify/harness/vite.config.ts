// Issue #114: the GUI's own build configuration, with the test page as entry.
import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vite';
import gui from '../../../../apps/gui/vite.config';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig(async (env) =>
  mergeConfig(await gui(env), {
    root: at('.'),
    publicDir: at('../../../../apps/gui/public'),
    build: { outDir: at('../../../../dist/114/harness') },
  })
);
