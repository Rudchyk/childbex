import { useState } from 'react';
import { Alert, Button, Collapse, Stack, Typography } from '@mui/material';
import {
  SAVE_STATUS_TEXT,
  annotationSaveState,
  type AnnotationSaveState,
  type QueueEntrySnapshot,
} from '../annotationPersistence';
import { UnsavedSeriesLinks } from './UnsavedSeriesLinks';
import type {
  AnnotationPlace,
  AnnotationReport,
  SeriesAnnotations,
  SeriesAnnotationsState,
} from './seriesAnnotations';

/** Save states only: no measurement, no diagnosis, no note text (issue #80 owns those). */
const ENTRY_TEXT: Readonly<Record<AnnotationSaveState, string>> = {
  saved: 'Saved',
  saving: 'Saving…',
  unknown: 'May or may not be saved',
  paused: 'Saving paused (maintenance)',
  imageChanged: 'Not saved: the image file has changed, reload the Series',
  conflict: 'Conflict: this annotation was changed elsewhere',
  changedElsewhere: 'Your change was saved, then changed elsewhere',
  sessionChanged: 'Not confirmed as saved: the session changed',
  retry: 'Not saved',
  temporary: 'Not saved: temporary',
};

const REPORT_TEXT: Readonly<Record<AnnotationReport['kind'], string>> = {
  refused: 'Stored annotation not shown',
  notShown: 'Unsaved annotation kept in memory, not shown',
  savedNotShown: 'Saved annotation not shown on these images',
  notKept: 'Unsaved annotation could not be kept',
  notAdopted: 'Changed while loading: your local version is used',
  removed: 'Deleted elsewhere: no longer shown',
  unconfirmed: 'Saved, but not listed by the server yet',
};

const RETRY_STATES: readonly AnnotationSaveState[] = [
  'unknown',
  'paused',
  'sessionChanged',
  'retry',
];
const isRetryable = (entry: QueueEntrySnapshot) =>
  RETRY_STATES.includes(annotationSaveState(entry));

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

const KIND_TEXT: Readonly<Record<string, string>> = {
  ruler: 'Ruler',
  rectangle: 'Rectangle',
};
/** F23: what and where it is, on exactly its own image. */
const placeText = (place: AnnotationPlace) => {
  if (place.at === 'nowhere')
    return place.code === 'deleted'
      ? 'deleted, nothing to show'
      : `cannot be shown on these images (${place.code})`;
  const where = `${KIND_TEXT[place.kind ?? ''] ?? 'Annotation'}, slice ${place.slice + 1}`;
  return place.at === 'drawn' ? where : `deleted here, so not drawn; saved version: ${where}`;
};

const EntryRow = ({
  entry,
  number,
  place,
  located,
  annotations,
  canResolve,
}: {
  entry: QueueEntrySnapshot;
  number: number;
  place: AnnotationPlace | undefined;
  /** Marked on the image now. */
  located: boolean;
  annotations: SeriesAnnotations;
  /** The load is restored, so the saved version can be verified and drawn. */
  canResolve: boolean;
}) => (
  <Stack
    direction="row"
    alignItems="center"
    flexWrap="wrap"
    gap={1}
    role="group"
    aria-label={`Unsaved annotation ${number}`}
  >
    <Typography variant="body2">
      {`Annotation ${number}: ${ENTRY_TEXT[annotationSaveState(entry)]}`}
      {entry.code ? ` (${entry.code})` : ''}
      {place ? ` · ${placeText(place)}` : ''}
    </Typography>
    {place && place.at !== 'nowhere' && (
      <Button
        size="small"
        variant={located ? 'outlined' : 'text'}
        aria-label={`Show annotation ${number}`}
        onClick={() => annotations.locate(entry.id)}
      >
        Show
      </Button>
    )}
    {isRetryable(entry) && (
      <Button size="small" onClick={() => annotations.retry(entry.id)}>
        Retry
      </Button>
    )}
    {entry.status === 'conflict' && (
      <>
        <Button size="small" onClick={() => annotations.keepMine(entry.id)}>
          Keep mine
        </Button>
        <Button
          size="small"
          disabled={!canResolve}
          onClick={() => annotations.takeServer(entry.id)}
        >
          Use saved version
        </Button>
      </>
    )}
    {(entry.status === 'notSaved' || (entry.status === 'error' && !entry.unknown)) && (
      <Button size="small" color="error" onClick={() => annotations.discardLocal(entry.id)}>
        Discard my change
      </Button>
    )}
    {entry.resolutionRefused && (
      <Typography variant="caption" color="error">
        {`The saved version cannot be shown on these images (${entry.resolutionRefused}). Your version is kept.`}
      </Typography>
    )}
  </Stack>
);

