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
import { keycloakAuthHeaders } from '../../modules/archiveUpload/httpTransport';
import { resetVoteLocksForTests } from './review/useImageVote';

/** One fake dwv App per viewer mount: its listeners, by event. */
interface MockApp {
  listeners: Record<string, (event: unknown) => void>;
  loadURLs: jest.Mock;
}
const mockApps: MockApp[] = [];
/** The dwv volume (slice order) and the slice its view shows. */
let mockUids: string[] = [];
let mockShownIndex = 0;
/** A vote request: the API's answer (default: saved). */
type MockRequest = { unwrap: () => Promise<unknown> };
const mockAddVote = jest.fn((_body: unknown): MockRequest => ({ unwrap: () => Promise.resolve({}) }));
const mockUpdateVote = jest.fn((_body: unknown): MockRequest => ({ unwrap: () => Promise.resolve({}) }));
const mockBulk = jest.fn((_body: unknown): MockRequest => ({
  unwrap: () => Promise.resolve({ requested: 3, created: 3, changed: 0, unchanged: 0 }),
}));
/** The signed-in user (Doctor by default). */
let mockAuth = {
  userId: 'sub-me' as string | undefined,
  isDoctor: true,
  isAdmin: false,
  roles: ['doctor'],
  hasRole: () => true,
};
const mockNotifyError = jest.fn();
const mockNotifySuccess = jest.fn();
const mockNotifyWarning = jest.fn();
/**
 * The server's copy of the Series when the context menu reads it right
 * before a vote (undefined: the request fails).
 */
let mockCanonical: unknown;
/** The Series the review renders: the server's copy once voted. */
let mockShown: unknown;
/** What RTK Query's lazy trigger returns: the read's final state (+ unwrap). */
type MockReadState = {
  isSuccess: boolean;
  isError: boolean;
  data?: unknown;
  error?: unknown;
  startedTimeStamp: number;
};
const mockRead = (data: Promise<unknown>) => {
  const startedTimeStamp = Date.now();
  const state = data.then(
    (value): MockReadState => ({ isSuccess: true, isError: false, data: value, startedTimeStamp }),
    (error): MockReadState => ({ isSuccess: false, isError: true, error, startedTimeStamp })
  );
  return Object.assign(state, {
    unwrap: () => state.then((read) => (read.isError ? Promise.reject(read.error) : read.data)),
  });
};
const mockFetchSeries = jest.fn((_args: unknown) => {
  // After a vote, the server's copy is what the review shows (it is not
  // re-rendered with another object here).
  const voted = mockAddVote.mock.calls.length + mockUpdateVote.mock.calls.length > 0;
  const data = voted && mockShown ? mockShown : mockCanonical;
  return mockRead(
    data
      ? Promise.resolve(data)
      : Promise.reject({ status: 'FETCH_ERROR', error: 'TypeError: Failed to fetch' })
  );
});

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
        // dwv's keyboard shortcuts (issue #82): switched off at unmount.
        getToolboxController: () => ({ enableShortcuts: jest.fn() }),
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
  useBulkReviewVoteMutation: () => [mockBulk, { isLoading: false }],
  useAddPatientImageReviewVoteMutation: () => [mockAddVote, { isLoading: false }],
  useUpdatePatientImageReviewVoteMutation: () => [mockUpdateVote, { isLoading: false }],
  // The context menu's fresh read of the Series right before a vote.
  useLazyGetPatientSeriesQuery: () => [mockFetchSeries],
}));
jest.mock('../../auth/useAuth', () => ({
  useAuth: () => mockAuth,
}));
jest.mock('../../modules/archiveUpload/httpTransport', () => ({
  keycloakAuthHeaders: jest.fn(async () => ({ authorization: 'Bearer t' })),
}));
jest.mock('../../modules/notifications', () => ({
  useNotifications: () => ({
    notifyError: mockNotifyError,
    notifySuccess: mockNotifySuccess,
    notifyWarning: mockNotifyWarning,
  }),
}));
// The real reconciliation; records the Series the review renders.
jest.mock('./review/reviewSync', () => {
  const actual = jest.requireActual('./review/reviewSync');
  return {
    ...actual,
    useCanonicalSync: (read: never, data: unknown) => {
      mockShown = data;
      return actual.useCanonicalSync(read, data);
    },
  };
});
jest.mock('./LLMCheckItems', () => ({ LLMCheckItems: () => null }));
// The table of every reviewer's votes is not under test.
jest.mock('./review/PatientImageVotes', () => ({ PatientImageVotes: () => null }));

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

// Every saved vote here is reconciled (never left unsynced).
afterEach(() => expect(mockNotifyWarning).not.toHaveBeenCalled());

