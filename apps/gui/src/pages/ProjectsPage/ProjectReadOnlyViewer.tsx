import { useCallback, useMemo, useState } from 'react';
import { Alert, Stack, Typography } from '@mui/material';
import {
  DicomViewer,
  type DicomLoadResult,
} from '../../components/lib/DicomViewer/DicomViewer';
import { SessionOnlyAnnotationsNotice } from '../../components/lib/DicomViewer/SessionOnlyAnnotationsNotice';
import { apiBaseUrl } from '../../store/apis/lib/apiStore';
import type {
  ProjectSeriesContext,
  ProjectSeriesDetail,
} from '../../store/apis/lib/projectApi';
import { projectDicomAuthorization } from './projectDicomAuth';
import { projectDicomUrls } from './projectDicomUrl';

type ViewerProps = {
  detail: ProjectSeriesDetail;
  context: ProjectSeriesContext;
};

const ScopedViewer = ({ detail, context }: ViewerProps) => {
  const [result, setResult] = useState<DicomLoadResult>();
  const auth = useMemo(
    () => projectDicomAuthorization(context, window.location.pathname),
    [
      context.sessionKey,
      context.subject,
      context.projectId,
      context.patientId,
      context.seriesId,
    ]
  );
  const urls = useMemo(() => {
    try {
      return projectDicomUrls(detail, apiBaseUrl, window.location.origin);
    } catch {
      return undefined;
    }
  }, [detail]);
  const onLoadResult = useCallback(
    (next: DicomLoadResult) => {
      if (auth.isCurrent()) setResult(next);
    },
    [auth]
  );

  if (!urls)
    return (
      <Alert severity="error">
        The protected DICOM file links are unavailable.
      </Alert>
    );
  if (!urls.length)
    return <Alert severity="info">No viewable images in this Series.</Alert>;
  if (result?.errorCount)
    return (
      <Alert severity="error">
        The complete DICOM Series could not be loaded. Refresh this project page
        to try again.
      </Alert>
    );

  return (
    <Stack spacing={1} sx={{ minWidth: 0 }}>
      <Typography variant="h6" component="h2">
        DICOM Viewer
      </Typography>
      <SessionOnlyAnnotationsNotice />
      {result && result.sliceCount < urls.length && (
        <Alert severity="info">
          The Series is still loading. {result.sliceCount} of {urls.length}{' '}
          images are available.
        </Alert>
      )}
      <DicomViewer
        list={urls}
        getRequestHeaders={auth.getHeaders}
        canLoadUrls={auth.isCurrent}
        urlBatchSize={8}
        onLoadResult={onLoadResult}
      />
    </Stack>
  );
};

/** Remount only when the protected load identity changes, never on metadata refetch. */
export const ProjectReadOnlyViewer = ({ detail, context }: ViewerProps) => (
  <ScopedViewer
    key={[
      context.sessionKey,
      context.subject,
      context.projectId,
      context.patientId,
      context.seriesId,
      detail.currentImageSetRevision,
    ].join(':')}
    detail={detail}
    context={context}
  />
);