/** The save status of the Series' annotations, and what the user can do about it. */
export const AnnotationStatusPanel = ({
  annotations,
  state,
}: {
  annotations: SeriesAnnotations;
  state: SeriesAnnotationsState;
}) => {
  const [open, setOpen] = useState(false);
  const { phase, summary, entries, reports } = state;
  // Numbered in the order they were restored or drawn; ids are not shown.
  const held = entries
    .map((entry, index) => ({ entry, number: index + 1 }))
    .filter(
      ({ entry }) =>
        (entry.status !== 'saved' || entry.unknown) &&
        entry.status !== 'pending' &&
        entry.status !== 'saving'
    );
  const numberOf = (id: string | null) => {
    const index = entries.findIndex((entry) => entry.id === id);
    return index < 0 ? '' : `Annotation ${index + 1}: `;
  };
  const listFailed = phase === 'listFailed';
  const severity =
    phase === 'ready' && summary.status === 'saved'
      ? 'success'
      : summary.status === 'loading' || summary.status === 'saving'
      ? 'info'
      : 'warning';

  return (
    <Stack spacing={0.5} role="region" aria-label="Annotation save status">
      <Alert
        severity={severity}
        variant="outlined"
        role="status"
        sx={{ py: 0 }}
        action={
          listFailed ? (
            <Button size="small" onClick={annotations.retryList}>
              Load annotations again
            </Button>
          ) : held.filter(({ entry }) => isRetryable(entry)).length > 1 ? (
            <Button size="small" onClick={annotations.retryAll}>
              Retry all
            </Button>
          ) : undefined
        }
      >
        {`Annotations: ${SAVE_STATUS_TEXT[summary.status]}`}
        {listFailed &&
          ` · Saved annotations could not be loaded (${state.code}). Drawing is off until they are.`}
        {phase === 'unavailable' && state.code ? ` (${state.code})` : ''}
        {state.inFlight > 0 && ` · ${count(state.inFlight, 'request')} in progress`}
      </Alert>
      {phase === 'temporary' && (
        <Alert severity="warning" sx={{ py: 0 }}>
          {`Not saved: temporary. Annotations drawn now are not saved, because the loaded images could not be verified (${state.code}). Nothing you draw, change or delete here is sent; saved annotations stay as they are.`}
        </Alert>
      )}
      {held.map(({ entry, number }) => (
        <EntryRow
          key={entry.id}
          entry={entry}
          number={number}
          place={state.places.get(entry.id)}
          located={state.located === entry.id}
          annotations={annotations}
          canResolve={phase === 'ready'}
        />
      ))}
      {state.undoRefused && (
        <Typography variant="caption">
          Undo and redo stop here: an earlier change was replaced by the saved version or discarded.
        </Typography>
      )}
      {state.elsewhere > 0 && (
        <Alert
          severity="warning"
          sx={{ py: 0 }}
          action={
            <Button size="small" onClick={annotations.retryAll}>
              Retry saving
            </Button>
          }
        >
          {`Other Series in this tab: ${count(state.elsewhere, 'annotation')} not saved yet.`}
          <UnsavedSeriesLinks series={state.elsewhereSeries} />
        </Alert>
      )}
      {reports.length > 0 && (
        <>
          <Button
            size="small"
            sx={{ alignSelf: 'flex-start' }}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            {summary.notShown > 0
              ? `${count(summary.notShown, 'annotation')} could not be shown`
              : count(reports.length, 'annotation note')}
          </Button>
          <Collapse in={open} unmountOnExit>
            <ul data-testid="annotation-reports">
              {reports.map((r, i) => (
                <li key={`${r.kind}-${r.id ?? i}`}>
                  <Typography variant="caption">{`${numberOf(r.id)}${REPORT_TEXT[r.kind]} (${r.code})`}</Typography>
                </li>
              ))}
            </ul>
          </Collapse>
        </>
      )}
    </Stack>
  );
};
