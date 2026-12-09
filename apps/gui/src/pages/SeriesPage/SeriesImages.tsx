import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Divider, Stack, Typography, useMediaQuery, useTheme } from '@mui/material';
import type { PatientSeriesResponse } from '@libs/schemas';
import {
  DicomViewer,
  type DicomContextActionsProps,
  type DicomLoadResult,
  type DicomShownSlice,
  type DicomSlicePosition,
  type DicomViewerSidebarRenderProps,
} from '../../components';
import { apiBaseUrl, useLazyGetPatientSeriesQuery } from '../../store/apis';
import { keycloakAuthHeaders } from '../../modules/archiveUpload/httpTransport';
import { useAuth } from '../../auth/useAuth';
import { PatientImageReview } from './review/PatientImageReview';
import { LLMCheckItems } from './LLMCheckItems';
import { CompleteSeriesReview } from './CompleteSeriesReview';
import { SeriesSliceList, type SliceRow } from './review/SeriesSliceList';
import { BulkReviewActions } from './review/BulkReviewActions';
import { useSliceSelection } from './review/sliceSelection';
import { completionOf, countOwnVotes, opinionOf } from './review/reviewOpinions';
import { ReviewSidePanel } from './review/ReviewSidePanel';
import { ReviewProgress } from './review/ReviewProgress';
import { ReviewContextMenu, type ReviewWorkspace } from './review/ReviewContextMenu';
import { ReviewDraftsContext, type ReviewDrafts } from './review/reviewDrafts';
import { ReviewSyncContext, useCanonicalSync } from './review/reviewSync';
import { SliceReviewFilter } from './review/SliceReviewFilter';
import {
  countByFilter,
  matchesFilter,
  sliceFilters,
  type SliceFilter,
} from './review/aggregateReview';

interface SeriesImagesProps {
  data: PatientSeriesResponse;
}

type SeriesImage = PatientSeriesResponse['images'][number];

// Bound protected DICOM transfers: large series intermittently failed over HTTP/2 (#83).
const DICOM_URL_BATCH_SIZE = 8;
// DWV captures one Authorization header for the entire queued series.
// With a 300-second issued token, refresh early to cover slow transfers.
// This is a best-effort reserve, not a guarantee for arbitrarily long loads.
const DICOM_TOKEN_MIN_VALIDITY_SECONDS = 240;
const getSeriesRequestHeaders = () =>
  keycloakAuthHeaders(DICOM_TOKEN_MIN_VALIDITY_SECONDS);

/** Expanded side panel widths (side by side). */
export const REVIEW_PANEL_WIDTH = 300;
export const SLICE_PANEL_WIDTH = 270;
/**
 * From this breakpoint the panels sit next to the viewer; below it they are
 * stacked under it, so the image keeps a usable width (at 1200px both
 * expanded panels still leave the viewport about 560px).
 */
export const SIDE_BY_SIDE_BREAKPOINT = 'lg';

interface SliceListPanelProps extends DicomViewerSidebarRenderProps {
  data: PatientSeriesResponse;
  /** Viewer source (file URL) -> image. */
  imagesBySource: Record<string, SeriesImage>;
  reviewerId?: string;
  canVote: boolean;
  /** Below the viewport instead of next to it. */
  stacked: boolean;
  expanded: boolean;
  onToggle: () => void;
}

/**
 * The selectable slice list next to the viewer: the active slice is only
 * ever the one the viewer reports on screen; a checkbox click selects and
 * asks the viewer to show that slice; Select all and bulk actions never
 * navigate; bulk actions apply the current doctor's vote to the selection.
 * Always rendered (also while collapsed or loading), so the selection
 * survives collapsing it.
 */
