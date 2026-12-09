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
type Expected = { voteId: string | null; revision: number | null };
type Args = {
  url: string;
  method?: string;
  body?: {
    vote: string;
    comment?: string | null;
    imageIds?: string[];
    expected?: Expected | (Expected & { imageId: string })[] | null;
  };
  subject?: string;
};
type Answer = { data: unknown } | { error: { status: number; data: { message: string; code?: string } } };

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
  /** The precondition each vote request carried, in order. */
  expected: [] as { endpoint: string; expected: unknown }[],
  /** Runs when the next vote request arrives (another session meanwhile). */
  beforeNextVote: null as null | (() => void),
};

const savedVote = (imageId: string, reviewerId: string, vote: string, comment: string | null): SavedVote =>
  ({
    id: `aaaaaaaa-0000-4000-8000-${String(++mockServer.seq).padStart(12, '0')}`,
    patientImageId: imageId,
    reviewerId,
    reviewerName: reviewerId === ME ? 'Dr Me' : 'Dr Other',
    vote,
    comment,
    revision: 1,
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

/** Writes a vote as the backend does: a change is a new revision (issue #76). */
const setVote = (imageId: string, reviewerId: string, vote: string, comment: string | null) => {
  const votes = mockServer.votes.get(imageId) ?? new Map<string, SavedVote>();
  const before = votes.get(reviewerId);
  const changed = !before || before.vote !== vote || before.comment !== comment;
  votes.set(
    reviewerId,
    before
      ? ({ ...before, vote, comment, revision: before.revision + (changed ? 1 : 0) } as SavedVote)
      : savedVote(imageId, reviewerId, vote, comment)
  );
  mockServer.votes.set(imageId, votes);
};
/** Whether the stored own vote is the version the request names. */
const isExpected = (imageId: string, reviewerId: string, expected: Expected) => {
  const stored = mockServer.votes.get(imageId)?.get(reviewerId);
  return expected.voteId === null
    ? !stored
    : !!stored && stored.id === expected.voteId && stored.revision === expected.revision;
};
const VOTE_CONFLICT: Answer = {
  error: { status: 409, data: { message: 'Your vote on this image changed since you saw it.', code: 'VOTE_CONFLICT' } },
};
const PRECONDITION_REQUIRED: Answer = {
  error: { status: 428, data: { message: 'The vote you saw is required.', code: 'VOTE_PRECONDITION_REQUIRED' } },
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
    // As the backend: the precondition is checked when the vote is applied
    // (under the image lock there), before anything is written.
    const apply = (): Answer => {
      const body = args.body ?? { vote: '' };
      const subject = args.subject ?? '';
      if (body.expected == null) return PRECONDITION_REQUIRED;
      if ((match = args.url.match(UPDATE_PATH))) {
        entry.endpoint = 'vote:update';
        entry.target = match[1];
        const expected = body.expected as Expected;
        if (expected.voteId !== match[2] || !isExpected(match[1], subject, expected)) return VOTE_CONFLICT;
        setVote(match[1], subject, body.vote, body.comment ?? null);
        return { data: null };
      }
      if ((match = args.url.match(ADD_PATH))) {
        entry.endpoint = 'vote:add';
        entry.target = match[1];
        if (!isExpected(match[1], subject, body.expected as Expected)) return VOTE_CONFLICT;
        setVote(match[1], subject, body.vote, body.comment ?? null);
        return { data: null };
      }
      if (args.url.match(BULK_PATH)) {
        entry.endpoint = 'vote:bulk';
        const ids = body.imageIds ?? [];
        entry.target = ids.join(',');
        const expected = body.expected as (Expected & { imageId: string })[];
        // All or nothing.
        if (!ids.every((id) => isExpected(id, subject, expected.find((e) => e.imageId === id) ?? { voteId: null, revision: null }))) {
          return VOTE_CONFLICT;
        }
        // A bulk vote keeps saved comments.
        ids.forEach((id) => setVote(id, subject, body.vote, mockServer.votes.get(id)?.get(subject)?.comment ?? null));
        return { data: { requested: ids.length, created: ids.length, changed: 0, unchanged: 0 } };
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
    mockServer.expected.push({ endpoint: entry.endpoint, expected: args.body?.expected });
    // Another session changes a vote just before this request is handled.
    const changeMeanwhile = mockServer.beforeNextVote;
    mockServer.beforeNextVote = null;
    changeMeanwhile?.();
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
    addPatientImageReviewVote: builder.mutation<void, { id: string; vote: string; comment: string | null; expected: Expected; subject: string }>({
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
      { id: string; voteId: string; vote: string; comment: string | null; expected: Expected; subject: string }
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
      { patientId: string; seriesId: string; imageIds: string[]; vote: string; expected: (Expected & { imageId: string })[]; subject: string }
    >({
      query: ({ patientId, seriesId, imageIds, vote, expected, subject }) => ({
        url: generatePath(apiRoutes.patientSeriesReviewVotes, { patientId, seriesId }),
        method: 'POST',
        body: { imageIds, vote, expected },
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
          ownVoteOf={(imageId) =>
            data.images.find(({ id }) => id === imageId)?.votes.find(({ reviewerId }) => reviewerId === ME)
          }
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
const renderReview = async (seriesId = SERIES, settleReview = settle) => {
  store = createStore();
  view = render(
    <Provider store={store}>
      <Page seriesId={seriesId} />
    </Provider>
  );
  await waitFor(() => expect(screen.getByTestId('form')).toBeTruthy());
  await settleReview();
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
  mockServer.expected.length = 0;
  mockServer.beforeNextVote = null;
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
    // RTK's autoBatchEnhancer captures requestAnimationFrame at store creation.
    // Install fake timers first so subscription updates and the timeout share one clock.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      await renderReview(SERIES, () => tick(50));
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
    // RTK's autoBatchEnhancer captures requestAnimationFrame at store creation.
    // Install fake timers first so subscription updates and the timeout share one clock.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      await renderReview(SERIES, () => tick(50));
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

describe('optimistic concurrency: a vote changed elsewhere is never overwritten (issue #76)', () => {
  /** My vote on image A as the server has it now. */
  const stored = () => mockServer.votes.get(IMAGE_A)?.get(ME);
  /** Another session of mine changes my vote on A (the server only). */
  const changeElsewhere = (vote: string, comment: string | null) => setVote(IMAGE_A, ME, vote, comment);
  const conflicts = () => mockServer.log.filter(({ status }) => status === 409);

  it('form: refused with 409; the draft is kept, the current vote is shown; nothing is retried', async () => {
    setVote(IMAGE_A, ME, 'normal', 'first');
    await renderReview();
    const seen = { voteId: stored()?.id, revision: 1 };
    fireEvent.click(radio('Abnormal'));
    fireEvent.change(comment(), { target: { value: 'my draft' } });
    changeElsewhere('uncertain', 'from the other session'); // revision 2

    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(editable()).toBe(true));

    // One request, based on the version the draft was made from.
    expect(mutations()).toEqual([{ method: 'PATCH', endpoint: 'vote:update', target: IMAGE_A, subject: ME, status: 409 }]);
    expect(mockServer.expected).toEqual([{ endpoint: 'vote:update', expected: seen }]);
    expect(stored()).toMatchObject({ vote: 'uncertain', comment: 'from the other session', revision: 2 });
    // The draft is kept; the vote as it is now is shown, with the choice.
    expect(radio('Abnormal').checked).toBe(true);
    expect(comment().value).toBe('my draft');
    const notice = screen.getByTestId('vote-changed-meanwhile');
    expect(notice.textContent).toMatch(/Not saved: your saved vote changed meanwhile \(now Not sure, comment “from the other session”\)/);
    expect(mockNotifyError).toHaveBeenCalledWith(
      `Vote not saved (${LABEL}): your vote was changed elsewhere since you saw it. Your vote is kept: review the current vote, then apply yours again or discard it.`
    );
    expect(mockNotifySuccess).not.toHaveBeenCalled();
    // A read of the Series after the refusal (the form shows it).
    expect(gets()).toBeGreaterThanOrEqual(1);

    // Voting again without deciding is refused again (still the old base).
    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(conflicts()).toHaveLength(2);
    expect(stored()).toMatchObject({ vote: 'uncertain', revision: 2 });

    // Explicitly applied to the current vote, then voted: saved.
    fireEvent.click(within(notice).getByRole('button', { name: 'Keep my changes for the current vote' }));
    expect(screen.queryByTestId('vote-changed-meanwhile')).toBeNull();
    expect(comment().value).toBe('my draft');
    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(mockServer.expected.at(-1)).toEqual({ endpoint: 'vote:update', expected: { voteId: seen.voteId, revision: 2 } });
    expect(stored()).toMatchObject({ vote: 'abnormal', comment: 'my draft', revision: 3 });
    expect(mockNotifySuccess).toHaveBeenCalledWith(`Vote updated: ${LABEL}`);
    expect(mutations()).toHaveLength(3);
  });

  it('form: after a refusal the draft can be discarded: the current vote is shown and based on', async () => {
    setVote(IMAGE_A, ME, 'normal', null);
    await renderReview();
    fireEvent.click(radio('Abnormal'));
    changeElsewhere('uncertain', null);
    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(screen.getByTestId('vote-changed-meanwhile')).toBeTruthy());

    fireEvent.click(within(screen.getByTestId('vote-changed-meanwhile')).getByRole('button', { name: 'Discard my changes' }));
    expect(screen.queryByTestId('vote-changed-meanwhile')).toBeNull();
    expect(radio('Not sure').checked).toBe(true);
    fireEvent.click(radio('Normal'));
    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(stored()).toMatchObject({ vote: 'normal', revision: 3 });
    expect(mutations().map(({ status }) => status)).toEqual([409, 200]);
  });

  it('form: a draft started before a refetch brought another version keeps its base (refused, never silently rebased)', async () => {
    setVote(IMAGE_A, ME, 'normal', 'v1');
    await renderReview();
    fireEvent.change(comment(), { target: { value: 'typed on v1' } });
    // The other session's change arrives with a refetch while typing.
    changeElsewhere('abnormal', 'v2');
    act(() => {
      store.dispatch(mockApi.util.invalidateTags(['patient']));
    });
    await settle();
    await waitFor(() => expect(screen.getByTestId('vote-changed-meanwhile')).toBeTruthy());
    expect(comment().value).toBe('typed on v1');

    fireEvent.click(voteButton());
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(mockServer.expected).toEqual([{ endpoint: 'vote:update', expected: { voteId: stored()?.id, revision: 1 } }]);
    expect(stored()).toMatchObject({ vote: 'abnormal', comment: 'v2', revision: 2 });
  });

  it('menu: based on the version seen when it opened; changed after the Series was read -> refused by the server, never retried', async () => {
    setVote(IMAGE_A, ME, 'normal', 'kept comment');
    await renderReview();
    const seen = { voteId: stored()?.id, revision: 1 };
    openMenu();
    // Another session changes the vote right before the menu's vote arrives
    // (after the menu's own fresh read).
    mockServer.beforeNextVote = () => changeElsewhere('uncertain', 'elsewhere');
    fireEvent.click(menuOption('Abnormal'));
    await settle();
    await waitFor(() => expect(mockNotifyError).toHaveBeenCalled());

    expect(mutations()).toEqual([{ method: 'PATCH', endpoint: 'vote:update', target: IMAGE_A, subject: ME, status: 409 }]);
    expect(mockServer.expected).toEqual([{ endpoint: 'vote:update', expected: seen }]);
    expect(mockNotifyError).toHaveBeenCalledWith(
      `Vote not saved (${LABEL}): your vote on it changed meanwhile (nothing was overwritten). Check it and vote again`
    );
    expect(mockNotifySuccess).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ vote: 'uncertain', comment: 'elsewhere', revision: 2 });
    // Shown as it is now.
    await waitFor(() => expect(radio('Not sure').checked).toBe(true));
    await settle();
    expect(mutations()).toHaveLength(1);
  });

  it('menu: a change seen by its fresh read is refused before anything is sent (the read never becomes the base)', async () => {
    setVote(IMAGE_A, ME, 'normal', null);
    await renderReview();
    openMenu();
    changeElsewhere('uncertain', null); // before the menu's read
    fireEvent.click(menuOption('Abnormal'));
    await settle();
    await waitFor(() => expect(mockNotifyError).toHaveBeenCalled());
    expect(mutations()).toHaveLength(0);
    expect(stored()).toMatchObject({ vote: 'uncertain', revision: 2 });
  });

  it('menu: changed and changed back meanwhile (ABA: same value, newer revision) -> refused, nothing sent', async () => {
    setVote(IMAGE_A, ME, 'normal', 'same');
    await renderReview();
    openMenu();
    changeElsewhere('abnormal', 'same'); // revision 2
    changeElsewhere('normal', 'same'); // revision 3: looks as before
    fireEvent.click(menuOption('Not sure'));
    await settle();
    await waitFor(() => expect(mockNotifyError).toHaveBeenCalled());
    expect(mutations()).toHaveLength(0);
    expect(stored()).toMatchObject({ vote: 'normal', revision: 3 });
  });

  it('bulk: one stale selected vote refuses the whole request (no image changes); the selection stays; never retried', async () => {
    setVote(IMAGE_B, ME, 'normal', 'keep me');
    await renderReview();
    // My vote on B changes elsewhere after the list showed it.
    mockServer.beforeNextVote = () => setVote(IMAGE_B, ME, 'uncertain', 'keep me');
    fireEvent.click(bulkButton('Abnormal'));
    await settle();
    await waitFor(() => expect(mockNotifyError).toHaveBeenCalled());

    expect(mutations()).toEqual([
      { method: 'POST', endpoint: 'vote:bulk', target: `${IMAGE_A},${IMAGE_B}`, subject: ME, status: 409 },
    ]);
    expect(mockServer.expected).toEqual([
      {
        endpoint: 'vote:bulk',
        expected: [
          { imageId: IMAGE_A, voteId: null, revision: null },
          { imageId: IMAGE_B, voteId: mockServer.votes.get(IMAGE_B)?.get(ME)?.id, revision: 1 },
        ],
      },
    ]);
    expect(mockServer.votes.get(IMAGE_A)?.get(ME)).toBeUndefined();
    expect(mockServer.votes.get(IMAGE_B)?.get(ME)).toMatchObject({ vote: 'uncertain', revision: 2 });
    expect(mockNotifyError).toHaveBeenCalledWith(
      'Not saved: your vote on a selected slice was changed elsewhere since you saw it; nothing was saved. Check the selected slices and vote again.'
    );
    expect(screen.getByTestId('bulk-review-actions')).toBeTruthy();
    await settle();
    expect(mutations()).toHaveLength(1);
  });

  it('every write names a version: the form, the menu and bulk send `expected`; none is sent without one', async () => {
    await renderReview();
    fireEvent.click(voteButton());
    await waitFor(() => expect(editable()).toBe(true));
    openMenu();
    fireEvent.click(menuOption('Abnormal'));
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    fireEvent.click(bulkButton('Not sure'));
    await settle();
    await waitFor(() => expect(editable()).toBe(true));
    expect(mockServer.expected.map(({ endpoint }) => endpoint)).toEqual(['vote:add', 'vote:update', 'vote:bulk']);
    expect(mockServer.expected.every(({ expected }) => expected != null)).toBe(true);
    expect(mutations().map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(stored()).toMatchObject({ vote: 'uncertain', revision: 3 });
  });
});

describe('a refused vote keeps exactly what was submitted until resolved (issue #76)', () => {
  const stored = () => mockServer.votes.get(IMAGE_A)?.get(ME);
  const notice = () => screen.getByTestId('vote-changed-meanwhile');
  const button = (name: string) => within(notice()).getByRole('button', { name });
  /** Lets the form finish (and the reads after it), then waits a little more: no retry. */
  const quiet = async () => {
    await settle();
    await waitFor(() => expect(voteButton().disabled).toBe(false));
    await act(async () => sleep(50));
    await settle();
  };

  it('explicit Normal with no own vote vs a concurrent Abnormal: Normal stays chosen; the current vote is shown; reapplied only explicitly', async () => {
    await renderReview();
    // The default Normal, sent explicitly; another session casts Abnormal first.
    mockServer.beforeNextVote = () => setVote(IMAGE_A, ME, 'abnormal', 'other session');
    fireEvent.click(voteButton());
    await quiet();

    expect(mutations()).toEqual([{ method: 'POST', endpoint: 'vote:add', target: IMAGE_A, subject: ME, status: 409 }]);
    expect(mockServer.expected).toEqual([{ endpoint: 'vote:add', expected: { voteId: null, revision: null } }]);
    // Refreshed (the props show Abnormal), but the submitted Normal is kept.
    expect(radio('Normal').checked).toBe(true);
    expect(comment().value).toBe('');
    expect(notice().textContent).toMatch(/Not saved: your saved vote changed meanwhile \(now Abnormal, comment “other session”\)/);
    expect(notice().textContent).toMatch(/Your vote \(Normal\) is kept/);
    expect(stored()).toMatchObject({ vote: 'abnormal', revision: 1 });
    expect(mutations()).toHaveLength(1); // never retried

    fireEvent.click(button('Keep my changes for the current vote'));
    expect(radio('Normal').checked).toBe(true);
    fireEvent.click(voteButton());
    await quiet();
    expect(mockServer.expected.at(-1)).toEqual({ endpoint: 'vote:update', expected: { voteId: stored()?.id, revision: 1 } });
    // The form sends its (empty) comment field, as before.
    expect(stored()).toMatchObject({ vote: 'normal', comment: '', revision: 2 });
    expect(mutations().map(({ status }) => status)).toEqual([409, 200]);
  });

  it('an unchanged existing vote submitted vs a concurrent change: the submitted vote stays; discarded only explicitly', async () => {
    setVote(IMAGE_A, ME, 'normal', 'mine');
    await renderReview();
    const seen = { voteId: stored()?.id, revision: 1 };
    mockServer.beforeNextVote = () => setVote(IMAGE_A, ME, 'uncertain', 'theirs');
    fireEvent.click(voteButton()); // nothing edited
    await quiet();

    expect(mockServer.expected).toEqual([{ endpoint: 'vote:update', expected: seen }]);
    expect(mutations().map(({ status }) => status)).toEqual([409]);
    expect(radio('Normal').checked).toBe(true);
    expect(comment().value).toBe('mine');
    expect(notice().textContent).toMatch(/now Not sure, comment “theirs”/);
    expect(notice().textContent).toMatch(/Your vote \(Normal, comment “mine”\) is kept/);

    fireEvent.click(button('Discard my changes'));
    expect(screen.queryByTestId('vote-changed-meanwhile')).toBeNull();
    expect(radio('Not sure').checked).toBe(true);
    expect(comment().value).toBe('theirs');
    await quiet();
    expect(mutations()).toHaveLength(1);
    expect(stored()).toMatchObject({ vote: 'uncertain', comment: 'theirs', revision: 2 });
  });

  it('explicit Normal (the default), refresh failed, read later: a read never replaces the submitted vote', async () => {
    await renderReview();
    mockServer.beforeNextVote = () => {
      setVote(IMAGE_A, ME, 'abnormal', null);
      mockServer.failGets = 10;
    };
    fireEvent.click(voteButton());
    await quiet();
    expect(notice().textContent).toMatch(/could not be read/);
    expect(radio('Normal').checked).toBe(true);

    mockServer.failGets = 0;
    fireEvent.click(button('Read the current vote'));
    await quiet();
    // The form now shows the vote as it is (Abnormal) in the notice; the
    // submitted Normal is still the choice, not replaced by the read.
    expect(notice().textContent).toMatch(/now Abnormal/);
    expect(notice().textContent).toMatch(/Your vote \(Normal\) is kept/);
    expect(radio('Normal').checked).toBe(true);
    expect(mutations().map(({ status }) => status)).toEqual([409]);
  });

  it('the current vote cannot be read after the refusal: not claimed as shown; read explicitly, then reapplied', async () => {
    setVote(IMAGE_A, ME, 'normal', null);
    await renderReview();
    fireEvent.click(radio('Abnormal'));
    mockServer.beforeNextVote = () => {
      setVote(IMAGE_A, ME, 'uncertain', 'theirs');
      mockServer.failGets = 10; // every read after it fails
    };
    fireEvent.click(voteButton());
    await quiet();

    expect(mutations().map(({ status }) => status)).toEqual([409]);
    expect(radio('Abnormal').checked).toBe(true);
    expect(notice().textContent).toMatch(/The current vote could not be read, so it is not shown here/);
    expect(notice().textContent).not.toMatch(/now /);
    expect(notice().textContent).toMatch(/Your vote \(Abnormal\) is kept/);
    expect(within(notice()).queryByRole('button', { name: 'Keep my changes for the current vote' })).toBeNull();
    expect(within(notice()).queryByRole('button', { name: 'Discard my changes' })).toBeNull();
    expect(mockNotifyError).toHaveBeenCalledWith(
      `Vote not saved (${LABEL}): your vote was changed elsewhere since you saw it. Your vote is kept, but the current vote could not be read: read it before going on.`
    );

    // Read again while it still fails: still not shown.
    fireEvent.click(button('Read the current vote'));
    await quiet();
    expect(notice().textContent).toMatch(/could not be read/);
    expect(mockNotifyWarning).toHaveBeenCalledWith(`The current vote could not be read (${LABEL}). Try again.`);

    // Now it can be read: the current vote is shown, the submitted one kept.
    mockServer.failGets = 0;
    fireEvent.click(button('Read the current vote'));
    await quiet();
    expect(notice().textContent).toMatch(/now Not sure, comment “theirs”/);
    expect(radio('Abnormal').checked).toBe(true);
    fireEvent.click(button('Keep my changes for the current vote'));
    fireEvent.click(voteButton());
    await quiet();
    expect(stored()).toMatchObject({ vote: 'abnormal', revision: 3 });
    // Only the explicit votes: refused once, saved once; reads never write.
    expect(mutations().map(({ status }) => status)).toEqual([409, 200]);
  });
});
