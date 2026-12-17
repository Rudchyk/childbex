import { useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Link,
  Stack,
  Typography,
} from '@mui/material';
import { guiRoutes } from '@libs/constants';
import { useAuth } from './useAuth';

/**
 * Issue #114: shown instead of a protected page when its session ended while
 * this tab holds unsaved work. It names neither the work nor its owner: anyone
 * may be in front of the screen.
 */
export const SessionRecovery = () => {
  const { phase, recoveryProblem, login, recover, discardAndLeave } = useAuth();
  const [isConfirming, setIsConfirming] = useState(false);
  const isOther = phase === 'otherAccount';
  const isChecking = phase === 'checking';

  return (
    <Stack spacing={2} sx={{ p: 3, maxWidth: 640 }}>
      <Typography variant="h5" component="h1">
        {isOther ? 'Signed in with a different account' : 'Your session has ended'}
      </Typography>
      <Typography>
        {isOther
          ? 'This tab holds unsaved work that belongs to another account. It is hidden, and nothing of it is sent. To continue with it, sign in with that account; this signs the current account out in this browser.'
          : 'This tab holds work that is not saved yet. To continue with it, sign in again with the same account. A separate window opens for that.'}
      </Typography>
      <Alert severity="warning">
        The unsaved work exists only in this tab. Do not close or reload it.
      </Alert>
      {recoveryProblem === 'notSignedIn' && (
        <Alert severity="info">You are not signed in yet.</Alert>
      )}
      {recoveryProblem === 'unavailable' && (
        <Alert severity="error">
          The sign-in server did not answer. Your unsaved work is still here;
          try again.
        </Alert>
      )}
      {recoveryProblem === 'windowBlocked' && (
        <Alert severity="error">
          The browser blocked the window. Open the{' '}
          <Link
            href={`${guiRoutes.signIn}${isOther ? '?switch=1' : ''}`}
            target="_blank"
          >
            sign-in page
          </Link>{' '}
          in a new tab and come back here.
        </Alert>
      )}
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
        <Button
          variant="contained"
          disabled={isChecking}
          onClick={() => login()}
        >
          {isOther ? 'Sign in with that account' : 'Sign in again'}
        </Button>
        <Button disabled={isChecking} onClick={recover}>
          {isChecking ? 'Checking…' : 'I have signed in'}
        </Button>
        <Button
          color="error"
          disabled={isChecking}
          onClick={() => setIsConfirming(true)}
        >
          Discard unsaved work
        </Button>
      </Stack>
      <Dialog open={isConfirming} onClose={() => setIsConfirming(false)}>
        <DialogTitle>Discard the unsaved work?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Everything in this tab that is not saved will be lost, also if it
            belongs to another account. This cannot be undone.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setIsConfirming(false)}>Keep it</Button>
          <Button color="error" onClick={discardAndLeave}>
            Discard and leave
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};
