import React, { useCallback, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from './useAuth';
import { Button, LinearProgress } from '@mui/material';
import { SessionRecovery } from './SessionRecovery';
import { SigningOut } from './SigningOut';
import { SignInUnavailable } from './SignInUnavailable';

export const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { phase, authenticated, login, logout, retry } = useAuth();
  const { pathname, search } = useLocation();
  const signIn = useCallback(
    () => login({ redirectUri: window.location.origin + pathname + search }),
    [login, pathname, search]
  );
  const isSignedOut = phase === 'ready' && !authenticated;

  useEffect(() => {
    // Trigger Keycloak login only when the user hits a protected route
    if (isSignedOut) signIn();
  }, [isSignedOut, signIn]);

  switch (phase) {
    case 'starting':
      return <LinearProgress />;
    case 'unavailable':
      return <SignInUnavailable onRetry={retry} />;
    case 'signingOut':
      return <SigningOut onRetry={() => logout()} />;
    case 'sessionEnded':
    case 'checking':
    case 'otherAccount':
      return <SessionRecovery />;
  }
  if (!authenticated) {
    return (
      <div style={{ padding: 24 }}>
        Redirecting to login… <Button onClick={signIn}>Sign in</Button>
      </div>
    );
  }
  return children;
};
