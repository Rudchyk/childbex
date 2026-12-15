import type { DicomLoadResult } from '../../components/lib/DicomViewer/DicomViewer';
import type { ProjectSeriesDetail } from '../../store/apis/lib/projectApi';
import {
  exactProjectLoad,
  sameDicomLoadResult,
  sameProjectImageSet,
} from './projectReviewSafety';

const sourceA = 'https://example.invalid/api/v1/projects/a/images/1/file';
const sourceB = 'https://example.invalid/api/v1/projects/a/images/2/file';
const result = (sources: string[], errorCount = 0): DicomLoadResult => ({
  sliceCount: sources.length,
  errorCount,
  metadataErrorCount: 0,
  loadedSources: sources,
});

it('requires every expected decoded source exactly once and no load errors', () => {
  expect(exactProjectLoad(result([sourceA, sourceB]), [sourceA, sourceB])).toBe(
    true
  );
  expect(exactProjectLoad(undefined, [sourceA, sourceB])).toBe(false);
  expect(exactProjectLoad(result([sourceA]), [sourceA, sourceB])).toBe(false);
  expect(exactProjectLoad(result([sourceA, sourceA]), [sourceA, sourceB])).toBe(
    false
  );
  expect(
    exactProjectLoad(result([sourceA, 'unexpected']), [sourceA, sourceB])
  ).toBe(false);
  expect(
    exactProjectLoad(result([sourceA, sourceB], 1), [sourceA, sourceB])
  ).toBe(false);
  expect(exactProjectLoad(result([]), [])).toBe(false);
});

it('deduplicates equivalent Viewer reports but retains incremental loads and failures', () => {
  const complete = result([sourceA, sourceB]);
  expect(sameDicomLoadResult(complete, result([sourceA, sourceB]))).toBe(true);
  expect(sameDicomLoadResult(undefined, complete)).toBe(false);
  expect(sameDicomLoadResult(result([sourceA]), complete)).toBe(false);
  expect(sameDicomLoadResult(complete, result([sourceA, sourceB], 1))).toBe(
    false
  );
  expect(sameDicomLoadResult(complete, result([sourceB, sourceA]))).toBe(false);
});

it('rejects changed or broken physical image sets and changed reviewability', () => {
  const base = {
    projectId: 'project-a',
    patientId: 'patient',
    studyId: 'study',
    series: { id: 'series', reviewable: true },
    currentImageSetRevision: 'a'.repeat(64),
    images: [
      { id: 'image-a', isBroken: false },
      { id: 'image-b', isBroken: false },
    ],
  } as ProjectSeriesDetail;
  expect(sameProjectImageSet(base, { ...base })).toBe(true);
  expect(sameProjectImageSet(base, { ...base, projectId: 'project-b' })).toBe(
    false
  );
  expect(
    sameProjectImageSet(base, {
      ...base,
      currentImageSetRevision: 'b'.repeat(64),
    })
  ).toBe(false);
  expect(
    sameProjectImageSet(base, {
      ...base,
      images: [{ ...base.images[0], isBroken: true }, base.images[1]],
    })
  ).toBe(false);
  expect(
    sameProjectImageSet(base, {
      ...base,
      series: { ...base.series, reviewable: false },
    })
  ).toBe(false);
});
