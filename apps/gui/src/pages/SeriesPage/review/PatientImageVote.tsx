import { PatientImageReviewVoteTypes, SeriesImage } from '@libs/schemas';
import {
  Alert,
  Button,
  FormControl,
  FormControlLabel,
  FormLabel,
  Radio,
  RadioGroup,
  Stack,
  TextField,
} from '@mui/material';
import { FC, useEffect, useRef, useState } from 'react';
import { useNotifications } from '../../../modules/notifications';
import { getErrorMessage } from '../../../utils';
import { useAuth } from '../../../auth/useAuth';
import { opinionLabels } from './reviewOpinions';
import { isVoteConflict, NO_VOTE, seenVote, useImageVote } from './useImageVote';
import { draftKey, useRegisterReviewDraft } from './reviewDrafts';

/** The vote is saved; the review could not be shown it (and others) since. */
export const unsyncedMessage = (label: string, error: unknown) =>
  `Votes not refreshed (${label}): ${getErrorMessage(error) || 'unknown error'}. ` +
  'The vote is saved; read the votes again before editing.';

interface PatientImageVoteProps {
  patientImageId: string;
  userVote?: SeriesImage['votes'][number];
  /**
   * Names the image in notifications: they may appear after another image
   * is shown.
   */
  targetLabel?: string;
}

/**
 * The current reviewer's vote on one image. Render it keyed by reviewer and
 * image: the choice and the unsaved comment belong to that pair only.
 */