const SliceListPanel: FC<SliceListPanelProps> = ({
  data,
  items,
  currentImageId,
  jumpTo,
  imagesBySource,
  reviewerId,
  canVote,
  stacked,
  expanded,
  onToggle,
}) => {
  // Top of the list = last slice (as the viewer's file list always showed).
  const rows = useMemo<SliceRow[]>(
    () =>
      [...items]
        .reverse()
        .flatMap(({ source, index }) => {
          const image = imagesBySource[source];
          return image
            ? [
                {
                  id: image.id,
                  index,
                  instanceNumber: image.instanceNumber,
                  opinion: opinionOf(image, reviewerId),
                  reviewState: image.reviewState,
                  reviewStateSource: image.reviewStateSource,
                },
              ]
            : [];
        }),
    [items, imagesBySource, reviewerId]
  );
  // Filtered by the aggregate state of all reviewers. Counts are of every
  // presented image of the Series (canonical data), the list only of the
  // slices the viewer loaded: a slice not loaded is counted, never listed.
  const [filter, setFilter] = useState<SliceFilter>('all');
  const seriesCounts = useMemo(
    () => countByFilter(Object.values(imagesBySource)),
    [imagesBySource]
  );
  const loadedCounts = useMemo(() => countByFilter(rows), [rows]);
  const visibleRows = useMemo(
    () => rows.filter(({ reviewState }) => matchesFilter(reviewState, filter)),
    [rows, filter]
  );
  // Selection (and bulk votes) only ever cover the slices shown.
  const ids = useMemo(() => visibleRows.map(({ id }) => id), [visibleRows]);
  const selection = useSliceSelection(ids);
  const { clear } = selection;
  const changeFilter = useCallback(
    (value: SliceFilter) => {
      setFilter(value);
      clear();
    },
    [clear]
  );
  const activeId = useMemo(() => {
    const source = items.find(({ imageUid }) => imageUid === currentImageId)?.source;
    return source ? imagesBySource[source]?.id : undefined;
  }, [items, currentImageId, imagesBySource]);
  const filterBar = (
    <SliceReviewFilter
      value={filter}
      onChange={changeFilter}
      seriesCounts={seriesCounts}
      loadedCounts={loadedCounts}
    />
  );
  const filterLabel = sliceFilters.find(({ value }) => value === filter)?.label;

  return (
    <ReviewSidePanel
      id="series-slice-list"
      title="Slices"
      name="slice list"
      side="right"
      stacked={stacked}
      width={SLICE_PANEL_WIDTH}
      expanded={expanded}
      onToggle={onToggle}
      // Below the viewport: a bounded, scrollable list.
      stackedHeight="60vh"
    >
      {rows.length ? (
        <SeriesSliceList
          rows={visibleRows}
          toolbar={filterBar}
          emptyMessage={`No slices in “${filterLabel}” among the ${rows.length} loaded.`}
          activeId={activeId}
          selected={selection.selected}
          onToggle={selection.toggle}
          onToggleAll={selection.toggleAll}
          onNavigate={jumpTo}
          header={
            canVote ? (
              <BulkReviewActions
                patientId={data.patient.id}
                seriesId={data.series.id}
                selectedIds={selection.selectedIds}
                onSaved={selection.clear}
                ownVoteOf={(imageId) =>
                  data.images
                    .find(({ id }) => id === imageId)
                    ?.votes.find((vote) => vote.reviewerId === reviewerId)
                }
              />
            ) : null
          }
        />
      ) : (
        <>
          {filterBar}
          <Typography variant="body2" color="text.secondary" p={1}>
            No slices loaded yet.
          </Typography>
        </>
      )}
    </ReviewSidePanel>
  );
};

/** The slice on screen, as reported by the viewer. */
interface ActiveSlice {
  source?: string;
  position?: DicomSlicePosition;
}

/**
 * "Slice 120 / 249 loaded · Instance #157": the position in the loaded
 * volume (the slice list's numbering), not in the Series, and the DICOM
 * Instance Number. No patient identifiers.
 */
export const sliceLabel = (
  position: DicomSlicePosition,
  instanceNumber: number | null
) =>
  `Slice ${position.index + 1} / ${position.loadedCount} loaded · ` +
  (instanceNumber === null ? 'no Instance #' : `Instance #${instanceNumber}`);

/**
 * Whether the viewer shows exactly the presented images: every presented
 * file once, nothing else, and no load errors. Compared by file URL (it
 * carries the patient and image ids), not only by count.
 */
const showsExactly = (
  result: DicomLoadResult | undefined,
  presentedSources: string[]
) => !!result && result.errorCount === 0 && showsAllImages(result, presentedSources);

/** Every presented file once and nothing else, whatever errors came. */
const showsAllImages = (result: DicomLoadResult, presentedSources: string[]) => {
  const loaded = new Set(result.loadedSources);
  return (
    result.sliceCount === presentedSources.length &&
    result.loadedSources.length === presentedSources.length &&
    loaded.size === presentedSources.length &&
    presentedSources.every((source) => loaded.has(source))
  );
};

/**
 * Viewer and review of a Series that is one simple stack. Broken images are
 * never handed to the viewer; Complete review is enabled only once the
 * viewer verifiably shows every presented image (and nothing else) without
 * errors. Its state belongs to one Series: render it keyed by patient and
 * Series.
 */
