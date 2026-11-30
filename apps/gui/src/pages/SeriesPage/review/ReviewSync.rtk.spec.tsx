/**
 * Reconciliation of the review form, the context menu and bulk votes with
 * real RTK Query: createApi, store, middleware, tag invalidation, the lazy
 * query (which joins a request already running) and the page's subscribed
 * query. Only the network is faked: a server that keeps the votes, answers
 * each request (or holds or fails it when the test says so) and logs it.
 *
 * The app's `apiStore` cannot be loaded under Jest (it reads
 * `import.meta.env`), so the endpoints used here are declared as there:
 * same routes, methods, bodies, tags; the vote endpoints carry the subject.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FC, useCallback, useMemo, useState } from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { createApi, type BaseQueryFn } from '@reduxjs/toolkit/query/react';
import { Provider } from 'react-redux';
import { generatePath } from 'react-router-dom';
import { apiRoutes } from '@libs/constants';
import type { PatientSeriesResponse, SeriesImage } from '@libs/schemas';
import { PatientImageVote } from './PatientImageVote';
import { BulkReviewActions } from './BulkReviewActions';
import { ReviewContextMenu } from './ReviewContextMenu';
import { ReviewDraftsContext, type ReviewDrafts } from './reviewDrafts';
import { ReviewSyncContext, useCanonicalSync } from './reviewSync';
import { resetVoteLocksForTests } from './useImageVote';

const PATIENT = '11111111-1111-4111-8111-111111111111';
const SERIES = '55555555-5555-4555-8555-555555555555';
const IMAGE_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const IMAGE_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
/** Another Series of the patient, with its own images. */
const SERIES_B = '66666666-6666-4666-8666-666666666666';
const IMAGE_C = 'cccccccc-0000-4000-8000-00000000000c';
const IMAGE_D = 'dddddddd-0000-4000-8000-00000000000d';
const ME = 'sub-me';
const OTHER = 'sub-other';
/** The signed-in reviewer (another may sign in). */
let mockUserId = ME;
/** Reads of the Series, by the review instance (mount) that asked. */
const mockReads: { review: number; seriesId: string }[] = [];
let mockReviews = 0;
const LABEL = 'Slice 1 / 2 loaded · Instance #1';

type SavedVote = SeriesImage['votes'][number];
type Args = { url: string; method?: string; body?: { vote: string; comment?: string | null; imageIds?: string[] }; subject?: string };
type Answer = { data: unknown } | { error: { status: number; data: { message: string } } };

/** One request as the fake server saw it (no tokens, synthetic ids only). */
interface Logged {
  method: string;
  endpoint: string;
  target: string | null;
  subject: string | null;
  status: number | null;
}

const pathOf = (template: string, params: Record<string, string>) =>
  new RegExp(`^${generatePath(template, Object.fromEntries(Object.keys(params).map((k) => [k, '__' + k + '__']))).replace(/__(\w+)__/g, '([^/]+)')}$`);
const SERIES_PATH = pathOf(apiRoutes.patientSeries, { patientId: '', seriesId: '' });
const ADD_PATH = pathOf(apiRoutes.patientImagesReviewsVotes, { id: '' });
const UPDATE_PATH = pathOf(apiRoutes.patientImageReviewVote, { id: '', voteId: '' });
const BULK_PATH = pathOf(apiRoutes.patientSeriesReviewVotes, { patientId: '', seriesId: '' });

const mockServer = {
  /** imageId -> reviewerId -> vote */
  votes: new Map<string, Map<string, SavedVote>>(),
  seq: 0,
  log: [] as Logged[],
  holdGets: false,
  holdMutations: false,
  /** The next this many GETs fail (503). */
  failGets: 0,
  held: [] as { method: string; release: () => void }[],
};

const savedVote = (imageId: string, reviewerId: string, vote: string, comment: string | null): SavedVote =>
  ({
    id: `v-${++mockServer.seq}`,
    patientImageId: imageId,
    reviewerId,
    reviewerName: reviewerId === ME ? 'Dr Me' : 'Dr Other',
    vote,
    comment,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }) as SavedVote;

const imageOf = (id: string, instanceNumber: number): SeriesImage => ({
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
  votes: [...(mockServer.votes.get(id)?.values() ?? [])],
  implicitNormals: [],
});

