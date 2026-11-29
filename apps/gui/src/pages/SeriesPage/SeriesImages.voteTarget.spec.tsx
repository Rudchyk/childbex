/**
 * The image a radiologist votes on is the image dwv shows (Issue #68, P0
 * data integrity). The real viewer, Series review and vote form run on a
 * fake dwv; only the vote request is replaced. dwv picks the first slice it
 * shows itself (its view controller's position, often not the last loaded
 * slice) and reports it with no `positionchange`: the review header, the
 * slice list, the vote form and the vote request must all name that image
 * (its SOP Instance UID -> its file -> its PatientImage id), never an
 * assumed, previous or another Series' image.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PatientSeriesResponse, SeriesImage } from '@libs/schemas';
import { SeriesImages } from './SeriesImages';

/** One fake dwv App per viewer mount: its listeners, by event. */
interface MockApp {
  listeners: Record<string, (event: unknown) => void>;
  loadURLs: jest.Mock;
}
const mockApps: MockApp[] = [];
/** The dwv volume (slice order) and the slice its view shows. */
let mockUids: string[] = [];
let mockShownIndex = 0;
const mockAddVote = jest.fn(() => ({ unwrap: () => Promise.resolve({}) }));
const mockUpdateVote = jest.fn(() => ({ unwrap: () => Promise.resolve({}) }));

jest.mock('dwv', () => {
  class Style {
    applyZoomScale(value: number) {
      return { x: value, y: value };
    }
    getStrokeWidth() {
      return 2;
    }
  }
  const style = new Style();
  const viewController = () => ({
    canScroll: () => true,
    isMonochrome: () => true,
    getCurrentIndex: () => ({ getValues: () => [0, 0, mockShownIndex] }),
  });
  const image = () => ({
    getGeometry: () => ({
      getSize: () => ({ get: () => mockUids.length, getTotalSize: () => mockUids.length }),
    }),
    getImageUid: (index: { values: number[] }) => mockUids[index.values[2]],
  });
  return {
    App: jest.fn().mockImplementation(() => {
      const app: MockApp = { listeners: {}, loadURLs: jest.fn() };
      mockApps.push(app);
      return {
        init: jest.fn(),
        addEventListener: (name: string, listener: (event: unknown) => void) => {
          app.listeners[name] = listener;
        },
        loadURLs: app.loadURLs,
        loadFiles: jest.fn(),
        reset: jest.fn(),
        abortAllLoads: jest.fn(),
        abortLoad: jest.fn(),
        fitToContainer: jest.fn(),
        resetZoomPan: jest.fn(),
        defaultOnKeydown: jest.fn(),
        getStyle: () => style,
        setTool: jest.fn(),
        setToolFeatures: jest.fn(),
        getActiveLayerGroup: () => ({
          setActiveLayer: jest.fn(),
          getActiveViewLayer: () => undefined,
          getBaseViewLayer: () => undefined,
          getDrawLayers: () => [],
        }),
        getMetaData: () => ({}),
        getData: () => (mockUids.length ? { image: image() } : undefined),
        getDataIds: () => [],
        getViewLayersByDataId: () => [{ getViewController: viewController }],
        getDrawLayers: () => [],
      };
    }),
    AppOptions: jest.fn().mockImplementation(() => ({})),
    ViewConfig: jest.fn(),
    Index: jest.fn().mockImplementation(function (this: { values: number[] }, values: number[]) {
      this.values = values;
    }),
    Point2D: jest.fn(),
    custom: {},
  };
});
// The viewer's footer and local import play no part in the target; of its
// toolbar, only the focus mode toggle and the actions it ends with.
jest.mock('../../components/lib/DicomViewer/DicomViewerTools', () => ({
  DicomViewerTools: ({
    isFocusMode,
    onToggleFocusMode,
    actions,
  }: {
    isFocusMode?: boolean;
    onToggleFocusMode?: () => void;
    actions?: unknown;
  }) => (
    <div>
      <button type="button" aria-pressed={!!isFocusMode} onClick={onToggleFocusMode}>
        Focus mode
      </button>
      {actions as never}
    </div>
  ),
}));
jest.mock('../../components/lib/DicomViewer/DicomViewerFooter', () => ({
  DicomViewerFooter: () => null,
}));
jest.mock('../../components/lib/DicomViewer/DicomViewerDropbox', () => ({
  DicomViewerDropbox: () => null,
}));
jest.mock('../../components', () => ({
  DicomViewer: jest.requireActual('../../components/lib/DicomViewer/DicomViewer').DicomViewer,
  DialogAreYouSure: jest.requireActual('../../components/lib/DialogAreYouSure/DialogAreYouSure')
    .DialogAreYouSure,
}));
jest.mock('../../store/apis', () => ({
  apiBaseUrl: '/api/v1',
  useCompleteSeriesReviewMutation: () => [jest.fn(), { isLoading: false }],
  useBulkReviewVoteMutation: () => [jest.fn(), { isLoading: false }],
  useAddPatientImageReviewVoteMutation: () => [mockAddVote, { isLoading: false }],
  useUpdatePatientImageReviewVoteMutation: () => [mockUpdateVote, { isLoading: false }],
}));
jest.mock('../../auth/useAuth', () => ({
  useAuth: () => ({
    userId: 'sub-me',
    isDoctor: true,
    isAdmin: false,
    roles: ['doctor'],
    hasRole: () => true,
  }),
}));
jest.mock('../../modules/archiveUpload/httpTransport', () => ({
  keycloakAuthHeaders: async () => ({ authorization: 'Bearer t' }),
}));
jest.mock('../../modules/notifications', () => ({
  useNotifications: () => ({ notifyError: jest.fn(), notifySuccess: jest.fn() }),
}));
jest.mock('./LLMCheckItems', () => ({ LLMCheckItems: () => null }));

