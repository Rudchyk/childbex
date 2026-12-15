import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { DicomAnnotationHost } from '../../components/lib/DicomViewer/DicomViewer.annotationHost';
import type { AnnotationScope } from '../annotationPersistence';
import { annotationRuntime } from './runtime';
import {
  createSeriesAnnotations,
  type SeriesAnnotations,
  type SeriesAnnotationsState,
} from './seriesAnnotations';

/** OD-16: notes are stored, and are not a place for patient identifiers. */
export const ANNOTATION_LABEL_HINT =
  'This note is saved with the annotation. Do not enter patient names or other identifiers.';

/**
 * Issue #81: the annotations of one Series, for one mounted workspace. The
 * subject and the scope must not change while it is mounted (the project
 * Viewer remounts by key).
 */
export const useSeriesAnnotations = ({
  subject,
  scope,
  imageIdOf,
  isCurrent,
}: {
  subject: string;
  scope: AnnotationScope;
  imageIdOf: (source: string) => string | undefined;
  isCurrent: () => boolean;
}): {
  annotations: SeriesAnnotations;
  state: SeriesAnnotationsState;
  host: DicomAnnotationHost;
} => {
  const latest = useRef({ imageIdOf, isCurrent });
  useEffect(() => {
    latest.current = { imageIdOf, isCurrent };
  });
  const [annotations] = useState(() =>
    createSeriesAnnotations({
      runtime: annotationRuntime(),
      subject,
      scope,
      imageIdOf: (source) => latest.current.imageIdOf(source),
      isCurrent: () => latest.current.isCurrent(),
    })
  );
  const state = useSyncExternalStore(annotations.subscribe, annotations.getState);
  const drawEnabled = state.phase === 'ready' || state.phase === 'temporary';
  const host = useMemo<DicomAnnotationHost>(
    () => ({ ...annotations.host, drawEnabled, labelHint: ANNOTATION_LABEL_HINT }),
    [annotations, drawEnabled]
  );
  return { annotations, state, host };
};
