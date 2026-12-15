import { configureStore } from '@reduxjs/toolkit';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Provider } from 'react-redux';
import { createBrowserRouter, Link, RouterProvider } from 'react-router-dom';
import { TextDecoder } from 'util';
import {
  beginProjectSession,
  endProjectSession,
} from '../../auth/projectSession';
import {
  projectCapabilitySignature,
  tokenClaims,
} from '../../auth/projectCapabilities';
import { apiStore } from '../../store/apis/lib/apiStore';
import type { ProjectSeriesDetail } from '../../store/apis/lib/projectApi';
import { ProjectReviewViewer } from './ProjectReviewViewer';
import { projectDicomAuthorization } from './projectDicomAuth';

const { Request } = require('node-fetch') as {
  Request: typeof globalThis.Request;
};

type SyntheticViewerProps = {
  list: string[];
  onCurrentItemChange: (source: string) => void;
  onLoadResult: (result: {
    sliceCount: number;
    errorCount: number;
    metadataErrorCount: number;
    loadedSources: string[];
  }) => void;
  leadingPanel: React.ReactNode;
  toolbar: React.ReactNode;
};
jest.mock('../../components/lib/DicomViewer/DicomViewer', () => ({
  DicomViewer: (props: SyntheticViewerProps) => (
    <>
      <button
        onClick={() => {
          props.onCurrentItemChange(props.list[0]);
          props.onLoadResult({
            sliceCount: 1,
            errorCount: 0,
            metadataErrorCount: 0,
            loadedSources: props.list,
          });
        }}
      >
        Show synthetic slice
      </button>
      {props.leadingPanel}
      {props.toolbar}
    </>
  ),
}));

const projectId = '00000000-0000-4000-8000-000000000001';
const patientId = '00000000-0000-4000-8000-000000000002';
const studyId = '00000000-0000-4000-8000-000000000003';
const seriesId = '00000000-0000-4000-8000-000000000004';
const imageId = '00000000-0000-4000-8000-000000000005';
const subject = 'synthetic-reviewer';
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

it('blocks real browser POP Back and Forward despite the transient pathname change', async () => {
  const originalPath = window.location.pathname;
  const previousAuth = window.keycloak;
  const previousDecoder = globalThis.TextDecoder;
  const previousRequest = globalThis.Request;
  Object.assign(globalThis, { TextDecoder, Request });
  window.history.replaceState(null, '', '/before');
  const token = `h.${btoa(
    JSON.stringify({ sub: subject, realm_access: { roles: ['doctor'] } })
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
  const guard = projectDicomAuthorization(
    { projectId, patientId, seriesId, subject, sessionKey },
    '/review'
  );
  const store = configureStore({
    reducer: { [apiStore.reducerPath]: apiStore.reducer },
    middleware: (getDefault) => getDefault().concat(apiStore.middleware),
  });
  const router = createBrowserRouter([
    { path: '/before', element: <Link to="/review">Open review</Link> },
    {
      path: '/review',
      element: (
        <>
          <Link to="/after">Next page</Link>
          <ProjectReviewViewer
            detail={detail}
            context={{
              projectId,
              patientId,
              studyId,
              seriesId,
              subject,
              sessionKey,
              entryKey: 'synthetic-review-entry',
            }}
            reload={async () => detail}
          />
        </>
      ),
    },
    { path: '/after', element: <Link to="/review">Back to review</Link> },
  ]);
  const popPaths: string[] = [];
  const observePop = () => popPaths.push(window.location.pathname);
  window.addEventListener('popstate', observePop);
  try {
    render(
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>
    );
    fireEvent.click(screen.getByText('Open review'));
    await screen.findByText('Show synthetic slice');
    fireEvent.click(screen.getByText('Show synthetic slice'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
      target: { value: 'unsaved Back draft' },
    });

    expect(guard.isCurrent()).toBe(true);
    act(() => window.history.back());
    await screen.findByText('Discard unsaved review?');
    expect(popPaths).toContain('/before');
    expect(guard.isAuthorizedSession()).toBe(true);
    await waitFor(() => expect(window.location.pathname).toBe('/review'));
    expect(screen.getByDisplayValue('unsaved Back draft')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.pathname).toBe('/review');
    expect(screen.getByDisplayValue('unsaved Back draft')).toBeTruthy();

    act(() => window.history.back());
    await screen.findByText('Discard unsaved review?');
    fireEvent.click(screen.getByRole('button', { name: 'Discard and leave' }));
    await screen.findByText('Open review');
    expect(window.location.pathname).toBe('/before');

    act(() => window.history.forward());
    await screen.findByText('Show synthetic slice');
    fireEvent.click(screen.getByText('Next page'));
    await screen.findByText('Back to review');
    act(() => window.history.back());
    await screen.findByText('Show synthetic slice');
    fireEvent.click(screen.getByText('Show synthetic slice'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
      target: { value: 'unsaved Forward draft' },
    });
    act(() => window.history.forward());
    await screen.findByText('Discard unsaved review?');
    expect(popPaths).toContain('/after');
    await waitFor(() => expect(window.location.pathname).toBe('/review'));
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByDisplayValue('unsaved Forward draft')).toBeTruthy();
    act(() => window.history.forward());
    await screen.findByText('Discard unsaved review?');
    fireEvent.click(screen.getByRole('button', { name: 'Discard and leave' }));
    await screen.findByText('Back to review');
    expect(window.location.pathname).toBe('/after');

    await act(async () => {
      await router.navigate('/review');
    });
    await screen.findByText('Show synthetic slice');
    fireEvent.click(screen.getByText('Show synthetic slice'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Your comment' }), {
      target: { value: 'revoked-role draft' },
    });
    adapter.token = `h.${btoa(
      JSON.stringify({ sub: subject, realm_access: { roles: ['user'] } })
    )}.s`;
    act(() => window.history.back());
    await screen.findByText('Back to review');
    expect(window.location.pathname).toBe('/after');
    expect(screen.queryByText('Discard unsaved review?')).toBeNull();
  } finally {
    window.removeEventListener('popstate', observePop);
    router.dispose();
    endProjectSession();
    window.keycloak = previousAuth;
    Object.assign(globalThis, {
      TextDecoder: previousDecoder,
      Request: previousRequest,
    });
    window.history.replaceState(null, '', originalPath);
  }
});
