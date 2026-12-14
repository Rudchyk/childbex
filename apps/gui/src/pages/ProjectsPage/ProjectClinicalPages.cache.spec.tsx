import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { TextDecoder } from 'util';
import { apiStore, TagTypesEnum } from '../../store/apis/lib/apiStore';
import {
  beginProjectSession,
  endProjectSession,
} from '../../auth/projectSession';
import {
  projectCapabilitySignature,
  tokenClaims,
} from '../../auth/projectCapabilities';
import { ProjectSeriesPage } from './ProjectClinicalPages';
import { ProjectContextHeader } from './ProjectContextHeader';

const { Headers, Request, Response } = require('node-fetch') as {
  Headers: typeof globalThis.Headers;
  Request: typeof globalThis.Request;
  Response: typeof globalThis.Response;
};

jest.mock('@libs/constants', () => ({
  ...jest.requireActual('@libs/constants'),
  apiRoute: 'https://example.invalid/api/v1',
}));
jest.mock('../../config/apiMode', () => ({ guiApiMode: 'PROJECT_SCOPED' }));
jest.mock('../../layouts', () => ({
  DefaultLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../components/lib/DicomViewer/DicomViewer', () => ({
  DicomViewer: () => <div data-testid="synthetic-dwv" />,
}));
jest.mock('./projectDicomAuth', () => ({
  projectDicomAuthorization: () => ({
    isCurrent: () => true,
    getHeaders: async () => ({ authorization: 'synthetic' }),
  }),
}));

let mockGeneration = '';
const mockSubject = 'synthetic-reviewer';
jest.mock('../../auth/useAuth', () => ({
  useAuth: () => ({
    userId: mockSubject,
    sessionKey: mockGeneration,
    canReadProjects: true,
    canReviewProjects: true,
  }),
}));

const a = '00000000-0000-4000-8000-000000000001';
const b = '00000000-0000-4000-8000-000000000002';
const patientId = '00000000-0000-4000-8000-000000000003';
const studyId = '00000000-0000-4000-8000-000000000004';
const seriesId = '00000000-0000-4000-8000-000000000005';
const imageId = '00000000-0000-4000-8000-000000000006';
const path = (projectId: string) =>
  `/projects/${projectId}/patients/${patientId}/studies/${studyId}/series/${seriesId}`;
const project = (id: string, status = 'ACTIVE') => ({
  id,
  slug: id === a ? 'synthetic-a' : 'synthetic-b',
  name: id === a ? 'Synthetic A' : 'Synthetic B',
  description: null,
  status,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});
