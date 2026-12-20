import type { Express } from 'express';
import { apiDocRoute, apiRoute } from '@libs/constants';
import { basicAuthValidator } from '../../validators';
import { router } from './apiRouter';
import type { KeycloakType } from '../../services/security.service';
import { SecuritiesKeysEnum } from './lib/SecuritiesKeysEnum';
import {
  apiModeGate,
  apiRouteScope,
  assertClinicalMode,
  readApiMode,
  type ApiMode,
} from './api-mode';

import './routes/config.api.routes';
import './routes/llm.api.routes';
import './routes/patients.api.routes';
import './routes/review.api.routes';
// After the patient routes: /patients/slug/:slug takes precedence.
import './routes/hierarchy.api.routes';
import './routes/legacy-clusters.api.routes';
import './routes/dataset-snapshots.api.routes';
import './routes/upload-sessions.api.routes';

/**
 * Converts an OpenAPI path template (`/patients/{id}`), as produced by fets,
 * into an Express route path (`/patients/:id`). Without this, Express treats
 * `{id}` literally and security middleware never runs for parameterized routes.
 */
export const toExpressPath = (openApiPath: string) =>
  openApiPath.replace(/\{([^/{}]+)\}/g, ':$1');

export const setupAPIRoutes = (
  app: Express,
  keycloak: KeycloakType,
  mode: ApiMode = readApiMode()
) => {
  // Issue #85: also refuses a LEGACY mode passed in directly while Blind
  // Review is required (CHILDBEX_BLIND_REVIEW=REQUIRED); no route is added.
  assertClinicalMode(mode);
  Object.entries(router.openAPIDocument.paths || {}).forEach(
    ([path, methods]) => {
      if (path && methods) {
        Object.entries(methods).forEach(([key, props]) => {
          const hasBearerGuard =
            !Array.isArray(props) &&
            'security' in props &&
            Array.isArray(props.security) &&
            props.security.some(
              (item) =>
                Array.isArray(item[SecuritiesKeysEnum.KEYCLOAK]) ||
                Array.isArray(item[SecuritiesKeysEnum.KEYCLOAK_BEARER])
            );
          if (
            ['get', 'post', 'put', 'patch', 'delete'].includes(key) &&
            apiRouteScope(path) !== 'shared' &&
            !hasBearerGuard
          ) {
            throw new Error(
              `Clinical API operation requires authentication: ${key} ${path}`
            );
          }
          if (!Array.isArray(props) && 'security' in props && props.security) {
            const route = apiRoute + toExpressPath(path);
            const method = key.toLowerCase() as
              | 'get'
              | 'post'
              | 'put'
              | 'delete'
              | 'patch';
            const gate = apiModeGate(mode, apiRouteScope(path));

            props.security?.forEach((securityItem) => {
              if (Array.isArray(securityItem[SecuritiesKeysEnum.KEYCLOAK])) {
                app[method](
                  route,
                  keycloak.protect(
                    ...securityItem[SecuritiesKeysEnum.KEYCLOAK]
                  ),
                  gate
                );
              } else if (
                Array.isArray(securityItem[SecuritiesKeysEnum.KEYCLOAK_BEARER])
              ) {
                app[method](
                  route,
                  keycloak.protect(
                    ...securityItem[SecuritiesKeysEnum.KEYCLOAK_BEARER]
                  ),
                  gate
                );
              }
            });
          }
        });
      }
    }
  );

  app.use(apiRoute + apiDocRoute, basicAuthValidator);
  app.use(router);
  app.use(apiRoute, (_request, response) => {
    response.status(404).json({ code: 'NOT_FOUND', message: 'Not found.' });
  });
};
