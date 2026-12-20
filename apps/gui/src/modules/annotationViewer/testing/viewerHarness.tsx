/**
 * Issue #81 Phase 81.3b, tests only: the project review Viewer as it runs:
 * the real `ProjectReviewViewer`, `DicomViewer` and dwv 0.35.1, synthetic
 * DICOM files, the fake annotation API and a fake Keycloak session.
 */
import './browserParts';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { Link, createMemoryRouter, RouterProvider, Outlet, useParams } from 'react-router-dom';
import { HeaderAuth } from '../../../components/lib/Header/HeaderAuth';
import { snapshotInstanceHeader } from '../../../components/lib/DicomViewer/DicomViewer.measurementPolicy';
import { AuthContext, type AuthContextType } from '../../../auth/AuthContext';
import { projectCapabilitySignature, tokenClaims } from '../../../auth/projectCapabilities';
import { beginProjectSession, endProjectSession } from '../../../auth/projectSession';
import { ProjectReviewViewer } from '../../../pages/ProjectsPage/ProjectReviewViewer';
import { apiBaseUrl, apiStore } from '../../../store/apis/lib/apiStore';
import type { ProjectSeriesDetail } from '../../../store/apis/lib/projectApi';
import { imageFingerprint, sha256Hex } from '../../annotationPersistence';
import { createFakeAnnotationServer } from '../../annotationPersistence/testing/fakeAnnotationServer';
import { annotationRuntime, createAnnotationRuntime, setAnnotationRuntimeForTests } from '../runtime';
import { installFakeFiles } from './fakeFiles';
import { CT_CLASS, UID_ROOT, sopUidOf, syntheticDicom } from './syntheticDicom';

export const REVIEWER_A = 'synthetic-doctor-a';
export const REVIEWER_B = 'synthetic-doctor-b';

const tokenOf = (sub: string, variant = 0) =>
  `h.${btoa(JSON.stringify({ sub, v: variant, realm_access: { roles: ['doctor'] } }))}.s`;

export interface SeriesFixture {
  projectId: string;
  patientId: string;
  studyId: string;
  seriesId: string;
  images: { id: string; sop: string; url: string; sha256: string; fingerprint: string }[];
  detail: ProjectSeriesDetail;
}

