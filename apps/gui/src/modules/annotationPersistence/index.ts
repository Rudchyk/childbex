/**
 * Issue #81 Phase 81.3a: the production persistence core for DICOM
 * annotations (DESIGN-81.md §3–§8). Pure TypeScript: no DWV, no React, no
 * browser storage. Since Phase 81.3b mounted by the project-aware private
 * Viewer only, through `modules/annotationViewer` (DWV bridge, page guards,
 * status UI); never by the legacy Viewer or the public `/dwv`.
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
 *    otherwise `queue.markUnpersistable(id, code, local, binding)` (F17: the
 *    binding is what lets a later load show it again); a removed
 *    annotation → `queue.submit(id, { deleted: true })`.
 * 4. Conflicts: `queue.keepMine(id)` or `queue.takeServer(id,
 *    createServerStateCheck({ load, rebuild }))` (F7), then re-apply the
 *    server state to dwv without undo history.
 * 5. Status: `seriesSaveState(…)` and `annotationSaveState(…)` (with
 *    `notShown` from hydration, F17); guards: `guardSummary(registry.unsaved())`;
 *    logout: `settleForLogout`, then an explicit `discard(subject)` (F9). A
 *    discard never starts another request (F16) but cannot recall one already
 *    dispatched: its report lists them as `inFlight` ("may still be saved").
 * 6. Hydration results (F18): draw `restored` only as restored; `notAdopted`
 *    keeps its queue status; `superseded` records were drawn from the newer
 *    acknowledged state; `revisionContradiction` refusals are not drawn.
 */
export {
  IMAGE_VERSION_CODES,
  NOT_COMMITTED_CODES,
  NOT_COMMITTED_STATUS,
  PAUSED_CODES,
  SAME_ATTEMPT_CODES,
  classifyWriteResult,
  normalizedCalibrationBasis,
  parseAnnotationView,
  parseWriteResponse,
  payloadOfView,
  samePayload,
  viewMatchesPayload,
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
  omittedAcknowledged,
  planHydration,
  recordRefusal,
  unsavedBindingRefusal,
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
  unpersistableBindingIn,
  type ImageBinding,
  type LoadIndex,
  type LoadedImage,
  type SaveCandidate,
  type UnpersistableBinding,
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
  type AcknowledgedState,
  type LiveAcknowledged,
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
  type SeriesSaveSummary,
} from './selectors';
export { newUuid } from './util';
export { createAnnotationTransport, type AnnotationTransport, type FetchLike } from './transport';