const patient = {
  id: patientId,
  slug: 'synthetic-patient',
  name: 'Synthetic Patient',
  studyCount: 1,
  seriesCount: 1,
  imageCount: 1,
};
const study = {
  id: studyId,
  studyDate: '2026-01-01',
  studyTime: '120000',
  seriesCount: 1,
  imageCount: 1,
};
const detail = (projectId: string) => ({
  projectId,
  patientId,
  studyId,
  series: {
    id: seriesId,
    studyId,
    seriesNumber: 1,
    seriesDescription: 'Synthetic Series',
    modality: 'CT',
    imageType: null,
    convolutionKernel: null,
    sliceThickness: null,
    imageCount: 1,
    brokenCount: 0,
    orientationCount: 1,
    multiFrameImageCount: 0,
    geometryCount: 1,
    geometryIncompleteCount: 0,
    reviewable: true,
    currentImageSetRevision: 'a'.repeat(64),
    ownVotedCount: 1,
    ownCompletionCurrent: false,
  },
  currentImageSetRevision: 'a'.repeat(64),
  images: [
    {
      id: imageId,
      fileUrl: `/api/v1/projects/${projectId}/patients/${patientId}/series/${seriesId}/images/${imageId}/file`,
      instanceNumber: 1,
      orientationGroup: 1,
      isBroken: false,
      brokenReason: null,
      ownVote: {
        id: imageId,
        vote: 'ABNORMAL',
        comment: `${projectId === a ? 'A' : 'B'} review evidence`,
        revision: 1,
      },
      ownImplicitNormal: false,
    },
  ],
  ownCompletion: null,
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const setup = () => {
  const original = {
    fetch: globalThis.fetch,
    Request: globalThis.Request,
    Response: globalThis.Response,
    Headers: globalThis.Headers,
    TextDecoder: globalThis.TextDecoder,
    keycloak: window.keycloak,
  };
  Object.assign(globalThis, { Request, Response, Headers, TextDecoder });
  const token = `h.${btoa(
    JSON.stringify({ sub: mockSubject, realm_access: { roles: ['doctor'] } })
  )}.s`;
  window.keycloak = {
    token,
    clientId: 'dashboard',
    updateToken: async () => false,
  } as typeof window.keycloak;
  mockGeneration = beginProjectSession(
    projectCapabilitySignature(tokenClaims(token)) ?? '',
    true,
    token,
    window.keycloak
  );
  const store = configureStore({
    reducer: { [apiStore.reducerPath]: apiStore.reducer },
    middleware: (getDefault) => getDefault().concat(apiStore.middleware),
  });
  const projectStatus = new Map([
    [a, 'ACTIVE'],
    [b, 'ACTIVE'],
  ]);
  const failures = new Map<string, number>();
  const requests: string[] = [];
  let projectGate: ReturnType<typeof deferred> | undefined;
  let seriesGate: ReturnType<typeof deferred> | undefined;
  globalThis.fetch = jest.fn(async (request: Request) => {
    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/api\/v1/, '');
    requests.push(route);
    if (route === '/projects')
      return json(
        [...projectStatus]
          .filter(([, status]) => status === 'ACTIVE')
          .map(([id, status]) => project(id, status))
      );
    const match = /^\/projects\/([^/]+)(.*)$/.exec(route);
    if (!match) return json({ message: 'not found' }, 404);
    const [, id, rest] = match;
    if (!rest) {
      if (id === a && projectGate) await projectGate.promise;
      const error = failures.get(`${id}:project`);
      return error
        ? json({ message: 'denied' }, error)
        : json(project(id, projectStatus.get(id)));
    }
    if (rest === `/patients/${patientId}`) return json(patient);
    if (rest === `/patients/${patientId}/studies`) return json([study]);
    if (rest === `/patients/${patientId}/series/${seriesId}`) {
      if (id === a && seriesGate) await seriesGate.promise;
      const error = failures.get(`${id}:series`);
      return error ? json({ message: 'gone' }, error) : json(detail(id));
    }
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  const view = render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[path(a)]}>
        <Link to={path(a)}>Open A</Link>
        <Link to={path(b)}>Open B</Link>
        <ProjectContextHeader />
        <Routes>
          <Route
            path="/projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId"
            element={<ProjectSeriesPage />}
          />
        </Routes>
      </MemoryRouter>
    </Provider>
  );
  return {
    store,
    view,
    projectStatus,
    failures,
    requests,
    delayProject: () => (projectGate = deferred()),
    delaySeries: () => (seriesGate = deferred()),
    restore: () => {
      view.unmount();
      endProjectSession();
      Object.assign(globalThis, original);
    },
  };
};

describe('clinical entry access revalidation with RTK Query cache', () => {
  it.each(['ARCHIVED', 401, 403, 404, 410] as const)(
    'hides cached A after independent access change %s',
    async (failure) => {
      const test = setup();
      try {
        await screen.findByText('A review evidence');
        fireEvent.click(screen.getByText('Open B'));
        await screen.findByText('B review evidence');
        expect(
          Object.values(
            test.store.getState().apiStore.queries as Record<
              string,
              {
                endpointName?: string;
                originalArgs?: { projectId?: string };
                data?: unknown;
              }
            >
          ).some(
            (query) =>
              query?.endpointName === 'getProjectSeriesDetail' &&
              query?.originalArgs?.projectId === a &&
              !!query?.data
          )
        ).toBe(true);
        // An independent client changes server state; this store still has A.
        if (failure === 'ARCHIVED') test.projectStatus.set(a, failure);
        else test.failures.set(`${a}:project`, failure);
        const gate = test.delayProject();
        fireEvent.click(screen.getByText('Open A'));
        expect(screen.queryByText('A review evidence')).toBeNull();
        expect(screen.queryByTestId('synthetic-dwv')).toBeNull();
        expect(screen.getByRole('combobox').textContent).toBe(
          'Project unavailable'
        );
        expect(screen.queryByText('Synthetic A')).toBeNull();
        gate.resolve();
        await screen.findByText(
          failure === 403
            ? 'You do not have access to this Research Project.'
            : failure === 401
            ? 'Your session has ended. Sign in again.'
            : failure === 410
            ? 'Research Project clinical access is unavailable in this deployment.'
            : 'This project resource is unavailable.'
        );
        expect(screen.queryByText('A review evidence')).toBeNull();
        expect(screen.queryByTestId('synthetic-dwv')).toBeNull();
        expect(
          test.requests.filter((route) =>
            route.startsWith(`/projects/${a}/patients/`)
          )
        ).toHaveLength(3);
      } finally {
        test.restore();
      }
    }
  );

  it('revalidates a previously cached Series before exposing review data or Viewer', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      fireEvent.click(screen.getByText('Open B'));
      await screen.findByText('B review evidence');
      test.failures.set(`${a}:series`, 404);
      const gate = test.delaySeries();
      fireEvent.click(screen.getByText('Open A'));
      expect(screen.queryByText('A review evidence')).toBeNull();
      await waitFor(() =>
        expect(
          test.requests.filter((route) => route.endsWith(`/series/${seriesId}`))
            .length
        ).toBe(3)
      );
      expect(screen.queryByTestId('synthetic-dwv')).toBeNull();
      gate.resolve();
      await screen.findByText('This project resource is unavailable.');
      expect(screen.queryByText('A review evidence')).toBeNull();
    } finally {
      test.restore();
    }
  });

  it('keeps project and authorization generations separate on re-entry', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const previousGeneration = mockGeneration;
      fireEvent.click(screen.getByText('Open B'));
      await screen.findByText('B review evidence');
      const adapter = window.keycloak;
      if (!adapter) throw new Error('synthetic adapter is unavailable');
      const token = adapter.token;
      mockGeneration = beginProjectSession(
        projectCapabilitySignature(tokenClaims(token)) ?? '',
        true,
        token,
        adapter
      );
      expect(mockGeneration).not.toBe(previousGeneration);
      const gate = test.delayProject();
      fireEvent.click(screen.getByText('Open A'));
      expect(screen.queryByText('A review evidence')).toBeNull();
      expect(screen.queryByText('B review evidence')).toBeNull();
      expect(screen.queryByTestId('synthetic-dwv')).toBeNull();
      gate.resolve();
      await screen.findByText('A review evidence');
      const aKeys = Object.keys(test.store.getState().apiStore.queries).filter(
        (key) => key.startsWith('getProjectSeriesDetail')
      );
      expect(aKeys.some((key) => key.includes(previousGeneration))).toBe(true);
      expect(aKeys.some((key) => key.includes(mockGeneration))).toBe(true);
    } finally {
      test.restore();
    }
  });

  it('refetches on successful re-entry and preserves Viewer on same-context metadata refresh', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const originalViewer = screen.getByTestId('synthetic-dwv');
      const initialProjectReads = test.requests.filter(
        (route) => route === `/projects/${a}`
      ).length;
      test.store.dispatch(
        apiStore.util.invalidateTags([
          { type: TagTypesEnum.PROJECT, id: `${mockGeneration}:${a}` },
        ])
      );
      await waitFor(() =>
        expect(
          test.requests.filter((route) => route === `/projects/${a}`).length
        ).toBeGreaterThan(initialProjectReads)
      );
      expect(screen.getByTestId('synthetic-dwv')).toBe(originalViewer);
      fireEvent.click(screen.getByText('Open B'));
      await screen.findByText('B review evidence');
      fireEvent.click(screen.getByText('Open A'));
      await screen.findByText('A review evidence');
      expect(screen.getByTestId('synthetic-dwv')).not.toBe(originalViewer);
      expect(
        test.requests.filter((route) => route === `/projects/${a}`).length
      ).toBeGreaterThan(initialProjectReads + 1);
      expect(screen.queryByText('B review evidence')).toBeNull();
    } finally {
      test.restore();
    }
  });
});