const PATIENT = '11111111-1111-4111-8111-111111111111';

const image = (id: string, instanceNumber: number): SeriesImage => ({
  id,
  fileUrl: `/patients/${PATIENT}/images/${id}/file`,
  instanceNumber,
  orientationGroup: 0,
  isBroken: false,
  brokenReason: null,
  reviewState: 'NOT_REVIEWED' as SeriesImage['reviewState'],
  reviewStateSource: 'NONE' as SeriesImage['reviewStateSource'],
  status: 'not_reviewed' as SeriesImage['status'],
  isAbnormal: false,
  votesCount: 0,
  normalVotes: 0,
  abnormalVotes: 0,
  uncertainVotes: 0,
  adminResolutionId: null,
  adminResolutionName: null,
  resolutionComment: null,
  resolvedAt: null,
  votes: [],
  implicitNormals: [],
});

/** A Series of `count` images (`<prefix>1`..), in reverse API order. */
const series = (seriesId: string, prefix: string, count: number): PatientSeriesResponse => ({
  patient: { id: PATIENT, slug: 'synthetic' },
  study: { id: '44444444-4444-4444-8444-444444444444', studyDate: '2026-01-02', studyTime: null },
  series: {
    id: seriesId,
    studyId: '44444444-4444-4444-8444-444444444444',
    seriesNumber: 2,
    seriesDescription: 'AXIAL',
    modality: 'CT',
    imageType: null,
    convolutionKernel: null,
    sliceThickness: null,
    imageCount: count,
    review: { total: count, broken: 0, notReviewed: count, normal: 0, abnormal: 0, uncertain: 0, conflicted: 0 },
    orientationCount: 1,
    multiFrameImageCount: 0,
    geometryCount: 1,
    geometryIncompleteCount: 0,
    reviewable: true,
  },
  images: Array.from({ length: count }, (_, i) => image(`${prefix}${count - i}`, count - i)),
  review: { imageSetRevision: 'rev', completions: [] },
});
const SERIES_A = '55555555-5555-4555-8555-555555555555';
const SERIES_B = '66666666-6666-4666-8666-666666666666';

const fileOf = (id: string) => `/api/v1/patients/${PATIENT}/images/${id}/file`;
/** The image's SOP Instance UID (synthetic). */
const sopOf = (id: string) => `1.2.826.0.1.3680043.10.9999.${id}`;

/** The current viewer's fake dwv App. */
const app = () => mockApps[mockApps.length - 1];
const fire = (target: MockApp, name: string, event: unknown) =>
  act(() => target.listeners[name]?.(event));

/**
 * dwv loads `ids` (in this arrival order) and sorts them into `volume`
 * (by Instance Number here), its view showing `volume[shown]`.
 */
const loadVolume = async (target: MockApp, arrival: string[], volume: string[], shown: number, dataid = '0') => {
  await waitFor(() => expect(target.loadURLs).toHaveBeenCalled());
  mockUids = volume.map(sopOf);
  mockShownIndex = shown;
  act(() => {
    target.listeners.loadstart({ dataid });
    for (const id of arrival) {
      target.listeners.loaditem({
        dataid,
        source: fileOf(id),
        data: { '00080018': { value: [sopOf(id)] } },
      });
    }
    target.listeners.load({ dataid });
    target.listeners.loadend({ dataid });
  });
};

