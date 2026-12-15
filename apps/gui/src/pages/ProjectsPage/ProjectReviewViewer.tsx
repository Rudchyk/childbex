import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useBlocker } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Divider,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  FormControl,
  FormControlLabel,
  FormLabel,
  List,
  ListItem,
  ListItemButton,
  ListItemText,
  Menu,
  MenuItem,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material';
import {
  PatientImageReviewVoteTypes as Vote,
  type VotePrecondition,
} from '@libs/schemas';
import {
  DicomViewer,
  type DicomContextActionsProps,
  type DicomLoadResult,
  type DicomViewerSidebarRenderProps,
} from '../../components/lib/DicomViewer/DicomViewer';
import { SessionOnlyAnnotationsNotice } from '../../components/lib/DicomViewer/SessionOnlyAnnotationsNotice';
import {
  currentProjectSession,
  isCurrentProjectClinicalWorkspace,
  newProjectClinicalWorkspaceId,
  registerProjectClinicalWorkspace,
  updateProjectClinicalReadiness,
  type ProjectClinicalWorkspaceScope,
} from '../../auth/projectSession';
import {
  projectCapabilities,
  tokenClaims,
} from '../../auth/projectCapabilities';
import { apiBaseUrl } from '../../store/apis/lib/apiStore';
import {
  useBulkProjectVotesMutation,
  useCompleteProjectReviewMutation,
  useCreateProjectVoteMutation,
  usePatchProjectVoteMutation,
  type ProjectReviewContext,
  type ProjectSeriesDetail,
} from '../../store/apis/lib/projectApi';
import {
  AnnotationStatusPanel,
  useSeriesAnnotations,
} from '../../modules/annotationViewer';
import { ReviewSidePanel } from '../SeriesPage/review/ReviewSidePanel';
import { useSliceSelection } from '../SeriesPage/review/sliceSelection';
import { useModifiedKeyActivationGuard } from '../SeriesPage/review/menuKeyGuard';
import { projectDicomAuthorization } from './projectDicomAuth';
import { projectDicomUrls } from './projectDicomUrl';
import {
  exactProjectLoad,
  projectReviewErrorCode,
  sameDicomLoadResult,
  sameProjectImageSet,
} from './projectReviewSafety';

type Image = ProjectSeriesDetail['images'][number];
type OwnVote = NonNullable<Image['ownVote']>;
type Draft = {
  vote: Vote;
  comment: string;
  base: VotePrecondition;
  conflict: boolean;
  needsRead: boolean;
};
type ReviewProps = {
  detail: ProjectSeriesDetail;
  context: Omit<ProjectReviewContext, 'workspaceId' | 'imageSetRevision'>;
  reload: () => Promise<ProjectSeriesDetail>;
  onDraftChange?: (dirty: boolean) => void;
};

const seenVote = (vote: OwnVote | null): VotePrecondition => ({
  voteId: vote?.id ?? null,
  revision: vote?.revision ?? null,
});
const sameVote = (expected: VotePrecondition, vote: OwnVote | null) =>
  expected.voteId === (vote?.id ?? null) &&
  expected.revision === (vote?.revision ?? null);
const defaultDraft = (image: Image): Draft => ({
  vote: image.ownVote?.vote ?? Vote.NORMAL,
  comment: image.ownVote?.comment ?? '',
  base: seenVote(image.ownVote),
  conflict: false,
  needsRead: false,
});
const dirty = (draft: Draft, image: Image) =>
  draft.vote !== (image.ownVote?.vote ?? Vote.NORMAL) ||
  draft.comment !== (image.ownVote?.comment ?? '') ||
  draft.conflict ||
  draft.needsRead ||
  !sameVote(draft.base, image.ownVote);

const voteLabel: Record<Vote, string> = {
  [Vote.NORMAL]: 'Normal',
  [Vote.ABNORMAL]: 'Abnormal',
  [Vote.UNCERTAIN]: 'Not sure',
};

