import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, Link } from 'react-router-dom';
import {
  PatientImageReviewVoteTypes,
  ResearchProjectStatus,
  type ResearchProjectRecord,
} from '@libs/schemas';
import type { ProjectSeriesDetail } from '../../store/apis/lib/projectApi';
import {
  ProjectPatientPage,
  ProjectPatientsPage,
  ProjectSeriesPage,
  ProjectStudyPage,
} from './ProjectClinicalPages';

const a = '00000000-0000-4000-8000-000000000001';
const b = '00000000-0000-4000-8000-000000000002';
const patientId = '00000000-0000-4000-8000-000000000003';
const studyId = '00000000-0000-4000-8000-000000000004';
const seriesId = '00000000-0000-4000-8000-000000000005';
const imageId = '00000000-0000-4000-8000-000000000006';
const exclusiveSeriesId = '00000000-0000-4000-8000-000000000007';
const secondImageId = '00000000-0000-4000-8000-000000000008';
const otherExclusiveSeriesId = '00000000-0000-4000-8000-000000000009';
const mockViewer = jest.fn((props: unknown) => (
  <div data-testid="synthetic-dwv" data-scoped={props !== undefined} />
));
let mockGeneration = 'generation-a';
let mockCanRead = true;
let mockCanReview = true;
let mockArchived = false;
let mockWrongPatient = false;
let mockWrongStudy = false;
let mockWrongSeries = false;
let mockWrongProject = false;
let mockLoadError: unknown;
let mockRevision = 'a'.repeat(64);

const project = (id: string): ResearchProjectRecord => ({
  id,
  slug: id === a ? 'synthetic-a' : 'synthetic-b',
  name: id === a ? 'Synthetic A' : 'Synthetic B',
  description: null,
  status: mockArchived
    ? ResearchProjectStatus.ARCHIVED
    : ResearchProjectStatus.ACTIVE,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});
