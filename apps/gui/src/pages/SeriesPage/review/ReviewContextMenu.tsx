import { FC, ReactNode, useEffect, useState } from 'react';
import {
  Box,
  Divider,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Typography,
} from '@mui/material';
import RadioButtonCheckedIcon from '@mui/icons-material/RadioButtonChecked';
import RadioButtonUncheckedIcon from '@mui/icons-material/RadioButtonUnchecked';
import {
  PatientImageReviewVoteTypes,
  type PatientSeriesResponse,
  type SeriesImage,
} from '@libs/schemas';
import type { DicomContextActionsProps, DicomShownSlice } from '../../../components';
import { useNotifications } from '../../../modules/notifications';
import { getErrorMessage } from '../../../utils';
import { bulkVoteOrder, opinionLabels, opinionOf } from './reviewOpinions';
import { aggregateDescription } from './aggregateReview';
import { useImageVote } from './useImageVote';
import { draftKey, type ReviewDrafts } from './reviewDrafts';

type SavedVote = SeriesImage['votes'][number];

/**
 * An information row of the menu (not an action): the menu list never
 * focuses or highlights it, so the keyboard starts on the first action.
 */
const MenuNote = Object.assign(
  ({ children }: { children: ReactNode }) => (
    <Box component="li" role="none" sx={{ px: 2, py: 0.5, maxWidth: 320 }}>
      {children}
    </Box>
  ),
  { muiSkipListHighlight: true }
);

/** What a vote from the menu is about, fixed when the menu opens. */
interface VoteTarget {
  patientId: string;
  seriesId: string;
  patientImageId: string;
  /** SOP Instance UID dwv shows (the image's file was loaded for it). */
  imageUid: string;
  /** The image's file, as the viewer loaded it. */
  source: string;
  reviewerId: string;
  /** The reviewer's saved vote at that moment (none: not voted). */
  savedVote: Pick<SavedVote, 'id' | 'vote' | 'comment'> | null;
}

/** The menu's own refusal (nothing was sent). */
class VoteRefused extends Error {}

const sameSavedVote = (a: VoteTarget['savedVote'], b: SavedVote | undefined) =>
  (a?.id ?? null) === (b?.id ?? null) &&
  (a?.vote ?? null) === (b?.vote ?? null) &&
  (a?.comment ?? null) === (b?.comment ?? null);

export interface ReviewContextMenuProps extends DicomContextActionsProps {
  data: PatientSeriesResponse;
  /** Viewer source (file URL) -> presented image of this Series. */
  imagesBySource: Record<string, SeriesImage>;
  /** The signed-in reviewer (Doctor or Admin). */
  reviewerId: string | undefined;
  /** "Slice 3 / 9 loaded · Instance #4". */
  labelOf: (slice: DicomShownSlice, image: SeriesImage) => string;
  /** The Series as the server has it now (a fresh request). */
  fetchCanonical: () => Promise<PatientSeriesResponse>;
  drafts: ReviewDrafts | null;
  /** Shows the review form of the image (unsaved input to resolve). */
  onShowForm: (key: string) => void;
}

/**
 * Vote on the slice on screen from the viewer's context menu (private Series
 * review only). Its target is fixed when it opens: the image dwv shows (its
 * SOP Instance UID and the file loaded for it, i.e. this Series'
 * PatientImage), the reviewer and their saved vote. Before anything is sent,
 * the slice on screen (read from dwv again), the reviewer, the form's
 * unsaved input and the server's current vote are checked: on any change
 * nothing is sent. Opening or closing it changes nothing. A saved comment is
 * kept (sent again with the vote); only one vote request runs at a time per
 * reviewer and image, shared with the review form.
 */