/** The Series as the server has it now (always a new object). */
const snapshot = (seriesId = SERIES): PatientSeriesResponse => ({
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
    imageCount: 2,
    review: { total: 2, broken: 0, notReviewed: 2, normal: 0, abnormal: 0, uncertain: 0, conflicted: 0 },
    orientationCount: 1,
    multiFrameImageCount: 0,
    geometryCount: 1,
    geometryIncompleteCount: 0,
    reviewable: true,
  },
  images:
    seriesId === SERIES
      ? [imageOf(IMAGE_B, 2), imageOf(IMAGE_A, 1)]
      : [imageOf(IMAGE_D, 2), imageOf(IMAGE_C, 1)],
  review: { imageSetRevision: 'rev', completions: [] },
});

const setVote = (imageId: string, reviewerId: string, vote: string, comment: string | null) => {
  const votes = mockServer.votes.get(imageId) ?? new Map<string, SavedVote>();
  const before = votes.get(reviewerId);
  votes.set(reviewerId, before ? { ...before, vote, comment } as SavedVote : savedVote(imageId, reviewerId, vote, comment));
  mockServer.votes.set(imageId, votes);
};

/** The server: a GET reads the state when it arrives; a vote is applied when answered. */
const fakeBaseQuery: BaseQueryFn<Args, unknown, { status: number; data: { message: string } }> = (args) =>
  new Promise((resolve) => {
    const method = args.method ?? 'GET';
    let match: RegExpMatchArray | null;
    const entry: Logged = { method, endpoint: '?', target: null, subject: args.subject ?? null, status: null };
    mockServer.log.push(entry);
    const answer = (result: Answer) => {
      entry.status = 'error' in result ? result.error.status : 200;
      resolve(result as never);
    };
    if (method === 'GET' && (match = args.url.match(SERIES_PATH))) {
      entry.endpoint = 'series';
      entry.target = match[2];
      const fail = mockServer.failGets > 0;
      if (fail) mockServer.failGets -= 1;
      const read = snapshot(match[2]);
      const send = () =>
        answer(fail ? { error: { status: 503, data: { message: 'Service unavailable' } } } : { data: read });
      if (mockServer.holdGets) mockServer.held.push({ method, release: send });
      else setTimeout(send, 0);
      return;
    }
    const apply = (): Answer => {
      const body = args.body ?? { vote: '' };
      if ((match = args.url.match(UPDATE_PATH))) {
        entry.endpoint = 'vote:update';
        entry.target = match[1];
        setVote(match[1], args.subject ?? '', body.vote, body.comment ?? null);
        return { data: null };
      }
      if ((match = args.url.match(ADD_PATH))) {
        entry.endpoint = 'vote:add';
        entry.target = match[1];
        setVote(match[1], args.subject ?? '', body.vote, body.comment ?? null);
        return { data: null };
      }
      if (args.url.match(BULK_PATH)) {
        entry.endpoint = 'vote:bulk';
        entry.target = (body.imageIds ?? []).join(',');
        (body.imageIds ?? []).forEach((id) => setVote(id, args.subject ?? '', body.vote, null));
        const count = body.imageIds?.length ?? 0;
        return { data: { requested: count, created: count, changed: 0, unchanged: 0 } };
      }
      return { error: { status: 404, data: { message: 'not mocked' } } };
    };
    // Classified at arrival (the log), applied when answered.
    entry.endpoint = ADD_PATH.test(args.url) && method === 'POST'
      ? 'vote:add'
      : UPDATE_PATH.test(args.url)
        ? 'vote:update'
        : BULK_PATH.test(args.url)
          ? 'vote:bulk'
          : '?';
    const send = () => answer(apply());
    if (mockServer.holdMutations) mockServer.held.push({ method, release: send });
    else setTimeout(send, 0);
  });

const mockApi = createApi({
  reducerPath: 'apiStore',
  baseQuery: fakeBaseQuery,
  tagTypes: ['patient'],
  endpoints: (builder) => ({
    getPatientSeries: builder.query<PatientSeriesResponse, { patientId: string; seriesId: string }>({
      query: ({ patientId, seriesId }) => ({ url: generatePath(apiRoutes.patientSeries, { patientId, seriesId }) }),
      providesTags: ['patient'],
    }),
    addPatientImageReviewVote: builder.mutation<void, { id: string; vote: string; comment: string | null; subject: string }>({
      query: ({ id, subject, ...body }) => ({
        url: generatePath(apiRoutes.patientImagesReviewsVotes, { id }),
        method: 'POST',
        body,
        subject,
      }),
      invalidatesTags: ['patient'],
    }),
    updatePatientImageReviewVote: builder.mutation<
      void,
      { id: string; voteId: string; vote: string; comment: string | null; subject: string }
    >({
      query: ({ id, voteId, subject, ...body }) => ({
        url: generatePath(apiRoutes.patientImageReviewVote, { id, voteId }),
        method: 'PATCH',
        body,
        subject,
      }),
      invalidatesTags: ['patient'],
    }),
    bulkReviewVote: builder.mutation<
      { requested: number; created: number; changed: number; unchanged: number },
      { patientId: string; seriesId: string; imageIds: string[]; vote: string; subject: string }
    >({
      query: ({ patientId, seriesId, imageIds, vote, subject }) => ({
        url: generatePath(apiRoutes.patientSeriesReviewVotes, { patientId, seriesId }),
        method: 'POST',
        body: { imageIds, vote },
        subject,
      }),
      invalidatesTags: ['patient'],
    }),
  }),
});

