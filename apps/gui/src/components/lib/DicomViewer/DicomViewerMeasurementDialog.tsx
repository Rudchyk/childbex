import { FC, FormEvent, useEffect, useId, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import EditIcon from '@mui/icons-material/Edit';
import {
  MEASUREMENT_KIND_LABEL,
  measurementClipboardText,
  type MeasurementKind,
  type MeasurementLabel,
  type MeasurementReadout,
} from './DicomViewer.measurement';

/** The placeholder dwv replaces with the measured value, per kind. */
const PLACEHOLDER: Record<MeasurementKind, string> = {
  length: '{length}',
  area: '{surface}',
};

export interface DicomViewerMeasurementDialogProps {
  /** The annotation's measurement (`readMeasurement`). */
  readout: MeasurementReadout;
  /** The annotation's label expression as stored (e.g. "{length}"). */
  labelExpression: string;
  /** The label on the image, resolved by dwv (`measurementLabel`). */
  label: MeasurementLabel;
  /** Closes without changing the annotation (Close, Escape, backdrop). */
  onClose: () => void;
  /** Saves a changed label expression (only ever called with a change). */
  onSaveLabel: (labelExpression: string) => void;
}

/**
 * A drawing's computed measurement (Ruler: length, Rectangle: area), its
 * unit and calibration, with Copy and Close, and an explicit label editor.
 * Reading, copying and closing never change the annotation; only Save
 * with a changed label does. One mount per opened annotation.
 */
export const DicomViewerMeasurementDialog: FC<DicomViewerMeasurementDialogProps> = ({
  readout,
  labelExpression,
  label,
  onClose,
  onSaveLabel,
}) => {
  const titleId = useId();
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(labelExpression);
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed' | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const kindLabel = readout.kind ? MEASUREMENT_KIND_LABEL[readout.kind] : 'Measurement';
  const placeholder = readout.kind ? PLACEHOLDER[readout.kind] : undefined;
  const isChanged = draft !== labelExpression;

  const onCopy = () => {
    if (!readout.available) return;
    const text = measurementClipboardText(readout);
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => mountedRef.current && setCopyStatus('copied'),
        () => mountedRef.current && setCopyStatus('failed')
      );
  };
  const onCancelEdit = () => {
    setDraft(labelExpression);
    setIsEditing(false);
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (isChanged) onSaveLabel(draft);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      aria-labelledby={titleId}
      fullWidth
      maxWidth="xs"
      data-testid="measurement-dialog"
      // Keys pressed here are the dialog's: never the viewer's or the
      // page's (dwv's own shortcuts are switched off meanwhile).
      onKeyDown={(event) => event.stopPropagation()}
    >
      <DialogTitle
        id={titleId}
        sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
      >
        Measurement
        <IconButton edge="end" color="inherit" onClick={onClose} aria-label="close">
          <CloseIcon />
        </IconButton>
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Box>
            <Typography
              variant="overline"
              color="text.secondary"
              component="p"
              data-testid="measurement-kind"
            >
              {kindLabel}
            </Typography>
            {readout.available ? (
              <Typography variant="h4" component="p" data-testid="measurement-value">
                {readout.text}
              </Typography>
            ) : (
              <Alert severity="warning" data-testid="measurement-unavailable">
                <strong>Measurement unavailable.</strong> {readout.reason}
              </Alert>
            )}
          </Box>
          {readout.available && (
            <Alert
              severity={readout.calibration.level === 'patient' ? 'success' : 'warning'}
              variant="outlined"
              data-testid="measurement-calibration"
              data-level={readout.calibration.level}
            >
              <strong>{readout.calibration.label}.</strong> {readout.calibration.detail}
            </Alert>
          )}
          {isEditing ? (
            <Box component="form" id={`${titleId}-label`} onSubmit={onSubmit}>
              <TextField
                autoFocus
                fullWidth
                size="small"
                label="Label"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                slotProps={{
                  htmlInput: { 'data-testid': 'measurement-label-input', spellCheck: false },
                }}
                helperText={
                  placeholder
                    ? draft.includes(placeholder)
                      ? `${placeholder} shows the measured ${kindLabel.toLowerCase()} on the image.`
                      : `Without ${placeholder} the label on the image does not show the measurement.`
                    : undefined
                }
              />
            </Box>
          ) : (
            <Typography
              variant="body2"
              color="text.secondary"
              data-testid="measurement-label"
              data-state={label.state}
            >
              {label.state === 'shown' ? (
                <>
                  Label on the image: {label.text ? <q>{label.text}</q> : <em>none</em>}
                </>
              ) : label.state === 'unverified' ? (
                // Never repeated here: it may show the unverified value as a size.
                <>The label on the image is not shown here: any value in it is unverified.</>
              ) : (
                <>The label on the image could not be read.</>
              )}
            </Typography>
          )}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, flexWrap: 'wrap', gap: 1 }}>
        {isEditing ? (
          <>
            <Button onClick={onCancelEdit}>Cancel</Button>
            <Button
              type="submit"
              form={`${titleId}-label`}
              variant="contained"
              disabled={!isChanged}
            >
              Save label
            </Button>
          </>
        ) : (
          <>
            <Button
              startIcon={<EditIcon />}
              onClick={() => setIsEditing(true)}
              sx={{ mr: 'auto' }}
            >
              Edit label
            </Button>
            <Typography
              role="status"
              variant="caption"
              color={copyStatus === 'failed' ? 'error' : 'text.secondary'}
              data-testid="measurement-copy-status"
            >
              {copyStatus === 'copied' ? 'Copied' : copyStatus === 'failed' ? 'Copy failed' : ''}
            </Typography>
            <Button
              startIcon={<ContentCopyIcon />}
              onClick={onCopy}
              disabled={!readout.available}
            >
              Copy
            </Button>
            <Button variant="contained" onClick={onClose}>
              Close
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
};
