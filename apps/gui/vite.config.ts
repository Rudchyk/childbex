/// <reference types='vitest' />
import { defineConfig, PluginOption, loadEnv, normalizePath } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import legacy from '@vitejs/plugin-legacy';

type Robots = 'allow' | 'disallow' | undefined;

function robotsTxtPlugin(isProd: boolean, robots?: Robots): PluginOption {
  console.log('ROBOTS', robots);
  console.log('isProd', isProd);
  const buildSource = (allow: boolean) =>
    // production: allow all  | development: disallow all
    `User-agent: *\nDisallow:${allow ? '' : ' /'}\n`;

  if (isProd) {
    return {
      name: 'robots-txt',
      apply: 'build',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'robots.txt',
          source: buildSource(robots === 'allow'),
        });
      },
    };
  }
  return {
    name: 'robots-txt',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/robots.txt') {
          res.setHeader('Content-Type', 'text/plain');
          res.end(buildSource(robots === 'allow'));
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  if (
    env.VITE_CHILDBEX_API_MODE !== undefined &&
    !['LEGACY', 'PROJECT_SCOPED'].includes(env.VITE_CHILDBEX_API_MODE)
  ) {
    throw new Error('Invalid VITE_CHILDBEX_API_MODE');
  }
  if (
    env.VITE_CHILDBEX_ANNOTATION_PERSISTENCE !== undefined &&
    !['ENABLED', 'DISABLED'].includes(env.VITE_CHILDBEX_ANNOTATION_PERSISTENCE)
  ) {
    throw new Error('Invalid VITE_CHILDBEX_ANNOTATION_PERSISTENCE');
  }
  console.log('🚀 ~ baseUrl:', env.VITE_PUBLIC_API);
  return {
    root: __dirname,
    cacheDir: '../../node_modules/.vite/apps/gui',
    define: {
      'process.env.VITE_CHILDBEX_API_MODE': JSON.stringify(
        env.VITE_CHILDBEX_API_MODE ?? 'LEGACY'
      ),
      'process.env.VITE_CHILDBEX_ANNOTATION_PERSISTENCE': JSON.stringify(
        env.VITE_CHILDBEX_ANNOTATION_PERSISTENCE ?? 'DISABLED'
      ),
      'process.env.VITE_PUBLIC_API': JSON.stringify(env.VITE_PUBLIC_API || ''),
    },
    server: {
      port: 4201,
      host: 'localhost',
      proxy: {
        '/api': `http://localhost:${process.env.PORT}`,
        '/metrics': `http://localhost:${process.env.PORT}`,
        '/test': `http://localhost:${process.env.PORT}`,
        '/assets': {
          target: `http://localhost:${process.env.PORT}`,
          // dwv's decoder workers are served by Vite itself (static copy).
          bypass: (req) =>
            req.url?.startsWith('/assets/workers/') ? req.url : undefined,
        },
      },
    },
    preview: {
      port: 4201,
      host: 'localhost',
    },
    plugins: [
      react(),
      legacy({
        targets: ['defaults', 'not IE 11'],
        polyfills: ['es/object/has-own'],
        modernPolyfills: ['es/object/has-own'],
      }),
      robotsTxtPlugin(mode === 'production', env.VITE_ROBOTS as Robots),
      viteStaticCopy({
        targets: [
          {
            src: normalizePath(
              path.resolve(__dirname, 'src/assets/manifest.json')
            ),
            dest: '.',
          },
          // dwv decodes compressed transfer syntaxes (JPEG baseline /
          // lossless, JPEG 2000, RLE) in web workers it loads from
          // `assets/workers/` relative to the document base (`<base href="/">`).
          // Not bundled by Vite: without this copy those images fail to load.
          {
            src: normalizePath(
              path.resolve(
                __dirname,
                '../../node_modules/dwv/dist/assets/workers/*.worker.min.js'
              )
            ),
            dest: 'assets/workers',
          },
        ],
      }),
    ],
    // Uncomment this if you are using workers.
    // worker: {
    //  plugins: [ nxViteTsPaths() ],
    // },
    build: {
      outDir: '../../dist/apps/gui',
      emptyOutDir: true,
      reportCompressedSize: true,
      commonjsOptions: {
        transformMixedEsModules: true,
      },
    },
  };
});
