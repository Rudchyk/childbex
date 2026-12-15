import {
  Alert,
  AlertTitle,
  Avatar,
  Chip,
  LinearProgress,
  List,
  ListItem,
  ListItemAvatar,
  ListItemButton,
  ListItemText,
  Stack,
  Typography,
} from '@mui/material';
import FolderIcon from '@mui/icons-material/Folder';
import ViewListIcon from '@mui/icons-material/ViewList';
import { generatePath, Link as RouteLink, useParams } from 'react-router-dom';
import { guiRoutes } from '@libs/constants';
import type { ReactNode } from 'react';
import { useAuth } from '../../auth/useAuth';
import { DefaultLayout } from '../../layouts';
import { formatStudyDateTime, seriesTitle } from '../hierarchy/hierarchy.utils';
import {
  useGetProjectPatientQuery,
  useGetProjectPatientsQuery,
  useGetProjectPatientStudiesQuery,
  useGetProjectQuery,
  useGetProjectSeriesDetailQuery,
  useGetProjectStudySeriesQuery,
  type ProjectContext,
  type ProjectPatient,
  type ProjectSeriesDetail,
} from '../../store/apis/lib/projectApi';
import { isFetchBaseQueryError } from '../../utils';
import { ProjectReadOnlyViewer } from './ProjectReadOnlyViewer';
import { ProjectReviewViewer } from './ProjectReviewViewer';
import { useProjectClinicalEntry } from './projectClinicalEntry';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validId = (id: string) => UUID.test(id);

const ReadState = ({
  kind,
  error,
}: {
  kind: 'loading' | 'unavailable' | 'forbidden' | 'error';
  error?: unknown;
}) => {
  if (kind === 'loading')
    return <LinearProgress aria-label="Loading project hierarchy" />;
  const status = isFetchBaseQueryError(error) ? error.status : undefined;
  const message =
    kind === 'forbidden' || status === 403
      ? 'You do not have access to this Research Project.'
      : status === 410
      ? 'Research Project clinical access is unavailable in this deployment.'
      : status === 401
      ? 'Your session has ended. Sign in again.'
      : kind === 'unavailable' || status === 404
      ? 'This project resource is unavailable.'
      : 'The project service is unavailable. Try again later.';
  return (
    <Alert severity={kind === 'forbidden' ? 'warning' : 'error'}>
      {message}
    </Alert>
  );
};

const useProjectAccess = (projectId: string) => {
  const { userId, sessionKey, canReadProjects, canReviewProjects } = useAuth();
  const entryKey = useProjectClinicalEntry(userId, sessionKey);
  const scope: ProjectContext = {
    projectId,
    subject: userId ?? '',
    sessionKey: sessionKey ?? '',
    entryKey,
  };
  const enabled =
    validId(projectId) && !!userId && !!sessionKey && canReadProjects;
  const query = useGetProjectQuery(scope, { skip: !enabled });
  const project =
    query.currentData?.id === projectId ? query.currentData : undefined;
  const state = !validId(projectId)
    ? 'unavailable'
    : !enabled
    ? 'forbidden'
    : query.isError
    ? 'error'
    : !project
    ? query.isFetching
      ? 'loading'
      : 'unavailable'
    : project.status !== 'ACTIVE'
    ? 'unavailable'
    : undefined;
  return {
    scope,
    project,
    state,
    error: query.error,
    canReviewProjects,
    active: !state && !!project,
  } as const;
};

type Access = ReturnType<typeof useProjectAccess>;
const ProjectPage = ({
  access,
  title,
  crumbs = [],
  children,
}: {
  access: Access;
  title: string;
  crumbs?: Array<{ label: string; to?: string }>;
  children: ReactNode;
}) => {
  const projectPath = validId(access.scope.projectId)
    ? generatePath(guiRoutes.projectPatients, {
        projectId: access.scope.projectId,
      })
    : undefined;
  return (
    <DefaultLayout
      breadcrumbs={[
        { label: 'Projects', to: guiRoutes.projects },
        { label: access.project?.name ?? 'Research Project', to: projectPath },
        ...crumbs,
      ]}
    >
      <Stack spacing={2} sx={{ minWidth: 0 }}>
        <Typography component="h1" variant="h4">
          {title}
        </Typography>
        {access.state ? (
          <ReadState kind={access.state} error={access.error} />
        ) : (
          children
        )}
      </Stack>
    </DefaultLayout>
  );
};