const mockNotifyError = jest.fn();
const mockNotifySuccess = jest.fn();
const mockNotifyWarning = jest.fn();

jest.mock('../../../store/apis', () => ({
  useAddPatientImageReviewVoteMutation: (options: object) =>
    mockApi.useAddPatientImageReviewVoteMutation(options),
  useUpdatePatientImageReviewVoteMutation: (options: object) =>
    mockApi.useUpdatePatientImageReviewVoteMutation(options),
  useBulkReviewVoteMutation: () => mockApi.useBulkReviewVoteMutation(),
}));
jest.mock('../../../auth/useAuth', () => ({
  useAuth: () => ({ userId: mockUserId, isDoctor: true, isAdmin: false }),
}));
jest.mock('../../../modules/notifications', () => ({
  useNotifications: () => ({
    notifyError: mockNotifyError,
    notifySuccess: mockNotifySuccess,
    notifyWarning: mockNotifyWarning,
  }),
}));

const SLICE = { imageUid: 'uid-a', source: 'src-a', index: 0, loadedCount: 2 };

/**
 * The Series review's parts that vote, with its reconciliation: the form of
 * the Series' first image, bulk votes on both, the context menu.
 */
const Review: FC<{ data: PatientSeriesResponse }> = ({ data }) => {
  const [review] = useState(() => ++mockReviews);
  const seriesId = data.series.id;
  const [fetchSeries] = mockApi.useLazyGetPatientSeriesQuery();
  const read = useCallback(() => {
    mockReads.push({ review, seriesId });
    return fetchSeries({ patientId: PATIENT, seriesId });
  }, [fetchSeries, review, seriesId]);
  const sync = useCanonicalSync(read, data);
  const [drafts] = useState<ReviewDrafts>(() => new Map());
  const [menuOpen, setMenuOpen] = useState(false);
  const imagesBySource = useMemo(
    () => ({ 'src-a': data.images[1], 'src-b': data.images[0] }),
    [data]
  );
  const imageA = imagesBySource['src-a'];
  const ME = mockUserId;
  return (
    <ReviewDraftsContext.Provider value={drafts}>
      <ReviewSyncContext.Provider value={sync}>
        <div data-testid="form">
          <PatientImageVote
            key={`${ME}:${imageA.id}`}
            patientImageId={imageA.id}
            userVote={imageA.votes.find(({ reviewerId }) => reviewerId === ME)}
            targetLabel={LABEL}
          />
        </div>
        <BulkReviewActions
          patientId={PATIENT}
          seriesId={seriesId}
          selectedIds={data.images.map(({ id }) => id).reverse()}
          onSaved={() => undefined}
        />
        <button type="button" onClick={() => setMenuOpen(true)}>
          Open menu
        </button>
        {/* Another read of the Series by the review (same store dispatch). */}
        <button type="button" onClick={() => void fetchSeries({ patientId: PATIENT, seriesId })}>
          Read now
        </button>
        {menuOpen && (
          <ReviewContextMenu
            anchorPosition={{ top: 0, left: 0 }}
            slice={SLICE}
            getShownSlice={() => SLICE}
            onClose={() => setMenuOpen(false)}
            data={data}
            imagesBySource={imagesBySource}
            reviewerId={ME}
            labelOf={() => LABEL}
            fetchCanonical={async () => (await sync.read(Date.now())).data}
            drafts={drafts}
            getWorkspace={() => ({ patientId: PATIENT, seriesId, imagesBySource, reviewerId: ME, canVote: true })}
            onShowForm={() => undefined}
          />
        )}
      </ReviewSyncContext.Provider>
    </ReviewDraftsContext.Provider>
  );
};

