/**
 * Issue #85 (Blind Review) Phase 85.2: the project clinical pages render only
 * the caller's own review data and physical information.
 *
 * Each page is rendered twice from the same own state: once with exactly the
 * allow-listed API responses, once with peer clinical fields added to every
 * object of every response (votes, identities, comments, implicit Normals,
 * progress, aggregate states and counters, conflict flags, resolutions). A
 * backend regression could add such fields; the pages must ignore them. The
 * rendered DOM (text, colours/classes, counters, tooltips, accessibility
 * labels, own progress and completion indicators) must be identical, and no
 * peer marker may appear. The real ProjectReviewViewer (dwv) is covered by
 * ProjectReviewViewer.blindReview.spec.tsx.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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
import {
  canonicalDom,
  PEER_MARKERS,
  withPeerEvidence,
} from './testing/blindReviewTesting';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- synthetic JSON under test
type Json = any;

const projectId = '00000000-0000-4000-8000-000000000001';
const patientId = '00000000-0000-4000-8000-000000000003';
const studyId = '00000000-0000-4000-8000-000000000004';
const seriesId = '00000000-0000-4000-8000-000000000005';
const images = [
  '00000000-0000-4000-8000-000000000006',
  '00000000-0000-4000-8000-000000000008',
  '00000000-0000-4000-8000-000000000009',
];
const revision = 'a'.repeat(64);
let mockTainted = false;
let mockCanReview = true;
let mockCompletionCurrent = true;

const project = (): ResearchProjectRecord => ({
  id: projectId,
  slug: 'synthetic-a',
  name: 'Synthetic A',
  description: null,
  status: ResearchProjectStatus.ACTIVE,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});
const patient = () => ({
  id: patientId,
  slug: 'synthetic-patient',
  name: 'Synthetic Patient',
  studyCount: 1,
  seriesCount: 1,
  imageCount: 3,
});
const study = () => ({
  id: studyId,
  studyDate: '2026-01-01',
  studyTime: '120000',
  seriesCount: 1,
  imageCount: 3,
});
const summary = () => ({
  id: seriesId,
  studyId,
  seriesNumber: 1,
  seriesDescription: 'Synthetic Series',
  modality: 'CT',
  imageType: null,
  convolutionKernel: null,
  sliceThickness: null,
  imageCount: 3,
  brokenCount: 0,
  orientationCount: 1,
  multiFrameImageCount: 0,
  geometryCount: 1,
  geometryIncompleteCount: 0,
  reviewable: true,
  currentImageSetRevision: revision,
  ownVotedCount: 1,
  ownCompletionCurrent: mockCompletionCurrent,
});
/** Own state: one explicit Abnormal vote with a comment, two implicit Normals, a completion. */
const detail = (): ProjectSeriesDetail => ({
  projectId,
  patientId,
  studyId,
  series: summary(),
  currentImageSetRevision: revision,
  images: images.map((id, index) => ({
    id,
    fileUrl: `/api/v1/projects/${projectId}/patients/${patientId}/series/${seriesId}/images/${id}/file`,
    instanceNumber: index + 1,
    orientationGroup: 1,
    isBroken: false,
    brokenReason: null,
    ownVote:
      index === 0
        ? {
            id: images[0],
            vote: PatientImageReviewVoteTypes.ABNORMAL,
            comment: 'Own synthetic comment',
            revision: 2,
          }
        : null,
    ownImplicitNormal: index > 0,
  })),
  ownCompletion: {
    id: images[1],
    completedAt: '2026-01-01T10:00:00.000Z',
    imageSetRevision: mockCompletionCurrent ? revision : 'b'.repeat(64),
    current: mockCompletionCurrent,
  },
});
const served = <T,>(value: T): T =>
  mockTainted ? withPeerEvidence(value) : value;

