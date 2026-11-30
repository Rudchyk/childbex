import { FC } from 'react';
import { Button, Stack, Typography } from '@mui/material';
import pluralize from 'pluralize';
import { PatientImageReviewVoteTypes } from '@libs/schemas';
import { useNotifications } from '../../../modules/notifications';
import { useBulkReviewVoteMutation, useLazyGetPatientSeriesQuery } from '../../../store/apis';
import { useAuth } from '../../../auth/useAuth';
import { getErrorMessage } from '../../../utils';
import { NoReviewerError, runExclusive, useVotesRunning, voteKey, VoteBusyError } from './useImageVote';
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

/**
 * Normal / Abnormal / Not sure for every selected slice: one atomic request
 * (the server changes only the current doctor's votes). On failure nothing
 * is shown as saved and the selection stays for a retry. Never while another
 * vote of this doctor on a selected slice runs (form or context menu); those
 * wait for it, until the Series is read again.
 */
export const BulkReviewActions: FC<BulkReviewActionsProps> = ({
  patientId,
  seriesId,
  selectedIds,
  onSaved,
}) => {
  const [bulkReviewVote, { isLoading }] = useBulkReviewVoteMutation();
  const [fetchSeries] = useLazyGetPatientSeriesQuery();
  const { userId } = useAuth();
  const { notifyError, notifySuccess } = useNotifications();
  const keys = selectedIds.map((id) => voteKey(userId, id));
  const running = useVotesRunning(keys);

  if (!selectedIds.length) return null;

  const onVote = async (vote: PatientImageReviewVoteTypes) => {
    try {
      if (!userId) throw new NoReviewerError();
      const subject = userId;
      const result = await runExclusive(keys, async () => {
        const saved = await bulkReviewVote({
          patientId,
          seriesId,
          imageIds: selectedIds,
          vote,
          subject,
        }).unwrap();
        // Held until the saved votes are read back, so a form shows them
        // before it can be edited again.
        await fetchSeries({ patientId, seriesId }).unwrap().catch(() => undefined);
        return saved;
      });
      notifySuccess(
        `${opinionLabels[vote]} saved for ${result.requested} ${pluralize('slice', result.requested)}` +
          ` (${result.created} new, ${result.changed} changed, ${result.unchanged} unchanged).`
      );
      onSaved();
    } catch (error) {
      notifyError(
        error instanceof VoteBusyError
          ? 'Not saved: a vote on one of the selected slices is already being saved.'
          : error instanceof NoReviewerError
            ? `Not saved: ${getErrorMessage(error)}.`
            : error
      );
    }
  };

  return (
    <Stack
      spacing={0.5}
      sx={{ p: 1, borderBottom: '1px solid', borderColor: 'divider' }}
      data-testid="bulk-review-actions"
    >
      <Typography variant="caption">
        Your vote for {selectedIds.length} selected{' '}
        {pluralize('slice', selectedIds.length)}:
      </Typography>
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
    </Stack>
  );
};
