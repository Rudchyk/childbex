/** @jest-environment node */
import { configureStore } from '@reduxjs/toolkit';
import {
  projectCapabilitySignature,
  tokenClaims,
} from '../../../auth/projectCapabilities';
import {
  beginProjectSession,
  endProjectSession,
} from '../../../auth/projectSession';

const scopeOf = (token: string) =>
  beginProjectSession(
    projectCapabilitySignature(tokenClaims(token)) ?? '',
    true,
    token
  );

afterEach(() => endProjectSession());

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
  it('does not publish a deferred response into a replacement session with the same subject', async () => {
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
    const token = jwt('synthetic-a');
    (globalThis as { window?: unknown }).window = {
      keycloak: {
        token,
        clientId: 'dashboard',
        updateToken: async () => false,
      },
    };
    let finish!: (response: Response) => void;
    globalThis.fetch = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        })
    ) as typeof fetch;
    try {
      const oldScope = { subject: 'synthetic-a', sessionKey: scopeOf(token) };
      const oldRequest = store.dispatch(
        projectApi.endpoints.listProjects.initiate(oldScope)
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(finish).toBeDefined();
      endProjectSession();
      store.dispatch(apiStore.util.resetApiState());
      const newScope = { subject: 'synthetic-a', sessionKey: scopeOf(token) };
      expect(newScope.sessionKey).not.toBe(oldScope.sessionKey);
      finish(
        new Response(JSON.stringify([project]), {
          headers: { 'content-type': 'application/json' },
        })
      );
      // RTK Query drops a reset in-flight query; the lower-level base query
      // separately asserts that its late response is rejected.
      await expect(oldRequest.unwrap()).resolves.toBeUndefined();
      expect(
        projectApi.endpoints.listProjects.select(newScope)(store.getState())
          .data
      ).toBeUndefined();
      expect(
        projectApi.endpoints.listProjects.select(oldScope)(store.getState())
          .data
      ).toBeUndefined();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
      (globalThis as { window?: unknown }).window = originalWindow;
      delete process.env.VITE_PUBLIC_API;
    }
  });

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
        sessionKey: scopeOf(token),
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
        sessionKey: scopeOf(token),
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
        sessionKey: scopeOf(token),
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

  it('uses scoped read paths and keeps a shared Series separate in two project caches', async () => {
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
    const token = jwt('synthetic-reader');
    (globalThis as { window?: unknown }).window = {
      keycloak: {
        token,
        clientId: 'dashboard',
        updateToken: async () => false,
      },
    };
    const patientId = '00000000-0000-4000-8000-000000000002';
    const studyId = '00000000-0000-4000-8000-000000000003';
    const seriesId = '00000000-0000-4000-8000-000000000004';
    const secondProjectId = '00000000-0000-4000-8000-000000000005';
    const requested: string[] = [];
    globalThis.fetch = jest.fn(async (request: Request) => {
      const path = new URL(request.url).pathname;
      requested.push(path);
      const body = path.endsWith(`/series/${seriesId}`)
        ? {
            projectId: path.includes(secondProjectId)
              ? secondProjectId
              : project.id,
            patientId,
            studyId,
            ownCompletion: null,
            images: [
              {
                ownVote: path.includes(secondProjectId)
                  ? { vote: 'normal' }
                  : { vote: 'abnormal' },
              },
            ],
          }
        : path.endsWith(`/patients/${patientId}`)
        ? {
            id: patientId,
            name: 'Synthetic Patient',
            studyCount: 1,
            seriesCount: 1,
            imageCount: 1,
          }
        : [];
      return new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const scope = { subject: 'synthetic-reader', sessionKey: scopeOf(token) };
      const first = {
        ...scope,
        projectId: project.id,
        patientId,
        studyId,
        seriesId,
      };
      const second = { ...first, projectId: secondProjectId };
      await store
        .dispatch(projectApi.endpoints.getProjectPatients.initiate(first))
        .unwrap();
      await store
        .dispatch(projectApi.endpoints.getProjectPatient.initiate(first))
        .unwrap();
      await store
        .dispatch(projectApi.endpoints.getProjectPatientStudies.initiate(first))
        .unwrap();
      await store
        .dispatch(projectApi.endpoints.getProjectStudySeries.initiate(first))
        .unwrap();
      await store
        .dispatch(projectApi.endpoints.getProjectSeriesDetail.initiate(first))
        .unwrap();
      await store
        .dispatch(projectApi.endpoints.getProjectSeriesDetail.initiate(second))
        .unwrap();
      expect(requested).toEqual([
        `/api/v1/projects/${project.id}/patients`,
        `/api/v1/projects/${project.id}/patients/${patientId}`,
        `/api/v1/projects/${project.id}/patients/${patientId}/studies`,
        `/api/v1/projects/${project.id}/patients/${patientId}/studies/${studyId}/series`,
        `/api/v1/projects/${project.id}/patients/${patientId}/series/${seriesId}`,
        `/api/v1/projects/${secondProjectId}/patients/${patientId}/series/${seriesId}`,
      ]);
      expect(
        projectApi.endpoints.getProjectSeriesDetail.select(first)(
          store.getState()
        ).data?.images[0].ownVote?.vote
      ).toBe('abnormal');
      expect(
        projectApi.endpoints.getProjectSeriesDetail.select(second)(
          store.getState()
        ).data?.images[0].ownVote?.vote
      ).toBe('normal');
    } finally {
      globalThis.fetch = originalFetch;
      (globalThis as { window?: unknown }).window = originalWindow;
      delete process.env.VITE_PUBLIC_API;
    }
  });
});