const PatientList = ({
  patients,
  projectId,
}: {
  patients: ProjectPatient[];
  projectId: string;
}) => (
  <>
    {!patients.length && (
      <Alert severity="info">No patients in this project.</Alert>
    )}
    <List>
      {patients.map((patient) => (
        <ListItem key={patient.id} disablePadding>
          <ListItemButton
            component={RouteLink}
            to={generatePath(guiRoutes.projectPatient, {
              projectId,
              patientId: patient.id,
            })}
          >
            <ListItemAvatar>
              <Avatar>
                <FolderIcon />
              </Avatar>
            </ListItemAvatar>
            <ListItemText
              primary={patient.name}
              secondary={`${patient.studyCount} studies · ${patient.seriesCount} series · ${patient.imageCount} images`}
            />
          </ListItemButton>
        </ListItem>
      ))}
    </List>
  </>
);

export const ProjectPatientsPage = () => {
  const { projectId = '' } = useParams<{ projectId: string }>();
  const access = useProjectAccess(projectId);
  const query = useGetProjectPatientsQuery(access.scope, {
    skip: !access.active,
  });
  return (
    <ProjectPage
      access={access}
      title={access.project?.name ?? 'Research Project'}
    >
      {query.isError ? (
        <ReadState kind="error" error={query.error} />
      ) : !query.currentData ? (
        <ReadState kind="loading" />
      ) : (
        <PatientList patients={query.currentData} projectId={projectId} />
      )}
    </ProjectPage>
  );
};

const patientPath = (projectId: string, patientId: string) =>
  generatePath(guiRoutes.projectPatient, { projectId, patientId });
const studyPath = (projectId: string, patientId: string, studyId: string) =>
  generatePath(guiRoutes.projectStudy, { projectId, patientId, studyId });

export const ProjectPatientPage = () => {
  const { projectId = '', patientId = '' } = useParams<{
    projectId: string;
    patientId: string;
  }>();
  const access = useProjectAccess(projectId);
  const enabled = access.active && validId(patientId);
  const context = { ...access.scope, patientId };
  const patientQuery = useGetProjectPatientQuery(context, { skip: !enabled });
  const studiesQuery = useGetProjectPatientStudiesQuery(context, {
    skip: !enabled,
  });
  const patient =
    patientQuery.currentData?.id === patientId
      ? patientQuery.currentData
      : undefined;
  const visiblePatient =
    enabled && !patientQuery.isError && !studiesQuery.isError
      ? patient
      : undefined;
  return (
    <ProjectPage
      access={access}
      title={visiblePatient?.name ?? 'Patient'}
      crumbs={[{ label: visiblePatient?.name ?? 'Patient' }]}
    >
      {!validId(patientId) ? (
        <ReadState kind="unavailable" />
      ) : patientQuery.isError || studiesQuery.isError ? (
        <ReadState
          kind="error"
          error={patientQuery.error ?? studiesQuery.error}
        />
      ) : patientQuery.currentData && !patient ? (
        <ReadState kind="unavailable" />
      ) : !patient || !studiesQuery.currentData ? (
        <ReadState kind="loading" />
      ) : (
        <>
          <Typography color="text.secondary">
            {patient.studyCount} studies · {patient.seriesCount} series ·{' '}
            {patient.imageCount} images
          </Typography>
          {!studiesQuery.currentData.length && (
            <Alert severity="info">No studies in this project.</Alert>
          )}
          <List>
            {studiesQuery.currentData.map((study) => (
              <ListItem key={study.id} disablePadding>
                <ListItemButton
                  component={RouteLink}
                  to={studyPath(projectId, patientId, study.id)}
                >
                  <ListItemAvatar>
                    <Avatar>
                      <FolderIcon />
                    </Avatar>
                  </ListItemAvatar>
                  <ListItemText
                    primary={`Study ${formatStudyDateTime(study)}`}
                    secondary={`${study.seriesCount} series · ${study.imageCount} images`}
                  />
                </ListItemButton>
              </ListItem>
            ))}
          </List>
        </>
      )}
    </ProjectPage>
  );
};