const reviewFailure = (error: unknown) => {
  const code = projectReviewErrorCode(error);
  if (code === 'VOTE_CONFLICT')
    return 'Your vote changed elsewhere. Read the current vote, then explicitly apply or discard your draft.';
  if (code === 'SERIES_CHANGED')
    return 'The Series image set changed. Reload and verify every image before completing review.';
  if (code === 'SERIES_NOT_FULLY_REVIEWABLE')
    return 'This Series can no longer be reviewed as one complete stack.';
  if (code === 'REVIEW_FROZEN') return 'Clinical reviews are frozen.';
  if (code === 'REVIEW_LOCKED')
    return 'Clinical review is temporarily locked for maintenance.';
  if (error && typeof error === 'object' && 'status' in error) {
    if (error.status === 401) return 'Your session ended. Sign in again.';
    if (error.status === 403) return 'You may no longer review this project.';
    if (error.status === 404) return 'This project resource is unavailable.';
    if (error.status === 410)
      return 'Project review is unavailable in this deployment.';
  }
  return 'The result is uncertain. Read the current review before another write.';
};

const ProjectVoteMenu = ({
  anchorPosition,
  slice,
  getShownSlice,
  onClose,
  imagesBySource,
  disabled,
  onVote,
}: DicomContextActionsProps & {
  imagesBySource: Map<string, Image>;
  disabled: boolean;
  onVote: (
    image: Image,
    vote: Vote,
    shown: NonNullable<DicomContextActionsProps['slice']>,
    getShownSlice: DicomContextActionsProps['getShownSlice']
  ) => void;
}) => {
  const [target] = useState(() => {
    const image = slice ? imagesBySource.get(slice.source) : undefined;
    return image && slice && !image.isBroken ? { image, slice } : undefined;
  });
  const keyGuard = useModifiedKeyActivationGuard();
  return (
    <Menu
      open
      anchorReference="anchorPosition"
      anchorPosition={anchorPosition}
      onClose={onClose}
      {...keyGuard}
    >
      <MenuItem disabled>Vote on the displayed DICOM slice</MenuItem>
      {Object.values(Vote).map((vote) => (
        <MenuItem
          key={vote}
          disabled={!target || disabled}
          onClick={() => {
            onClose();
            if (target) onVote(target.image, vote, target.slice, getShownSlice);
          }}
        >
          {voteLabel[vote]}
        </MenuItem>
      ))}
    </Menu>
  );
};

