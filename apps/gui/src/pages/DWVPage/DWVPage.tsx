import { Alert } from '@mui/material';
import { DefaultLayout } from '../../layouts';
import { PageTmpl } from '../../templates';
import { DicomViewer } from '../../components';

export const Component = () => {
  return (
    // Full width (this page only): the viewport and the image list use the
    // whole window.
    <DefaultLayout slotProps={{ ContainerProps: { maxWidth: false } }}>
      <PageTmpl>
        <Alert severity="info" sx={{ mb: 1 }}>
          Annotations in this viewer are temporary and are not saved.
        </Alert>
        <DicomViewer isClean={true} />
      </PageTmpl>
    </DefaultLayout>
  );
};
