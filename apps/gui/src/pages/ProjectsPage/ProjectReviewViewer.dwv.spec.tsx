import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { TextDecoder } from 'util';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { apiBaseUrl, apiStore } from '../../store/apis/lib/apiStore';
import {
  beginProjectSession,
  endProjectSession,
} from '../../auth/projectSession';
import {
  projectCapabilitySignature,
  tokenClaims,
} from '../../auth/projectCapabilities';
import type { ProjectSeriesDetail } from '../../store/apis/lib/projectApi';
import { ProjectReviewViewer } from './ProjectReviewViewer';
import { projectDicomUrls } from './projectDicomUrl';
import { projectDicomAuthorization } from './projectDicomAuth';
import { installFakeFiles } from '../../modules/annotationViewer/testing/fakeFiles';

// The hashed loader belongs to annotation persistence (#81, F24).
process.env.VITE_CHILDBEX_ANNOTATION_PERSISTENCE = 'ENABLED';

const mockLoadURLs = jest.fn();
const mockListeners: Record<string, (event: unknown) => void> = {};
const sopUid = (uid: string) => ({ '00080018': { value: [uid] } });
const mockImage = {
  getGeometry: () => ({
    getSize: () => ({ get: () => 1, getTotalSize: () => 1 }),
  }),
  getImageUid: () => 'uid-0',
};
const mockViewLayer = {
  getViewController: () => ({
    canScroll: () => true,
    isMonochrome: () => true,
    getCurrentIndex: () => ({ getValues: () => [0, 0, 0] }),
  }),
};
const mockStyle = {
  applyZoomScale: (value: number) => ({ x: value, y: value }),
  getStrokeWidth: () => 2,
};

jest.mock('dwv', () => ({
  App: jest.fn().mockImplementation(() => ({
    init: jest.fn(),
    addEventListener: (name: string, listener: (event: unknown) => void) => {
      mockListeners[name] = listener;
    },
    loadURLs: mockLoadURLs,
    loadFiles: jest.fn(),
    reset: jest.fn(),
    abortAllLoads: jest.fn(),
    onResize: jest.fn(),
    fitToContainer: jest.fn(),
    resetZoomPan: jest.fn(),
    defaultOnKeydown: jest.fn(),
    getToolboxController: () => ({ enableShortcuts: jest.fn() }),
    getStyle: () => mockStyle,
    setTool: jest.fn(),
    setToolFeatures: jest.fn(),
    getActiveLayerGroup: () => ({
      setActiveLayer: jest.fn(),
      getActiveViewLayer: () => undefined,
      getBaseViewLayer: () => undefined,
      getDrawLayers: () => [],
    }),
    getMetaData: () => ({}),
    getData: () => ({ image: mockImage }),
    getDataIds: () => [],
    abortLoad: jest.fn(),
    getViewLayersByDataId: () => [mockViewLayer],
    getDrawLayers: () => [],
  })),
  AppOptions: jest.fn().mockImplementation(() => ({})),
  ViewConfig: jest.fn(),
  Index: jest
    .fn()
    .mockImplementation(function (
      this: { values: number[] },
      values: number[]
    ) {
      this.values = values;
    }),
  Point2D: jest
    .fn()
    .mockImplementation(function (
      this: { getX: () => number; getY: () => number },
      x: number,
      y: number
    ) {
      this.getX = () => x;
      this.getY = () => y;
    }),
  custom: {},
}));
jest.mock('../../components/lib/DicomViewer/DicomViewerTools', () => ({
  DicomViewerTools: ({ actions }: { actions: React.ReactNode }) => actions,
}));
jest.mock('../../components/lib/DicomViewer/DicomViewerSidebar', () => ({
  DicomViewerSidebar: () => null,
}));
jest.mock('../../components/lib/DicomViewer/DicomViewerFooter', () => ({
  DicomViewerFooter: () => null,
}));
jest.mock('../../components/lib/DicomViewer/DicomViewerDropbox', () => ({
  DicomViewerDropbox: () => null,
}));