const patient = () => ({
  id: mockWrongPatient ? b : patientId,
  slug: 'synthetic-patient',
  name: 'Shared Patient',
  studyCount: 1,
  seriesCount: 2,
  imageCount: 2,
});
const study = () => ({
  id: mockWrongStudy ? b : studyId,
  studyDate: '2026-01-01',
  studyTime: '120000',
  seriesCount: 2,
  imageCount: 2,
});
const summary = (id = seriesId) => ({
  id: mockWrongSeries ? b : id,
  studyId,
  seriesNumber: 1,
  seriesDescription: 'Shared Synthetic Series',
  modality: 'CT',
  imageType: null,
  convolutionKernel: null,
  sliceThickness: null,
  imageCount: id === seriesId ? 2 : 0,
  brokenCount: 0,
  orientationCount: 1,
  multiFrameImageCount: 0,
  geometryCount: id === seriesId ? 2 : 0,
  geometryIncompleteCount: 0,
  reviewable: id === seriesId,
  currentImageSetRevision: mockRevision,
  ownVotedCount: 1,
  ownCompletionCurrent: false,
});
const detail = (projectId: string): ProjectSeriesDetail => ({
  projectId: mockWrongProject ? b : projectId,
  patientId,
  studyId,
  series: summary(),
  currentImageSetRevision: mockRevision,
  images: [
    {
      id: imageId,
      fileUrl: `/api/v1/projects/${projectId}/patients/${patientId}/series/${seriesId}/images/${imageId}/file`,
      instanceNumber: 1,
      orientationGroup: 1,
      isBroken: false,
      brokenReason: null,
      ownVote: {
        id: projectId,
        vote:
          projectId === a
            ? PatientImageReviewVoteTypes.ABNORMAL
            : PatientImageReviewVoteTypes.NORMAL,
        comment:
          projectId === a ? 'Synthetic A comment' : 'Synthetic B comment',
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

jest.mock('../../auth/useAuth', () => ({
  useAuth: () => ({
    userId: 'synthetic-reviewer',
    sessionKey: mockGeneration,
    canReadProjects: mockCanRead,
    canReviewProjects: mockCanReview,
  }),
}));
jest.mock('../../layouts', () => ({
  DefaultLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../components/lib/DicomViewer/DicomViewer', () => ({
  DicomViewer: (props: unknown) => mockViewer(props),
}));
jest.mock('./ProjectReviewViewer', () => ({
  ProjectReviewViewer: (
    props: React.ComponentProps<
      typeof import('./ProjectReadOnlyViewer')['ProjectReadOnlyViewer']
    >
  ) => {
    const { ProjectReadOnlyViewer } = jest.requireActual(
      './ProjectReadOnlyViewer'
    );
    return <ProjectReadOnlyViewer {...props} />;
  },
}));
jest.mock('./projectDicomAuth', () => ({
  projectDicomAuthorization: () => ({
    isCurrent: () => true,
    getHeaders: async () => ({ authorization: 'synthetic' }),
  }),
}));
jest.mock('../../store/apis/lib/projectApi', () => ({
  useGetProjectQuery: (
    scope: { projectId: string },
    options: { skip: boolean }
  ) =>
    options.skip
      ? { currentData: undefined }
      : { currentData: project(scope.projectId), isFetching: false },
  useGetProjectPatientsQuery: (_scope: unknown, options: { skip: boolean }) =>
    options.skip ? { currentData: undefined } : { currentData: [patient()] },
  useGetProjectPatientQuery: (_scope: unknown, options: { skip: boolean }) =>
    options.skip ? { currentData: undefined } : { currentData: patient() },
  useGetProjectPatientStudiesQuery: (
    _scope: unknown,
    options: { skip: boolean }
  ) => (options.skip ? { currentData: undefined } : { currentData: [study()] }),
  useGetProjectStudySeriesQuery: (
    scope: { projectId: string },
    options: { skip: boolean }
  ) =>
    options.skip
      ? { currentData: undefined }
      : {
          currentData: [
            summary(),
            summary(
              scope.projectId === a ? exclusiveSeriesId : otherExclusiveSeriesId
            ),
          ],
        },
  useGetProjectSeriesDetailQuery: (
    scope: { projectId: string },
    options: { skip: boolean }
  ) =>
    options.skip
      ? { currentData: undefined }
      : mockLoadError
      ? {
          isError: true,
          error: mockLoadError,
          currentData: detail(scope.projectId),
        }
      : { currentData: detail(scope.projectId) },
}));

const routeTree = (initial: string) => (
  <MemoryRouter initialEntries={[initial]}>
    <Link
      to={`/projects/${b}/patients/${patientId}/studies/${studyId}/series/${seriesId}`}
    >
      Switch to B
    </Link>
    <Routes>
      <Route
        path="/projects/:projectId/patients"
        element={<ProjectPatientsPage />}
      />
      <Route
        path="/projects/:projectId/patients/:patientId"
        element={<ProjectPatientPage />}
      />
      <Route
        path="/projects/:projectId/patients/:patientId/studies/:studyId"
        element={<ProjectStudyPage />}
      />
      <Route
        path="/projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId"
        element={<ProjectSeriesPage />}
      />
    </Routes>
  </MemoryRouter>
);
const routes = (initial: string) => render(routeTree(initial));
const seriesPath = (projectId: string) =>
  `/projects/${projectId}/patients/${patientId}/studies/${studyId}/series/${seriesId}`;

beforeEach(() => {
  mockGeneration = 'generation-a';
  mockCanRead = true;
  mockCanReview = true;
  mockArchived = false;
  mockWrongPatient = false;
  mockWrongStudy = false;
  mockWrongSeries = false;
  mockWrongProject = false;
  mockLoadError = undefined;
  mockRevision = 'a'.repeat(64);
  mockViewer.mockClear();
});

describe('project clinical hierarchy', () => {
  it('keeps the Viewer mounted on metadata refetch and remounts for a changed image set', () => {
    const path = seriesPath(a);
    const view = routes(path);
    const original = screen.getByTestId('synthetic-dwv');
    view.rerender(routeTree(path));
    expect(screen.getByTestId('synthetic-dwv')).toBe(original);
    mockRevision = 'b'.repeat(64);
    view.rerender(routeTree(path));
    expect(screen.getByTestId('synthetic-dwv')).not.toBe(original);
  });
  it('navigates Patient → Study → Series with project UUIDs and physical counts', () => {
    routes(`/projects/${a}/patients`);
    expect(screen.getByText(/1 studies · 2 series · 2 images/)).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: /Shared Patient/ }));
    expect(screen.getByText(/Study 2026-01-01/)).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: /Study 2026-01-01/ }));
    expect(
      screen.getAllByText(/Shared Synthetic Series/).length
    ).toBeGreaterThan(0);
    expect(
      screen
        .getAllByRole('link', { name: /Shared Synthetic Series/ })[0]
        .getAttribute('href')
    ).toBe(seriesPath(a));
  });

  it('shows independent caller evidence for a shared physical Series and remounts on project switch', () => {
    routes(seriesPath(a));
    expect(screen.getByText('Synthetic A comment')).toBeTruthy();
    expect(screen.queryByText('Synthetic B comment')).toBeNull();
    expect(mockViewer).toHaveBeenCalled();
    const first = mockViewer.mock.calls.at(-1)?.[0] as {
      list: string[];
      toolbar?: unknown;
      renderContextActions?: unknown;
    };
    expect(first.list[0]).toContain(`/projects/${a}/`);
    expect(first.toolbar).toBeUndefined();
    expect(first.renderContextActions).toBeUndefined();
    fireEvent.click(screen.getByRole('link', { name: 'Switch to B' }));
    expect(screen.getByText('Synthetic B comment')).toBeTruthy();
    expect(screen.queryByText('Synthetic A comment')).toBeNull();
    const second = mockViewer.mock.calls.at(-1)?.[0] as { list: string[] };
    expect(second.list[0]).toContain(`/projects/${b}/`);
  });

  it("shows only the selected project's exclusive Series", () => {
    const path = (projectId: string) =>
      `/projects/${projectId}/patients/${patientId}/studies/${studyId}`;
    const first = routes(path(a));
    expect(
      screen
        .getByRole('link', { name: /not viewable as one stack/ })
        .getAttribute('href')
    ).toContain(exclusiveSeriesId);
    first.unmount();
    routes(path(b));
    const link = screen.getByRole('link', {
      name: /not viewable as one stack/,
    });
    expect(link.getAttribute('href')).toContain(otherExclusiveSeriesId);
    expect(link.getAttribute('href')).not.toContain(exclusiveSeriesId);
  });

  it('hides clinical evidence from technical readers and rejects archived projects', () => {
    mockCanReview = false;
    const view = routes(seriesPath(a));
    expect(screen.queryByText('Synthetic A comment')).toBeNull();
    view.unmount();
    mockViewer.mockClear();
    mockArchived = true;
    routes(seriesPath(a));
    expect(
      screen.getByText('This project resource is unavailable.')
    ).toBeTruthy();
    expect(mockViewer).not.toHaveBeenCalled();
  });

  it('says in the read-only Viewer that annotations are not saved (#81)', () => {
    mockCanReview = false;
    routes(seriesPath(a));
    expect(screen.getByTestId('synthetic-dwv')).toBeTruthy();
    expect(
      screen.getByText(
        'Annotations in this viewer are temporary and are not saved.'
      )
    ).toBeTruthy();
  });

  it('disposes the private Viewer after a failed partial load', () => {
    routes(seriesPath(a));
    const viewer = mockViewer.mock.calls.at(-1)?.[0] as {
      onLoadResult: (result: unknown) => void;
    };
    act(() =>
      viewer.onLoadResult({
        sliceCount: 1,
        errorCount: 1,
        metadataErrorCount: 0,
        loadedSources: [],
      })
    );
    expect(
      screen.getByText(/complete DICOM Series could not be loaded/)
    ).toBeTruthy();
    expect(screen.queryByTestId('synthetic-dwv')).toBeNull();
  });

  it('shows an incomplete-load notice and ignores a delayed callback from the previous project', () => {
    routes(seriesPath(a));
    const first = mockViewer.mock.calls.at(-1)?.[0] as {
      onLoadResult: (result: unknown) => void;
    };
    act(() =>
      first.onLoadResult({
        sliceCount: 1,
        errorCount: 0,
        metadataErrorCount: 0,
        loadedSources: [],
      })
    );
    expect(screen.getByText(/1 of 2 images are available/)).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Switch to B' }));
    act(() =>
      first.onLoadResult({
        sliceCount: 0,
        errorCount: 1,
        metadataErrorCount: 0,
        loadedSources: [],
      })
    );
    expect(screen.getByText('Synthetic B comment')).toBeTruthy();
    expect(
      screen.queryByText(/complete DICOM Series could not be loaded/)
    ).toBeNull();
  });

  it('fails closed on malformed or inconsistent hierarchy and forbidden reads', () => {
    const invalid = routes('/projects/not-a-uuid/patients');
    expect(
      screen.getByText('This project resource is unavailable.')
    ).toBeTruthy();
    invalid.unmount();
    mockWrongSeries = true;
    const wrong = routes(seriesPath(a));
    expect(
      screen.getByText('This project resource is unavailable.')
    ).toBeTruthy();
    expect(mockViewer).not.toHaveBeenCalled();
    wrong.unmount();
    mockWrongSeries = false;
    mockLoadError = { status: 403 };
    routes(seriesPath(a));
    expect(
      screen.getByText('You do not have access to this Research Project.')
    ).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Series' })).toBeTruthy();
    expect(screen.queryByText('Synthetic A comment')).toBeNull();
    expect(mockViewer).not.toHaveBeenCalled();
  });

  it('rejects wrong project, patient, Study and Series combinations before Viewer mount', () => {
    for (const kind of ['project', 'patient', 'study', 'series']) {
      if (kind === 'project') mockWrongProject = true;
      if (kind === 'patient') mockWrongPatient = true;
      if (kind === 'study') mockWrongStudy = true;
      if (kind === 'series') mockWrongSeries = true;
      const view = routes(seriesPath(a));
      expect(
        screen.getByText('This project resource is unavailable.')
      ).toBeTruthy();
      expect(mockViewer).not.toHaveBeenCalled();
      view.unmount();
      mockWrongProject = false;
      mockWrongPatient = false;
      mockWrongStudy = false;
      mockWrongSeries = false;
    }
  });
});
