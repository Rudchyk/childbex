import { generatePath } from 'react-router-dom';
import { apiRoutes } from '@libs/constants';
import type { ProjectSeriesDetail } from '../../store/apis/lib/projectApi';

type Context = Pick<ProjectSeriesDetail, 'projectId' | 'patientId' | 'series'>;

/** File paths are server supplied, but must still name this exact scoped image. */
export const projectDicomUrls = (
  detail: Context & { images: ProjectSeriesDetail['images'] },
  apiBaseUrl: string,
  pageOrigin: string
) => {
  const apiOrigin = new URL(apiBaseUrl, pageOrigin).origin;
  const seen = new Set<string>();
  return detail.images
    .filter((image) => !image.isBroken)
    .map((image) => {
      if (seen.has(image.id)) throw new Error('Duplicate project image');
      seen.add(image.id);
      const expectedPath = `/api/v1${generatePath(apiRoutes.projectImageFile, {
        projectId: detail.projectId,
        patientId: detail.patientId,
        seriesId: detail.series.id,
        imageId: image.id,
      })}`;
      if (image.fileUrl !== expectedPath)
        throw new Error('DICOM file URL does not match project hierarchy');
      const url = new URL(image.fileUrl, apiOrigin);
      if (
        url.origin !== apiOrigin ||
        url.pathname !== expectedPath ||
        url.search ||
        url.hash
      )
        throw new Error('DICOM file URL is outside the authorized API');
      return url.href;
    });
};