beforeEach(() => {
  mockLoadURLs.mockClear();
  for (const key of Object.keys(mockListeners)) delete mockListeners[key];
  const frames = new Map<number, FrameRequestCallback>();
  let frame = 0;
  window.requestAnimationFrame = jest.fn((callback) => {
    frames.set(++frame, callback);
    return frame;
  });
  window.cancelAnimationFrame = jest.fn((id) => frames.delete(id));
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
  })) as never;
});

it('settles the real Viewer callback effect after a project review load', async () => {
  const previousAuth = window.keycloak;
  const previousDecoder = globalThis.TextDecoder;
  Object.assign(globalThis, { TextDecoder });
  const errors = jest
    .spyOn(console, 'error')
    .mockImplementation(() => undefined);
  const projectId = '00000000-0000-4000-8000-000000000001';
  const patientId = '00000000-0000-4000-8000-000000000002';
  const studyId = '00000000-0000-4000-8000-000000000003';
  const seriesId = '00000000-0000-4000-8000-000000000004';
  const imageId = '00000000-0000-4000-8000-000000000005';
  const token = `h.${btoa(
    JSON.stringify({
      sub: 'synthetic-reviewer',
      realm_access: { roles: ['doctor'] },
    })
  )}.s`;
  const adapter = {
    token,
    clientId: 'dashboard',
    updateToken: async () => false,
  };
  window.keycloak = adapter as typeof window.keycloak;
  const sessionKey = beginProjectSession(
    projectCapabilitySignature(tokenClaims(token), adapter.clientId) ?? '',
    true,
    token,
    adapter
  );
  const detail = {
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
      ownVotedCount: 0,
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
        ownVote: null,
        ownImplicitNormal: false,
      },
    ],
    ownCompletion: null,
  } as ProjectSeriesDetail;
  const source = projectDicomUrls(
    detail,
    apiBaseUrl,
    window.location.origin
  )[0];
  expect(
    projectDicomAuthorization(
      {
        projectId,
        patientId,
        seriesId,
        subject: 'synthetic-reviewer',
        sessionKey,
      },
      window.location.pathname
    ).isCurrent()
  ).toBe(true);
  const store = configureStore({
    reducer: { [apiStore.reducerPath]: apiStore.reducer },
    middleware: (getDefault) => getDefault().concat(apiStore.middleware),
  });
  const router = createMemoryRouter(
    [
      {
        path: '/',
        element: (
          <ProjectReviewViewer
            detail={detail}
            context={{
              projectId,
              patientId,
              studyId,
              seriesId,
              subject: 'synthetic-reviewer',
              sessionKey,
              entryKey: 'real-viewer-effect',
            }}
            reload={async () => detail}
          />
        ),
      },
    ],
    { initialEntries: ['/'] }
  );
  // Issue #81: the viewer downloads the list itself (to hash what dwv decodes).
  const fakeFiles = installFakeFiles();
  fakeFiles.files.set(source, new ArrayBuffer(8));
  try {
    render(
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>
    );
    await waitFor(() => expect(mockLoadURLs).toHaveBeenCalledTimes(1));
    expect(fakeFiles.requests).toEqual([
      { url: source, headers: { authorization: `Bearer ${token}` } },
    ]);
    const [[[decoded]]] = mockLoadURLs.mock.calls;
    act(() => {
      mockListeners.loaditem({ source: decoded, data: sopUid('uid-0') });
      mockListeners.load({});
      mockListeners.loadend({ dataid: '0' });
    });
    await waitFor(() =>
      expect(
        (
          screen.getByRole('button', {
            name: 'Complete Review',
          }) as HTMLButtonElement
        ).disabled
      ).toBe(false)
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockLoadURLs).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls.join(' ')).not.toMatch(
      /maximum update depth|too many re-renders/i
    );
  } finally {
    cleanup();
    fakeFiles.uninstall();
    errors.mockRestore();
    endProjectSession();
    window.keycloak = previousAuth;
    Object.assign(globalThis, { TextDecoder: previousDecoder });
  }
});
