import { useEffect } from 'react';
import { LinearProgress, Typography } from '@mui/material';
import { useSearchParams } from 'react-router-dom';
import { guiRoutes } from '@libs/constants';
import { SigningOut } from '../../auth/SigningOut';
import { SignInUnavailable } from '../../auth/SignInUnavailable';
import { announceSignIn } from '../../auth/signInWindow';
import { useAuth } from '../../auth/useAuth';

/** Without `switch`: a page that comes back after the logout only signs in. */
const here = () => window.location.origin + guiRoutes.signIn;

/**
 * Issue #114: opened in its own window by a page whose session ended while it
 * holds unsaved work. Signs in, tells that page, and closes. `?switch=1`: the
 * account signed in now is signed out first.
 */
export const Component = () => {
  const { phase, authenticated, login, logout, retry } = useAuth();
  const [params] = useSearchParams();
  const isSwitching = params.has('switch');
  const isDone = authenticated && !isSwitching;

  useEffect(() => {
    if (phase !== 'ready') return;
    if (!authenticated) {
      login({ redirectUri: here() });
    } else if (isSwitching) {
      logout(here());
    } else {
      announceSignIn();
      window.close();
    }
  }, [phase, authenticated, isSwitching, login, logout]);

  if (phase === 'unavailable') return <SignInUnavailable onRetry={retry} />;
  if (phase === 'signingOut')
    return <SigningOut onRetry={() => logout(here())} />;
  if (!isDone) return <LinearProgress />;
  return (
    <Typography sx={{ p: 3 }}>
      You are signed in. You can close this window and go back to your work.
    </Typography>
  );
};
