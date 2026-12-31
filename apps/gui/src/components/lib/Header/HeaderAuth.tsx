import Avatar from '@mui/material/Avatar';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Logout from '@mui/icons-material/Logout';
import LoginIcon from '@mui/icons-material/Login';
import SyncProblemIcon from '@mui/icons-material/SyncProblem';
import PersonIcon from '@mui/icons-material/Person';
import LocalHospitalIcon from '@mui/icons-material/LocalHospital';
import AdminPanelSettingsIcon from '@mui/icons-material/AdminPanelSettings';
import PsychologyAltIcon from '@mui/icons-material/PsychologyAlt';
import { useAuth } from '../../../auth/useAuth';
import { useGuardedLogout } from '../../../modules/annotationViewer/useGuardedLogout';

export const HeaderAuth = () => {
  const {
    phase,
    login,
    logout,
    retry,
    authenticated,
    username,
    isAdmin,
    isDoctor,
    isUser,
    sessionKey,
  } = useAuth();
  // Unsaved annotations are finished or explicitly discarded first (#81).
  const { requestLogout, dialog } = useGuardedLogout(
    () => logout(),
    sessionKey
  );
  const getIcon = () => {
    if (isAdmin) {
      return <AdminPanelSettingsIcon />;
    } else if (isDoctor) {
      return <LocalHospitalIcon />;
    } else if (isUser) {
      return <PersonIcon />;
    } else {
      return <PsychologyAltIcon />;
    }
  };

  if (phase === 'unavailable') {
    return (
      <Tooltip title="Sign-in is unavailable. Try again">
        <IconButton onClick={retry} color="inherit">
          <SyncProblemIcon />
        </IconButton>
      </Tooltip>
    );
  }

  if (!authenticated && phase !== 'signingOut') {
    return (
      <Tooltip title="login">
        <IconButton onClick={() => login()} color="inherit">
          <LoginIcon />
        </IconButton>
      </Tooltip>
    );
  }

  return (
    <>
      {authenticated && (
        <Tooltip title={username}>
          <Avatar sx={{ bgcolor: 'primary.main' }}>{getIcon()}</Avatar>
        </Tooltip>
      )}
      <Tooltip title="logout">
        <IconButton onClick={requestLogout} color="inherit">
          <Logout />
        </IconButton>
      </Tooltip>
      {dialog}
    </>
  );
};
