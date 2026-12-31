import { DefaultLayout } from '../../layouts';
import { PageTmpl } from '../../templates';
import { DicomViewer } from '../../components';
import { SessionOnlyAnnotationsNotice } from '../../components/lib/DicomViewer/SessionOnlyAnnotationsNotice';

export const Component = () => {
  return (
    // Full width (this page only): the viewport and the image list use the
    // whole window.
    <DefaultLayout slotProps={{ ContainerProps: { maxWidth: false } }}>
      <PageTmpl>
        <SessionOnlyAnnotationsNotice />
        <DicomViewer isClean={true} />
      </PageTmpl>
    </DefaultLayout>
  );
};
