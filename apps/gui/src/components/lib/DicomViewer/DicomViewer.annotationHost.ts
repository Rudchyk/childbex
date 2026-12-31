/**
 * Issue #81 Phase 81.3b: what a viewer offers to whoever stores its drawings
 * (the project-aware private Viewer only). The viewer knows nothing of
 * saving: it reports each load, its files and its calibration, and asks
 * whether drawing, undo and redo are allowed. Without a host (the public
 * `/dwv`, the legacy and read-only Viewers) nothing changes.
 */
import type { App } from 'dwv';
import type { InstanceHeader, VolumeCalibration } from './DicomViewer.measurementPolicy';

/** One file of a load, exactly as dwv decoded it. */
export interface LoadedDicomFile {
  /** Its `list` entry. */
  readonly source: string;
  /** Its own header (the measurement policy's snapshot). */
  readonly header: InstanceHeader;
  /** SHA-256 of the bytes dwv decoded; null when it could not be computed. */
  readonly sha256: string | null;
}

/** One settled load, shown in the viewer. */
export interface DicomAnnotationLoad {
  readonly app: App;
  /** The dwv module the viewer runs on (its public API). */
  readonly dwv: typeof import('dwv');
  /** dwv data id of the images, and the layer group they are shown in. */
  readonly dataId: string;
  readonly divId: string;
  readonly files: readonly LoadedDicomFile[];
  /** The volume's calibration now (issue #80's `verifyVolume`). */
  getVolume(): VolumeCalibration;
  /** False once the load was replaced or the viewer removed. */
  isCurrent(): boolean;
  /** Binds the selected tool again (after drawings were added or removed). */
  refreshTool(): void;
  /** The slice of this SOP Instance UID; null unless exactly one slice has it. */
  sliceIndexOf(imageUid: string): number | null;
  /** Shows that slice; false (and nothing changes) when there is not exactly one. */
  showImage(imageUid: string): boolean;
  /** SOP Instance UID of the slice on screen. */
  shownImageUid(): string | undefined;
}

export interface DicomAnnotationHost {
  /** Whether the drawing tools may be used now. */
  readonly drawEnabled: boolean;
  /** A hint for the label editor (notes are stored). */
  readonly labelHint?: string;
  /** Every input of a load was accounted for and its stack is shown. */
  onLoad(load: DicomAnnotationLoad): void;
  /** The calibration of the reported load changed (e.g. a late load error). */
  onVolumeChange(): void;
  /** The load failed: no stack is shown. */
  onLoadFailed(): void;
  /** The reported load is being removed (nothing of it may be used any more). */
  onRelease(): void;
  /** Asked before dwv undoes or redoes: false, and dwv is not called. */
  canUndo(): boolean;
  canRedo(): boolean;
}