export const createViewerHarness = async ({
  dwv,
  slices = 3,
  spacing,
}: {
  dwv: typeof import('dwv');
  slices?: number;
  /** Pixel Spacing of the first Series (null: none). */
  spacing?: string | null;
}) => {
  const files = installFakeFiles();
  const server = createFakeAnnotationServer();
  server.db.images.clear();
  server.images.length = 0;

  const addSeries = async (
    scope: { projectId: string; patientId: string; studyId: string; seriesId: string },
    root: string,
    sourceRoot = root
  ): Promise<SeriesFixture> => {
    server.db.projects.set(scope.projectId, { archived: false });
    server.db.projectSeries.add(`${scope.projectId}|${scope.seriesId}`);
    server.db.series.set(scope.seriesId, { patientId: scope.patientId, studyId: scope.studyId });
    server.db.patients.set(scope.patientId, { trashed: false });
    const known = [...server.db.images].filter(([, image]) => image.seriesId === scope.seriesId);
    const images: SeriesFixture['images'] = [];
    for (let index = 0; index < slices; index++) {
      const bytes = syntheticDicom({ index, root: sourceRoot, ...(spacing === undefined ? {} : { spacing }) });
      const id = known[index]?.[0] ?? globalThis.crypto.randomUUID();
      const sop = sopUidOf(index, sourceRoot);
      const sha256 = await sha256Hex(bytes);
      const parser = new dwv.DicomParser();
      parser.parse(bytes);
      const fingerprint = await imageFingerprint(
        snapshotInstanceHeader(parser.getDicomElements() as never)
      );
      const path = `/api/v1/projects/${scope.projectId}/patients/${scope.patientId}/series/${scope.seriesId}/images/${id}/file`;
      const url = new URL(path, new URL(apiBaseUrl, window.location.origin).origin).href;
      files.files.set(url, bytes);
      images.push({ id, sop, url, sha256, fingerprint });
      server.db.images.set(id, {
        seriesId: scope.seriesId,
        sopInstanceUid: sop,
        sopClassUid: CT_CLASS,
        rows: 32,
        columns: 32,
        numberOfFrames: null,
        fileSha256: sha256,
        broken: false,
      });
    }
    const revision = 'a'.repeat(64);
    const detail = {
      projectId: scope.projectId,
      patientId: scope.patientId,
      studyId: scope.studyId,
      series: {
        id: scope.seriesId,
        studyId: scope.studyId,
        seriesNumber: 1,
        seriesDescription: 'Synthetic Series',
        modality: 'CT',
        imageCount: slices,
        brokenCount: 0,
        reviewable: true,
        currentImageSetRevision: revision,
        ownVotedCount: 0,
        ownCompletionCurrent: false,
      },
      currentImageSetRevision: revision,
      images: images.map(({ id, url }, index) => ({
        id,
        fileUrl: new URL(url).pathname,
        instanceNumber: index + 1,
        orientationGroup: 1,
        isBroken: false,
        brokenReason: null,
        ownVote: null,
        ownImplicitNormal: false,
      })),
      ownCompletion: null,
    } as unknown as ProjectSeriesDetail;
    return { ...scope, images, detail };
  };

  const first = await addSeries(server.scope, UID_ROOT);
  /** Another Series of the same patient and project. */
  const second = await addSeries(
    { ...server.scope, seriesId: globalThis.crypto.randomUUID() },
    `${UID_ROOT}.9`
  );
  /** The first Series again, in another project. */
  const otherProject = await addSeries(
    { ...server.scope, projectId: globalThis.crypto.randomUUID() },
    UID_ROOT
  );
  const fixtures: Record<string, SeriesFixture> = { first, second, other: otherProject };

  // The session.
  const adapter = {
    token: undefined as string | undefined,
    clientId: 'dashboard',
    authenticated: true,
    updateToken: async (_minValidity?: number) => false,
    clearToken() {
      adapter.token = undefined;
    },
  };
  const previousKeycloak = window.keycloak;
  window.keycloak = adapter as never;
  const session = { subject: REVIEWER_A, key: '', variant: 0 };
  const signIn = (subject: string) => {
    session.subject = subject;
    session.variant += 1;
    adapter.token = tokenOf(subject, session.variant);
    session.key = beginProjectSession(
      projectCapabilitySignature(tokenClaims(adapter.token), adapter.clientId) ?? '',
      true,
      adapter.token,
      adapter
    );
  };
  signIn(REVIEWER_A);
  setAnnotationRuntimeForTests(createAnnotationRuntime({ fetch: server.fetch }));

  const store = configureStore({
    reducer: { [apiStore.reducerPath]: apiStore.reducer },
    middleware: (getDefault) => getDefault().concat(apiStore.middleware),
  });
  let logouts = 0;
  const Series = () => {
    const fixture = fixtures[useParams().name ?? ''];
    return (
      <ProjectReviewViewer
        detail={fixture.detail}
        context={{
          projectId: fixture.projectId,
          patientId: fixture.patientId,
          studyId: fixture.studyId,
          seriesId: fixture.seriesId,
          subject: session.subject,
          sessionKey: session.key,
          entryKey: 'synthetic-entry',
        }}
        reload={async () => fixture.detail}
      />
    );
  };
  const Shell = () => (
    <AuthContext.Provider
      value={
        {
          ready: true,
          authenticated: true,
          username: 'Synthetic Reviewer',
          userId: session.subject,
          roles: ['doctor'],
          isDoctor: true,
          login: () => undefined,
          logout: () => {
            logouts += 1;
          },
          hasRole: () => true,
        } as unknown as AuthContextType
      }
    >
      <HeaderAuth />
      <Link to="/series/first">first</Link>
      <Link to="/series/second">second</Link>
      <Link to="/series/other">other</Link>
      <Link to="/elsewhere">elsewhere</Link>
      <Outlet />
    </AuthContext.Provider>
  );
  const router = createMemoryRouter(
    [
      {
        path: '/',
        element: <Shell />,
        children: [
          { path: 'series/:name', element: <Series /> },
          { path: 'elsewhere', element: <p>Elsewhere</p> },
        ],
      },
    ],
    { initialEntries: ['/elsewhere', '/series/first'] }
  );

  return {
    files,
    server,
    first,
    second,
    otherProject,
    router,
    session,
    adapter,
    signIn,
    logouts: () => logouts,
    runtime: annotationRuntime,
    ui: (
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>
    ),
    dispose() {
      // Also removes its `beforeunload` guard from the shared window.
      annotationRuntime().discardAll();
      files.uninstall();
      endProjectSession();
      setAnnotationRuntimeForTests(undefined);
      window.keycloak = previousKeycloak;
    },
  };
};

/**
 * What the user does on the viewer's canvas, on dwv's own event path. The
 * layer on top gets the events, as in a browser (the first drawing adds one).
 */
export const drawOn = (from: [number, number], to: [number, number]) => {
  const fire = (type: string, [x, y]: [number, number]) => {
    const layers = document.querySelectorAll('[id^="layerGroup0-layer-"]');
    const top = layers[layers.length - 1];
    if (!top) throw new Error('No image on screen');
    const event = new MouseEvent(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { offsetX: { value: x }, offsetY: { value: y } });
    top.dispatchEvent(event);
  };
  fire('mousedown', from);
  fire('mousemove', to);
  fire('mouseup', to);
};