jest.mock('../../auth/useAuth', () => ({
  useAuth: () => ({
    userId: 'synthetic-reviewer',
    sessionKey: 'generation-a',
    canReadProjects: true,
    canReviewProjects: mockCanReview,
  }),
}));
jest.mock('../../layouts', () => ({
  DefaultLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../components/lib/DicomViewer/DicomViewer', () => ({
  DicomViewer: () => <div data-testid="synthetic-dwv" />,
}));
// The real review Viewer (dwv) has its own Blind Review spec.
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
jest.mock('../../store/apis/lib/projectApi', () => {
  const query =
    (value: () => unknown) => (_scope: unknown, options: { skip: boolean }) =>
      options.skip
        ? { currentData: undefined }
        : { currentData: served(value()), isFetching: false };
  return {
    useGetProjectQuery: query(project),
    useGetProjectPatientsQuery: query(() => [patient()]),
    useGetProjectPatientQuery: query(patient),
    useGetProjectPatientStudiesQuery: query(() => [study()]),
    useGetProjectStudySeriesQuery: query(() => [summary()]),
    useGetProjectSeriesDetailQuery: query(detail),
  };
});

const pages = {
  patients: `/projects/${projectId}/patients`,
  patient: `/projects/${projectId}/patients/${patientId}`,
  study: `/projects/${projectId}/patients/${patientId}/studies/${studyId}`,
  series: `/projects/${projectId}/patients/${patientId}/studies/${studyId}/series/${seriesId}`,
};
const renderPage = (path: string) => {
  const view = render(
    <MemoryRouter initialEntries={[path]}>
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
  const dom = canonicalDom(view.container);
  cleanup();
  return dom;
};
const twice = (path: string) => {
  mockTainted = false;
  const clean = renderPage(path);
  mockTainted = true;
  const tainted = renderPage(path);
  mockTainted = false;
  return { clean, tainted };
};

beforeEach(() => {
  mockTainted = false;
  mockCanReview = true;
  mockCompletionCurrent = true;
});

describe('Issue #85 project clinical pages render own data only', () => {
  it('the taint really adds peer evidence at every level of every response', () => {
    mockTainted = true;
    const value = served(detail()) as unknown as Record<string, Json>;
    expect(value.votes[0].reviewerName).toBe(PEER_MARKERS[1]);
    expect(value.series.reviewState).toBe('CONFLICTED');
    expect(value.images[0].votes[0].comment).toBe(PEER_MARKERS[0]);
    expect(value.images[0].ownVote.reviewerName).toBe(PEER_MARKERS[1]);
    expect(value.ownCompletion.completedBy).toEqual([PEER_MARKERS[1]]);
    // Own fields are untouched.
    expect(value.images[0].ownVote.comment).toBe('Own synthetic comment');
    expect(value.series.ownVotedCount).toBe(1);
  });

  it.each(Object.entries(pages))(
    '%s page: identical DOM with and without peer evidence',
    (_name, path) => {
      for (const canReview of [true, false]) {
        for (const current of [true, false]) {
          mockCanReview = canReview;
          mockCompletionCurrent = current;
          const { clean, tainted } = twice(path);
          expect(tainted).toBe(clean);
          for (const marker of PEER_MARKERS)
            expect(tainted).not.toContain(marker);
          expect(tainted).not.toMatch(/conflict/i);
        }
      }
    }
  );

  it('still shows the legitimate own-review indicators and physical information', () => {
    mockTainted = true;
    render(
      <MemoryRouter initialEntries={[pages.series]}>
        <Routes>
          <Route
            path="/projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId"
            element={<ProjectSeriesPage />}
          />
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByText('Your review')).toBeTruthy();
    expect(screen.getByText('1 of 3 images explicitly voted')).toBeTruthy();
    expect(screen.getByText('Current completion')).toBeTruthy();
    expect(screen.getByText(/Image 1: abnormal/)).toBeTruthy();
    expect(screen.getAllByText(/Implicit Normal/)).toHaveLength(2);
    expect(screen.getByTestId('synthetic-dwv')).toBeTruthy();
  });

  it('shows no review data at all to a reader without a clinical capability', () => {
    mockTainted = true;
    mockCanReview = false;
    const dom = renderPage(pages.series);
    expect(dom).not.toContain('Your review');
    expect(dom).not.toContain('Own synthetic comment');
    expect(dom).not.toContain('explicitly voted');
  });
});