export const ProjectStudyPage = () => {
  const {
    projectId = '',
    patientId = '',
    studyId = '',
  } = useParams<{ projectId: string; patientId: string; studyId: string }>();
  const access = useProjectAccess(projectId);
  const enabled = access.active && validId(patientId) && validId(studyId);
  const patientContext = { ...access.scope, patientId };
  const patientQuery = useGetProjectPatientQuery(patientContext, {
    skip: !enabled,
  });
  const studiesQuery = useGetProjectPatientStudiesQuery(patientContext, {
    skip: !enabled,
  });
  const seriesQuery = useGetProjectStudySeriesQuery(
    { ...patientContext, studyId },
    { skip: !enabled }
  );
  const patient =
    patientQuery.currentData?.id === patientId
      ? patientQuery.currentData
      : undefined;
  const study = studiesQuery.currentData?.find((item) => item.id === studyId);
  const series = seriesQuery.currentData;
  const visible =
    enabled &&
    !patientQuery.isError &&
    !studiesQuery.isError &&
    !seriesQuery.isError;
  return (
    <ProjectPage
      access={access}
      title={visible && study ? `Study ${formatStudyDateTime(study)}` : 'Study'}
      crumbs={[
        {
          label: visible ? patient?.name ?? 'Patient' : 'Patient',
          to: validId(patientId)
            ? patientPath(projectId, patientId)
            : undefined,
        },
        {
          label:
            visible && study ? `Study ${formatStudyDateTime(study)}` : 'Study',
        },
      ]}
    >
      {!validId(patientId) || !validId(studyId) ? (
        <ReadState kind="unavailable" />
      ) : patientQuery.isError ||
        studiesQuery.isError ||
        seriesQuery.isError ? (
        <ReadState
          kind="error"
          error={patientQuery.error ?? studiesQuery.error ?? seriesQuery.error}
        />
      ) : patientQuery.currentData && !patient ? (
        <ReadState kind="unavailable" />
      ) : !patient || !studiesQuery.currentData || !series ? (
        <ReadState kind="loading" />
      ) : !study || series.some((item) => item.studyId !== studyId) ? (
        <ReadState kind="unavailable" />
      ) : (
        <>
          <Typography color="text.secondary">
            {study.seriesCount} series · {study.imageCount} images
          </Typography>
          {!series.length && (
            <Alert severity="info">No series in this project Study.</Alert>
          )}
          <List>
            {series.map((item) => (
              <ListItem key={item.id} disablePadding>
                <ListItemButton
                  component={RouteLink}
                  to={generatePath(guiRoutes.projectSeries, {
                    projectId,
                    patientId,
                    studyId,
                    seriesId: item.id,
                  })}
                >
                  <ListItemAvatar>
                    <Avatar>
                      <ViewListIcon />
                    </Avatar>
                  </ListItemAvatar>
                  <ListItemText
                    primary={seriesTitle(item)}
                    secondary={`${item.modality ?? 'Unknown modality'} · ${
                      item.imageCount
                    } images${
                      item.reviewable ? '' : ' · not viewable as one stack'
                    }`}
                  />
                </ListItemButton>
              </ListItem>
            ))}
          </List>
        </>
      )}
    </ProjectPage>
  );
};

/** Caller-owned summary remains visible outside the Viewer, including while loading. */
const OwnReview = ({ detail }: { detail: ProjectSeriesDetail }) => (
  <Stack spacing={1}>
    <Typography variant="h6" component="h2">
      Your review
    </Typography>
    <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
      <Chip
        label={`${detail.series.ownVotedCount} of ${
          detail.images.filter((image) => !image.isBroken).length
        } images explicitly voted`}
      />
      <Chip
        label={
          detail.series.ownCompletionCurrent
            ? 'Current completion'
            : 'No current completion'
        }
      />
      {detail.ownCompletion && (
        <Chip
          label={`Completed ${new Date(
            detail.ownCompletion.completedAt
          ).toLocaleString()}`}
        />
      )}
    </Stack>
    {detail.ownCompletion && !detail.ownCompletion.current && (
      <Alert severity="info">
        Your stored completion covers a different image set. Current revision:{' '}
        {detail.currentImageSetRevision}; stored revision:{' '}
        {detail.ownCompletion.imageSetRevision}.
      </Alert>
    )}
    <List>
      {detail.images
        .filter((image) => image.ownVote || image.ownImplicitNormal)
        .map((image) => (
          <ListItem key={image.id} disablePadding>
            <ListItemText
              primary={`Image ${image.instanceNumber ?? 'unknown'}: ${
                image.ownVote?.vote ?? 'Implicit Normal'
              }`}
              secondary={image.ownVote?.comment ?? undefined}
            />
          </ListItem>
        ))}
    </List>
  </Stack>
);