beforeEach(() => {
  resetVoteLocksForTests();
  mockApps.length = 0;
  mockUids = [];
  mockShownIndex = 0;
  mockCanonical = undefined;
  mockShown = undefined;
  mockAuth = { userId: 'sub-me', isDoctor: true, isAdmin: false, roles: ['doctor'], hasRole: () => true };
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
  it('limits protected series loading to eight concurrent URL requests (Issue #83)', async () => {
    const data = series(SERIES_A, 'a', 361);
    render(<SeriesImages key={SERIES_A} data={data} />);

    await waitFor(() => expect(app().loadURLs).toHaveBeenCalledTimes(1));
    expect(keycloakAuthHeaders).toHaveBeenCalledTimes(1);
    expect(keycloakAuthHeaders).toHaveBeenCalledWith(240);
    expect(app().loadURLs).toHaveBeenCalledWith(
      data.images.map(({ id }) => fileOf(id)),
      {
        batchSize: 8,
        requestHeaders: [{ name: 'authorization', value: 'Bearer t' }],
      }
    );
  });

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
      expect(mockAddVote).toHaveBeenCalledWith({ id: target, vote: 'abnormal', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });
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
    expect(mockAddVote).toHaveBeenLastCalledWith({ id: 'a3', vote: 'uncertain', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });

    fire(app(), 'positionchange', { dataid: '0', data: { imageUid: sopOf('a2') } });
    expect(activeRow()).toEqual(['a2']);
    vote('Normal');
    expect(mockAddVote).toHaveBeenLastCalledWith({ id: 'a2', vote: 'normal', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });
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
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a3', vote: 'abnormal', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });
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
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a3', vote: 'abnormal', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });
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
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'b3', vote: 'normal', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });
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
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a2', vote: 'uncertain', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });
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
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'b1', vote: 'abnormal', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });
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
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a2', vote: 'abnormal', comment: 'unsaved draft', expected: { voteId: null, revision: null }, subject: 'sub-me' });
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
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a3', vote: 'normal', comment: '', expected: { voteId: null, revision: null }, subject: 'sub-me' });
  });
});

/**
 * Issue #70: voting from the viewport's context menu. The menu's target is
 * the image dwv shows (read from dwv when it opens and again before the
 * request), never a list row, a checked slice or the last loaded one.
 */
