/** @jest-environment node */
import { configureStore } from '@reduxjs/toolkit';
import {
  projectSessionKey,
  tokenClaims,
} from '../../../auth/projectCapabilities';

const jwt = (sub: string) =>
  `h.${Buffer.from(
    JSON.stringify({ sub, realm_access: { roles: ['user'] } })
  ).toString('base64url')}.s`;
const project = {
  id: '00000000-0000-4000-8000-000000000001',
  slug: 'synthetic-project',
  name: 'Synthetic Project',
  description: null,
  status: 'ACTIVE',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

describe('scoped project RTK Query cache', () => {
  it('uses the caller scope as cache identity and rejects a late old-session response', async () => {
    process.env.VITE_PUBLIC_API = 'https://example.invalid/api/v1';
    const { apiStore } = require('./apiStore') as typeof import('./apiStore');
    const { projectApi } =
      require('./projectApi') as typeof import('./projectApi');
    const store = configureStore({
      reducer: { [apiStore.reducerPath]: apiStore.reducer },
      middleware: (getDefault) => getDefault().concat(apiStore.middleware),
    });
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalFetch = globalThis.fetch;
    let token = jwt('synthetic-a');
    (globalThis as { window?: unknown }).window = {
      keycloak: {
        get token() {
          return token;
        },
        clientId: 'dashboard',
        updateToken: async () => false,
      },
    };
    const requested: string[] = [];
    globalThis.fetch = jest.fn(async (request: Request) => {
      requested.push(request.url);
      return new Response(JSON.stringify([project]), {
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const scopeA = {
        subject: 'synthetic-a',
        sessionKey: projectSessionKey(tokenClaims(token)) ?? '',
      };
      await store
        .dispatch(projectApi.endpoints.listProjects.initiate(scopeA))
        .unwrap();
      expect(
        projectApi.endpoints.listProjects.select(scopeA)(store.getState()).data
      ).toEqual([project]);
      token = jwt('synthetic-b');
      const scopeB = {
        subject: 'synthetic-b',
        sessionKey: projectSessionKey(tokenClaims(token)) ?? '',
      };
      expect(
        projectApi.endpoints.listProjects.select(scopeB)(store.getState()).data
      ).toBeUndefined();
      await store
        .dispatch(projectApi.endpoints.listProjects.initiate(scopeB))
        .unwrap();
      expect(requested).toEqual([
        'https://example.invalid/api/v1/projects',
        'https://example.invalid/api/v1/projects',
      ]);
      store.dispatch(apiStore.util.resetApiState());
      expect(
        projectApi.endpoints.listProjects.select(scopeA)(store.getState()).data
      ).toBeUndefined();
      expect(
        projectApi.endpoints.listProjects.select(scopeB)(store.getState()).data
      ).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      (globalThis as { window?: unknown }).window = originalWindow;
      delete process.env.VITE_PUBLIC_API;
    }
  });

  it('sends management methods, UUID paths and schema-shaped bodies', async () => {
    process.env.VITE_PUBLIC_API = 'https://example.invalid/api/v1';
    const { apiStore } = require('./apiStore') as typeof import('./apiStore');
    const { projectApi } =
      require('./projectApi') as typeof import('./projectApi');
    const store = configureStore({
      reducer: { [apiStore.reducerPath]: apiStore.reducer },
      middleware: (getDefault) => getDefault().concat(apiStore.middleware),
    });
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalFetch = globalThis.fetch;
    const token = jwt('synthetic-admin');
    (globalThis as { window?: unknown }).window = {
      keycloak: {
        token,
        clientId: 'dashboard',
        updateToken: async () => false,
      },
    };
    const requests: { method: string; path: string; body: string }[] = [];
    globalThis.fetch = jest.fn(async (request: Request) => {
      requests.push({
        method: request.method,
        path: new URL(request.url).pathname,
        body: await request.text(),
      });
      return new Response(JSON.stringify(project), {
        status: requests.length === 1 ? 201 : 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const scope = {
        subject: 'synthetic-admin',
        sessionKey: projectSessionKey(tokenClaims(token)) ?? '',
      };
      const context = { ...scope, projectId: project.id };
      await store
        .dispatch(
          projectApi.endpoints.createProject.initiate({
            ...scope,
            body: { slug: project.slug, name: project.name, description: null },
          })
        )
        .unwrap();
      await store
        .dispatch(
          projectApi.endpoints.updateProject.initiate({
            ...context,
            body: { name: 'Edited Synthetic Project', description: null },
          })
        )
        .unwrap();
      await store
        .dispatch(projectApi.endpoints.archiveProject.initiate(context))
        .unwrap();
      await store
        .dispatch(projectApi.endpoints.restoreProject.initiate(context))
        .unwrap();
      expect(requests.map(({ method, path }) => [method, path])).toEqual([
        ['POST', '/api/v1/projects'],
        ['PATCH', `/api/v1/projects/${project.id}`],
        ['POST', `/api/v1/projects/${project.id}/archive`],
        ['POST', `/api/v1/projects/${project.id}/restore`],
      ]);
      expect(JSON.parse(requests[0].body)).toEqual({
        slug: project.slug,
        name: project.name,
        description: null,
      });
      expect(JSON.parse(requests[1].body)).toEqual({
        name: 'Edited Synthetic Project',
        description: null,
      });
    } finally {
      globalThis.fetch = originalFetch;
      (globalThis as { window?: unknown }).window = originalWindow;
      delete process.env.VITE_PUBLIC_API;
    }
  });
});