const ProjectSlicePanel = ({
  items,
  currentImageId,
  jumpTo,
  imagesBySource,
  busy,
  onBulk,
}: DicomViewerSidebarRenderProps & {
  imagesBySource: Map<string, Image>;
  busy: boolean;
  onBulk: (ids: string[], vote: Vote) => Promise<boolean>;
}) => {
  const rows = [...items].reverse().flatMap((item) => {
    const image = imagesBySource.get(item.source);
    return image ? [{ item, image }] : [];
  });
  const ids = rows.map(({ image }) => image.id);
  const selection = useSliceSelection(ids);
  return (
    <Box
      data-testid="project-slice-panel"
      sx={{ width: { xs: '100%', lg: 270 }, minWidth: 0 }}
    >
      <Stack spacing={0.5} sx={{ p: 1 }}>
        <Typography variant="subtitle2">Slices</Typography>
        <FormControlLabel
          control={
            <Checkbox
              size="small"
              checked={
                !!ids.length && selection.selectedIds.length === ids.length
              }
              disabled={busy}
              onChange={selection.toggleAll}
            />
          }
          label={`Select all ${ids.length} loaded slices`}
        />
        {!!selection.selectedIds.length && (
          <Stack direction="row" flexWrap="wrap" gap={0.5}>
            {Object.values(Vote).map((vote) => (
              <Button
                key={vote}
                size="small"
                aria-label={`Bulk vote ${voteLabel[vote]}`}
                disabled={busy}
                onClick={() => {
                  void onBulk(selection.selectedIds, vote).then((saved) => {
                    if (saved) selection.clear();
                  });
                }}
              >
                {voteLabel[vote]}
              </Button>
            ))}
          </Stack>
        )}
      </Stack>
      <List dense sx={{ maxHeight: 540, overflow: 'auto' }}>
        {rows.map(({ item, image }) => (
          <ListItem key={image.id} disablePadding>
            <Checkbox
              size="small"
              checked={selection.selected.has(image.id)}
              disabled={busy}
              inputProps={{
                'aria-label': `Select image ${
                  image.instanceNumber ?? 'unknown'
                }`,
              }}
              onClick={(event) => {
                selection.toggle(image.id, event.shiftKey);
                jumpTo(item.index);
              }}
            />
            <ListItemButton
              selected={item.imageUid === currentImageId}
              onClick={() => jumpTo(item.index)}
            >
              <ListItemText
                primary={`Slice ${item.index + 1} / ${items.length} loaded · ${
                  image.instanceNumber === null
                    ? 'no Instance #'
                    : `Instance #${image.instanceNumber}`
                }`}
                secondary={
                  image.ownVote
                    ? `Your vote: ${voteLabel[image.ownVote.vote]}`
                    : image.ownImplicitNormal
                    ? 'Your implicit Normal'
                    : 'Not voted'
                }
              />
            </ListItemButton>
          </ListItem>
        ))}
      </List>
    </Box>
  );
};

const ScopedProjectReview = ({
  detail,
  context,
  reload,
  onDraftChange,
}: ReviewProps) => {
  const theme = useTheme();
  const stacked = !useMediaQuery(theme.breakpoints.up('lg'), { noSsr: true });
  const [reviewOpen, setReviewOpen] = useState(true);
  const [loadResult, setLoadResult] = useState<DicomLoadResult>();
  const [activeSource, setActiveSource] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [needsReadAll, setNeedsReadAll] = useState(false);
  const [message, setMessage] = useState<string>();
  const [workspaceId] = useState(newProjectClinicalWorkspaceId);
  const workspaceScope = useMemo<ProjectClinicalWorkspaceScope>(
    () => ({
      workspaceId,
      entryKey: context.entryKey,
      sessionKey: context.sessionKey,
      subject: context.subject,
      projectId: context.projectId,
      patientId: context.patientId,
      studyId: context.studyId,
      seriesId: context.seriesId,
      imageSetRevision: detail.currentImageSetRevision,
    }),
    [
      workspaceId,
      context.entryKey,
      context.sessionKey,
      context.subject,
      context.projectId,
      context.patientId,
      context.studyId,
      context.seriesId,
      detail.currentImageSetRevision,
    ]
  );
  const mutationContext = {
    ...context,
    workspaceId,
    imageSetRevision: detail.currentImageSetRevision,
  };
  const readinessRef = useRef<{
    result?: DicomLoadResult;
    version: number;
    ready: boolean;
  }>({ version: 0, ready: false });
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    const unregister = registerProjectClinicalWorkspace(workspaceScope);
    return () => {
      mounted.current = false;
      unregister();
    };
  }, [workspaceScope]);
  const auth = useMemo(
    () =>
      projectDicomAuthorization(
        {
          projectId: context.projectId,
          patientId: context.patientId,
          seriesId: context.seriesId,
          subject: context.subject,
          sessionKey: context.sessionKey,
        },
        window.location.pathname
      ),
    [
      context.sessionKey,
      context.subject,
      context.projectId,
      context.patientId,
      context.seriesId,
    ]
  );
  const ownsDraftWorkspace = useCallback(() => {
    const token = window.keycloak?.token;
    return (
      mounted.current &&
      isCurrentProjectClinicalWorkspace(workspaceScope) &&
      currentProjectSession()?.generation === context.sessionKey &&
      auth.isAuthorizedSession() &&
      projectCapabilities(tokenClaims(token), window.keycloak?.clientId)
        .clinicalReview
    );
  }, [auth, context.sessionKey, workspaceScope]);
  const isCurrent = useCallback(
    () => ownsDraftWorkspace() && auth.isCurrent(),
    [auth, ownsDraftWorkspace]
  );
  const urls = useMemo(() => {
    try {
      return projectDicomUrls(detail, apiBaseUrl, window.location.origin);
    } catch {
      return undefined;
    }
  }, [detail]);
  const [sources] = useState(() => urls ?? []);
  const onLoadResult = useCallback(
    (result: DicomLoadResult) => {
      if (
        !isCurrent() ||
        sameDicomLoadResult(readinessRef.current.result, result)
      )
        return;
      const ready = exactProjectLoad(result, sources);
      const version = updateProjectClinicalReadiness(workspaceScope, ready);
      if (version === undefined) return;
      readinessRef.current = { result, version, ready };
      setLoadResult(result);
    },
    [isCurrent, sources, workspaceScope]
  );
  const onCurrentItemChange = useCallback(
    (source: string | undefined) => {
      if (isCurrent())
        setActiveSource((previous) =>
          previous === source ? previous : source
        );
    },
    [isCurrent]
  );
  const imagesBySource = useMemo(
    () =>
      new Map(
        (urls ?? []).map((url, index) => [
          url,
          detail.images.filter((image) => !image.isBroken)[index],
        ])
      ),
    [urls, detail.images]
  );
  const activeImage = activeSource
    ? imagesBySource.get(activeSource)
    : undefined;
  const activeDraft =
    activeImage && (drafts[activeImage.id] ?? defaultDraft(activeImage));
  const unresolved = Object.entries(drafts).some(([id, draft]) => {
    const image = detail.images.find((item) => item.id === id);
    return !image || dirty(draft, image);
  });
  useEffect(() => onDraftChange?.(unresolved), [onDraftChange, unresolved]);
  // Issue #81: the annotations of exactly this user, project and Series. They
  // never feed the review state above (votes, completion).
  const stored = useSeriesAnnotations({
    subject: context.subject,
    scope: {
      projectId: context.projectId,
      patientId: context.patientId,
      studyId: context.studyId,
      seriesId: context.seriesId,
    },
    imageIdOf: (source) => imagesBySource.get(source)?.id,
    isCurrent: ownsDraftWorkspace,
  });
  const annotationsUnsaved =
    !!stored && stored.state.summary.unsaved + stored.state.elsewhere > 0;
  const annotationsUncertain =
    stored?.state.entries.filter((entry) => entry.unknown).length ?? 0;
  // One blocker for both. Leaving loses review drafts; annotations stay in
  // this tab's memory, which has its own `beforeunload` guard.
  const blocker = useBlocker(
    () =>
      (unresolved || !!stored?.annotations.hasUnsaved()) && ownsDraftWorkspace()
  );
  useEffect(() => {
    if (blocker.state === 'blocked' && !ownsDraftWorkspace()) blocker.proceed();
  }, [blocker, ownsDraftWorkspace]);
  useEffect(() => {
    if (!unresolved) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!ownsDraftWorkspace()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [ownsDraftWorkspace, unresolved]);
  const loadedExactly = exactProjectLoad(loadResult, sources);
  const reviewable =
    !!urls &&
    sources.length > 0 &&
    detail.series.reviewable &&
    detail.series.currentImageSetRevision === detail.currentImageSetRevision;

  const changeDraft = (
    image: Image,
    change: Partial<Pick<Draft, 'vote' | 'comment'>>
  ) =>
    setDrafts((previous) => ({
      ...previous,
      [image.id]: { ...(previous[image.id] ?? defaultDraft(image)), ...change },
    }));
  const markDraft = (image: Image, change: Partial<Draft>) =>
    setDrafts((previous) => ({
      ...previous,
      [image.id]: { ...(previous[image.id] ?? defaultDraft(image)), ...change },
    }));
  const clearDraft = (id: string) =>
    setDrafts((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });

  const [createVote] = useCreateProjectVoteMutation();
  const [patchVote] = usePatchProjectVoteMutation();
  const [bulkVotes] = useBulkProjectVotesMutation();
  const [complete] = useCompleteProjectReviewMutation();

  const beginAction = () => {
    if (busyRef.current || needsReadAll || !isCurrent()) return false;
    busyRef.current = true;
    setBusy(true);
    return true;
  };
  const finishAction = () => {
    busyRef.current = false;
    if (isCurrent()) setBusy(false);
  };

  const readCanonical = async () => {
    if (!isCurrent()) return undefined;
    const current = await reload();
    return isCurrent() ? current : undefined;
  };

  const saveVote = async (
    image: Image,
    choice: Vote,
    comment: string,
    base: VotePrecondition,
    shown?: {
      source: string;
      imageUid: string;
      getShownSlice: DicomContextActionsProps['getShownSlice'];
    }
  ) => {
    if (!reviewable || !beginAction()) return false;
    setMessage(undefined);
    let accepted = false;
    try {
      const fresh = await readCanonical();
      if (!fresh) return false;
      if (!sameProjectImageSet(detail, fresh)) {
        setMessage(
          'The Series changed. Review its current images before voting.'
        );
        return false;
      }
      const currentImage = fresh.images.find(
        (item) => item.id === image.id && !item.isBroken
      );
      if (!currentImage || !sameVote(base, currentImage.ownVote)) {
        markDraft(image, { vote: choice, comment, base, conflict: true });
        setMessage(
          'Your vote changed elsewhere. Review the current vote and explicitly apply or discard your draft.'
        );
        return false;
      }
      if (shown) {
        const now = shown.getShownSlice();
        if (now?.source !== shown.source || now.imageUid !== shown.imageUid) {
          setMessage('The displayed slice changed. Open its vote menu again.');
          return false;
        }
      }
      if (
        base.voteId &&
        choice === currentImage.ownVote?.vote &&
        comment === (currentImage.ownVote?.comment ?? '')
      ) {
        clearDraft(image.id);
        return true;
      }
      if (!isCurrent()) return false;
      const saved = base.voteId
        ? await patchVote({
            ...mutationContext,
            imageId: image.id,
            voteId: base.voteId,
            body: {
              ...(choice === currentImage.ownVote?.vote &&
              comment !== (currentImage.ownVote?.comment ?? '')
                ? {}
                : { vote: choice }),
              ...(comment === (currentImage.ownVote?.comment ?? '')
                ? {}
                : { comment }),
              expected: base,
            },
          }).unwrap()
        : await createVote({
            ...mutationContext,
            imageId: image.id,
            body: { vote: choice, comment, expected: base },
          }).unwrap();
      accepted = true;
      if (!isCurrent()) return false;
      const updated = await readCanonical();
      if (!updated) return false;
      const canonical = updated.images.find(
        (item) => item.id === image.id
      )?.ownVote;
      if (canonical?.id !== saved.id || canonical.revision !== saved.revision) {
        markDraft(image, { needsRead: true });
        setMessage(
          'Vote saved, but the current review could not be confirmed. Read it before editing.'
        );
        return false;
      }
      clearDraft(image.id);
      setMessage(`Your ${voteLabel[choice]} vote was saved.`);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      if (projectReviewErrorCode(error) === 'VOTE_CONFLICT') {
        markDraft(image, { vote: choice, comment, base, conflict: true });
        try {
          await readCanonical();
        } catch {
          markDraft(image, { needsRead: true });
        }
      } else if (accepted || projectReviewErrorCode(error) === undefined) {
        markDraft(image, { vote: choice, comment, base, needsRead: true });
      }
      setNeedsReadAll(true);
      setMessage(
        accepted
          ? 'Vote saved, but the current review could not be read. Read it before editing.'
          : reviewFailure(error)
      );
      return false;
    } finally {
      finishAction();
    }
  };

  const bulkVote = async (ids: string[], vote: Vote) => {
    if (!reviewable || unresolved || !isCurrent()) return false;
    const unique = [...new Set(ids)];
    const images = unique
      .map((id) =>
        detail.images.find((image) => image.id === id && !image.isBroken)
      )
      .filter((image): image is Image => !!image);
    if (!unique.length || images.length !== unique.length) return false;
    const expected = images.map((image) => ({
      imageId: image.id,
      ...seenVote(image.ownVote),
    }));
    if (!beginAction()) return false;
    setMessage(undefined);
    let accepted = false;
    try {
      const fresh = await readCanonical();
      if (!fresh) return false;
      if (
        !sameProjectImageSet(detail, fresh) ||
        expected.some((item) => {
          const image = fresh.images.find(
            (candidate) => candidate.id === item.imageId
          );
          return !image || !sameVote(item, image.ownVote);
        })
      ) {
        setMessage(
          'The Series or a selected vote changed. Review the current selection before voting.'
        );
        return false;
      }
      if (!isCurrent()) return false;
      await bulkVotes({
        ...mutationContext,
        body: { imageIds: unique, vote, expected },
      }).unwrap();
      accepted = true;
      if (!isCurrent()) return false;
      await readCanonical();
      if (!isCurrent()) return false;
      setMessage(`${unique.length} selected votes saved.`);
      return true;
    } catch (error) {
      if (isCurrent()) {
        if (projectReviewErrorCode(error) === 'VOTE_CONFLICT') {
          try {
            await readCanonical();
          } catch {
            /* Keep writes blocked. */
          }
        }
        setNeedsReadAll(true);
        setMessage(
          accepted
            ? 'Votes saved, but the current review could not be read. Read it before editing.'
            : reviewFailure(error)
        );
      }
      return false;
    } finally {
      finishAction();
    }
  };

  const completeReview = async () => {
    const completionVersion = readinessRef.current.version;
    const stillReady = () =>
      isCurrent() &&
      readinessRef.current.version === completionVersion &&
      readinessRef.current.ready &&
      exactProjectLoad(readinessRef.current.result, sources);
    if (!reviewable || !stillReady() || unresolved || !beginAction()) return;
    const presentedImageIds = detail.images
      .filter((image) => !image.isBroken)
      .map((image) => image.id);
    setMessage(undefined);
    let accepted = false;
    try {
      const fresh = await readCanonical();
      if (!fresh) return;
      if (!sameProjectImageSet(detail, fresh) || !stillReady()) {
        setMessage(
          'The Series or loaded images changed. Reload the Viewer before completing review.'
        );
        return;
      }
      if (!stillReady()) return;
      await complete({
        ...mutationContext,
        completionVersion,
        body: {
          presentedImageIds,
          expectedImageSetRevision: detail.currentImageSetRevision,
        },
      }).unwrap();
      accepted = true;
      if (!isCurrent()) return;
      await readCanonical();
      if (isCurrent()) setMessage('Complete Review was saved.');
    } catch (error) {
      if (isCurrent()) {
        if (projectReviewErrorCode(error) === 'SERIES_CHANGED') {
          try {
            await readCanonical();
          } catch {
            /* Keep writes blocked. */
          }
        }
        setNeedsReadAll(true);
        setMessage(
          accepted
            ? 'Completion saved, but its current status could not be read.'
            : reviewFailure(error)
        );
      }
    } finally {
      finishAction();
    }
  };

  const readAgain = async () => {
    if (busyRef.current || !isCurrent()) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const fresh = await readCanonical();
      if (fresh) {
        setDrafts((previous) =>
          Object.fromEntries(
            Object.entries(previous).map(([id, draft]) => [
              id,
              { ...draft, needsRead: false },
            ])
          )
        );
        setMessage(
          'Current review loaded. Reconcile any changed drafts before saving.'
        );
        setNeedsReadAll(false);
      }
    } catch {
      if (isCurrent())
        setMessage('The current review could not be read. Try again.');
    } finally {
      finishAction();
    }
  };

  const onContextVote = (
    image: Image,
    vote: Vote,
    shown: NonNullable<DicomContextActionsProps['slice']>,
    getShownSlice: DicomContextActionsProps['getShownSlice']
  ) => {
    if (needsReadAll || (drafts[image.id] && dirty(drafts[image.id], image))) {
      setMessage(
        'Save or discard this slice’s unsaved draft before using the vote menu.'
      );
      return;
    }
    const now = getShownSlice();
    if (now?.source !== shown.source || now.imageUid !== shown.imageUid) return;
    void saveVote(
      image,
      vote,
      image.ownVote?.comment ?? '',
      seenVote(image.ownVote),
      {
        source: shown.source,
        imageUid: shown.imageUid,
        getShownSlice,
      }
    );
  };

  if (!urls)
    return (
      <Alert severity="error">
        The protected DICOM file links are unavailable.
      </Alert>
    );
  return (
    <Stack spacing={1} sx={{ minWidth: 0 }}>
      <Dialog
        open={blocker.state === 'blocked'}
        onClose={() => blocker.reset?.()}
      >
        <DialogTitle>
          {unresolved
            ? 'Discard unsaved review?'
            : 'Leave with unsaved annotations?'}
        </DialogTitle>
        <DialogContent>
          {unresolved && (
            <DialogContentText>
              Your vote or comment draft belongs to this Research Project and
              Series. Leaving will discard it.
            </DialogContentText>
          )}
          {annotationsUnsaved && (
            <DialogContentText>
              {annotationsUncertain > 0 &&
                `Annotation changes that may or may not be saved: ${annotationsUncertain}. `}
              Some annotations are not saved yet. If you leave, they stay in
              this browser tab and can still be saved, but they are lost when
              the tab is closed or reloaded, or when you log out.
            </DialogContentText>
          )}
          {!unresolved && !annotationsUnsaved && (
            <DialogContentText>
              Your annotations have been saved in the meantime.
            </DialogContentText>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => blocker.reset?.()}>
            {unresolved ? 'Keep editing' : 'Stay'}
          </Button>
          <Button color="error" onClick={() => blocker.proceed?.()}>
            {unresolved ? 'Discard and leave' : 'Leave'}
          </Button>
        </DialogActions>
      </Dialog>
      {message && <Alert severity="warning">{message}</Alert>}
      {stored ? (
        <AnnotationStatusPanel
          annotations={stored.annotations}
          state={stored.state}
        />
      ) : (
        <SessionOnlyAnnotationsNotice />
      )}
      <Box data-testid="project-review-workspace">
        <DicomViewer
          list={sources}
          getRequestHeaders={auth.getHeaders}
          canLoadUrls={auth.isCurrent}
          urlBatchSize={8}
          annotationHost={stored?.host}
          onLoadResult={onLoadResult}
          onCurrentItemChange={onCurrentItemChange}
          sidebarPlacement={stacked ? 'below' : 'beside'}
          leadingPanel={
            <ReviewSidePanel
              id="project-review-panel"
              title="Review"
              name="review panel"
              side="left"
              stacked={stacked}
              width={300}
              expanded={reviewOpen}
              onToggle={() => setReviewOpen((open) => !open)}
            >
              <Stack spacing={1} sx={{ p: 1 }}>
                <Typography variant="subtitle2">Your project review</Typography>
                <Typography variant="body2">
                  {detail.series.ownVotedCount} own votes ·{' '}
                  {detail.series.ownCompletionCurrent
                    ? 'Current completion'
                    : 'No current completion'}
                </Typography>
                {detail.ownCompletion && (
                  <Typography variant="caption">
                    Completed{' '}
                    {new Date(
                      detail.ownCompletion.completedAt
                    ).toLocaleString()}
                    {!detail.ownCompletion.current &&
                      ' · stored image set differs'}
                  </Typography>
                )}
                <Divider />
                {activeImage && activeDraft ? (
                  <>
                    <Typography variant="body2">
                      {activeImage.instanceNumber === null
                        ? 'No Instance #'
                        : `Instance #${activeImage.instanceNumber}`}
                    </Typography>
                    <Typography variant="body2">
                      Your opinion:{' '}
                      {activeImage.ownVote
                        ? voteLabel[activeImage.ownVote.vote]
                        : activeImage.ownImplicitNormal
                        ? 'Normal (implicit from completion)'
                        : 'not marked'}
                    </Typography>
                    {(activeDraft.conflict ||
                      !sameVote(activeDraft.base, activeImage.ownVote)) && (
                      <Alert severity="warning">
                        Your saved vote changed. Apply your draft to the current
                        vote or discard it.
                      </Alert>
                    )}
                    {activeDraft.needsRead && (
                      <Alert severity="warning">
                        Read the current review before another write.
                      </Alert>
                    )}
                    <FormControl disabled={busy || needsReadAll}>
                      <FormLabel>Your vote on this image</FormLabel>
                      <RadioGroup
                        value={activeDraft.vote}
                        onChange={(event) =>
                          changeDraft(activeImage, {
                            vote: event.target.value as Vote,
                          })
                        }
                      >
                        {Object.values(Vote).map((vote) => (
                          <FormControlLabel
                            key={vote}
                            value={vote}
                            control={<Radio />}
                            label={voteLabel[vote]}
                          />
                        ))}
                      </RadioGroup>
                    </FormControl>
                    <TextField
                      label="Your comment"
                      multiline
                      minRows={2}
                      disabled={busy || needsReadAll}
                      value={activeDraft.comment}
                      onChange={(event) =>
                        changeDraft(activeImage, {
                          comment: event.target.value,
                        })
                      }
                    />
                    <Stack direction="row" flexWrap="wrap" gap={1}>
                      <Button
                        variant="contained"
                        disabled={
                          busy ||
                          needsReadAll ||
                          !reviewable ||
                          activeDraft.conflict ||
                          activeDraft.needsRead ||
                          (!!activeImage.ownVote &&
                            !dirty(activeDraft, activeImage)) ||
                          !sameVote(activeDraft.base, activeImage.ownVote)
                        }
                        onClick={() =>
                          void saveVote(
                            activeImage,
                            activeDraft.vote,
                            activeDraft.comment,
                            activeDraft.base
                          )
                        }
                      >
                        Save vote
                      </Button>
                      {dirty(activeDraft, activeImage) && (
                        <Button
                          onClick={() => clearDraft(activeImage.id)}
                          disabled={busy}
                        >
                          Discard draft
                        </Button>
                      )}
                      {(activeDraft.conflict ||
                        !sameVote(activeDraft.base, activeImage.ownVote)) &&
                        !activeDraft.needsRead && (
                          <Button
                            onClick={() =>
                              markDraft(activeImage, {
                                base: seenVote(activeImage.ownVote),
                                conflict: false,
                              })
                            }
                            disabled={busy}
                          >
                            Apply draft to current vote
                          </Button>
                        )}
                    </Stack>
                  </>
                ) : (
                  <Typography variant="body2">
                    Show a loaded slice to review it.
                  </Typography>
                )}
              </Stack>
            </ReviewSidePanel>
          }
          renderSidebar={(props) => (
            <ProjectSlicePanel
              {...props}
              imagesBySource={imagesBySource}
              busy={busy || needsReadAll || unresolved || !reviewable}
              onBulk={bulkVote}
            />
          )}
          toolbar={
            <Stack direction="row" alignItems="center" flexWrap="wrap" gap={1}>
              <Button
                variant="contained"
                disabled={
                  !reviewable ||
                  !loadedExactly ||
                  busy ||
                  needsReadAll ||
                  unresolved
                }
                onClick={() => void completeReview()}
              >
                Complete Review
              </Button>
              {!loadedExactly && (
                <Typography variant="caption" color="text.secondary">
                  Waiting for every expected DICOM image to decode without
                  errors.
                </Typography>
              )}
              {(unresolved || needsReadAll) && (
                <Typography variant="caption">
                  Read and resolve unsaved or conflicting review state first.
                </Typography>
              )}
              <Button
                size="small"
                onClick={() => void readAgain()}
                disabled={busy}
              >
                Read current review
              </Button>
            </Stack>
          }
          renderContextActions={(props) => (
            <ProjectVoteMenu
              {...props}
              imagesBySource={imagesBySource}
              disabled={busy || needsReadAll || !reviewable || !isCurrent()}
              onVote={onContextVote}
            />
          )}
        />
      </Box>
    </Stack>
  );
};