const header = () => screen.getByTestId('review-header').textContent;
const voteButton = () => screen.queryByRole('button', { name: 'Vote' });
const vote = (opinion: 'Normal' | 'Abnormal' | 'Not sure') => {
  fireEvent.click(screen.getByRole('radio', { name: opinion }));
  fireEvent.click(voteButton() as HTMLElement);
};
/** The active row of the slice list (the slice on screen). */
const activeRow = () =>
  screen
    .getAllByTestId('slice-row')
    .filter((row) => within(row).queryByRole('button', { current: true }))
    .map((row) => row.getAttribute('data-image-id'));

beforeEach(() => {
  mockApps.length = 0;
  mockUids = [];
  mockShownIndex = 0;
  jest.clearAllMocks();
  window.requestAnimationFrame = jest.fn((frame: FrameRequestCallback) => {
    frame(0);
    return 0;
  });
  window.cancelAnimationFrame = jest.fn();
  window.scrollTo = jest.fn(); // not in jsdom (focus mode restores the scroll)
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
  })) as never;
});

describe('Series review: the vote target is the image on screen (Issue #68)', () => {
  it.each([
    [1, 0],
    [3, 0],
    [3, 1],
    [20, 0],
    [20, 7],
    [250, 0],
    [250, 124],
  ])(
    'of %i images, dwv showing slice %i (no positionchange): a vote right after the load goes to that image',
    async (count, shown) => {
      const data = series(SERIES_A, 'a', count);
      render(<SeriesImages key={SERIES_A} data={data} />);
      // Volume order: by Instance Number (a1..); arrival: API order.
      const volume = Array.from({ length: count }, (_, i) => `a${i + 1}`);
      await loadVolume(app(), data.images.map(({ id }) => id), volume, shown);

      const target = volume[shown];
      expect(header()).toBe(`Review — Slice ${shown + 1} / ${count} loaded · Instance #${shown + 1}`);
      expect(activeRow()).toEqual([target]);
      vote('Abnormal');
      expect(mockAddVote).toHaveBeenCalledTimes(1);
      expect(mockAddVote).toHaveBeenCalledWith({ id: target, vote: 'abnormal', comment: '' });
    }
  );

  it('votes on another slice once dwv shows it, and on the first one again after returning', async () => {
    const data = series(SERIES_A, 'a', 3);
    render(<SeriesImages key={SERIES_A} data={data} />);
    await loadVolume(app(), ['a3', 'a1', 'a2'], ['a1', 'a2', 'a3'], 1);
    expect(header()).toBe('Review — Slice 2 / 3 loaded · Instance #2');

    fire(app(), 'positionchange', { dataid: '0', data: { imageUid: sopOf('a3') } });
    expect(header()).toBe('Review — Slice 3 / 3 loaded · Instance #3');
    expect(activeRow()).toEqual(['a3']);
    vote('Not sure');
    expect(mockAddVote).toHaveBeenLastCalledWith({ id: 'a3', vote: 'uncertain', comment: '' });

    fire(app(), 'positionchange', { dataid: '0', data: { imageUid: sopOf('a2') } });
    expect(activeRow()).toEqual(['a2']);
    vote('Normal');
    expect(mockAddVote).toHaveBeenLastCalledWith({ id: 'a2', vote: 'normal', comment: '' });
    expect(mockAddVote).toHaveBeenCalledTimes(2);
  });

  it('keeps the image on screen when slices arrive later and are sorted in before it', async () => {
    const data = series(SERIES_A, 'a', 3);
    render(<SeriesImages key={SERIES_A} data={data} />);
    // a3 and a1 first; dwv shows a3 (index 1); loadend comes early.
    await loadVolume(app(), ['a3', 'a1'], ['a1', 'a3'], 1);
    expect(activeRow()).toEqual(['a3']);

    // a2 arrives and is sorted in before a3: the same image, now index 2.
    mockUids = ['a1', 'a2', 'a3'].map(sopOf);
    mockShownIndex = 2;
    act(() => {
      app().listeners.loaditem({ dataid: '0', source: fileOf('a2'), data: { '00080018': { value: [sopOf('a2')] } } });
      app().listeners.dataupdate({ dataid: '0' });
    });
    expect(header()).toBe('Review — Slice 3 / 3 loaded · Instance #3');
    vote('Abnormal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a3', vote: 'abnormal', comment: '' });
  });

  it('offers no vote while the image on screen is not confirmed', async () => {
    const data = series(SERIES_A, 'a', 3);
    render(<SeriesImages key={SERIES_A} data={data} />);
    // Nothing loaded yet.
    expect(voteButton()).toBeNull();
    await loadVolume(app(), ['a1', 'a2', 'a3'], ['a1', 'a2', 'a3'], 0);
    expect(voteButton()).not.toBeNull();

    // dwv reports an image that is not a slice of the shown volume.
    fire(app(), 'positionchange', { dataid: '0', data: { imageUid: '1.2.3.unknown' } });
    expect(voteButton()).toBeNull();
    expect(header()).toBe('Review — no slice shown yet');
    expect(activeRow()).toEqual([]);
    expect(mockAddVote).not.toHaveBeenCalled();
  });

  it('offers no vote while dwv shows no image (valid: false), and votes on the next slice shown', async () => {
    const data = series(SERIES_A, 'a', 3);
    render(<SeriesImages key={SERIES_A} data={data} />);
    await loadVolume(app(), ['a1', 'a2', 'a3'], ['a1', 'a2', 'a3'], 1);
    expect(voteButton()).not.toBeNull();

    // A position out of the volume: dwv clears the canvas, sends no image.
    fire(app(), 'positionchange', { dataid: '0', valid: false });
    expect(voteButton()).toBeNull();
    expect(header()).toBe('Review — no slice shown yet');
    expect(activeRow()).toEqual([]);

    // Slices re-read (e.g. a late one): still nothing shown, no vote.
    act(() => app().listeners.dataupdate({ dataid: '0' }));
    expect(voteButton()).toBeNull();

    fire(app(), 'positionchange', { dataid: '0', valid: true, data: { imageUid: sopOf('a3') } });
    expect(header()).toBe('Review — Slice 3 / 3 loaded · Instance #3');
    vote('Abnormal');
    expect(mockAddVote).toHaveBeenCalledTimes(1);
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a3', vote: 'abnormal', comment: '' });
  });

  it('an invalid position of the previous Series does not touch the current target', async () => {
    const a = series(SERIES_A, 'a', 3);
    const { rerender } = render(<SeriesImages key={SERIES_A} data={a} />);
    await loadVolume(app(), ['a1', 'a2', 'a3'], ['a1', 'a2', 'a3'], 0);
    const appA = app();
    const b = series(SERIES_B, 'b', 3);
    rerender(<SeriesImages key={SERIES_B} data={b} />);
    await loadVolume(app(), ['b1', 'b2', 'b3'], ['b1', 'b2', 'b3'], 2, '1');

    // Late: A's viewer, and a stale data id on B's.
    fire(appA, 'positionchange', { dataid: '0', valid: false });
    fire(app(), 'positionchange', { dataid: '0', valid: false });
    expect(header()).toBe('Review — Slice 3 / 3 loaded · Instance #3');
    vote('Normal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'b3', vote: 'normal', comment: '' });
  });

  it("keeps the target through the draw layer's own position events", async () => {
    const data = series(SERIES_A, 'a', 3);
    render(<SeriesImages key={SERIES_A} data={data} />);
    await loadVolume(app(), ['a1', 'a2', 'a3'], ['a1', 'a2', 'a3'], 1);

    // dwv's draw layer (its annotation data id; valid; no image), e.g. on a
    // ruler drawn or a slice change with a drawing tool active.
    fire(app(), 'positionchange', { dataid: '1', srclayerid: 'draw-1', valid: true });
    fire(app(), 'positionchange', { valid: true });
    expect(header()).toBe('Review — Slice 2 / 3 loaded · Instance #2');
    vote('Not sure');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a2', vote: 'uncertain', comment: '' });
  });

  it('offers no vote for an image on screen without a PatientImage of this Series', async () => {
    const data = series(SERIES_A, 'a', 2);
    render(<SeriesImages key={SERIES_A} data={data} />);
    await waitFor(() => expect(app().loadURLs).toHaveBeenCalled());
    // dwv shows an image whose file is no image of this Series.
    mockUids = [sopOf('a1'), sopOf('x9'), sopOf('a2')];
    mockShownIndex = 1;
    act(() => {
      app().listeners.loadstart({ dataid: '0' });
      app().listeners.loaditem({ dataid: '0', source: fileOf('a1'), data: { '00080018': { value: [sopOf('a1')] } } });
      app().listeners.loaditem({ dataid: '0', source: '/api/v1/elsewhere/x9', data: { '00080018': { value: [sopOf('x9')] } } });
      app().listeners.loaditem({ dataid: '0', source: fileOf('a2'), data: { '00080018': { value: [sopOf('a2')] } } });
      app().listeners.loadend({ dataid: '0' });
    });
    expect(voteButton()).toBeNull();
    expect(mockAddVote).not.toHaveBeenCalled();
  });

  it('another Series starts without the previous image, and late reports of the first one change nothing', async () => {
    const a = series(SERIES_A, 'a', 3);
    const { rerender } = render(<SeriesImages key={SERIES_A} data={a} />);
    await loadVolume(app(), ['a1', 'a2', 'a3'], ['a1', 'a2', 'a3'], 2);
    expect(activeRow()).toEqual(['a3']);
    const appA = app();

    // Series B (same slice count): a new viewer.
    const b = series(SERIES_B, 'b', 3);
    rerender(<SeriesImages key={SERIES_B} data={b} />);
    expect(mockApps).toHaveLength(2);
    expect(voteButton()).toBeNull();
    expect(header()).toBe('Review — no slice shown yet');

    // A's viewer is gone; a late report of it is ignored.
    fire(appA, 'positionchange', { dataid: '0', data: { imageUid: sopOf('a1') } });
    expect(voteButton()).toBeNull();

    await loadVolume(app(), ['b3', 'b2', 'b1'], ['b1', 'b2', 'b3'], 0, '0');
    expect(header()).toBe('Review — Slice 1 / 3 loaded · Instance #1');
    vote('Abnormal');
    expect(mockAddVote).toHaveBeenCalledTimes(1);
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'b1', vote: 'abnormal', comment: '' });
  });
});

