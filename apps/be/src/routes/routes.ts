import { Router } from 'express';
import type { Express, RequestHandler } from 'express';
import express from 'express';
import path from 'path';
import { testController } from '../controllers';
import { basicAuthValidator } from '../validators';
import {
  metricsController,
  metricsRoute,
} from '../services/prometheus.service';
import { logger } from '../services/logger.service';
import { apiRoute } from '@libs/constants';
import { readUploadSessionConfig } from '../services/upload-sessions/upload-session.config';
import { mayServePublicPath } from '../services/upload-sessions/upload-storage-boundary';

export const serverRoutes = {
  metrics: metricsRoute,
  test: '/test',
  assets: '/assets',
  boom: '/boom',
  uploads: '/uploads',
};

/** Keep the startup privacy check and static serving on the same paths. */
export const getPublicStaticRoots = () => ({
  clientDir: path.join(__dirname, process.env.GUI_DIR || '../gui'),
  oauthDir: path.join(__dirname, 'html', 'oauth2-redirect'),
  assetsDir: path.join(__dirname, 'assets'),
});

const guardedStatic = (
  publicRoot: string,
  storageRoot: string,
  directoryIndex = true
): RequestHandler => {
  const serve = express.static(
    publicRoot,
    directoryIndex ? undefined : { index: false }
  );
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      serve(req, res, next);
      return;
    }
    void mayServePublicPath(publicRoot, req.path, storageRoot, directoryIndex)
      .then((safe) => {
        if (!safe) {
          res.status(404).end();
          return;
        }
        serve(req, res, next);
      })
      .catch(next);
  };
};

export const setupRoutes = (
  app: Express,
  staticRoots = getPublicStaticRoots(),
  storageRoot = readUploadSessionConfig().rootDir
) => {
  const router = Router();
  const { clientDir, oauthDir, assetsDir } = staticRoots;
  logger.debug({ clientDir });
  // Image files are never served statically (DICOM headers contain PHI):
  // only via the authenticated patient image file API route. An explicit
  // 404 keeps old links from falling through to the SPA index.html.
  router.use(serverRoutes.uploads, (_req, res) => {
    res.status(404).json({ message: 'Not found.' });
  });
  router.use(apiRoute, guardedStatic(oauthDir, storageRoot));
  // Keep every remaining API request out of the GUI static and SPA handlers.
  // The authenticated API router is registered after this router.
  router.use(apiRoute, (_req, _res, next) => next('router'));
  router.use(guardedStatic(clientDir, storageRoot, false));
  router.use(serverRoutes.assets, guardedStatic(assetsDir, storageRoot));
  router.get('*', (req, res, next) => {
    if (
      req.path.startsWith(apiRoute) ||
      req.path.startsWith(serverRoutes.assets) ||
      [serverRoutes.test, serverRoutes.metrics, serverRoutes.boom].includes(
        req.path
      )
    ) {
      return next();
    }
    void mayServePublicPath(clientDir, '/index.html', storageRoot, false)
      .then((safe) => {
        if (!safe) {
          res.status(404).end();
          return;
        }
        res.sendFile(path.join(clientDir, 'index.html'));
      })
      .catch(next);
  });
  router.get(serverRoutes.test, basicAuthValidator, testController);
  router.get(serverRoutes.metrics, basicAuthValidator, metricsController);
  router.get(serverRoutes.boom, () => {
    throw new Error('💥BOOM💥');
  });

  app.use(router);
};