/**
 * The Series page: the subscribed query's current data of the Series in the
 * URL; another Series is another review (keyed, as SeriesPage does).
 */
const Page: FC<{ seriesId?: string }> = ({ seriesId = SERIES }) => {
  const { currentData } = mockApi.useGetPatientSeriesQuery({ patientId: PATIENT, seriesId });
  return currentData?.series.id === seriesId ? (
    <Review key={`${PATIENT}/${seriesId}`} data={currentData} />
  ) : null;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => sleep(0));
};
const count = (endpoint: string) => mockServer.log.filter((entry) => entry.endpoint === endpoint).length;
const mutations = () => mockServer.log.filter((entry) => entry.endpoint.startsWith('vote:'));
const gets = () => count('series');
const form = () => within(screen.getByTestId('form'));
const radio = (name: string) => form().getByRole('radio', { name }) as HTMLInputElement;
const comment = () => form().getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement;
const voteButton = () => form().getByRole('button', { name: 'Vote' }) as HTMLButtonElement;
const editable = () => !comment().readOnly && !radio('Normal').disabled;
const bulkButton = (name: string) =>
  within(screen.getByTestId('bulk-review-actions')).getByRole('button', { name }) as HTMLButtonElement;
const releaseHeld = async (method?: string) => {
  const [next] = mockServer.held.filter((item) => !method || item.method === method);
  if (!next) throw new Error(`nothing held (${method ?? 'any'})`);
  mockServer.held.splice(mockServer.held.indexOf(next), 1);
  await act(async () => next.release());
  await settle();
};
const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
const menuOption = (name: string) =>
  screen.getByRole('menuitemradio', { name: new RegExp(`^${name}`) }) as HTMLElement;

let store: ReturnType<typeof createStore>;
const createStore = () =>
  configureStore({
    reducer: { [mockApi.reducerPath]: mockApi.reducer },
    middleware: (getDefault) => getDefault().concat(mockApi.middleware),
  });

let view: ReturnType<typeof render>;
const renderReview = async (seriesId = SERIES) => {
  store = createStore();
  view = render(
    <Provider store={store}>
      <Page seriesId={seriesId} />
    </Provider>
  );
  await waitFor(() => expect(screen.getByTestId('form')).toBeTruthy());
  await settle();
  mockServer.log.length = 0;
};
/** Navigates to the review of `seriesId` (or away from any: null). */
const navigate = async (seriesId: string | null) => {
  view.rerender(
    <Provider store={store}>{seriesId ? <Page seriesId={seriesId} /> : null}</Provider>
  );
  if (seriesId) await waitFor(() => expect(screen.getByTestId('form')).toBeTruthy());
  await settle();
};

// Nothing outlives a test: components, requests still held (answered),
// RTK Query's cache and its timers.
afterEach(async () => {
  cleanup();
  mockServer.holdGets = false;
  mockServer.holdMutations = false;
  while (mockServer.held.length) {
    const next = mockServer.held.shift();
    await act(async () => next?.release());
  }
  if (store) {
    act(() => {
      store.dispatch(mockApi.util.resetApiState());
    });
  }
});

beforeEach(() => {
  resetVoteLocksForTests();
  mockServer.votes.clear();
  mockServer.seq = 0;
  mockServer.log.length = 0;
  mockServer.holdGets = false;
  mockServer.holdMutations = false;
  mockServer.failGets = 0;
  mockServer.held.length = 0;
  mockUserId = ME;
  mockReads.length = 0;
  jest.clearAllMocks();
});

