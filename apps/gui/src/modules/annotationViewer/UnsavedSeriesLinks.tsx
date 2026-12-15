import { Link as MuiLink, Stack } from '@mui/material';
import { Link, generatePath } from 'react-router-dom';
import { guiRoutes } from '@libs/constants';
import type { AnnotationScope } from '../annotationPersistence';

/**
 * F23: the Series that unsaved annotations belong to. There each of them can
 * be shown on its own image before it is resolved or discarded.
 */
export const UnsavedSeriesLinks = ({
  series,
  onOpen,
}: {
  series: readonly { scope: AnnotationScope; count: number }[];
  onOpen?: () => void;
}) => (
  <Stack component="span">
    {series.map(({ scope, count }) => (
      <MuiLink
        key={`${scope.projectId}:${scope.seriesId}`}
        component={Link}
        to={generatePath(guiRoutes.projectSeries, {
          projectId: scope.projectId,
          patientId: scope.patientId,
          studyId: scope.studyId,
          seriesId: scope.seriesId,
        })}
        onClick={onOpen}
      >
        {`Open the Series with ${count} unsaved annotation${count === 1 ? '' : 's'}`}
      </MuiLink>
    ))}
  </Stack>
);
