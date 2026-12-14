import { useState } from 'react';
import {
  Alert,
  AlertTitle,
  Box,
  Button,
  Card,
  CardActions,
  CardContent,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { generatePath, Link as RouteLink, useParams } from 'react-router-dom';
import { guiRoutes } from '@libs/constants';
import {
  CreateResearchProjectBodySchema,
  type ResearchProjectRecord,
} from '@libs/schemas';
import { useAuth } from '../../auth/useAuth';
import { DefaultLayout } from '../../layouts';
import {
  useArchiveProjectMutation,
  useCreateProjectMutation,
  useGetProjectQuery,
  useListArchivedProjectsQuery,
  useListProjectsQuery,
  useRestoreProjectMutation,
  useUpdateProjectMutation,
  type ProjectScope,
} from '../../store/apis/lib/projectApi';
import { isFetchBaseQueryError } from '../../utils';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ProjectError = ({ error }: { error: unknown }) => {
  const status = isFetchBaseQueryError(error) ? error.status : undefined;
  const message =
    status === 410
      ? 'This deployment does not support Research Projects. Contact the administrator.'
      : status === 401
      ? 'Your session has ended. Sign in again.'
      : status === 403
      ? 'You do not have access to this project action.'
      : status === 404
      ? 'This project is unavailable.'
      : status === 409
      ? 'The project changed. Refresh the page and try again.'
      : status === 400
      ? 'Check the project details and try again.'
      : 'The project service is unavailable. Try again later.';
  return (
    <Alert severity="error" role="alert">
      {message}
    </Alert>
  );
};

const slugSchema = CreateResearchProjectBodySchema.properties.slug;
const nameSchema = CreateResearchProjectBodySchema.properties.name;
const validSlug = (value: string) =>
  value.length <= (slugSchema.maxLength ?? 120) &&
  new RegExp(slugSchema.pattern ?? '').test(value);
const validName = (value: string) =>
  value.length >= (nameSchema.minLength ?? 1) &&
  value.length <= (nameSchema.maxLength ?? 200);

type EditTarget = ResearchProjectRecord | 'create';
const ProjectForm = ({
  target,
  scope,
  onClose,
}: {
  target: EditTarget;
  scope: ProjectScope;
  onClose: () => void;
}) => {
  const existing = target === 'create' ? undefined : target;
  const [slug, setSlug] = useState('');
  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [error, setError] = useState<unknown>();
  const [create, createState] = useCreateProjectMutation();
  const [update, updateState] = useUpdateProjectMutation();
  const body = existing
    ? { name: name.trim(), description: description.trim() || null }
    : {
        slug: slug.trim(),
        name: name.trim(),
        description: description.trim() || null,
      };
  const valid = validName(body.name) && (existing || validSlug(slug.trim()));
  const busy = createState.isLoading || updateState.isLoading;
  const submit = async () => {
    if (!valid || busy) return;
    setError(undefined);
    try {
      if (existing)
        await update({
          ...scope,
          projectId: existing.id,
          body: body as {
            name: string;
            description: string | null;
          },
        }).unwrap();
      else
        await create({
          ...scope,
          body: body as {
            slug: string;
            name: string;
            description: string | null;
          },
        }).unwrap();
      onClose();
    } catch (failure) {
      setError(failure);
    }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>
        {existing ? 'Edit Research Project' : 'Create Research Project'}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {existing ? (
            <>
              <TextField
                label="Project ID"
                value={existing.id}
                disabled
                fullWidth
              />
              <TextField
                label="Slug (permanent)"
                value={existing.slug}
                disabled
                fullWidth
              />
            </>
          ) : (
            <TextField
              label="Slug"
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              helperText="Lowercase letters and digits, separated by single hyphens. Permanent after creation."
              error={!!slug && !validSlug(slug)}
              inputProps={{ 'aria-label': 'Project slug' }}
              fullWidth
            />
          )}
          <TextField
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            fullWidth
            inputProps={{ maxLength: 200 }}
          />
          <TextField
            label="Description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            multiline
            minRows={3}
            fullWidth
          />
          {error !== undefined && <ProjectError error={error} />}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" onClick={submit} disabled={!valid || busy}>
          {existing ? 'Save changes' : 'Create project'}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

const ProjectCards = ({ archived = false }: { archived?: boolean }) => {
  const { userId, sessionKey, canManageProjects, canReadProjects } = useAuth();
  const scope = { subject: userId ?? '', sessionKey: sessionKey ?? '' };
  const skip =
    !userId ||
    !sessionKey ||
    (archived ? !canManageProjects : !canReadProjects);
  const activeQuery = useListProjectsQuery(scope, { skip: skip || archived });
  const archivedQuery = useListArchivedProjectsQuery(scope, {
    skip: skip || !archived,
  });
  const query = archived ? archivedQuery : activeQuery;
  const [form, setForm] = useState<EditTarget>();
  const [archiveTarget, setArchiveTarget] = useState<ResearchProjectRecord>();
  const [actionError, setActionError] = useState<unknown>();
  const [archive, archiveState] = useArchiveProjectMutation();
  const [restore, restoreState] = useRestoreProjectMutation();
  const items = query.currentData;
  const changeStatus = async (
    project: ResearchProjectRecord,
    restoreIt: boolean
  ) => {
    setActionError(undefined);
    try {
      const context = { ...scope, projectId: project.id };
      if (restoreIt) await restore(context).unwrap();
      else await archive(context).unwrap();
      setArchiveTarget(undefined);
    } catch (failure) {
      setActionError(failure);
    }
  };
  return (
    <DefaultLayout
      breadcrumbs={[
        { label: 'Projects', to: guiRoutes.projects },
        ...(archived ? [{ label: 'Archived' }] : []),
      ]}
    >
      <Stack spacing={2} sx={{ minWidth: 0 }}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          alignItems={{ sm: 'center' }}
          justifyContent="space-between"
        >
          <Typography variant="h4" component="h1">
            {archived ? 'Archived Research Projects' : 'Research Projects'}
          </Typography>
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            {archived && (
              <Button component={RouteLink} to={guiRoutes.projects}>
                Active projects
              </Button>
            )}
            {!archived && canManageProjects && (
              <>
                <Button component={RouteLink} to={guiRoutes.archivedProjects}>
                  Archived projects
                </Button>
                <Button variant="contained" onClick={() => setForm('create')}>
                  Create project
                </Button>
              </>
            )}
          </Stack>
        </Stack>
        {skip ? (
          <Alert severity="warning">
            You do not have access to this project list.
          </Alert>
        ) : null}
        {!skip && query.isFetching && !items ? (
          <LinearProgress aria-label="Loading projects" />
        ) : null}
        {!skip && query.isError ? <ProjectError error={query.error} /> : null}
        {!skip && !query.isError && items?.length === 0 ? (
          <Alert severity="info">
            {archived
              ? 'No archived projects.'
              : 'No active projects. Select a project when one becomes available.'}
          </Alert>
        ) : null}
        {actionError !== undefined && <ProjectError error={actionError} />}
        {!skip && items && !query.isError && (
          <Stack spacing={2}>
            {items.map((project) => (
              <Card key={project.id} variant="outlined" sx={{ minWidth: 0 }}>
                <CardContent>
                  <Typography
                    variant="h6"
                    component="h2"
                    sx={{ overflowWrap: 'anywhere' }}
                  >
                    {project.name}
                  </Typography>
                  <Typography
                    color="text.secondary"
                    sx={{ overflowWrap: 'anywhere' }}
                  >
                    {project.slug}
                  </Typography>
                  {project.description && (
                    <Typography sx={{ mt: 1, overflowWrap: 'anywhere' }}>
                      {project.description}
                    </Typography>
                  )}
                </CardContent>
                <CardActions sx={{ flexWrap: 'wrap' }}>
                  {!archived && (
                    <Button
                      component={RouteLink}
                      to={generatePath(guiRoutes.projectPatients, {
                        projectId: project.id,
                      })}
                    >
                      Open project
                    </Button>
                  )}
                  {canManageProjects &&
                    (archived ? (
                      <Button
                        disabled={restoreState.isLoading}
                        onClick={() => changeStatus(project, true)}
                      >
                        Restore
                      </Button>
                    ) : (
                      <>
                        <Button onClick={() => setForm(project)}>Edit</Button>
                        <Button
                          color="warning"
                          onClick={() => setArchiveTarget(project)}
                        >
                          Archive
                        </Button>
                      </>
                    ))}
                </CardActions>
              </Card>
            ))}
          </Stack>
        )}
      </Stack>
      {form && canManageProjects && !skip && (
        <ProjectForm
          key={`${scope.sessionKey}:${form === 'create' ? 'create' : form.id}`}
          target={form}
          scope={scope}
          onClose={() => setForm(undefined)}
        />
      )}
      {archiveTarget && canManageProjects && !skip && (
        <Dialog
          open
          onClose={
            archiveState.isLoading
              ? undefined
              : () => setArchiveTarget(undefined)
          }
        >
          <DialogTitle>Archive Research Project?</DialogTitle>
          <DialogContent>
            <Typography>
              Archive {archiveTarget.name}? Clinical access will stop.
              Membership, review history and files remain preserved.
            </Typography>
            {actionError !== undefined && (
              <Box sx={{ mt: 2 }}>
                <ProjectError error={actionError} />
              </Box>
            )}
          </DialogContent>
          <DialogActions>
            <Button
              onClick={() => setArchiveTarget(undefined)}
              disabled={archiveState.isLoading}
            >
              Cancel
            </Button>
            <Button
              color="warning"
              onClick={() => changeStatus(archiveTarget, false)}
              disabled={archiveState.isLoading}
            >
              Archive
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </DefaultLayout>
  );
};

export const Component = () => {
  const { sessionKey } = useAuth();
  return <ProjectCards key={sessionKey ?? 'signed-out'} />;
};
export const ArchivedProjectsPage = () => {
  const { sessionKey } = useAuth();
  return <ProjectCards key={sessionKey ?? 'signed-out'} archived />;
};

/** Phase 100.2 creates the route and verifies context; clinical hierarchy follows in 100.3. */
export const ProjectClinicalUnavailable = () => {
  const { projectId = '' } = useParams<{ projectId: string }>();
  const { userId, sessionKey, canReadProjects } = useAuth();
  const valid = UUID.test(projectId);
  const {
    currentData: project,
    isFetching,
    isError,
    error,
  } = useGetProjectQuery(
    { projectId, subject: userId ?? '', sessionKey: sessionKey ?? '' },
    { skip: !valid || !userId || !sessionKey || !canReadProjects }
  );
  const current = project?.id === projectId ? project : undefined;
  return (
    <DefaultLayout
      breadcrumbs={[
        { label: 'Projects', to: guiRoutes.projects },
        { label: current?.name ?? 'Project' },
      ]}
    >
      <Stack spacing={2}>
        <Typography variant="h4" component="h1">
          {current?.name ?? 'Research Project'}
        </Typography>
        {!valid ? (
          <Alert severity="error">Project unavailable.</Alert>
        ) : !canReadProjects ? (
          <Alert severity="warning">
            You do not have access to this project.
          </Alert>
        ) : isFetching && !current ? (
          <LinearProgress aria-label="Loading project" />
        ) : isError ? (
          <ProjectError error={error} />
        ) : current?.status !== 'ACTIVE' ? (
          <Alert severity="warning">Project unavailable.</Alert>
        ) : (
          <Alert severity="info">
            <AlertTitle>Clinical screens unavailable</AlertTitle>
            Patient, Study, Series and review screens will be available in a
            later phase.
          </Alert>
        )}
        <Button component={RouteLink} to={guiRoutes.projects}>
          Choose another project
        </Button>
      </Stack>
    </DefaultLayout>
  );
};

export const LegacyClinicalUnavailable = () => (
  <DefaultLayout>
    <Alert severity="info">
      <AlertTitle>Clinical route unavailable</AlertTitle>
      Open a Research Project to access its patient hierarchy.
    </Alert>
  </DefaultLayout>
);
