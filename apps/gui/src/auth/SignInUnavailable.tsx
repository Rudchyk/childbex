import { Alert, Button } from '@mui/material';

/** Issue #114: Keycloak did not answer, or failed, when the page asked it. */
export const SignInUnavailable = ({ onRetry }: { onRetry: () => void }) => (
  <Alert
    severity="error"
    sx={{ m: 3 }}
    action={
      <Button color="inherit" onClick={onRetry}>
        Try again
      </Button>
    }
  >
    The sign-in server did not answer, so this page cannot be opened now. Check
    your connection and try again.
  </Alert>
);