describe('reconciliation with the Series as the server has it (real RTK Query)', () => {
  it('delayed read-back: the form stays read-only until it shows the saved vote', async () => {
    await renderReview();
    fireEvent.click(radio('Abnormal'));
    fireEvent.change(comment(), { target: { value: 'nodule?' } });
    mockServer.holdGets = true;
    fireEvent.click(voteButton());
    await settle();

    // Saved; the read-back (the invalidation's refetch, joined) is held.
    expect(mutations()).toEqual([
      { method: 'POST', endpoint: 'vote:add', target: IMAGE_A, subject: ME, status: 200 },
    ]);
    expect(gets()).toBe(1);
    expect(editable()).toBe(false);
    // The props are still the old Series (no saved vote yet).
    expect(store.getState().apiStore.queries[Object.keys(store.getState().apiStore.queries)[0]]?.status).toBe('pending');

    mockServer.holdGets = false;
    await releaseHeld('GET');
    await waitFor(() => expect(editable()).toBe(true));
    // Editable only with the saved vote shown (the form's props updated).
    expect(radio('Abnormal').checked).toBe(true);
    expect(comment().value).toBe('nodule?');
    expect(mockNotifySuccess).toHaveBeenCalledWith(`Vote added: ${LABEL}`);
    expect(mockNotifyWarning).not.toHaveBeenCalled();
    expect(mutations()).toHaveLength(1);
  });

  it('failed read-back: saved and reported as such, a sync problem, a safe read again, never a second vote', async () => {
    await renderReview();
    fireEvent.click(radio('Not sure'));
    mockServer.failGets = 1;
    fireEvent.click(voteButton());
    await settle();

    expect(mutations()).toHaveLength(1);
    expect(mockNotifySuccess).toHaveBeenCalledWith(`Vote added: ${LABEL}`);
    expect(mockNotifyError).not.toHaveBeenCalled();
    expect(mockNotifyWarning).toHaveBeenCalledWith(
      `Votes not refreshed (${LABEL}): Service unavailable. The vote is saved; read the votes again before editing.`
    );
    // Explicitly unsynced: read-only, with a way out.
    expect(screen.getByTestId('vote-unsynced')).toBeTruthy();
    expect(editable()).toBe(false);
    expect(bulkButton('Normal').disabled).toBe(true);
    openMenu();
    expect(screen.getByTestId('context-unsynced')).toBeTruthy();
    expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await settle();

    // Read again: only a GET.
    const getsBefore = gets();
    fireEvent.click(within(screen.getByTestId('vote-unsynced')).getByRole('button', { name: 'Read again' }));
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(screen.queryByTestId('vote-unsynced')).toBeNull();
    expect(radio('Not sure').checked).toBe(true);
    expect(gets()).toBeGreaterThan(getsBefore);
    expect(mutations()).toHaveLength(1);
  });

  it('a read-back that fails again stays unsynced (no loop, no vote), and can be retried', async () => {
    await renderReview();
    fireEvent.click(radio('Abnormal'));
    mockServer.failGets = 1;
    fireEvent.click(voteButton());
    await settle();
    expect(screen.getByTestId('vote-unsynced')).toBeTruthy();

    mockServer.failGets = 1;
    const getsBefore = gets();
    fireEvent.click(within(screen.getByTestId('vote-unsynced')).getByRole('button', { name: 'Read again' }));
    await settle();
    expect(gets()).toBe(getsBefore + 1);
    expect(screen.getByTestId('vote-unsynced')).toBeTruthy();
    expect(mockNotifyWarning).toHaveBeenCalledTimes(2);

    fireEvent.click(within(screen.getByTestId('vote-unsynced')).getByRole('button', { name: 'Read again' }));
    await waitFor(() => expect(editable()).toBe(true));
    expect(mutations()).toHaveLength(1);
  });

  it('overlapping GET: a read started before the vote is joined, never taken as the read-back', async () => {
    await renderReview();
    // A refetch of the page starts (and is held) before the vote.
    mockServer.holdGets = true;
    act(() => {
      store.dispatch(mockApi.util.invalidateTags(['patient']));
    });
    await settle();
    expect(gets()).toBe(1);
    await act(async () => sleep(5)); // the vote's response comes later

    fireEvent.click(radio('Abnormal'));
    fireEvent.click(voteButton());
    await settle();
    expect(mutations()).toHaveLength(1);
    expect(editable()).toBe(false);

    // The early read answers with the Series from before the vote.
    await releaseHeld('GET');
    await settle();
    expect(editable()).toBe(false);
    expect(radio('Normal').disabled).toBe(true);

    // A read started after the vote: now the form shows it.
    mockServer.holdGets = false;
    while (mockServer.held.length) await releaseHeld('GET');
    await waitFor(() => expect(editable()).toBe(true));
    expect(radio('Abnormal').checked).toBe(true);
    expect(gets()).toBeGreaterThanOrEqual(2);
    expect(mutations()).toHaveLength(1);
    expect(mockNotifyWarning).not.toHaveBeenCalled();
  });

  it('overlapping GET joined: a read of the review started before the vote is joined, then read again', async () => {
    await renderReview();
    // The review reads the Series (held) before the vote: RTK Query joins
    // this one (same dispatch), and it answers with the Series before it.
    mockServer.holdGets = true;
    fireEvent.click(screen.getByRole('button', { name: 'Read now' }));
    await settle();
    expect(gets()).toBe(1);
    await act(async () => sleep(5));

    fireEvent.click(radio('Abnormal'));
    fireEvent.change(comment(), { target: { value: 'joined' } });
    fireEvent.click(voteButton());
    await settle();
    expect(mutations()).toHaveLength(1);

    await releaseHeld('GET'); // the early read: from before the vote
    await settle();
    expect(editable()).toBe(false);

    mockServer.holdGets = false;
    while (mockServer.held.length) await releaseHeld('GET');
    await waitFor(() => expect(editable()).toBe(true));
    expect(radio('Abnormal').checked).toBe(true);
    expect(comment().value).toBe('joined');
    expect(mutations()).toHaveLength(1);
    expect(mockNotifyWarning).not.toHaveBeenCalled();
  });

  it('rapid form -> menu: the menu offers no vote while the form\'s vote runs; one POST', async () => {
    await renderReview();
    mockServer.holdMutations = true;
    // The form's default (Normal, no draft left behind), voted.
    fireEvent.click(voteButton());
    openMenu();
    expect(menuOption('Not sure').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(menuOption('Not sure')); // even if clicked
    await settle();
    expect(mockNotifyError).toHaveBeenCalledWith(
      `Vote not saved (${LABEL}): a vote on this image is already being saved`
    );
    expect(mutations()).toHaveLength(1);

    mockServer.holdMutations = false;
    await releaseHeld('POST');
    await waitFor(() => expect(editable()).toBe(true));
    expect(mutations().map(({ endpoint, target }) => [endpoint, target])).toEqual([['vote:add', IMAGE_A]]);
  });

  it('rapid form (with a draft) -> menu: the menu never votes over it; one POST', async () => {
    await renderReview();
    mockServer.holdMutations = true;
    fireEvent.click(radio('Abnormal'));
    fireEvent.click(voteButton());
    openMenu();
    // The form's input is not saved yet: the menu offers to resolve it only.
    expect(screen.getByTestId('context-draft')).toBeTruthy();
    expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    mockServer.holdMutations = false;
    await releaseHeld('POST');
    await waitFor(() => expect(editable()).toBe(true));
    expect(radio('Abnormal').checked).toBe(true);
    expect(mutations()).toHaveLength(1);
  });

  it('rapid form -> bulk: no bulk vote over the slice while the form\'s vote runs; one POST', async () => {
    await renderReview();
    mockServer.holdMutations = true;
    fireEvent.click(radio('Abnormal'));
    fireEvent.click(voteButton());
    await settle();
    expect(bulkButton('Normal').disabled).toBe(true);
    fireEvent.click(bulkButton('Normal'));
    await settle();
    expect(mutations()).toHaveLength(1);

    mockServer.holdMutations = false;
    await releaseHeld('POST');
    await waitFor(() => expect(editable()).toBe(true));
    expect(bulkButton('Normal').disabled).toBe(false);
    expect(count('vote:bulk')).toBe(0);
  });

  it('a menu vote with a delayed read-back: the form is read-only until the saved vote is shown', async () => {
    await renderReview();
    openMenu();
    fireEvent.click(menuOption('Abnormal'));
    await settle();
    // Preflight read, the vote, then the read-back (held).
    mockServer.holdGets = true;
    await settle();
    await waitFor(() => expect(mutations()).toHaveLength(1));
    expect(mutations()[0]).toEqual({ method: 'POST', endpoint: 'vote:add', target: IMAGE_A, subject: ME, status: 200 });
    if (mockServer.held.length) {
      expect(editable()).toBe(false);
      mockServer.holdGets = false;
      while (mockServer.held.length) await releaseHeld('GET');
    }
    mockServer.holdGets = false;
    await waitFor(() => expect(editable()).toBe(true));
    expect(radio('Abnormal').checked).toBe(true);
    expect(mockNotifySuccess).toHaveBeenCalledWith(`Vote added: ${LABEL} — Abnormal`);
    expect(mutations()).toHaveLength(1);
  });

  it('a bulk vote with a failed read-back: saved, a sync problem, the slices stay locked until read again', async () => {
    await renderReview();
    mockServer.failGets = 1;
    fireEvent.click(bulkButton('Not sure'));
    await settle();
    expect(count('vote:bulk')).toBe(1);
    expect(mockNotifySuccess).toHaveBeenCalledWith('Not sure saved for 2 slices (2 new, 0 changed, 0 unchanged).');
    expect(mockNotifyError).not.toHaveBeenCalled();
    expect(mockNotifyWarning).toHaveBeenCalledWith(
      'Votes not refreshed (2 selected slices): Service unavailable. The votes are saved; read the votes again before editing.'
    );
    expect(editable()).toBe(false);
    fireEvent.click(within(screen.getByTestId('bulk-unsynced')).getByRole('button', { name: 'Read again' }));
    await waitFor(() => expect(editable()).toBe(true));
    expect(radio('Not sure').checked).toBe(true);
    expect(mutations()).toHaveLength(1);
  });

  describe('unsaved drafts', () => {
    it('a bulk vote never replaces the form\'s unsaved input: refused, nothing sent', async () => {
      await renderReview();
      fireEvent.change(comment(), { target: { value: 'my draft' } });
      fireEvent.click(bulkButton('Abnormal'));
      await settle();
      expect(count('vote:bulk')).toBe(0);
      expect(mockNotifyError).toHaveBeenCalledWith(
        'Not saved: the review form has unsaved changes for a selected slice. Save or discard them first.'
      );
      expect(comment().value).toBe('my draft');
    });

    it('a refetch bringing another saved vote (another session) keeps the unsaved comment', async () => {
      await renderReview();
      fireEvent.change(comment(), { target: { value: 'my new comment' } });
      // Another session of mine changes the vote; this page refetches.
      setVote(IMAGE_A, ME, 'abnormal', 'from elsewhere');
      act(() => {
        store.dispatch(mockApi.util.invalidateTags(['patient']));
      });
      await settle();
      await waitFor(() => expect(screen.getByTestId('vote-changed-meanwhile')).toBeTruthy());
      expect(comment().value).toBe('my new comment');
      expect(screen.getByTestId('vote-changed-meanwhile').textContent).toMatch(/now Abnormal/);
      expect(mutations()).toHaveLength(0);
    });

    it('a refetch after another radiologist\'s vote keeps the unsaved comment (no change shown)', async () => {
      await renderReview();
      fireEvent.change(comment(), { target: { value: 'still typing' } });
      setVote(IMAGE_A, OTHER, 'abnormal', 'theirs');
      act(() => {
        store.dispatch(mockApi.util.invalidateTags(['patient']));
      });
      await settle();
      expect(comment().value).toBe('still typing');
      expect(screen.queryByTestId('vote-changed-meanwhile')).toBeNull();
    });
  });

  it('the vote endpoints never send the subject in the body', async () => {
    await renderReview();
    fireEvent.click(radio('Abnormal'));
    fireEvent.click(voteButton());
    await waitFor(() => expect(editable()).toBe(true));
    const [saved] = [...(mockServer.votes.get(IMAGE_A)?.values() ?? [])];
    expect(saved).toMatchObject({ reviewerId: ME, vote: 'abnormal', comment: '' });
    expect(mutations()).toEqual([
      { method: 'POST', endpoint: 'vote:add', target: IMAGE_A, subject: ME, status: 200 },
    ]);
  });
});

describe('reconciliation scope: one reviewer, one patient\'s Series, its images', () => {
  /** The form's vote is saved, its read-back fails: unsynced. */
  const voteUnsynced = async (opinion: string) => {
    mockServer.failGets = 1;
    fireEvent.click(radio(opinion));
    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(screen.getByTestId('vote-unsynced')).toBeTruthy());
  };
  const readAgain = () =>
    fireEvent.click(within(screen.getByTestId('vote-unsynced')).getByRole('button', { name: 'Read again' }));

  it('a successful read of Series B never clears Series A\'s unsynced vote', async () => {
    await renderReview(SERIES);
    await voteUnsynced('Abnormal');

    await navigate(SERIES_B);
    expect(screen.queryByTestId('vote-unsynced')).toBeNull();
    expect(editable()).toBe(true);
    fireEvent.click(radio('Not sure'));
    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(mutations().map(({ target, status }) => [target, status])).toEqual([
      [IMAGE_A, 200],
      [IMAGE_C, 200],
    ]);

    // Back on A (its cached Series may be from before the vote): still
    // unsynced, read-only.
    await navigate(SERIES);
    expect(screen.getByTestId('vote-unsynced')).toBeTruthy();
    expect(editable()).toBe(false);
    expect(mockNotifyWarning).toHaveBeenCalledTimes(1);
  });

  it('another reviewer\'s confirmed read of the same Series never clears my unsynced vote', async () => {
    await renderReview(SERIES);
    await voteUnsynced('Abnormal');

    // Another reviewer signs in: not locked by my vote, and votes.
    mockUserId = OTHER;
    await navigate(SERIES);
    expect(screen.queryByTestId('vote-unsynced')).toBeNull();
    expect(editable()).toBe(true);
    fireEvent.click(radio('Not sure'));
    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(mutations().map(({ target, subject }) => [target, subject])).toEqual([
      [IMAGE_A, ME],
      [IMAGE_A, OTHER],
    ]);

    mockUserId = ME;
    await navigate(SERIES);
    expect(screen.getByTestId('vote-unsynced')).toBeTruthy();
    expect(editable()).toBe(false);
  });

  it('failed read-back -> navigation -> reopen -> Read again: read by the review shown now; never a second vote', async () => {
    await renderReview(SERIES);
    const first = mockReviews;
    await voteUnsynced('Abnormal');

    await navigate(null);
    await navigate(SERIES_B);
    await navigate(SERIES);
    const reopened = mockReviews;
    expect(reopened).toBeGreaterThan(first);
    expect(screen.getByTestId('vote-unsynced')).toBeTruthy();

    mockReads.length = 0;
    readAgain();
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(screen.queryByTestId('vote-unsynced')).toBeNull();
    expect(radio('Abnormal').checked).toBe(true);
    // Only the review shown now read the Series (never the closed one).
    expect(mockReads.length).toBeGreaterThan(0);
    expect(mockReads.every(({ review, seriesId }) => review === reopened && seriesId === SERIES)).toBe(true);
    expect(mutations()).toHaveLength(1);
  });

  /** Advances fake time by `ms` (requests and timers of the review included). */
  const tick = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  /** As `navigate`, under fake timers. */
  const goTo = async (seriesId: string | null) => {
    view.rerender(
      <Provider store={store}>{seriesId ? <Page seriesId={seriesId} /> : null}</Provider>
    );
    await tick(50);
  };

  it('a GET that never answers: unsynced in time (vote saved, one POST), then Read again', async () => {
    await renderReview(SERIES);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      fireEvent.click(radio('Abnormal'));
      mockServer.holdGets = true;
      fireEvent.click(voteButton());
      await tick(10);
      expect(mutations()).toHaveLength(1);
      expect(editable()).toBe(false);

      // The read-back never answers: unsynced once the time is up.
      await tick(15000);
      expect(screen.getByTestId('vote-unsynced')).toBeTruthy();
      expect(mockNotifySuccess).toHaveBeenCalledWith(`Vote added: ${LABEL}`);
      expect(mockNotifyWarning).toHaveBeenCalledWith(
        `Votes not refreshed (${LABEL}): the Series could not be read in time. The vote is saved; read the votes again before editing.`
      );
      expect(mockNotifyError).not.toHaveBeenCalled();

      // Its late answer changes nothing; Read again does.
      mockServer.holdGets = false;
      while (mockServer.held.length) {
        const next = mockServer.held.shift();
        next?.release();
        await tick(10);
      }
      expect(screen.getByTestId('vote-unsynced')).toBeTruthy();
      readAgain();
      await tick(200);
      expect(screen.queryByTestId('vote-unsynced')).toBeNull();
      expect(editable()).toBe(true);
      expect(radio('Abnormal').checked).toBe(true);
      expect(mutations()).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('closed during the read-back, which then never answers: unsynced (no lock left running), one POST', async () => {
    await renderReview(SERIES);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      fireEvent.click(radio('Abnormal'));
      mockServer.holdGets = true;
      fireEvent.click(voteButton());
      await tick(10);
      expect(mutations()).toHaveLength(1);
      await goTo(null);
      await tick(15000);
      mockServer.holdGets = false;
      await goTo(SERIES);
      expect(screen.getByTestId('vote-unsynced')).toBeTruthy();
      expect(editable()).toBe(false);

      // The hung request is RTK Query's, shared, never aborted: while it
      // runs, Read again waits for it, then gives up in time (unsynced).
      readAgain();
      await tick(200);
      expect(editable()).toBe(false);
      await tick(15000);
      expect(screen.getByTestId('vote-unsynced')).toBeTruthy();
      expect(mockNotifyWarning).toHaveBeenLastCalledWith(
        `Votes not refreshed (${LABEL}): the Series could not be read in time. The vote is saved; read the votes again before editing.`
      );

      // Once it has ended, Read again reads.
      while (mockServer.held.length) {
        const next = mockServer.held.shift();
        next?.release();
        await tick(10);
      }
      readAgain();
      await tick(200);
      expect(editable()).toBe(true);
      expect(radio('Abnormal').checked).toBe(true);
      expect(mutations()).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
