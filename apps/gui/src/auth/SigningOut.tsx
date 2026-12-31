import { useEffect, useState } from 'react';
import { Button } from '@mui/material';

/** After this the browser evidently did not leave (e.g. the user chose to stay). */
const LEAVING_MS = 5000;

/** Issue #114: shown until the browser has left for Keycloak's logout. */
export const SigningOut = ({ onRetry }: { onRetry: () => void }) => {
  const [isStuck, setIsStuck] = useState(false);
  useEffect(() => {
    if (isStuck) return;
    const timer = setTimeout(() => setIsStuck(true), LEAVING_MS);
    return () => clearTimeout(timer);
  }, [isStuck]);
  const retry = () => {
    // One attempt at a time: the next one is offered only after the same wait.
    setIsStuck(false);
    onRetry();
  };
  return (
    <div style={{ padding: 24 }}>
      Signing out…
      {isStuck && (
        <>
          {' '}
          You may still be signed in.{' '}
          <Button onClick={retry}>Sign out again</Button>
        </>
      )}
    </div>
  );
};