export const ProjectSeriesPage = () => {
  const {
    projectId = '',
    patientId = '',
    studyId = '',
    seriesId = '',
  } = useParams<{
    projectId: string;
    patientId: string;
    studyId: string;
    seriesId: string;
  }>();
  const access = useProjectAccess(projectId);
  const enabled =
    access.active && [patientId, studyId, seriesId].every(validId);
  const patientContext = { ...access.scope, patientId };
  const patientQuery = useGetProjectPatientQuery(patientContext, {
    skip: !enabled,
  });
  const studiesQuery = useGetProjectPatientStudiesQuery(patientContext, {
    skip: !enabled,
  });
  const detailQuery = useGetProjectSeriesDetailQuery(
    { ...patientContext, seriesId },
    { skip: !enabled }
  );
  const patient =
    patientQuery.currentData?.id === patientId
      ? patientQuery.currentData
      : undefined;
  const study = studiesQuery.currentData?.find((item) => item.id === studyId);
  const detail = detailQuery.currentData;
  const belongs =
    detail?.projectId === projectId &&
    detail.patientId === patientId &&
    detail.studyId === studyId &&
    detail.series.id === seriesId &&
    detail.series.studyId === studyId;
  const visible =
    enabled &&
    !patientQuery.isError &&
    !studiesQuery.isError &&
    !detailQuery.isError;
  return (
    <ProjectPage
      access={access}
      title={
        visible && detail && belongs ? seriesTitle(detail.series) : 'Series'
      }
      crumbs={[
        {
          label: visible ? patient?.name ?? 'Patient' : 'Patient',
          to: validId(patientId)
            ? patientPath(projectId, patientId)
            : undefined,
        },
        {
          label:
            visible && study ? `Study ${formatStudyDateTime(study)}` : 'Study',
          to:
            visible && study
              ? studyPath(projectId, patientId, studyId)
              : undefined,
        },
        {
          label:
            visible && detail && belongs
              ? seriesTitle(detail.series)
              : 'Series',
        },
      ]}
    >
      {!enabled ? (
        <ReadState kind="unavailable" />
      ) : patientQuery.isError ||
        studiesQuery.isError ||
        detailQuery.isError ? (
        <ReadState
          kind="error"
          error={patientQuery.error ?? studiesQuery.error ?? detailQuery.error}
        />
      ) : patientQuery.currentData && !patient ? (
        <ReadState kind="unavailable" />
      ) : !patient || !studiesQuery.currentData || !detail ? (
        <ReadState kind="loading" />
      ) : !study || !belongs ? (
        <ReadState kind="unavailable" />
      ) : (
        <>
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            <Chip label={`Study ${formatStudyDateTime(study)}`} />
            {detail.series.modality && <Chip label={detail.series.modality} />}
            <Chip label={`${detail.series.imageCount} images`} />
          </Stack>
          {detail.images.some((image) => image.isBroken) && (
            <Alert severity="warning">
              {detail.images.filter((image) => image.isBroken).length} broken
              images are excluded from the Viewer.
            </Alert>
          )}
          {detail.series.reviewable ? (
            access.canReviewProjects && access.scope.entryKey ? (
              <ProjectReviewViewer
                detail={detail}
                context={{
                  ...patientContext,
                  studyId,
                  seriesId,
                  entryKey: access.scope.entryKey,
                }}
                reload={() => detailQuery.refetch().unwrap()}
              />
            ) : (
              <ProjectReadOnlyViewer
                detail={detail}
                context={{ ...patientContext, seriesId }}
              />
            )
          ) : (
            <Alert severity="warning">
              <AlertTitle>Series cannot be shown as one stack</AlertTitle>Its
              current geometry or multiframe content prevents a complete Series
              view. If the image set changed while you had an unsaved review
              draft, that draft was discarded; review the current images before
              editing again.
            </Alert>
          )}
          {access.canReviewProjects && <OwnReview detail={detail} />}
        </>
      )}
    </ProjectPage>
  );
};
