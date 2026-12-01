import {
  PatientImageReviewVoteTypes,
  SeriesImage,
  type VotePrecondition,
} from '@libs/schemas';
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

/** A refused vote: exactly what was submitted, and whether the current vote was read since. */
interface Refusal {
  vote: PatientImageReviewVoteTypes;
  comment: string;
  base: VotePrecondition;
  refreshed: boolean;
}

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
  /**
   * A vote refused because the saved vote changed elsewhere (409): exactly
   * what was submitted (value, comment, base), kept until the reviewer
   * resolves it explicitly, also when it equals the default or the previous
   * saved vote; and whether the current vote could be read since.
   */
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  // Set before the Series is read again: what that read brings never
  // replaces the submitted vote.
  const refusalRef = useRef<Refusal | null>(null);
  const resolveRefusal = (next: Refusal | null) => {
    refusalRef.current = next;
    setRefusal(next);
  };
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
    // Exactly what is submitted: kept as it is if it is refused.
    const intent = { vote, comment, base };
    let refreshed = false;
    try {
      const { outcome, sync } = await exclusive(async () => {
        try {
          // The version the input is based on, never a newer one read since.
          const saved = await save({ vote: intent.vote, comment: intent.comment, expected: intent.base });
          return { outcome: saved.outcome, sync: await settle(saved.since) };
        } catch (error) {
          // Changed elsewhere: nothing was saved. The submitted vote is held
          // first, then the vote as it is now is read (only a read).
          if (isVoteConflict(error)) {
            refusalRef.current = { ...intent, refreshed: false };
            refreshed = await refreshAfterConflict();
          }
          throw error;
        }
      });
      resolveRefusal(null);
      notifySuccess(`Vote ${outcome}: ${label}`);
      if (!sync.synced) notifyWarning(unsyncedMessage(label, sync.error));
    } catch (error) {
      if (isVoteConflict(error)) {
        resolveRefusal({ ...intent, refreshed });
        setVote(intent.vote);
        setComment(intent.comment);
        setBase(intent.base);
        notifyError(
          `Vote not saved (${label}): your vote was changed elsewhere since you saw it. ` +
            (refreshed
              ? 'Your vote is kept: review the current vote, then apply yours again or discard it.'
              : 'Your vote is kept, but the current vote could not be read: read it before going on.')
        );
        return;
      }
      notifyError(`Vote not saved (${label}): ${getErrorMessage(error)}`);
    }
  };

  // Explicit: the reviewer saw the current vote and keeps their changes for
  // it (they still press Vote). Never done automatically, never before the
  // current vote could be read.
  const applyToCurrent = () => {
    setBase(current);
    resolveRefusal(null);
  };

  // After a refusal whose read failed: only a read (nothing is sent).
  const readCurrentVote = async () => {
    const pending = refusalRef.current;
    const ok = await exclusive(() => refreshAfterConflict()).catch(() => false);
    if (pending && refusalRef.current === pending) resolveRefusal({ ...pending, refreshed: ok });
    if (!ok) {
      notifyWarning(`The current vote could not be read (${targetLabel ?? 'the image'}). Try again.`);
    }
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
    // A refused vote stays as submitted until resolved explicitly.
    if (refusalRef.current) return;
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
  }, [savedVoteId, savedRevision, savedVote, savedComment]);
  const changedMeanwhile = stale || !!refusal;
  // Known to show the vote as it is now (not after a failed read).
  const currentKnown = !refusal || refusal.refreshed;

  // Back to the saved vote as it is now (the unsaved input is dropped).
  const discardChanges = () => {
    setVote(savedVote ?? PatientImageReviewVoteTypes.NORMAL);
    setComment(savedComment);
    setBase(current);
    resolveRefusal(null);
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
          severity={refusal ? 'warning' : 'info'}
          data-testid="vote-changed-meanwhile"
          action={
            currentKnown ? (
              <Stack spacing={0.5}>
                <Button color="inherit" size="small" disabled={busy} onClick={applyToCurrent}>
                  Keep my changes for the current vote
                </Button>
                <Button color="inherit" size="small" disabled={busy} onClick={discardChanges}>
                  Discard my changes
                </Button>
              </Stack>
            ) : (
              <Button color="inherit" size="small" disabled={busy} onClick={readCurrentVote}>
                Read the current vote
              </Button>
            )
          }
        >
          {currentKnown ? (
            <>
              {refusal ? 'Not saved: your' : 'Your'} saved vote changed meanwhile (now{' '}
              {userVote ? opinionLabels[userVote.vote] : 'no vote'}
              {userVote?.comment ? `, comment “${userVote.comment}”` : ''}).
            </>
          ) : (
            'Not saved: your vote was changed elsewhere since you saw it. The current vote could not be read, so it is not shown here.'
          )}{' '}
          {refusal
            ? `Your vote (${opinionLabels[refusal.vote]}${refusal.comment ? `, comment “${refusal.comment}”` : ''}) is kept`
            : 'Your unsaved changes are kept'}
          ; nothing is sent until you vote again.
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