describe('Series review in focus mode (Issue #69)', () => {
  const rowOf = (id: string) =>
    screen.getAllByTestId('slice-row').find((row) => row.getAttribute('data-image-id') === id) as HTMLElement;
  const comment = () => screen.getByLabelText('Comment') as HTMLTextAreaElement;
  const focusToggle = () => screen.getByRole('button', { name: 'Focus mode' });
  const viewer = () => screen.getByTestId('dicom-viewer');

  it('keeps the vote target, the unsaved draft, the selection and the viewer', async () => {
    const data = series(SERIES_A, 'a', 3);
    render(<SeriesImages key={SERIES_A} data={data} />);
    await loadVolume(app(), ['a1', 'a2', 'a3'], ['a1', 'a2', 'a3'], 1);
    fireEvent.click(within(rowOf('a3')).getByRole('checkbox'));
    fireEvent.change(comment(), { target: { value: 'unsaved draft' } });
    const before = header();

    focusToggle().focus();
    fireEvent.click(focusToggle());

    expect(viewer().dataset.focusMode).toBe('true');
    // The review panel, the slice list and the Series' review actions stay
    // at hand: they are part of the viewer laid out over the page.
    expect(viewer().contains(screen.getByTestId('review-header'))).toBe(true);
    expect(viewer().contains(rowOf('a3'))).toBe(true);
    expect(viewer().contains(screen.getByTestId('series-review-actions'))).toBe(true);
    expect(header()).toBe(before);
    expect(activeRow()).toEqual(['a2']);
    expect(comment().value).toBe('unsaved draft');
    expect(rowOf('a3').getAttribute('aria-selected')).toBe('true');

    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(viewer().dataset.focusMode).toBe('false');
    expect(document.activeElement).toBe(focusToggle());
    expect(header()).toBe(before);
    expect(comment().value).toBe('unsaved draft');
    expect(rowOf('a3').getAttribute('aria-selected')).toBe('true');
    // One viewer, loaded once.
    expect(mockApps).toHaveLength(1);
    expect(app().loadURLs).toHaveBeenCalledTimes(1);

    vote('Abnormal');
    expect(mockAddVote).toHaveBeenCalledTimes(1);
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a2', vote: 'abnormal', comment: 'unsaved draft' });
  });

  it('stays fail-closed in focus mode: no vote while dwv shows no image', async () => {
    const data = series(SERIES_A, 'a', 3);
    render(<SeriesImages key={SERIES_A} data={data} />);
    await loadVolume(app(), ['a1', 'a2', 'a3'], ['a1', 'a2', 'a3'], 0);
    fireEvent.click(focusToggle());
    fire(app(), 'positionchange', { dataid: '0', valid: false });
    expect(voteButton()).toBeNull();
    fire(app(), 'positionchange', { dataid: '0', valid: true, data: { imageUid: sopOf('a3') } });
    fireEvent.click(focusToggle());
    expect(viewer().dataset.focusMode).toBe('false');
    vote('Normal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a3', vote: 'normal', comment: '' });
  });
});
