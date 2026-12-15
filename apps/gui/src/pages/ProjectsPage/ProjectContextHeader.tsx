import { Box, MenuItem, Select, Typography } from '@mui/material';
import { generatePath, useLocation, useNavigate } from 'react-router-dom';
import { guiRoutes } from '@libs/constants';
import { useAuth } from '../../auth/useAuth';
import { guiApiMode } from '../../config/apiMode';
import {
  useGetProjectQuery,
  useListProjectsQuery,
} from '../../store/apis/lib/projectApi';
import { useProjectClinicalEntry } from './projectClinicalEntry';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The URL, rather than a shared browser preference, owns each tab's project context. */
export const ProjectContextHeader = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { userId, sessionKey, canReadProjects } = useAuth();
  const entryKey = useProjectClinicalEntry(userId, sessionKey);
  const match = /^\/projects\/([^/]+)\/patients(?:\/|$)/.exec(
    location.pathname
  );
  const projectId = match?.[1];
  const enabled =
    guiApiMode === 'PROJECT_SCOPED' &&
    !!projectId &&
    UUID.test(projectId) &&
    !!userId &&
    !!sessionKey &&
    canReadProjects;
  const scope = {
    subject: userId ?? '',
    sessionKey: sessionKey ?? '',
    entryKey,
  };
  const { currentData: project } = useGetProjectQuery(
    { ...scope, projectId: projectId ?? '' },
    { skip: !enabled }
  );
  const { currentData: projects } = useListProjectsQuery(scope, {
    skip: !enabled,
  });
  if (!enabled) return null;
  const active =
    project?.id === projectId && project.status === 'ACTIVE'
      ? project
      : undefined;
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        order: { xs: 3, sm: 1 },
        width: { xs: '100%', sm: 'auto' },
        maxWidth: { xs: 'none', sm: 280 },
        pb: { xs: 1, sm: 0 },
      }}
    >
      <Typography
        variant="caption"
        sx={{ display: { xs: 'none', sm: 'block' } }}
      >
        Project
      </Typography>
      <Select
        size="small"
        value={
          active && projects?.some((item) => item.id === projectId)
            ? projectId
            : ''
        }
        displayEmpty
        aria-label="Active research project"
        onChange={(event) =>
          navigate(
            generatePath(guiRoutes.projectPatients, {
              projectId: event.target.value,
            })
          )
        }
        sx={{
          color: 'inherit',
          minWidth: { xs: 0, sm: 175 },
          width: { xs: '100%', sm: 'auto' },
          maxWidth: { xs: 'none', sm: 230 },
          '& .MuiSvgIcon-root': { color: 'inherit' },
        }}
      >
        <MenuItem value="" disabled>
          {active ? active.name : 'Project unavailable'}
        </MenuItem>
        {projects
          ?.filter((item) => item.status === 'ACTIVE')
          .map((item) => (
            <MenuItem key={item.id} value={item.id}>
              {item.name}
            </MenuItem>
          ))}
      </Select>
    </Box>
  );
};