/** Route changes and image-set changes get a fresh workspace without reviving drafts. */
export const ProjectReviewViewer = (props: ReviewProps) => {
  const contextKey = [
    props.context.sessionKey,
    props.context.subject,
    props.context.entryKey,
    props.context.projectId,
    props.context.patientId,
    props.context.studyId,
    props.context.seriesId,
  ].join(':');
  const revision = props.detail.currentImageSetRevision;
  const tracked = useRef({ contextKey, revision, dirty: false });
  const [draftInvalidated, setDraftInvalidated] = useState(false);
  if (tracked.current.contextKey !== contextKey) {
    tracked.current = { contextKey, revision, dirty: false };
    if (draftInvalidated) setDraftInvalidated(false);
  } else if (tracked.current.revision !== revision) {
    const wasDirty = tracked.current.dirty;
    tracked.current = { contextKey, revision, dirty: false };
    if (wasDirty) setDraftInvalidated(true);
  }
  const onDraftChange = useCallback(
    (dirty: boolean) => {
      if (
        tracked.current.contextKey === contextKey &&
        tracked.current.revision === revision
      )
        tracked.current.dirty = dirty;
    },
    [contextKey, revision]
  );
  return (
    <>
      {draftInvalidated && (
        <Alert severity="warning" onClose={() => setDraftInvalidated(false)}>
          The Series image set changed. Your unsaved review draft was discarded.
          Review the current images before editing again.
        </Alert>
      )}
      <ScopedProjectReview
        key={`${contextKey}:${revision}`}
        {...props}
        onDraftChange={onDraftChange}
      />
    </>
  );
};