export const PatientImageVote: FC<PatientImageVoteProps> = ({
  patientImageId,
  userVote,
  targetLabel,
}) => {
  const [vote, setVote] = useState(
    userVote?.vote ?? PatientImageReviewVoteTypes.NORMAL
  );
  const [comment, setComment] = useState(userVote?.comment ?? '');
  const { userId } = useAuth();
  // Per reviewer and image, shared by every mount of its form and by the
  // context menu: a vote still being saved is shown as pending when the
  // image is shown again, never to another reviewer and never on another
  // image, and only one request runs at a time.
  const { isSaving, running, unsynced, exclusive, save, settle, resync, refreshAfterConflict } =
    useImageVote(patientImageId);
  /**
   * The saved vote the input is based on (issue #76), sent with the vote:
   * the server refuses it if the vote has changed since (another session).
   * It follows the saved vote only when no unsaved input is replaced, or
   * when the reviewer explicitly applies their changes to the current vote.
   */
  const [base, setBase] = useState(() => seenVote(userVote));
  /** The last vote was refused (changed elsewhere); cleared when resolved. */
  const [refused, setRefused] = useState(false);
  const current = seenVote(userVote);
  const stale = base.voteId !== current.voteId || base.revision !== current.revision;
  // Read-only while any vote on this image by this reviewer runs (the
  // context menu's checks, a bulk vote, the reconciliation after it) and
  // while it is not synced: no input typed meanwhile is lost when the saved
  // vote it brings is shown.
  const busy = isSaving || running;
  const { notifyError, notifySuccess, notifyWarning } = useNotifications();
  const commentRef = useRef<HTMLTextAreaElement | null>(null);

  const onSubmit = async () => {
    // Fixed at the click: this form's image, whichever image is shown when
    // the request ends.
    const label = targetLabel ?? 'the image';
    try {
      const { outcome, sync } = await exclusive(async () => {
        try {
          // The version the input is based on, never a newer one read since.
          const saved = await save({ vote, comment, expected: base });
          return { outcome: saved.outcome, sync: await settle(saved.since) };
        } catch (error) {
          // Changed elsewhere: nothing was saved. Show the vote as it is now
          // (the input is kept) before the form can be edited again.
          if (isVoteConflict(error)) await refreshAfterConflict();
          throw error;
        }
      });
      setRefused(false);
      notifySuccess(`Vote ${outcome}: ${label}`);
      if (!sync.synced) notifyWarning(unsyncedMessage(label, sync.error));
    } catch (error) {
      if (isVoteConflict(error)) {
        setRefused(true);
        notifyError(
          `Vote not saved (${label}): your vote was changed elsewhere since you saw it. ` +
            'Your changes are kept: review the current vote, then apply them again or discard them.'
        );
        return;
      }
      notifyError(`Vote not saved (${label}): ${getErrorMessage(error)}`);
    }
  };

  // Explicit: the reviewer saw the current vote and keeps their changes for
  // it (they still press Vote). Never done automatically.
  const applyToCurrent = () => {
    setBase(current);
    setRefused(false);
  };

  // Only a read: the vote is saved and is never sent again.
  const onResync = async () => {
    try {
      await resync();
    } catch (error) {
      notifyWarning(unsyncedMessage(targetLabel ?? 'the image', error));
    }
  };

  // Shows the saved vote when it changes (after a save, a bulk vote, or
  // when it is gone: the Normal default and no comment); a refetched copy
  // of the same vote keeps unsaved edits. Unsaved input (it differs from
  // the saved vote shown until now) is never replaced: it is kept, and the
  // change is shown.
  const savedVoteId = userVote?.id;
  const savedRevision = userVote?.revision;
  const savedVote = userVote?.vote;
  const savedComment = userVote?.comment ?? '';
  const inputRef = useRef({ vote, comment });
  inputRef.current = { vote, comment };
  const shownSavedRef = useRef({
    vote: savedVote ?? PatientImageReviewVoteTypes.NORMAL,
    comment: savedComment,
  });
  // The unsaved input is kept with its base (shown as stale): the reviewer
  // decides. Otherwise the form shows the saved vote and is based on it.
  useEffect(() => {
    const next = { vote: savedVote ?? PatientImageReviewVoteTypes.NORMAL, comment: savedComment };
    const before = shownSavedRef.current;
    const input = inputRef.current;
    shownSavedRef.current = next;
    const hadDraft = input.vote !== before.vote || input.comment !== before.comment;
    const draftDiffers = input.vote !== next.vote || input.comment !== next.comment;
    if (hadDraft && draftDiffers) return;
    setVote(next.vote);
    setComment(next.comment);
    setBase(
      savedVoteId && savedRevision !== undefined
        ? { voteId: savedVoteId, revision: savedRevision }
        : NO_VOTE
    );
    setRefused(false);
  }, [savedVoteId, savedRevision, savedVote, savedComment]);
  const changedMeanwhile = stale || refused;

  // Back to the saved vote as it is now (the unsaved input is dropped).
  const discardChanges = () => {
    setVote(savedVote ?? PatientImageReviewVoteTypes.NORMAL);
    setComment(savedComment);
    setBase(current);
    setRefused(false);
  };

  // Unsaved input, which other review actions must never overwrite silently.
  useRegisterReviewDraft(draftKey(userId, patientImageId), {
    dirty:
      vote !== (savedVote ?? PatientImageReviewVoteTypes.NORMAL) || comment !== savedComment,
    discard: discardChanges,
    focus: () => commentRef.current?.focus(),
  });

  return (
    <Stack sx={{ px: 2 }} spacing={1}>
      {unsynced && (
        <Alert
          severity="warning"
          data-testid="vote-unsynced"
          action={
            <Button color="inherit" size="small" disabled={isSaving} onClick={onResync}>
              Read again
            </Button>
          }
        >
          Your vote is saved, but the votes shown were not refreshed. Read them again to edit.
        </Alert>
      )}
      {changedMeanwhile && (
        <Alert
          severity={refused ? 'warning' : 'info'}
          data-testid="vote-changed-meanwhile"
          action={
            <Stack spacing={0.5}>
              <Button color="inherit" size="small" disabled={busy} onClick={applyToCurrent}>
                Keep my changes for the current vote
              </Button>
              <Button color="inherit" size="small" disabled={busy} onClick={discardChanges}>
                Discard my changes
              </Button>
            </Stack>
          }
        >
          {refused ? 'Not saved: your' : 'Your'} saved vote changed meanwhile (now{' '}
          {userVote ? opinionLabels[userVote.vote] : 'no vote'}
          {userVote?.comment ? `, comment “${userVote.comment}”` : ''}). Your unsaved changes are
          kept; nothing is sent until you vote again.
        </Alert>
      )}
      <FormControl>
        <FormLabel id="vote-label">Vote</FormLabel>
        <RadioGroup
          aria-labelledby="vote-label"
          value={vote}
          onChange={(e, value) => setVote(value as PatientImageReviewVoteTypes)}
        >
          {Object.values(PatientImageReviewVoteTypes).map((value) => (
            <FormControlLabel
              key={value}
              value={value}
              control={<Radio />}
              label={opinionLabels[value]}
              disabled={busy}
            />
          ))}
        </RadioGroup>
      </FormControl>
      <TextField
        label="Comment"
        value={comment}
        fullWidth
        multiline
        rows={3}
        inputRef={commentRef}
        slotProps={{ input: { readOnly: busy } }}
        onChange={(e) => setComment(e.target.value)}
      />
      <Button
        loading={busy}
        variant="contained"
        onClick={onSubmit}
      >
        Vote
      </Button>
    </Stack>
  );
};
