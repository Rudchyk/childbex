import { Alert } from '@mui/material';

/** Issue #81: shown with every viewer whose drawings are not stored. */
export const SessionOnlyAnnotationsNotice = () => (
  <Alert severity="info" sx={{ mb: 1 }}>
    Annotations in this viewer are temporary and are not saved.
  </Alert>
);