export const ReviewContextMenu: FC<ReviewContextMenuProps> = ({
  anchorPosition,
  slice,
  getShownSlice,
  onClose,
  data,
  imagesBySource,
  reviewerId,
  labelOf,
  fetchCanonical,
  drafts,
  onShowForm,
}) => {
  const [target] = useState<VoteTarget | null>(() => {
    const image = slice ? imagesBySource[slice.source] : undefined;
    if (!slice || !image || image.isBroken || !reviewerId) return null;
    const saved = image.votes.find((item) => item.reviewerId === reviewerId);
    return {
      patientId: data.patient.id,
      seriesId: data.series.id,
      patientImageId: image.id,
      imageUid: slice.imageUid,
      source: slice.source,
      reviewerId,
      savedVote: saved ? { id: saved.id, vote: saved.vote, comment: saved.comment } : null,
    };
  });
  // The image as shown now (refetched data): its opinions and state.
  const image = target
    ? data.images.find((item) => item.id === target.patientImageId && !item.isBroken)
    : undefined;
  const label = slice && image ? labelOf(slice, image) : undefined;
  const { isSaving, isRunning, exclusive, save } = useImageVote(target?.patientImageId ?? '');
  const { notifyError, notifySuccess } = useNotifications();
  const key = target ? draftKey(target.reviewerId, target.patientImageId) : '';
  const [, setDraftsSeen] = useState(0);
  const draft = target ? drafts?.get(key) : undefined;
  const hasDraft = !!draft?.dirty;

  // Not about this target any more: another reviewer, another Series, or
  // the image is gone from it (e.g. now broken).
  const invalid =
    !!target &&
    (reviewerId !== target.reviewerId ||
      data.patient.id !== target.patientId ||
      data.series.id !== target.seriesId ||
      !image);
  useEffect(() => {
    if (invalid) onClose();
  }, [invalid, onClose]);

  const opinion = image ? opinionOf(image, target?.reviewerId) : null;
  const explicitVote = opinion?.source === 'explicit' ? opinion.vote : undefined;
  const busy = isSaving || isRunning();

  const choose = (vote: PatientImageReviewVoteTypes) => {
    onClose();
    if (!target || !slice || !image) return;
    void submit(target, slice, image, vote);
  };

  const submit = async (
    voteTarget: VoteTarget,
    requested: DicomShownSlice,
    shown: SeriesImage,
    vote: PatientImageReviewVoteTypes
  ) => {
    const now = getShownSlice();
    const stillShown =
      !!now && now.imageUid === voteTarget.imageUid && now.source === voteTarget.source;
    // Always the target's name (its position now, if it moved in the
    // volume): the notification may come after another slice (or Series)
    // is shown.
    const name = labelOf(stillShown ? now : requested, shown);
    try {
      if (!stillShown) {
        throw new VoteRefused('the slice on screen changed. Open the menu again');
      }
      if (drafts?.get(key)?.dirty) {
        throw new VoteRefused('the review form has unsaved changes for this slice');
      }
      const outcome = await exclusive(async () => {
        const fresh = await fetchCanonical();
        const freshImage = fresh.images.find(
          (item) => item.id === voteTarget.patientImageId && !item.isBroken
        );
        if (
          !freshImage ||
          fresh.patient.id !== voteTarget.patientId ||
          fresh.series.id !== voteTarget.seriesId
        ) {
          throw new VoteRefused('the image is no longer part of this Series');
        }
        const saved = freshImage.votes.find((item) => item.reviewerId === voteTarget.reviewerId);
        if (!sameSavedVote(voteTarget.savedVote, saved)) {
          throw new VoteRefused(
            'your vote on it changed meanwhile (nothing was overwritten). Check it and vote again'
          );
        }
        if (saved?.vote === vote) return 'kept' as const;
        // The saved comment is sent again (a vote without one would erase it).
        return save({ vote, comment: saved?.comment ?? null, voteId: saved?.id });
      });
      notifySuccess(
        outcome === 'kept'
          ? `Vote unchanged: ${name} is already ${opinionLabels[vote]}`
          : `Vote ${outcome}: ${name} — ${opinionLabels[vote]}`
      );
    } catch (error) {
      notifyError(`Vote not saved (${name}): ${getErrorMessage(error)}`);
    }
  };

  const resolveDraft = (how: 'show' | 'discard') => {
    if (how === 'show') {
      onClose();
      onShowForm(key);
      return;
    }
    draft?.discard();
    setDraftsSeen((value) => value + 1);
  };

  return (
    <Menu
      open
      onClose={onClose}
      anchorReference="anchorPosition"
      anchorPosition={anchorPosition}
      data-testid="review-context-menu"
      slotProps={{
        list: { dense: true, 'aria-label': label ? `Vote on ${label}` : 'Slice actions' },
      }}
    >
      <MenuNote>
        <Typography variant="subtitle2" data-testid="context-target">
          {label ?? 'No confirmed image on screen'}
        </Typography>
        {!!image && (
          <>
            <Typography variant="body2" data-testid="context-my-opinion">
              Your opinion:{' '}
              <strong>
                {opinion
                  ? opinion.source === 'implicit'
                    ? 'Normal (by default: your completed review)'
                    : opinionLabels[opinion.vote]
                  : 'not marked'}
              </strong>
            </Typography>
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              data-testid="context-aggregate"
            >
              {aggregateDescription(image.reviewState, image.reviewStateSource)}
            </Typography>
          </>
        )}
      </MenuNote>
      <Divider />
      {!target || !image ? (
        <MenuItem disabled>Voting is not available for this image</MenuItem>
      ) : hasDraft ? (
        [
          <MenuNote key="draft">
            <Typography variant="body2" color="warning.main" data-testid="context-draft">
              The review form has unsaved changes for this slice.
            </Typography>
          </MenuNote>,
          <MenuItem key="show" onClick={() => resolveDraft('show')}>
            Show the review form
          </MenuItem>,
          <MenuItem key="discard" onClick={() => resolveDraft('discard')}>
            Discard the unsaved changes
          </MenuItem>,
        ]
      ) : (
        bulkVoteOrder.map((vote) => {
          const isOwn = explicitVote === vote;
          return (
            <MenuItem
              key={vote}
              role="menuitemradio"
              aria-checked={isOwn}
              disabled={busy || isOwn}
              onClick={() => choose(vote)}
            >
              <ListItemIcon>
                {isOwn ? (
                  <RadioButtonCheckedIcon fontSize="small" />
                ) : (
                  <RadioButtonUncheckedIcon fontSize="small" />
                )}
              </ListItemIcon>
              <ListItemText
                primary={opinionLabels[vote]}
                secondary={isOwn ? 'your vote' : busy ? 'a vote is being saved' : undefined}
              />
            </MenuItem>
          );
        })
      )}
    </Menu>
  );
};