export const SeriesImages: FC<SeriesImagesProps> = ({ data }) => {
  const theme = useTheme();
  // Read at the first render (no flip after mount). Only props change with
  // it, never the tree: the viewer and the panels stay mounted.
  const sideBySide = useMediaQuery(theme.breakpoints.up(SIDE_BY_SIDE_BREAKPOINT), {
    noSsr: true,
  });
  const stacked = !sideBySide;
  const { userId, isDoctor, isAdmin } = useAuth();
  const canVote = isDoctor || isAdmin;
  const presented = useMemo(
    () => data.images.filter((image) => !image.isBroken),
    [data]
  );
  // Keyed by file URL: the viewer reports loaded items by their URL. Files
  // come only from the authenticated API.
  const itemsMapping = useMemo(
    () =>
      Object.fromEntries(
        presented.map((image) => [apiBaseUrl + image.fileUrl, image])
      ),
    [presented]
  );
  // The viewer loads its list once (on mount): a refetch after a vote never
  // reloads it, so the slice on screen, zoom and window/level are kept.
  const [sources] = useState(() => Object.keys(itemsMapping));
  const [active, setActive] = useState<ActiveSlice>({});
  const onCurrentItemChange = useCallback(
    (source: string | undefined, position?: DicomSlicePosition) =>
      setActive((state) =>
        state.source === source &&
        state.position?.index === position?.index &&
        state.position?.loadedCount === position?.loadedCount
          ? state
          : { source, position }
      ),
    []
  );
  const [loadResult, setLoadResult] = useState<DicomLoadResult>();
  const fullyLoaded = showsExactly(loadResult, Object.keys(itemsMapping));
  // Still not complete (no review without intact DICOM details), but not
  // reported as missing images either.
  const onlyMetadataErrors =
    !!loadResult &&
    loadResult.metadataErrorCount > 0 &&
    loadResult.errorCount === loadResult.metadataErrorCount &&
    showsAllImages(loadResult, Object.keys(itemsMapping));
  const disabledReason = !presented.length
    ? 'No images to review'
    : !loadResult
      ? 'Waiting until every image of the series is loaded'
      : onlyMetadataErrors
        ? 'Every image is shown, but DICOM metadata errors were reported (e.g. duplicate or missing Instance Numbers)'
        : !fullyLoaded
          ? 'Not every image of the series could be shown'
          : undefined;
  // Only an image of this Series, at a known position in the loaded volume:
  // the header, the vote form and the vote request all use this one image.
  const currentImage = active.source ? itemsMapping[active.source] : undefined;
  const currentLabel =
    currentImage && active.position
      ? sliceLabel(active.position, currentImage.instanceNumber)
      : undefined;
  const partiallyLoaded =
    !!active.position && active.position.loadedCount < presented.length;
  const ownVotes = useMemo(() => countOwnVotes(presented, userId), [presented, userId]);
  // Layout only, for this Series (never persisted): collapsing a panel
  // hides it but keeps it mounted, with its unsaved input and selection.
  const [reviewPanelOpen, setReviewPanelOpen] = useState(true);
  const [slicePanelOpen, setSlicePanelOpen] = useState(true);
  const toggleReviewPanel = useCallback(() => setReviewPanelOpen((open) => !open), []);
  const toggleSlicePanel = useCallback(() => setSlicePanelOpen((open) => !open), []);

  const renderSidebar = useCallback(
    (props: DicomViewerSidebarRenderProps) => (
      <SliceListPanel
        {...props}
        data={data}
        imagesBySource={itemsMapping}
        reviewerId={userId}
        canVote={canVote}
        stacked={stacked}
        expanded={slicePanelOpen}
        onToggle={toggleSlicePanel}
      />
    ),
    [data, itemsMapping, userId, canVote, stacked, slicePanelOpen, toggleSlicePanel]
  );

  // Unsaved input of the review form, which the context menu never
  // overwrites silently.
  const [drafts] = useState<ReviewDrafts>(() => new Map());
  // Resolving it: the form is shown (its panel expanded) and focused.
  const showReviewForm = useCallback(
    (key: string) => {
      setReviewPanelOpen(true);
      window.setTimeout(() => drafts.get(key)?.focus(), 0);
    },
    [drafts]
  );
  const [fetchSeries] = useLazyGetPatientSeriesQuery();
  const patientId = data.patient.id;
  const seriesId = data.series.id;
  // Reconciliation with the Series as the server has it (a read never
  // joins a request started earlier without reading again).
  const readSeries = useCallback(
    () => fetchSeries({ patientId, seriesId }),
    [fetchSeries, patientId, seriesId]
  );
  const sync = useCanonicalSync(readSeries, data);
  // A fresh request (never the cached copy, nor one started before): the
  // server's vote right before a context-menu vote. It refreshes the page's
  // data too.
  const fetchCanonical = useCallback(async () => (await sync.read(Date.now())).data, [sync]);
  // The review as it is now (the latest render), for checks right before a
  // vote is sent; null once this review is closed.
  const workspace: ReviewWorkspace = {
    patientId,
    seriesId,
    imagesBySource: itemsMapping,
    reviewerId: userId,
    canVote,
  };
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const getWorkspace = useCallback(
    () => (mountedRef.current ? workspaceRef.current : null),
    []
  );
  const labelOf = useCallback(
    (slice: DicomShownSlice, image: SeriesImage) =>
      sliceLabel({ index: slice.index, loadedCount: slice.loadedCount }, image.instanceNumber),
    []
  );
  // Voting from the viewport's context menu: Doctor and Admin only (the
  // existing role policy); otherwise the browser's own menu.
  const renderContextActions = useMemo(
    () =>
      canVote
        ? (props: DicomContextActionsProps) => (
            <ReviewContextMenu
              {...props}
              data={data}
              imagesBySource={itemsMapping}
              reviewerId={userId}
              labelOf={labelOf}
              fetchCanonical={fetchCanonical}
              drafts={drafts}
              getWorkspace={getWorkspace}
              onShowForm={showReviewForm}
            />
          )
        : undefined,
    [
      canVote,
      data,
      itemsMapping,
      userId,
      labelOf,
      fetchCanonical,
      drafts,
      getWorkspace,
      showReviewForm,
    ]
  );

  const reviewPanel = (
    <ReviewSidePanel
      id="series-review-panel"
      title="Review"
      name="review panel"
      side="left"
      stacked={stacked}
      width={REVIEW_PANEL_WIDTH}
      expanded={reviewPanelOpen}
      onToggle={toggleReviewPanel}
    >
      <Typography variant="subtitle1" px={1} pt={1} data-testid="review-header">
        Review —{' '}
        {currentLabel ??
          (currentImage ? 'locating the slice on screen…' : 'no slice shown yet')}
      </Typography>
      {partiallyLoaded && (
        <Typography variant="caption" color="warning.main" px={1} component="div">
          Only {active.position?.loadedCount} of {presented.length} images
          of this series are loaded.
        </Typography>
      )}
      <Divider />
      {!!currentImage && !!currentLabel && (
        <PatientImageReview item={currentImage} targetLabel={currentLabel} />
      )}
      <Divider />
      {/* Every known reviewer's own progress, from this Series' data only. */}
      <ReviewProgress data={data} currentUserId={userId} canReview={canVote} />
    </ReviewSidePanel>
  );

  const reviewActions = (
    <Stack
      direction="row"
      spacing={1}
      alignItems="center"
      flexWrap="wrap"
      useFlexGap
      data-testid="series-review-actions"
    >
      {canVote && (
        <CompleteSeriesReview
          patientId={data.patient.id}
          seriesId={data.series.id}
          presentedImageIds={presented.map(({ id }) => id)}
          disabledReason={disabledReason}
          completion={completionOf(data, userId)}
          ownVotes={ownVotes}
        />
      )}
      <LLMCheckItems
        patientId={data.patient.id}
        seriesId={data.series.id}
        items={presented.map(({ id }) => id)}
      />
    </Stack>
  );

  return (
    <ReviewDraftsContext.Provider value={drafts}>
      <ReviewSyncContext.Provider value={sync}>
        <Stack spacing={2}>
          {/*
            The panels take their own room on both sides of the viewer (no
            overlay), so a collapsed panel gives its width to the viewport. Below
            SIDE_BY_SIDE_BREAKPOINT they are stacked under the viewer. The review
            panel is always the viewer's leading panel (it never moves to another
            parent, so it is never remounted). The Series' review actions end the
            viewer's toolbar: one row less above the image, and at hand in focus
            mode with both panels.
          */}
          <Box data-testid="series-review-workspace" data-layout={stacked ? 'stacked' : 'side'}>
            {sources.length ? (
              <DicomViewer
                list={sources}
                getRequestHeaders={getSeriesRequestHeaders}
                urlBatchSize={DICOM_URL_BATCH_SIZE}
                onCurrentItemChange={onCurrentItemChange}
                onLoadResult={setLoadResult}
                leadingPanel={reviewPanel}
                renderSidebar={renderSidebar}
                sidebarPlacement={stacked ? 'below' : 'beside'}
                toolbar={reviewActions}
                renderContextActions={renderContextActions}
              />
            ) : (
              <Stack spacing={2}>
                {reviewActions}
                {reviewPanel}
              </Stack>
            )}
          </Box>
        </Stack>
      </ReviewSyncContext.Provider>
    </ReviewDraftsContext.Provider>
  );
};