describe('Series review: context menu voting (Issue #70)', () => {
  type SavedVote = SeriesImage['votes'][number];
  const savedVote = (imageId: string, reviewerId: string, voteValue: string, comment: string | null, id = `v-${reviewerId}-${imageId}`): SavedVote =>
    ({
      id,
      patientImageId: imageId,
      reviewerId,
      reviewerName: reviewerId === 'sub-me' ? 'Dr Me' : 'Dr Other',
      vote: voteValue,
      comment,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }) as SavedVote;
  /** `data` with `change` applied to image `id` (a copy). */
  const withImage = (data: PatientSeriesResponse, id: string, change: Partial<SeriesImage>): PatientSeriesResponse => ({
    ...data,
    images: data.images.map((item) => (item.id === id ? { ...item, ...change } : item)),
  });
  const viewport = () => screen.getByTestId('dicom-viewport');
  const openMenu = () => fireEvent.contextMenu(viewport(), { clientX: 120, clientY: 80 });
  const contextMenu = () => screen.queryByTestId('review-context-menu');
  const menuTarget = () => screen.getByTestId('context-target').textContent;
  const option = (opinion: 'Normal' | 'Abnormal' | 'Not sure') =>
    screen.getByRole('menuitemradio', { name: new RegExp(`^${opinion}`) });
  /** Lets pending promises (checks, request, read-back) settle. */
  const settle = async () => {
    for (let tick = 0; tick < 4; tick += 1) await act(async () => undefined);
  };
  /** Chooses an opinion and lets the checks and the request settle. */
  const choose = async (opinion: 'Normal' | 'Abnormal' | 'Not sure') => {
    fireEvent.click(option(opinion));
    await settle();
  };
  const deferred = () => {
    let resolve: (value?: unknown) => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const mutations = () => mockAddVote.mock.calls.length + mockUpdateVote.mock.calls.length;
  /** Renders the review of `data` and loads it, dwv showing `volume[shown]`. */
  const review = async (data: PatientSeriesResponse, shown = 0) => {
    mockCanonical = data;
    mockShown = data;
    const view = render(<SeriesImages key={data.series.id} data={data} />);
    const volume = [...data.images].reverse().map(({ id }) => id);
    await loadVolume(app(), data.images.map(({ id }) => id), volume, shown);
    return view;
  };

  it.each([
    ['Normal', 'normal'],
    ['Abnormal', 'abnormal'],
    ['Not sure', 'uncertain'],
  ] as const)('%s: one request for the slice on screen, right after the load (no navigation)', async (opinion, value) => {
    const data = series(SERIES_A, 'a', 3);
    await review(data, 1);
    openMenu();
    expect(menuTarget()).toBe('Slice 2 / 3 loaded · Instance #2');
    expect(mutations()).toBe(0);

    await choose(opinion);

    // The server's copy is read first (concurrent changes), then one vote.
    expect(mockFetchSeries).toHaveBeenCalledWith({ patientId: PATIENT, seriesId: SERIES_A });
    expect(mockAddVote).toHaveBeenCalledTimes(1);
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a2', vote: value, comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
    expect(mockUpdateVote).not.toHaveBeenCalled();
    expect(mockNotifySuccess).toHaveBeenCalledWith(
      `Vote added: Slice 2 / 3 loaded · Instance #2 — ${opinion}`
    );
    expect(contextMenu()).toBeNull();
  });

  it('opening, Escape and a click outside send nothing', async () => {
    await review(series(SERIES_A, 'a', 3));
    expect(openMenu()).toBe(false); // the browser's own menu is replaced
    expect(contextMenu()).not.toBeNull();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    openMenu();
    fireEvent.click(document.querySelector('.MuiBackdrop-root') as Element);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(mockFetchSeries).not.toHaveBeenCalled();
    expect(mutations()).toBe(0);
  });

  it('shows the own opinion apart from the reviewers\' aggregate state, and the own vote as current', async () => {
    const base = series(SERIES_A, 'a', 3);
    const data = withImage(base, 'a1', {
      votes: [savedVote('a1', 'sub-me', 'abnormal', null), savedVote('a1', 'sub-other', 'normal', null)],
      reviewState: 'CONFLICTED' as SeriesImage['reviewState'],
      reviewStateSource: 'VOTES' as SeriesImage['reviewStateSource'],
    });
    await review(data, 0);
    openMenu();
    expect(screen.getByTestId('context-my-opinion').textContent).toBe('Your opinion: Abnormal');
    expect(screen.getByTestId('context-aggregate').textContent).toMatch(/^All reviewers: Conflicted/);
    expect(option('Abnormal').getAttribute('aria-checked')).toBe('true');
    expect(option('Abnormal').getAttribute('aria-disabled')).toBe('true');
    expect(option('Normal').getAttribute('aria-checked')).toBe('false');
  });

  it('keeps the saved comment and changes only the own vote (its id read from the server)', async () => {
    const data = withImage(series(SERIES_A, 'a', 3), 'a1', {
      votes: [savedVote('a1', 'sub-me', 'normal', 'saved note', 'vote-mine'), savedVote('a1', 'sub-other', 'normal', 'theirs', 'vote-theirs')],
    });
    await review(data, 0);
    openMenu();
    await choose('Abnormal');
    expect(mockUpdateVote).toHaveBeenCalledWith({ id: 'a1', voteId: 'vote-mine', vote: 'abnormal', comment: 'saved note', expected: { voteId: 'vote-mine', revision: 1 }, subject: 'sub-me' });
    expect(mockAddVote).not.toHaveBeenCalled();
    expect(mockNotifySuccess).toHaveBeenCalledWith('Vote updated: Slice 1 / 3 loaded · Instance #1 — Abnormal');
  });

  it('another radiologist\'s vote stays theirs: a new own vote is added', async () => {
    const data = withImage(series(SERIES_A, 'a', 3), 'a1', {
      votes: [savedVote('a1', 'sub-other', 'abnormal', 'their note', 'vote-theirs')],
    });
    await review(data, 0);
    openMenu();
    expect(screen.getByTestId('context-my-opinion').textContent).toBe('Your opinion: not marked');
    await choose('Normal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a1', vote: 'normal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
    expect(mockUpdateVote).not.toHaveBeenCalled();
  });

  it('a completed review (implicit Normal) can be made explicit, as with the form', async () => {
    const data = withImage(series(SERIES_A, 'a', 3), 'a1', {
      implicitNormals: [{ reviewerId: 'sub-me', reviewerName: 'Dr Me', completedAt: '2026-01-03T00:00:00.000Z' }],
    });
    await review(data, 0);
    openMenu();
    expect(screen.getByTestId('context-my-opinion').textContent).toBe(
      'Your opinion: Normal (by default: your completed review)'
    );
    expect(option('Normal').getAttribute('aria-disabled')).not.toBe('true');
    await choose('Normal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a1', vote: 'normal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
  });

  it('dwv moved without its event reaching the review yet: the menu names (and votes on) dwv\'s slice', async () => {
    const data = series(SERIES_A, 'a', 3);
    await review(data, 0);
    expect(header()).toBe('Review — Slice 1 / 3 loaded · Instance #1');
    // dwv shows slice 3; its positionchange is not handled yet.
    mockShownIndex = 2;
    openMenu();
    expect(menuTarget()).toBe('Slice 3 / 3 loaded · Instance #3');
    await choose('Abnormal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a3', vote: 'abnormal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
  });

  it('opened right after a positionchange: the new slice', async () => {
    await review(series(SERIES_A, 'a', 3), 0);
    act(() => {
      mockShownIndex = 1;
      app().listeners.positionchange({ dataid: '0', valid: true, data: { imageUid: sopOf('a2') } });
      fireEvent.contextMenu(viewport(), { clientX: 10, clientY: 10 });
    });
    expect(menuTarget()).toBe('Slice 2 / 3 loaded · Instance #2');
    await choose('Normal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a2', vote: 'normal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
  });

  it('closes on a slice change, and a change before the request is caught: nothing sent', async () => {
    await review(series(SERIES_A, 'a', 3), 0);
    openMenu();
    act(() => {
      mockShownIndex = 1;
      app().listeners.positionchange({ dataid: '0', valid: true, data: { imageUid: sopOf('a2') } });
    });
    expect(contextMenu()).toBeNull();

    // dwv moves after the menu opened, before its event: refused.
    openMenu();
    mockShownIndex = 2;
    await choose('Abnormal');
    expect(mutations()).toBe(0);
    expect(mockFetchSeries).not.toHaveBeenCalled();
    expect(mockNotifyError).toHaveBeenCalledWith(
      // Named after its target (not the slice now on screen).
      expect.stringMatching(/^Vote not saved \(Slice 2 \/ 3 loaded · Instance #2\): the slice on screen changed/)
    );
  });

  it('never targets checked slices, the list order or a filter: only the slice on screen', async () => {
    const data = series(SERIES_A, 'a', 5);
    await review(data, 3);
    // Several checked slices (the list shows the last slice first).
    for (const id of ['a1', 'a2', 'a5']) {
      fireEvent.click(within(screen.getAllByTestId('slice-row').find((row) => row.getAttribute('data-image-id') === id) as HTMLElement).getByRole('checkbox'));
    }
    // The list filtered down to no slice at all.
    fireEvent.click(
      within(screen.getByLabelText("Filter slices by all reviewers' review state")).getByRole(
        'button',
        { name: /^Abnormal/ }
      )
    );
    openMenu();
    expect(menuTarget()).toBe('Slice 4 / 5 loaded · Instance #4');
    await choose('Not sure');
    expect(mockAddVote).toHaveBeenCalledTimes(1);
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a4', vote: 'uncertain', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
  });

  it('no vote for an image that is not confirmed (no image, or not this Series\' file)', async () => {
    const data = series(SERIES_A, 'a', 3);
    await review(data, 0);
    fire(app(), 'positionchange', { dataid: '0', valid: false });
    openMenu();
    expect(menuTarget()).toBe('No confirmed image on screen');
    expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0);
    expect(screen.getByText('Voting is not available for this image')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    // A partial load: dwv shows a file that is no image of this Series.
    render(<SeriesImages key="other" data={series(SERIES_B, 'b', 2)} />);
    const other = app();
    await waitFor(() => expect(other.loadURLs).toHaveBeenCalled());
    mockUids = [sopOf('b1'), sopOf('x9')];
    mockShownIndex = 1;
    act(() => {
      other.listeners.loadstart({ dataid: '0' });
      other.listeners.loaditem({ dataid: '0', source: fileOf('b1'), data: { '00080018': { value: [sopOf('b1')] } } });
      other.listeners.loaditem({ dataid: '0', source: '/api/v1/elsewhere/x9', data: { '00080018': { value: [sopOf('x9')] } } });
      other.listeners.loadend({ dataid: '0' });
    });
    fireEvent.contextMenu(screen.getAllByTestId('dicom-viewport')[1], { clientX: 5, clientY: 5 });
    expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0);
    expect(mutations()).toBe(0);
  });

  it('a stale event of a replaced load changes nothing; another Series closes the menu', async () => {
    const a = series(SERIES_A, 'a', 3);
    const { rerender } = await review(a, 0);
    openMenu();
    fire(app(), 'positionchange', { dataid: 'old', data: { imageUid: sopOf('a3') } });
    expect(menuTarget()).toBe('Slice 1 / 3 loaded · Instance #1');

    rerender(<SeriesImages key={SERIES_B} data={series(SERIES_B, 'b', 3)} />);
    expect(contextMenu()).toBeNull();
    expect(mutations()).toBe(0);
  });

  it('closes when the signed-in user changes', async () => {
    const data = series(SERIES_A, 'a', 3);
    const { rerender } = await review(data, 0);
    openMenu();
    mockAuth = { ...mockAuth, userId: 'sub-someone-else' };
    rerender(<SeriesImages key={SERIES_A} data={{ ...data }} />);
    await waitFor(() => expect(contextMenu()).toBeNull());
    expect(mutations()).toBe(0);
  });

  it('one vote at a time: no duplicate from the menu or the form while one is saved', async () => {
    const pending = deferred();
    mockAddVote.mockImplementationOnce(() => ({ unwrap: () => pending.promise }));
    await review(series(SERIES_A, 'a', 3), 0);
    openMenu();
    await choose('Abnormal');
    expect(mockAddVote).toHaveBeenCalledTimes(1);

    // The menu again: its choices are disabled while the vote is saved.
    openMenu();
    expect(option('Normal').getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    // The form: read-only meanwhile (no draft to lose), nothing sent.
    expect((voteButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('radio', { name: 'Abnormal' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveProperty('readOnly', true);
    fireEvent.click(voteButton() as HTMLElement);
    await settle();
    expect(mockAddVote).toHaveBeenCalledTimes(1);

    await act(async () => pending.resolve({}));
    await settle();
    expect(mockNotifySuccess).toHaveBeenCalledWith('Vote added: Slice 1 / 3 loaded · Instance #1 — Abnormal');
  });

  it('names the image it saved, even when another slice is shown when it ends', async () => {
    const pending = deferred();
    mockAddVote.mockImplementationOnce(() => ({ unwrap: () => pending.promise }));
    await review(series(SERIES_A, 'a', 3), 0);
    openMenu();
    await choose('Not sure');
    fire(app(), 'positionchange', { dataid: '0', data: { imageUid: sopOf('a3') } });
    await act(async () => pending.resolve({}));
    await settle();
    expect(mockNotifySuccess).toHaveBeenCalledWith('Vote added: Slice 1 / 3 loaded · Instance #1 — Not sure');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a1', vote: 'uncertain', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
  });

  it('never overwrites an unsaved draft: discard it explicitly, or go to the form', async () => {
    jest.useFakeTimers();
    try {
      const data = withImage(series(SERIES_A, 'a', 3), 'a1', {
        votes: [savedVote('a1', 'sub-me', 'normal', 'saved note', 'vote-mine')],
      });
      await review(data, 0);
      fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'unsaved words' } });
      openMenu();
      expect(screen.getByTestId('context-draft')).toBeTruthy();
      expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0);

      fireEvent.click(screen.getByRole('menuitem', { name: 'Show the review form' }));
      act(() => {
        jest.runOnlyPendingTimers();
      });
      expect(contextMenu()).toBeNull();
      expect(document.activeElement).toBe(screen.getByLabelText('Comment'));
      expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('unsaved words');

      openMenu();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Discard the unsaved changes' }));
      expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('saved note');
      expect(mutations()).toBe(0);
      fireEvent.click(option('Abnormal'));
    } finally {
      jest.useRealTimers();
    }
    await act(async () => undefined);
    await act(async () => undefined);
    expect(mockUpdateVote).toHaveBeenCalledWith({ id: 'a1', voteId: 'vote-mine', vote: 'abnormal', comment: 'saved note', expected: { voteId: 'vote-mine', revision: 1 }, subject: 'sub-me' });
  });

  it('Ctrl/Meta/Alt + Space or Enter on a vote never votes, also with Ctrl released first; plain keys vote (issue #82)', async () => {
    await review(series(SERIES_A, 'a', 3), 0);
    openMenu();
    const item = option('Abnormal');
    item.focus();
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      fireEvent.keyDown(item, { key: ' ', code: 'Space', ...modifier });
      fireEvent.keyUp(item, { key: ' ', code: 'Space', ...modifier });
      fireEvent.keyDown(item, { key: 'Enter', code: 'Enter', ...modifier });
    }
    // dwv's Ctrl+Space with Ctrl released before Space.
    fireEvent.keyDown(item, { key: ' ', code: 'Space', ctrlKey: true });
    fireEvent.keyUp(item, { key: ' ', code: 'Space' });
    await settle();
    expect(contextMenu()).not.toBeNull();
    expect(mutations()).toBe(0);

    fireEvent.keyDown(item, { key: ' ', code: 'Space' });
    fireEvent.keyUp(item, { key: ' ', code: 'Space' });
    await settle();
    expect(contextMenu()).toBeNull();
    expect(mockAddVote).toHaveBeenCalledTimes(1);
    expect(mockAddVote).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1', vote: 'abnormal' }));

    openMenu();
    fireEvent.keyDown(option('Not sure'), { key: 'Enter', code: 'Enter' });
    await settle();
    expect(mutations()).toBe(2);
  });

  it('Ctrl+Enter, then Ctrl released while Enter auto-repeats: no vote, no discard (issue #82, F3)', async () => {
    const data = withImage(series(SERIES_A, 'a', 3), 'a1', {
      votes: [savedVote('a1', 'sub-me', 'normal', 'saved note', 'vote-mine')],
    });
    await review(data, 0);
    const heldEnter = (item: HTMLElement) => {
      fireEvent.keyDown(item, { key: 'Enter', code: 'Enter', ctrlKey: true });
      fireEvent.keyDown(item, { key: 'Enter', code: 'Enter', repeat: true });
      fireEvent.keyDown(item, { key: 'Enter', code: 'Enter', repeat: true });
      fireEvent.keyUp(item, { key: 'Enter', code: 'Enter' });
    };
    openMenu();
    heldEnter(option('Abnormal'));
    await settle();
    expect(contextMenu()).not.toBeNull();
    expect(mutations()).toBe(0);
    fireEvent.keyDown(contextMenu() as HTMLElement, { key: 'Escape' });
    await settle();

    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'unsaved words' } });
    openMenu();
    heldEnter(screen.getByRole('menuitem', { name: 'Discard the unsaved changes' }));
    expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('unsaved words');
    // The control: a plain Enter discards it.
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Discard the unsaved changes' }), { key: 'Enter', code: 'Enter' });
    expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('saved note');
    expect(mutations()).toBe(0);
  });

  it('Ctrl+Space on "Discard the unsaved changes" keeps the draft; plain Space discards it (issue #82)', async () => {
    const data = withImage(series(SERIES_A, 'a', 3), 'a1', {
      votes: [savedVote('a1', 'sub-me', 'normal', 'saved note', 'vote-mine')],
    });
    await review(data, 0);
    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'unsaved words' } });
    openMenu();
    const discard = screen.getByRole('menuitem', { name: 'Discard the unsaved changes' });
    discard.focus();
    fireEvent.keyDown(discard, { key: ' ', code: 'Space', ctrlKey: true });
    fireEvent.keyUp(discard, { key: ' ', code: 'Space' });
    fireEvent.keyDown(discard, { key: 'Enter', code: 'Enter', altKey: true });
    expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('unsaved words');
    expect(screen.getByTestId('context-draft')).toBeTruthy();

    fireEvent.keyDown(discard, { key: ' ', code: 'Space' });
    fireEvent.keyUp(discard, { key: ' ', code: 'Space' });
    expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('saved note');
    expect(mutations()).toBe(0);
  });

  it('a vote changed meanwhile (another session) is not overwritten', async () => {
    const data = withImage(series(SERIES_A, 'a', 3), 'a1', {
      votes: [savedVote('a1', 'sub-me', 'normal', 'old note', 'vote-mine')],
    });
    await review(data, 0);
    openMenu();
    mockCanonical = withImage(data, 'a1', {
      votes: [savedVote('a1', 'sub-me', 'abnormal', 'newer note', 'vote-mine')],
    });
    await choose('Not sure');
    expect(mutations()).toBe(0);
    expect(mockNotifyError).toHaveBeenCalledWith(
      expect.stringMatching(/your vote on it changed meanwhile \(nothing was overwritten\)/)
    );
  });

  it.each([
    ['freeze', { status: 409, data: { message: 'Review is frozen while a dataset snapshot exists.' } }, 'Review is frozen while a dataset snapshot exists.'],
    ['403', { status: 403, data: { message: 'Forbidden' } }, 'Forbidden'],
    ['network', { status: 'FETCH_ERROR', error: 'TypeError: Failed to fetch' }, 'TypeError: Failed to fetch'],
  ])('%s: reported for the image, no success', async (_, error, message) => {
    mockAddVote.mockImplementationOnce(() => ({ unwrap: () => Promise.reject(error) }));
    await review(series(SERIES_A, 'a', 3), 2);
    openMenu();
    await choose('Abnormal');
    expect(mockAddVote).toHaveBeenCalledTimes(1);
    expect(mockNotifySuccess).not.toHaveBeenCalled();
    expect(mockNotifyError).toHaveBeenCalledWith(`Vote not saved (Slice 3 / 3 loaded · Instance #3): ${message}`);
  });

  it('the server cannot be read before the vote: nothing sent', async () => {
    await review(series(SERIES_A, 'a', 3), 0);
    mockCanonical = undefined;
    openMenu();
    await choose('Normal');
    expect(mutations()).toBe(0);
    expect(mockNotifyError).toHaveBeenCalledWith('Vote not saved (Slice 1 / 3 loaded · Instance #1): TypeError: Failed to fetch');
  });

  it('an image gone from the Series (now broken) closes the menu; a refused vote sends nothing', async () => {
    const data = series(SERIES_A, 'a', 3);
    const { rerender } = await review(data, 0);
    openMenu();
    mockCanonical = withImage(data, 'a1', { isBroken: true });
    await choose('Abnormal');
    expect(mutations()).toBe(0);
    expect(mockNotifyError).toHaveBeenCalledWith(
      expect.stringMatching(/the image is no longer part of this Series/)
    );
    openMenu();
    rerender(<SeriesImages key={SERIES_A} data={withImage(data, 'a1', { isBroken: true })} />);
    await waitFor(() => expect(contextMenu()).toBeNull());
  });

  it('works in focus mode', async () => {
    await review(series(SERIES_A, 'a', 3), 1);
    fireEvent.click(screen.getByRole('button', { name: 'Focus mode' }));
    expect(screen.getByTestId('dicom-viewer').dataset.focusMode).toBe('true');
    openMenu();
    // The menu is rendered in body (above the viewer), not in the page under it.
    expect(screen.getByRole('menu').closest('[inert]')).toBeNull();
    await choose('Abnormal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a2', vote: 'abnormal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
    expect(screen.getByTestId('dicom-viewer').dataset.focusMode).toBe('true');
  });

  it('from the keyboard: Shift+F10 on the focused viewport', async () => {
    await review(series(SERIES_A, 'a', 3), 0);
    expect(viewport().getAttribute('tabindex')).toBe('0');
    viewport().focus();
    fireEvent.keyDown(viewport(), { key: 'F10', shiftKey: true });
    expect(menuTarget()).toBe('Slice 1 / 3 loaded · Instance #1');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.keyDown(viewport(), { key: 'ContextMenu' });
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(mutations()).toBe(0);

    // The keyboard starts on the first action (not on the information
    // rows), arrows move between actions and Enter votes.
    await waitFor(() => expect(document.activeElement).toBe(option('Normal')));
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(option('Abnormal'));
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' });
    fireEvent.click(document.activeElement as Element); // what Enter does in a browser
    await act(async () => undefined);
    await act(async () => undefined);
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a1', vote: 'abnormal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
  });

  it('from the keyboard, the own vote (disabled) is skipped: focus starts on the next action', async () => {
    const data = withImage(series(SERIES_A, 'a', 3), 'a1', {
      votes: [savedVote('a1', 'sub-me', 'normal', null)],
    });
    await review(data, 0);
    viewport().focus();
    fireEvent.keyDown(viewport(), { key: 'F10', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(option('Abnormal')));
  });

  it.each([
    ['a user without Doctor or Admin', { isDoctor: false, isAdmin: false }],
    ['signed out', { userId: undefined, isDoctor: false, isAdmin: false }],
  ])('%s: no menu (the browser\'s own), no right-button capture, no request', async (_, auth) => {
    mockAuth = { ...mockAuth, ...auth };
    await review(series(SERIES_A, 'a', 3), 0);
    expect(openMenu()).toBe(true); // not prevented
    expect(contextMenu()).toBeNull();
    expect(viewport().getAttribute('tabindex')).toBeNull();
    expect(mockFetchSeries).not.toHaveBeenCalled();
    expect(mutations()).toBe(0);
  });

  it('Admin may vote too (the existing role policy)', async () => {
    mockAuth = { ...mockAuth, isDoctor: false, isAdmin: true, roles: ['admin'] };
    await review(series(SERIES_A, 'a', 3), 0);
    openMenu();
    await choose('Normal');
    expect(mockAddVote).toHaveBeenCalledWith({ id: 'a1', vote: 'normal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
  });

  it('a large Series: the vote goes to the slice dwv shows (320 slices)', async () => {
    const data = series(SERIES_A, 'a', 320);
    await review(data, 0);
    /** dwv shows slice `shown` and reports it. */
    const show = (shown: number) =>
      act(() => {
        mockShownIndex = shown;
        app().listeners.positionchange({ dataid: '0', valid: true, data: { imageUid: sopOf(`a${shown + 1}`) } });
      });
    for (const shown of [0, 159, 318, 47]) {
      show(shown);
      openMenu();
      expect(menuTarget()).toBe(`Slice ${shown + 1} / 320 loaded · Instance #${shown + 1}`);
      await choose('Abnormal');
      expect(mockAddVote).toHaveBeenLastCalledWith({ id: `a${shown + 1}`, vote: 'abnormal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
    }
    expect(mockAddVote).toHaveBeenCalledTimes(4);
  });

  describe('checked again right before the vote is sent (the Series read is still pending)', () => {
    type Read = ReturnType<typeof deferred>;
    /** The Series read before the vote waits until the test answers it. */
    const holdRead = () => {
      const read = deferred();
      mockFetchSeries.mockImplementationOnce(() => mockRead(read.promise));
      return read;
    };
    /** Slice 1 of 3 on screen; Abnormal chosen; the Series read pending. */
    const chooseWhileRead = async () => {
      const data = series(SERIES_A, 'a', 3);
      const read = holdRead();
      const view = await review(data, 0);
      openMenu();
      await choose('Abnormal');
      expect(mockFetchSeries).toHaveBeenCalledTimes(1);
      expect(mutations()).toBe(0);
      return { data, read, ...view };
    };
    /** The server's copy arrives (unchanged: the change is client-side). */
    const answer = async (read: Read, data: PatientSeriesResponse) => {
      await act(async () => read.resolve(data));
      await settle();
    };
    const refusedFor = (reason: string) => {
      expect(mutations()).toBe(0);
      expect(mockNotifySuccess).not.toHaveBeenCalled();
      expect(mockNotifyError).toHaveBeenCalledTimes(1);
      // Named after its target, whatever is shown now.
      expect(mockNotifyError).toHaveBeenCalledWith(
        `Vote not saved (Slice 1 / 3 loaded · Instance #1): ${reason}`
      );
    };

    it('nothing changed: the one vote is sent once the Series is read', async () => {
      const { data, read } = await chooseWhileRead();
      await answer(read, data);
      expect(mockAddVote).toHaveBeenCalledTimes(1);
      expect(mockAddVote).toHaveBeenCalledWith({ id: 'a1', vote: 'abnormal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
      expect(mockNotifySuccess).toHaveBeenCalledWith('Vote added: Slice 1 / 3 loaded · Instance #1 — Abnormal');
    });

    it('another slice shown meanwhile: refused', async () => {
      const { data, read } = await chooseWhileRead();
      act(() => {
        mockShownIndex = 1;
        app().listeners.positionchange({ dataid: '0', valid: true, data: { imageUid: sopOf('a2') } });
      });
      await answer(read, data);
      refusedFor('the slice on screen changed. Open the menu again');
    });

    it('dwv moved meanwhile, before its event reached the review: refused', async () => {
      const { data, read } = await chooseWhileRead();
      mockShownIndex = 2;
      await answer(read, data);
      refusedFor('the slice on screen changed. Open the menu again');
    });

    it('no image on screen meanwhile (valid: false): refused', async () => {
      const { data, read } = await chooseWhileRead();
      fire(app(), 'positionchange', { dataid: '0', valid: false });
      await answer(read, data);
      refusedFor('the slice on screen changed. Open the menu again');
    });

    it('another Series opened meanwhile (the review and its viewer replaced): refused', async () => {
      const { data, read, rerender } = await chooseWhileRead();
      rerender(<SeriesImages key={SERIES_B} data={series(SERIES_B, 'b', 3)} />);
      await answer(read, data);
      refusedFor('the Series review was closed');
    });

    it('the same review given another Series meanwhile: refused', async () => {
      const { data, read, rerender } = await chooseWhileRead();
      rerender(<SeriesImages key={SERIES_A} data={series(SERIES_B, 'b', 3)} />);
      await answer(read, data);
      refusedFor('another Series is shown now');
    });

    it('the review and its viewer closed meanwhile (unmounted): refused', async () => {
      const { data, read, unmount } = await chooseWhileRead();
      unmount();
      await answer(read, data);
      refusedFor('the Series review was closed');
    });

    it('another reviewer signed in meanwhile: refused', async () => {
      const { data, read, rerender } = await chooseWhileRead();
      mockAuth = { ...mockAuth, userId: 'sub-someone-else' };
      rerender(<SeriesImages key={SERIES_A} data={{ ...data }} />);
      await answer(read, data);
      refusedFor('the signed-in user changed');
    });

    it('the reviewer lost the Doctor role meanwhile: refused', async () => {
      const { data, read, rerender } = await chooseWhileRead();
      mockAuth = { ...mockAuth, isDoctor: false, isAdmin: false, roles: [] };
      rerender(<SeriesImages key={SERIES_A} data={{ ...data }} />);
      await answer(read, data);
      refusedFor('you may no longer vote');
    });

    it('the form is read-only meanwhile; input reaching it anyway is never overwritten', async () => {
      const { data, read } = await chooseWhileRead();
      const comment = screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement;
      expect(comment.readOnly).toBe(true);
      expect((screen.getByRole('radio', { name: 'Not sure' }) as HTMLInputElement).disabled).toBe(true);
      expect((voteButton() as HTMLButtonElement).disabled).toBe(true);
      // Typed anyway (e.g. an input method): an unsaved draft now.
      fireEvent.change(comment, { target: { value: 'typed meanwhile' } });
      await answer(read, data);
      refusedFor('the review form has unsaved changes for this slice');
      // The draft is still there, and editable again.
      expect(comment.value).toBe('typed meanwhile');
      expect(comment.readOnly).toBe(false);
    });

    it('a bulk vote never runs on the same slice meanwhile, and the menu never runs during a bulk vote', async () => {
      const { data, read } = await chooseWhileRead();
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select all slices' }));
      const bulk = () => within(screen.getByTestId('bulk-review-actions'));
      // The selection includes the menu's slice: no bulk vote meanwhile.
      expect((bulk().getByRole('button', { name: 'Normal' }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(bulk().getByRole('button', { name: 'Normal' }));
      await settle();
      expect(mockBulk).not.toHaveBeenCalled();

      await answer(read, data);
      expect(mockAddVote).toHaveBeenCalledTimes(1);

      // Now a bulk vote runs: the menu offers no vote on its slices, and the
      // form is read-only, until the saved votes are read back.
      const saving = deferred();
      mockBulk.mockImplementationOnce(() => ({ unwrap: () => saving.promise }));
      expect((bulk().getByRole('button', { name: 'Normal' }) as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(bulk().getByRole('button', { name: 'Normal' }));
      await settle();
      expect(mockBulk).toHaveBeenCalledWith({
        patientId: PATIENT,
        seriesId: SERIES_A,
        imageIds: expect.arrayContaining(['a1', 'a2', 'a3']),
        vote: 'normal',
        // The versions the list showed at the click (none voted there yet).
        expected: expect.arrayContaining(['a1', 'a2', 'a3'].map((imageId) => ({ imageId, voteId: null, revision: null }))),
        subject: 'sub-me',
      });
      openMenu();
      expect(option('Not sure').getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(option('Not sure')); // even if it were clicked
      await settle();
      expect(mutations()).toBe(1);
      expect((screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement).readOnly).toBe(true);

      await act(async () => saving.resolve({ requested: 3, created: 2, changed: 1, unchanged: 0 }));
      await settle();
      expect((screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement).readOnly).toBe(false);
      expect(mutations()).toBe(1);
    });

    it('a second menu vote while the first one is checked: refused, one request', async () => {
      const { data, read } = await chooseWhileRead();
      openMenu();
      expect(option('Not sure').getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(option('Not sure'));
      await settle();
      expect(mockNotifyError).toHaveBeenCalledWith(
        'Vote not saved (Slice 1 / 3 loaded · Instance #1): a vote on this image is already being saved'
      );
      await answer(read, data);
      expect(mutations()).toBe(1);
      expect(mockAddVote).toHaveBeenCalledWith({ id: 'a1', vote: 'abnormal', comment: null, expected: { voteId: null, revision: null }, subject: 'sub-me' });
    });

    it('once sent, the vote is not called off by navigation; it is reported for its target', async () => {
      const sending = deferred();
      mockAddVote.mockImplementationOnce(() => ({ unwrap: () => sending.promise }));
      const { data, read } = await chooseWhileRead();
      await answer(read, data);
      expect(mutations()).toBe(1);
      act(() => {
        mockShownIndex = 2;
        app().listeners.positionchange({ dataid: '0', valid: true, data: { imageUid: sopOf('a3') } });
      });
      await act(async () => sending.resolve({}));
      await settle();
      expect(mockNotifyError).not.toHaveBeenCalled();
      expect(mockNotifySuccess).toHaveBeenCalledWith('Vote added: Slice 1 / 3 loaded · Instance #1 — Abnormal');
    });

    it('the signed-in user changed under the request (refused by the transport): reported, no success', async () => {
      mockAddVote.mockImplementationOnce(() => ({
        unwrap: () =>
          Promise.reject({
            status: 'CUSTOM_ERROR',
            error: 'the signed-in user changed, so it was not sent',
            data: { code: 'SUBJECT_CHANGED' },
          }),
      }));
      const { data, read } = await chooseWhileRead();
      await answer(read, data);
      expect(mockNotifySuccess).not.toHaveBeenCalled();
      expect(mockNotifyError).toHaveBeenCalledWith(
        'Vote not saved (Slice 1 / 3 loaded · Instance #1): the signed-in user changed, so it was not sent'
      );
    });
  });
});
