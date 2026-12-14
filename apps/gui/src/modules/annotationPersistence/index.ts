/**
 * Issue #81 Phase 81.3a: the production persistence core for DICOM
 * annotations (DESIGN-81.md §3–§8). Pure TypeScript: no DWV, no React, no
 * browser storage. Not yet mounted by any viewer: the DWV bridge, the
 * private-viewer integration, the page guards and the status UI are Phase
 * 81.3b (after #100).
 *
 * How the Viewer uses it (81.3b):
 * 1. One `createQueueRegistry({ transport: createAnnotationTransport(…),
 *    currentSubject })` for the page's lifetime, above the router outlet.
 * 2. Per verified load (#80 `verifyVolume(...) === 'verified'`):
 *    `createLoadIndex({ images, sliceUids })` with the SHA-256 of the bytes
 *    each file was decoded from (`sha256Hex`) and its fingerprint
 *    (`imageFingerprint`); the queue of the route's (subject, scope); then
 *    `hydrateSeries(…)` with a `build` step that draws each accepted record
 *    through dwv's SR factory (no undo entry) and verifies the exact rebuild.
 * 3. Each completed dwv command: `encodeForSave(annotation, load,
 *    measurementKind)`; ok → `queue.submit(id, { deleted: false, payload })`,
 *    otherwise `queue.markUnpersistable(id, code, local)`; a removed
 *    annotation → `queue.submit(id, { deleted: true })`.
 * 4. Conflicts: `queue.keepMine(id)` or `queue.takeServer(id,
 *    createServerStateCheck({ load, rebuild }))` (F7), then re-apply the
 *    server state to dwv without undo history.
 * 5. Status: `seriesSaveState(…)` and `annotationSaveState(…)`; guards:
 *    `guardSummary(registry.unsaved())`; logout: `settleForLogout`, then an
 *    explicit `discard(subject)` (F9).
 */
export {
  IMAGE_VERSION_CODES,
  NOT_COMMITTED_CODES,
  NOT_COMMITTED_STATUS,
  PAUSED_CODES,
  SAME_ATTEMPT_CODES,
  classifyWriteResult,
  parseAnnotationView,
  parseWriteResponse,
  type AnnotationPayload,
  type AnnotationScope,
  type AnnotationView,
  type Attempt,
  type SendResult,
  type WriteResponse,
} from './apiContract';
export {
  createHydrationLoad,
  createServerStateCheck,
  hydrateSeries,
  mergeForHydration,
  planHydration,
  recordRefusal,
  type AcceptedRecord,
  type BuildResult,
  type HydrationLoad,
  type HydrationResult,
  type RefusedRecord,
  type UnsavedLocal,
} from './hydration';
export {
  FINGERPRINT_TAGS,
  createLoadIndex,
  encodeForSave,
  imageFactsFromHeader,
  imageFingerprint,
  sha256Hex,
  type ImageBinding,
  type LoadIndex,
  type LoadedImage,
  type SaveCandidate,
} from './imageIdentity';
export { createQueueRegistry, type QueueRegistry, type UnsavedQueue, type DiscardedQueue } from './queueRegistry';
export {
  ANNOTATION_KINDS,
  ANNOTATION_LABEL_MAX,
  ANNOTATION_SCHEMA_VERSION,
  encodeAnnotation,
  trackingUidFor,
  validateRepresentation,
  type AnnotationRepresentation,
  type EncodableAnnotation,
  type ImageFacts,
} from './representation';
export {
  createSaveQueue,
  type AnnotationStatus,
  type DesiredState,
  type QueueEntrySnapshot,
  type SaveQueue,
} from './saveQueue';
export {
  SAVE_STATUS_TEXT,
  annotationSaveState,
  guardSummary,
  seriesSaveState,
  type AnnotationSaveState,
  type SeriesSaveStatus,
} from './selectors';
export { createAnnotationTransport, type AnnotationTransport, type FetchLike } from './transport';
