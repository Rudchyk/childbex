import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createMemoryRouter, Link, RouterProvider } from 'react-router-dom';
import { TextDecoder } from 'util';
import { apiStore, TagTypesEnum } from '../../store/apis/lib/apiStore';
import { projectApi } from '../../store/apis/lib/projectApi';
import type { DicomLoadResult } from '../../components/lib/DicomViewer/DicomViewer';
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
type ViewerCallbacks = {
  list?: string[];
  onLoadResult?: (result: DicomLoadResult) => void;
  onCurrentItemChange?: (source: string) => void;
  leadingPanel?: React.ReactNode;
  toolbar?: React.ReactNode;
  renderSidebar?: (props: {
    items: { source: string; index: number; imageUid: string }[];
    currentImageId?: string;
    jumpTo: (index: number) => void;
  }) => React.ReactNode;
  renderContextActions?: (props: {
    anchorPosition: { top: number; left: number };
    slice: {
      source: string;
      imageUid: string;
      index: number;
      loadedCount: number;
    };
    getShownSlice: () => {
      source: string;
      imageUid: string;
      index: number;
      loadedCount: number;
    };
    onClose: () => void;
  }) => React.ReactNode;
};
let mockViewerProps: ViewerCallbacks = {};
let mockLoadedSources: string[] = [];
jest.mock('../../components/lib/DicomViewer/DicomViewer', () => ({
  DicomViewer: (props: ViewerCallbacks) => {
    mockViewerProps = props;
    return (
      <>
        <div data-testid="synthetic-dwv" />
        {props.leadingPanel}
        {props.toolbar}
        {props.renderSidebar?.({
          items: mockLoadedSources.map((source, index) => ({
            source,
            index,
            imageUid: `uid-${index}`,
          })),
          currentImageId: 'uid-0',
          jumpTo: jest.fn(),
        })}
      </>
    );
  },
}));
jest.mock('./projectDicomAuth', () => ({
  projectDicomAuthorization: () => ({
    isAuthorizedSession: () => true,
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
const otherSeriesId = '00000000-0000-4000-8000-000000000008';
const imageId = '00000000-0000-4000-8000-000000000006';
const secondImageId = '00000000-0000-4000-8000-000000000007';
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
  imageCount: 2,
};
const study = {
  id: studyId,
  studyDate: '2026-01-01',
  studyTime: '120000',
  seriesCount: 1,
  imageCount: 2,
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
    imageCount: 2,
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
    {
      id: secondImageId,
      fileUrl: `/api/v1/projects/${projectId}/patients/${patientId}/series/${seriesId}/images/${secondImageId}/file`,
      instanceNumber: 2,
      orientationGroup: 1,
      isBroken: false,
      brokenReason: null,
      ownVote: null,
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
  mockLoadedSources = [];
  mockViewerProps = {};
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
  type VoteRecord = {
    id: string;
    vote: 'normal' | 'abnormal' | 'uncertain';
    comment: string | null;
    revision: number;
  };
  const votes = new Map<string, Map<string, VoteRecord>>([
    [
      a,
      new Map([
        [
          imageId,
          {
            id: a,
            vote: 'abnormal',
            comment: 'A review evidence',
            revision: 1,
          },
        ],
      ]),
    ],
    [
      b,
      new Map([
        [
          imageId,
          { id: b, vote: 'normal', comment: 'B review evidence', revision: 1 },
        ],
      ]),
    ],
  ]);
  const completions = new Map<
    string,
    {
      id: string;
      completedAt: string;
      imageSetRevision: string;
      current: boolean;
    }
  >();
  const revisions = new Map([
    [a, 'a'.repeat(64)],
    [b, 'a'.repeat(64)],
  ]);
  const writes: {
    method: string;
    route: string;
    body: Record<string, unknown>;
  }[] = [];
  let writeConflict = false;
  let writeGate: ReturnType<typeof deferred> | undefined;
  const reviewDetail = (id: string) => {
    const base = detail(id);
    const ownVotes = votes.get(id) ?? new Map<string, VoteRecord>();
    return {
      ...base,
      series: {
        ...base.series,
        currentImageSetRevision:
          revisions.get(id) ?? base.currentImageSetRevision,
        ownVotedCount: ownVotes.size,
        ownCompletionCurrent: completions.has(id),
      },
      currentImageSetRevision:
        revisions.get(id) ?? base.currentImageSetRevision,
      images: base.images.map((image) => ({
        ...image,
        ownVote: ownVotes.get(image.id) ?? null,
        ownImplicitNormal: completions.has(id) && !ownVotes.has(image.id),
      })),
      ownCompletion: completions.get(id) ?? null,
    };
  };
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
    const writePrefix = `/patients/${patientId}/studies/${studyId}/series/${seriesId}`;
    if (request.method !== 'GET' && rest.startsWith(writePrefix)) {
      const body = JSON.parse(await request.text()) as Record<string, unknown>;
      writes.push({ method: request.method, route, body });
      if (writeConflict) {
        writeConflict = false;
        return json({ code: 'VOTE_CONFLICT' }, 409);
      }
      const suffix = rest.slice(writePrefix.length);
      const ownVotes = votes.get(id) ?? new Map<string, VoteRecord>();
      if (suffix === '/review/complete') {
        const completion = {
          id: secondImageId,
          completedAt: '2026-01-02T00:00:00Z',
          imageSetRevision: 'a'.repeat(64),
          current: true,
        };
        completions.set(id, completion);
        if (writeGate) await writeGate.promise;
        return json({
          completionId: completion.id,
          completedAt: completion.completedAt,
          imageSetRevision: completion.imageSetRevision,
          imageCount: 2,
          explicitAbnormal: 1,
          explicitUncertain: 0,
          explicitNormal: 0,
          implicitNormal: 1,
          skippedBroken: 0,
        });
      }
      if (suffix === '/review/votes') {
        const ids = body.imageIds as string[];
        const expected = body.expected as Array<{
          imageId: string;
          voteId: string | null;
          revision: number | null;
        }>;
        if (
          expected.some((item) => {
            const current = ownVotes.get(item.imageId);
            return (
              item.voteId !== (current?.id ?? null) ||
              item.revision !== (current?.revision ?? null)
            );
          })
        )
          return json({ code: 'VOTE_CONFLICT' }, 409);
        let created = 0;
        let changed = 0;
        for (const image of ids) {
          const previous = ownVotes.get(image);
          if (!previous) created++;
          else if (previous.vote !== body.vote) changed++;
          ownVotes.set(image, {
            id: previous?.id ?? image,
            vote: body.vote as VoteRecord['vote'],
            comment: previous?.comment ?? null,
            revision: previous
              ? previous.revision + (previous.vote === body.vote ? 0 : 1)
              : 1,
          });
        }
        votes.set(id, ownVotes);
        if (writeGate) await writeGate.promise;
        return json({
          requested: ids.length,
          created,
          changed,
          unchanged: ids.length - created - changed,
        });
      }
      const votePath = /^\/images\/([^/]+)\/review\/votes(?:\/([^/]+))?$/.exec(
        suffix
      );
      if (votePath) {
        const [, targetImage, voteId] = votePath;
        const previous = ownVotes.get(targetImage);
        const expected = body.expected as {
          voteId: string | null;
          revision: number | null;
        };
        if (
          expected.voteId !== (previous?.id ?? null) ||
          expected.revision !== (previous?.revision ?? null)
        )
          return json({ code: 'VOTE_CONFLICT' }, 409);
        if (voteId && previous?.id !== voteId)
          return json({ code: 'NOT_FOUND' }, 404);
        const next = {
          id: previous?.id ?? targetImage,
          vote: (body.vote ?? previous?.vote) as VoteRecord['vote'],
          comment: (body.comment === undefined
            ? previous?.comment
            : body.comment) as string | null,
          revision: (previous?.revision ?? 0) + 1,
        };
        ownVotes.set(targetImage, next);
        votes.set(id, ownVotes);
        if (writeGate) await writeGate.promise;
        return json(next, previous ? 200 : 201);
      }
    }
    if (rest === `/patients/${patientId}`) return json(patient);
    if (rest === `/patients/${patientId}/studies`) return json([study]);
    if (rest === `/patients/${patientId}/series/${seriesId}`) {
      if (id === a && seriesGate) await seriesGate.promise;
      const error = failures.get(`${id}:series`);
      return error ? json({ message: 'gone' }, error) : json(reviewDetail(id));
    }
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  const router = createMemoryRouter(
    [
      {
        path: '/projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId',
        element: (
          <>
            <Link to={path(a)}>Open A</Link>
            <Link to={path(b)}>Open B</Link>
            <Link to={path(a).replace(seriesId, otherSeriesId)}>
              Open other Series
            </Link>
            <ProjectContextHeader />
            <ProjectSeriesPage />
          </>
        ),
      },
    ],
    { initialEntries: [path(a)] }
  );
  const view = render(
    <Provider store={store}>
      <RouterProvider router={router} />
    </Provider>
  );
  return {
    store,
    router,
    view,
    projectStatus,
    failures,
    requests,
    writes,
    votes,
    completions,
    revisions,
    causeWriteConflict: () => {
      writeConflict = true;
    },
    delayWrite: () => (writeGate = deferred()),
    loadAll: () => {
      const sources = mockViewerProps.list ?? [];
      mockLoadedSources = sources;
      act(() => {
        mockViewerProps.onLoadResult?.({
          sliceCount: sources.length,
          errorCount: 0,
          metadataErrorCount: 0,
          loadedSources: sources,
        });
        mockViewerProps.onCurrentItemChange?.(sources[0]);
      });
      return sources;
    },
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

describe('project review writes with the real RTK Query store', () => {
  it('creates and updates caller votes with exact scoped IDs and independent project comments', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const sources = test.loadAll();
      act(() => mockViewerProps.onCurrentItemChange?.(sources[1]));
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'A second image comment' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      await screen.findByText('A second image comment');
      expect(test.writes[0]).toMatchObject({
        method: 'POST',
        route: `/projects/${a}/patients/${patientId}/studies/${studyId}/series/${seriesId}/images/${secondImageId}/review/votes`,
        body: {
          vote: 'normal',
          comment: 'A second image comment',
          expected: { voteId: null, revision: null },
        },
      });
      act(() => mockViewerProps.onCurrentItemChange?.(sources[0]));
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'A revised comment' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      await screen.findByText('A revised comment');
      expect(test.writes[1]).toMatchObject({
        method: 'PATCH',
        route: `/projects/${a}/patients/${patientId}/studies/${studyId}/series/${seriesId}/images/${imageId}/review/votes/${a}`,
        body: {
          comment: 'A revised comment',
          expected: { voteId: a, revision: 1 },
        },
      });
      expect(test.writes[1].body).not.toHaveProperty('vote');
      fireEvent.click(screen.getByText('Open B'));
      await screen.findByText('B review evidence');
      expect(screen.queryByText('A second image comment')).toBeNull();
      expect(test.votes.get(b)?.has(secondImageId)).toBe(false);
      fireEvent.click(screen.getByText('Open A'));
      await screen.findByText('A second image comment');
      expect(test.votes.get(a)?.get(imageId)?.revision).toBe(2);
    } finally {
      test.restore();
    }
  });

  it('keeps a second tab store on its own project evidence while the first tab votes', async () => {
    const test = setup();
    const secondTab = configureStore({
      reducer: { [apiStore.reducerPath]: apiStore.reducer },
      middleware: (getDefault) => getDefault().concat(apiStore.middleware),
    });
    const secondScope = {
      projectId: b,
      patientId,
      seriesId,
      subject: mockSubject,
      sessionKey: mockGeneration,
    };
    try {
      await screen.findByText('A review evidence');
      await secondTab
        .dispatch(
          projectApi.endpoints.getProjectSeriesDetail.initiate(secondScope)
        )
        .unwrap();
      expect(
        projectApi.endpoints.getProjectSeriesDetail.select(secondScope)(
          secondTab.getState()
        ).data?.images[0].ownVote?.comment
      ).toBe('B review evidence');
      test.loadAll();
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'A first-tab edit' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      await screen.findByText('A first-tab edit');
      expect(test.votes.get(b)?.get(imageId)?.comment).toBe(
        'B review evidence'
      );
      expect(
        projectApi.endpoints.getProjectSeriesDetail.select(secondScope)(
          secondTab.getState()
        ).data?.images[0].ownVote?.comment
      ).toBe('B review evidence');
    } finally {
      secondTab.dispatch(apiStore.util.resetApiState());
      test.restore();
    }
  });

  it('sends one atomic bulk request with each distinct image precondition and retains comments', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      test.loadAll();
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select image 1' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select image 2' }));
      fireEvent.click(
        screen.getByRole('button', { name: 'Bulk vote Abnormal' })
      );
      await screen.findByText('2 selected votes saved.');
      expect(test.writes).toHaveLength(1);
      expect(test.writes[0]).toMatchObject({
        method: 'POST',
        route: `/projects/${a}/patients/${patientId}/studies/${studyId}/series/${seriesId}/review/votes`,
        body: {
          imageIds: [secondImageId, imageId],
          vote: 'abnormal',
          expected: [
            { imageId: secondImageId, voteId: null, revision: null },
            { imageId, voteId: a, revision: 1 },
          ],
        },
      });
      expect(test.votes.get(a)?.get(imageId)?.comment).toBe(
        'A review evidence'
      );
      expect(test.votes.get(b)?.get(imageId)?.vote).toBe('normal');
    } finally {
      test.restore();
    }
  });

  it('right-click votes only on the exact displayed source and refuses a changed slice', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const sources = test.loadAll();
      const shownSecond = {
        source: sources[1],
        imageUid: 'uid-1',
        index: 1,
        loadedCount: 2,
      };
      let shown = shownSecond;
      const menu = test.view.container.ownerDocument.createElement('div');
      const firstMenu = render(
        mockViewerProps.renderContextActions?.({
          anchorPosition: { top: 10, left: 10 },
          slice: shownSecond,
          getShownSlice: () => shown,
          onClose: jest.fn(),
        }),
        { container: menu }
      );
      shown = {
        source: sources[0],
        imageUid: 'uid-0',
        index: 0,
        loadedCount: 2,
      };
      fireEvent.click(screen.getByRole('menuitem', { name: 'Abnormal' }));
      expect(test.writes).toHaveLength(0);
      firstMenu.unmount();
      shown = shownSecond;
      const secondMenu = render(
        mockViewerProps.renderContextActions?.({
          anchorPosition: { top: 10, left: 10 },
          slice: shownSecond,
          getShownSlice: () => shown,
          onClose: jest.fn(),
        })
      );
      fireEvent.click(screen.getByRole('menuitem', { name: 'Abnormal' }));
      await waitFor(() => expect(test.writes).toHaveLength(1));
      expect(test.writes[0].route).toContain(
        `/images/${secondImageId}/review/votes`
      );
      expect(test.writes[0].route).not.toContain(
        `/images/${imageId}/review/votes`
      );
      secondMenu.unmount();
    } finally {
      test.restore();
    }
  });

  it('requires exact decoded sources and revision before Complete Review', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const complete = screen.getByRole('button', {
        name: 'Complete Review',
      }) as HTMLButtonElement;
      expect(complete.disabled).toBe(true);
      const sources = mockViewerProps.list ?? [];
      act(() =>
        mockViewerProps.onLoadResult?.({
          sliceCount: 2,
          errorCount: 0,
          metadataErrorCount: 0,
          loadedSources: [sources[0], sources[0]],
        })
      );
      expect(complete.disabled).toBe(true);
      act(() =>
        mockViewerProps.onLoadResult?.({
          sliceCount: 2,
          errorCount: 1,
          metadataErrorCount: 0,
          loadedSources: sources,
        })
      );
      expect(complete.disabled).toBe(true);
      test.loadAll();
      expect(complete.disabled).toBe(false);
      fireEvent.click(complete);
      await screen.findByText('Complete Review was saved.');
      expect(test.writes).toHaveLength(1);
      expect(test.writes[0]).toMatchObject({
        route: `/projects/${a}/patients/${patientId}/studies/${studyId}/series/${seriesId}/review/complete`,
        body: {
          presentedImageIds: [imageId, secondImageId],
          expectedImageSetRevision: 'a'.repeat(64),
        },
      });
      expect(test.completions.has(a)).toBe(true);
      expect(test.completions.has(b)).toBe(false);
    } finally {
      test.restore();
    }
  });

  it('holds a 409 draft for explicit reconciliation and never retries the refused mutation', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const sources = test.loadAll();
      act(() => mockViewerProps.onCurrentItemChange?.(sources[1]));
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'refused draft' },
      });
      test.causeWriteConflict();
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      await screen.findByText(/Your vote changed elsewhere/);
      expect(test.writes).toHaveLength(1);
      expect(test.votes.get(a)?.has(secondImageId)).toBe(false);
      expect(
        (screen.getByRole('button', { name: 'Save vote' }) as HTMLButtonElement)
          .disabled
      ).toBe(true);
      fireEvent.click(
        screen.getByRole('button', { name: 'Read current review' })
      );
      await screen.findByText(/Current review loaded/);
      fireEvent.click(
        screen.getByRole('button', { name: 'Apply draft to current vote' })
      );
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      await screen.findByText('refused draft');
      expect(test.writes).toHaveLength(2);
    } finally {
      test.restore();
    }
  });

  it('does not apply an accepted A response to B after navigation', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const sources = test.loadAll();
      act(() => mockViewerProps.onCurrentItemChange?.(sources[1]));
      const gate = test.delayWrite();
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      await waitFor(() => expect(test.writes).toHaveLength(1));
      fireEvent.click(screen.getByText('Open B'));
      await screen.findByText('B review evidence');
      act(() => gate.resolve());
      expect(screen.queryByText('Your Normal vote was saved.')).toBeNull();
      expect(test.votes.get(a)?.has(secondImageId)).toBe(true);
      expect(test.votes.get(b)?.has(secondImageId)).toBe(false);
      fireEvent.click(screen.getByText('Open A'));
      await screen.findByText('Image 2: normal');
    } finally {
      test.restore();
    }
  });

  it('does not send an old-entry vote after deferred token refresh and A → B → A', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const sources = test.loadAll();
      act(() => mockViewerProps.onCurrentItemChange?.(sources[1]));
      const adapter = window.keycloak;
      if (!adapter) throw new Error('synthetic adapter is unavailable');
      const refresh = deferred();
      const updateToken = jest.fn(() => refresh.promise.then(() => false));
      adapter.updateToken = updateToken;
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      await waitFor(() => expect(updateToken).toHaveBeenCalled());
      fireEvent.click(screen.getByText('Open B'));
      act(() => refresh.resolve());
      await screen.findByText('B review evidence');
      fireEvent.click(screen.getByText('Open A'));
      await screen.findByText('A review evidence');
      expect(test.writes).toHaveLength(0);
      expect(test.votes.get(a)?.has(secondImageId)).toBe(false);
    } finally {
      test.restore();
    }
  });

  it('blocks clinical writes after logout or a trusted role change', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const sources = test.loadAll();
      act(() => mockViewerProps.onCurrentItemChange?.(sources[1]));
      const adapter = window.keycloak;
      if (!adapter) throw new Error('synthetic adapter is unavailable');
      endProjectSession();
      adapter.token = undefined;
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      expect(test.writes).toHaveLength(0);
      const archiveToken = `h.${btoa(
        JSON.stringify({ sub: mockSubject, realm_access: { roles: ['user'] } })
      )}.s`;
      adapter.token = archiveToken;
      mockGeneration = beginProjectSession(
        projectCapabilitySignature(tokenClaims(archiveToken)) ?? '',
        true,
        archiveToken,
        adapter
      );
      fireEvent.click(screen.getByRole('button', { name: 'Save vote' }));
      expect(test.writes).toHaveLength(0);
    } finally {
      test.restore();
    }
  });

  it('drops Complete Review eligibility when DWV fails during a deferred canonical read', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const sources = test.loadAll();
      const gate = test.delaySeries();
      fireEvent.click(screen.getByRole('button', { name: 'Complete Review' }));
      await waitFor(() =>
        expect(
          test.requests.filter((route) => route.endsWith(`/series/${seriesId}`))
            .length
        ).toBeGreaterThan(1)
      );
      act(() =>
        mockViewerProps.onLoadResult?.({
          sliceCount: 2,
          errorCount: 1,
          metadataErrorCount: 0,
          loadedSources: sources,
        })
      );
      act(() => gate.resolve());
      await screen.findByText(/Series or loaded images changed/);
      expect(test.writes).toHaveLength(0);
      expect(
        (
          screen.getByRole('button', {
            name: 'Complete Review',
          }) as HTMLButtonElement
        ).disabled
      ).toBe(true);
    } finally {
      test.restore();
    }
  });

  it('drops Complete Review eligibility during deferred token preparation', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      const sources = test.loadAll();
      const adapter = window.keycloak;
      if (!adapter) throw new Error('synthetic adapter is unavailable');
      const refresh = deferred();
      const updateToken = jest.fn(() => refresh.promise.then(() => false));
      adapter.updateToken = updateToken;
      fireEvent.click(screen.getByRole('button', { name: 'Complete Review' }));
      await waitFor(() => expect(updateToken).toHaveBeenCalled());
      act(() =>
        mockViewerProps.onLoadResult?.({
          sliceCount: 1,
          errorCount: 0,
          metadataErrorCount: 0,
          loadedSources: [sources[0]],
        })
      );
      act(() => refresh.resolve());
      await screen.findByText(/Series or loaded images changed/);
      expect(test.writes).toHaveLength(0);
    } finally {
      test.restore();
    }
  });

  it('keeps or discards an unsaved draft explicitly when switching projects', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      test.loadAll();
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'unsaved A draft' },
      });
      fireEvent.click(screen.getByText('Open B'));
      await screen.findByText('Discard unsaved review?');
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.getByDisplayValue('unsaved A draft')).toBeTruthy();
      expect(test.router.state.location.pathname).toBe(path(a));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      fireEvent.click(screen.getByText('Open B'));
      fireEvent.click(
        screen.getByRole('button', { name: 'Discard and leave' })
      );
      await screen.findByText('B review evidence');
      expect(screen.queryByDisplayValue('unsaved A draft')).toBeNull();
      expect(test.writes).toHaveLength(0);
    } finally {
      test.restore();
    }
  });

  it('guards browser history and refresh, but lets a revoked session leave', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      fireEvent.click(screen.getByText('Open B'));
      await screen.findByText('B review evidence');
      test.loadAll();
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'unsaved B draft' },
      });
      const unload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(true);
      await act(async () => {
        await test.router.navigate(-1);
      });
      await screen.findByText('Discard unsaved review?');
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(test.router.state.location.pathname).toBe(path(b));
      await act(async () => {
        await test.router.navigate(-1);
      });
      fireEvent.click(
        screen.getByRole('button', { name: 'Discard and leave' })
      );
      await screen.findByText('A review evidence');
      expect(screen.queryByDisplayValue('unsaved B draft')).toBeNull();
      const cleanUnload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(cleanUnload);
      expect(cleanUnload.defaultPrevented).toBe(false);
      test.loadAll();
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'revoked draft' },
      });
      endProjectSession();
      fireEvent.click(screen.getByText('Open B'));
      await waitFor(() =>
        expect(test.router.state.location.pathname).toBe(path(b))
      );
      expect(screen.queryByText('Discard unsaved review?')).toBeNull();
    } finally {
      test.restore();
    }
  });

  it('blocks resource navigation and browser forward until the draft is discarded', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      fireEvent.click(screen.getByText('Open B'));
      await screen.findByText('B review evidence');
      await act(async () => {
        await test.router.navigate(-1);
      });
      await screen.findByText('A review evidence');
      test.loadAll();
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'forward draft' },
      });
      await act(async () => {
        await test.router.navigate(1);
      });
      await screen.findByText('Discard unsaved review?');
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(test.router.state.location.pathname).toBe(path(a));
      fireEvent.click(screen.getByText('Open other Series'));
      await screen.findByText('Discard unsaved review?');
      fireEvent.click(
        screen.getByRole('button', { name: 'Discard and leave' })
      );
      await waitFor(() =>
        expect(test.router.state.location.pathname).toBe(
          path(a).replace(seriesId, otherSeriesId)
        )
      );
      expect(screen.queryByDisplayValue('forward draft')).toBeNull();
      expect(test.writes).toHaveLength(0);
    } finally {
      test.restore();
    }
  });

  it('discards obsolete drafts with visible feedback when the image set changes', async () => {
    const test = setup();
    try {
      await screen.findByText('A review evidence');
      test.loadAll();
      fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
        target: { value: 'draft on old image set' },
      });
      test.revisions.set(a, 'b'.repeat(64));
      fireEvent.click(
        screen.getByRole('button', { name: 'Read current review' })
      );
      await screen.findByText(/unsaved review draft was discarded/);
      expect(screen.queryByDisplayValue('draft on old image set')).toBeNull();
      expect(test.writes).toHaveLength(0);
    } finally {
      test.restore();
    }
  });
});
