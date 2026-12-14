import {
  AppBar,
  Toolbar,
  Stack,
  Link,
  useTheme,
  useMediaQuery,
} from '@mui/material';
import { ThemeSwitcher } from '../../../theme';
import { useBase } from '../../../store/slices';
import { Link as RouteLink } from 'react-router-dom';
import { guiRoutes } from '@libs/constants';
import { HeaderAuth } from './HeaderAuth';
import { NavMenu } from './NavMenu';
import { ProjectContextHeader } from '../../../pages/ProjectsPage/ProjectContextHeader';

export const Header = () => {
  const { title } = useBase();
  const theme = useTheme();
  const matches = useMediaQuery(theme.breakpoints.down('sm'));
  return (
    <AppBar position="static">
      <Toolbar sx={{ flexWrap: { xs: 'wrap', sm: 'nowrap' } }}>
        <Stack
          sx={{ flexGrow: 1, minWidth: 0, order: 0 }}
          direction="row"
          alignItems="center"
        >
          <Link
            component={RouteLink}
            to={guiRoutes.home}
            sx={{
              display: 'inline-flex',
              '& img': { width: { xs: 105, sm: 139 }, height: 'auto' },
            }}
          >
            <img alt={title} src="/logo-white.svg" width={139} height={30} />
          </Link>
        </Stack>
        <ProjectContextHeader />
        <Stack
          direction="row"
          spacing={matches ? 0.5 : 2}
          alignItems="center"
          sx={{ order: 2 }}
        >
          <NavMenu />
          <ThemeSwitcher />
          <HeaderAuth />
        </Stack>
      </Toolbar>
    </AppBar>
  );
};
