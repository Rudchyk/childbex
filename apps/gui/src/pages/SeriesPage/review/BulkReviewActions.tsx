import { FC, useContext } from 'react';
import { Button, Stack, Typography } from '@mui/material';
import pluralize from 'pluralize';
import { PatientImageReviewVoteTypes } from '@libs/schemas';
import { useNotifications } from '../../../modules/notifications';
import { useBulkReviewVoteMutation } from '../../../store/apis';
import { useAuth } from '../../../auth/useAuth';
import { getErrorMessage } from '../../../utils';
import {
  NoReviewerError,
  reconcile,
  resyncVotes,
  runExclusive,
  useVotesRunning,
  useVotesUnsynced,
  voteKey,
  VoteBusyError,
} from './useImageVote';
import { ReviewSyncContext } from './reviewSync';
import { draftKey, ReviewDraftsContext } from './reviewDrafts';
import { bulkVoteOrder, opinionLabels } from './reviewOpinions';

interface BulkReviewActionsProps {
  patientId: string;
  seriesId: string;
  /** Selected image ids (list order). */
  selectedIds: string[];
  /** After a saved bulk vote (clears the selection). */
  onSaved: () => void;
}

const buttonColor: Record<PatientImageReviewVoteTypes, 'success' | 'error' | 'warning'> = {
  [PatientImageReviewVoteTypes.NORMAL]: 'success',
  [PatientImageReviewVoteTypes.ABNORMAL]: 'error',
  [PatientImageReviewVoteTypes.UNCERTAIN]: 'warning',
};

/** Refused before anything was sent. */
class BulkRefused extends Error {}

/**
 * Normal / Abnormal / Not sure for every selected slice: one atomic request
 * (the server changes only the current doctor's votes). On failure nothing
 * is shown as saved and the selection stays for a retry. Never while another
 * vote of this doctor on a selected slice runs (form or context menu), nor
 * over unsaved review form input of a selected slice; the slices stay locked
 * until the review shows the saved votes (or explicitly not synced).
 */
export const BulkReviewActions: FC<BulkReviewActionsProps> = ({
  patientId,
  seriesId,
  selectedIds,
  onSaved,
}) => {
  const [bulkReviewVote, { isLoading }] = useBulkReviewVoteMutation();
  const sync = useContext(ReviewSyncContext);
  const drafts = useContext(ReviewDraftsContext);
  const { userId } = useAuth();
  const { notifyError, notifySuccess, notifyWarning } = useNotifications();
  const keys = selectedIds.map((id) => voteKey(userId, id));
  const running = useVotesRunning(keys);
  const unsynced = useVotesUnsynced(keys);

  if (!selectedIds.length) return null;

  const what = `${selectedIds.length} selected ${pluralize('slice', selectedIds.length)}`;

  const onVote = async (vote: PatientImageReviewVoteTypes) => {
    try {
      if (!userId) throw new NoReviewerError();
      const subject = userId;
      const result = await runExclusive(keys, async () => {
        // The form's unsaved input is never replaced by a bulk vote.
        if (selectedIds.some((id) => drafts?.get(draftKey(subject, id))?.dirty)) {
          throw new BulkRefused(
            'the review form has unsaved changes for a selected slice. Save or discard them first'
          );
        }
        const saved = await bulkReviewVote({
          patientId,
          seriesId,
          imageIds: selectedIds,
          vote,
          subject,
        }).unwrap();
        // Held until the review shows the saved votes (or explicitly not
        // synced), so a form shows them before it can be edited again.
        return { saved, sync: await reconcile(subject, selectedIds, Date.now(), sync) };
      });
      notifySuccess(
        `${opinionLabels[vote]} saved for ${result.saved.requested} ${pluralize('slice', result.saved.requested)}` +
          ` (${result.saved.created} new, ${result.saved.changed} changed, ${result.saved.unchanged} unchanged).`
      );
      if (!result.sync.synced) {
        notifyWarning(
          `Votes not refreshed (${what}): ${getErrorMessage(result.sync.error) || 'unknown error'}. ` +
            'The votes are saved; read the votes again before editing.'
        );
      }
      onSaved();
    } catch (error) {
      notifyError(
        error instanceof VoteBusyError
          ? 'Not saved: a vote on one of the selected slices is already being saved.'
          : error instanceof NoReviewerError || error instanceof BulkRefused
            ? `Not saved: ${getErrorMessage(error)}.`
            : error
      );
    }
  };

  // Only a read: the votes are saved and are never sent again.
  const readAgain = async () => {
    try {
      await resyncVotes(userId, selectedIds, sync);
    } catch (error) {
      notifyWarning(
        `Votes not refreshed (${what}): ${getErrorMessage(error) || 'unknown error'}.`
      );
    }
  };

  return (
    <Stack
      spacing={0.5}
      sx={{ p: 1, borderBottom: '1px solid', borderColor: 'divider' }}
      data-testid="bulk-review-actions"
    >
      <Typography variant="caption">Your vote for {what}:</Typography>
      <Stack direction="row" spacing={0.5}>
        {bulkVoteOrder.map((vote) => (
          <Button
            key={vote}
            size="small"
            variant="contained"
            color={buttonColor[vote]}
            disabled={isLoading || running}
            onClick={() => onVote(vote)}
          >
            {opinionLabels[vote]}
          </Button>
        ))}
      </Stack>
      {unsynced && (
        <Stack direction="row" spacing={0.5} alignItems="center" data-testid="bulk-unsynced">
          <Typography variant="caption" color="warning.main">
            Saved, but the votes shown were not refreshed.
          </Typography>
          <Button size="small" onClick={readAgain}>
            Read again
          </Button>
        </Stack>
      )}
    </Stack>
  );
};
