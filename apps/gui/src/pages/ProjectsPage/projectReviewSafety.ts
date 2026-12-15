import type { DicomLoadResult } from '../../components/lib/DicomViewer/DicomViewer';
import type { ProjectSeriesDetail } from '../../store/apis/lib/projectApi';

export const sameDicomLoadResult = (
  previous: DicomLoadResult | undefined,
  current: DicomLoadResult
) =>
  !!previous &&
  previous.sliceCount === current.sliceCount &&
  previous.errorCount === current.errorCount &&
  previous.metadataErrorCount === current.metadataErrorCount &&
  previous.loadedSources.length === current.loadedSources.length &&
  previous.loadedSources.every(
    (source, index) => source === current.loadedSources[index]
  );

export const exactProjectLoad = (
  result: DicomLoadResult | undefined,
  expectedSources: readonly string[]
) => {
  if (!result || result.errorCount !== 0 || !expectedSources.length)
    return false;
  const loaded = new Set(result.loadedSources);
  return (
    result.sliceCount === expectedSources.length &&
    result.loadedSources.length === expectedSources.length &&
    loaded.size === expectedSources.length &&
    expectedSources.every((source) => loaded.has(source))
  );
};

export const sameProjectImageSet = (
  previous: ProjectSeriesDetail,
  current: ProjectSeriesDetail
) => {
  const ids = (detail: ProjectSeriesDetail) =>
    detail.images
      .filter((image) => !image.isBroken)
      .map((image) => image.id)
      .sort();
  return (
    previous.projectId === current.projectId &&
    previous.patientId === current.patientId &&
    previous.studyId === current.studyId &&
    previous.series.id === current.series.id &&
    previous.currentImageSetRevision === current.currentImageSetRevision &&
    previous.series.reviewable &&
    current.series.reviewable &&
    JSON.stringify(ids(previous)) === JSON.stringify(ids(current))
  );
};

export const projectReviewErrorCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object' || !('data' in error))
    return undefined;
  const data = error.data;
  return data &&
    typeof data === 'object' &&
    'code' in data &&
    typeof data.code === 'string'
    ? data.code
    : undefined;
};
