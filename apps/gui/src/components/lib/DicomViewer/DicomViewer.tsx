import {
  FC,
  ReactElement,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  Box,
  LinearProgress,
  Stack,
  useMediaQuery,
  useTheme,
} from '@mui/material';
import {
  type Annotation,
  App,
  AppOptions,
  DataElement,
  Index,
  Point2D,
  ViewConfig,
} from 'dwv';
import * as dwv from 'dwv';
import { DicomViewerFooter } from './DicomViewerFooter';
import { DicomViewerTools } from './DicomViewerTools';
import { DicomViewerSidebar, type Item } from './DicomViewerSidebar';
import {
  DicomLoadErrorEvent,
  DicomLoadItemEvent,
  DicomLoadProgressEvent,
  DicomPositionChangeEvent,
  DicomLoadEndEvent,
} from './DicomViewer.types';

import './DicomViewer.css';
import { getImageUid } from './DicomViewer.utils';
import {
  createLoadTracker,
  loadStatus,
  missingInputs,
  type LoadSummary,
  type LoadTracker,
} from './DicomViewer.loadAccount';
import { presentLoadError, type DicomLoadError } from './DicomViewer.loadErrors';
import { DicomViewerDropbox } from './DicomViewerDropbox';
import {
  canvasLabelText,
  parseLabelExpression,
  readMeasurement,
  snapshotInstanceHeader,
  UNAVAILABLE_TEXT,
  verifyVolume,
  type InstanceHeader,
  type MeasurementKind,
  type VolumeCalibration,
} from './DicomViewer.measurementPolicy';
import {
  attachLabelGuard,
  detachLabelGuard,
  redrawLabelGuard,
  type GuardLayer,
} from './DicomViewer.labelGuard';
import {
  actualPixelsZoom,
  effectivePixelRatio,
  hiDpiLayout,
  type HiDpiLayout,
} from './DicomViewer.display';
import { refitKeepingView, type ContainerSize } from './DicomViewer.refit';
import { keepRulerEndTicksHidden } from './DicomViewer.rulerTicks';
import { fitViewportHeight, useFocusMode } from './DicomViewer.focus';
import {
  areViewerShortcutsSuspended,
  registerRoiDialogOwner,
  useViewerShortcutHold,
  type RoiDialogSave,
} from './DicomViewer.roiDialog';
import { DicomViewerMeasurementDialog } from './DicomViewerMeasurementDialog';
import type { DicomAnnotationHost, LoadedDicomFile } from './DicomViewer.annotationHost';
import {
  downloadHashed,
  isDownloaded,
  type DownloadedInput,
  type FailedInput,
} from './DicomViewer.hashedDownload';

/** What a custom slice list gets from the viewer. */
export interface DicomViewerSidebarRenderProps {
  /** The loaded slices (dwv order: `index` is the slice index). */
  items: Item[];
  /** SOP Instance UID of the slice on screen. */
  currentImageId?: string;
  /** Shows the slice with this index. */
  jumpTo: (index: number) => void;
}

/** Where the slice on screen is in the loaded volume (not in the Series). */
export interface DicomSlicePosition {
  /** Zero-based slice index in the loaded volume (dwv order). */
  index: number;
  /** Slices in the loaded volume. */
  loadedCount: number;
}

/**
 * The slice dwv shows, read from dwv itself (its view position, not the
 * viewer's state): its SOP Instance UID, the `list` entry (or file name)
 * this load reported for that UID, and its position in the loaded volume.
 */
export interface DicomShownSlice {
  imageUid: string;
  source: string;
  index: number;
  loadedCount: number;
}

/** What context actions on the slice on screen get from the viewer. */
export interface DicomContextActionsProps {
  /** Where the request was made (the pointer, or the viewport's centre). */
  anchorPosition: { top: number; left: number };
  /** The slice on screen at the request; null when none is confirmed. */
  slice: DicomShownSlice | null;
  /** The slice on screen now: to check again right before acting. */
  getShownSlice: () => DicomShownSlice | null;
  /** Ends the request (the actions are unmounted). */
  onClose: () => void;
}

/** The outcome of loading `list`. */
export interface DicomLoadResult {
  /** Slices in the loaded volume. */
  sliceCount: number;
  /** Load errors so far (any error: never a complete load). */
  errorCount: number;
  /**
   * Of these, dwv's metadata merge errors: reported after it stored the
   * image (DICOM details not merged, e.g. duplicate or missing Instance
   * Numbers), so the image is shown but its metadata may be incomplete.
   */
  metadataErrorCount: number;
  /** The `list` entry of each loaded slice (by slice index). */
  loadedSources: string[];
}

interface DicomViewerProps {
  list?: string[];
  /** Optional scoped guard checked immediately before protected URL loading. */
  canLoadUrls?: () => boolean;
  /**
   * Headers for loading `list` (e.g. `authorization` for protected URLs).
   * Resolved once, right before the URLs are loaded.
   */
  getRequestHeaders?: () => Promise<Record<string, string>>;
  /** Maximum simultaneous URL requests in a single DWV load (positive integer). */
  urlBatchSize?: number;
  isClean?: boolean;
  /**
   * The slice on screen: its `list` entry (undefined while unresolved) and,
   * once the volume is loaded, its position in the loaded volume.
   */
  onCurrentItemChange?: (
    source: string | undefined,
    position?: DicomSlicePosition
  ) => void;
  /**
   * More controls at the end of the toolbar (e.g. review actions): they
   * stay at hand in focus mode.
   */
  toolbar?: ReactElement | ReactNode;
  sidebarItemIcon?: (source: string) => ReactElement;
  /** Replaces the default file list (e.g. a selectable slice list). */
  renderSidebar?: (props: DicomViewerSidebarRenderProps) => ReactNode;
  /**
   * A panel on the other side of the viewport (e.g. a review form): left
   * of it when beside, after the sidebar when below.
   */
  leadingPanel?: ReactNode;
  /**
   * Where `leadingPanel` and `renderSidebar` go: next to the toolbar and
   * viewport (as high as both) or below them (e.g. where the viewport would
   * be too narrow otherwise).
   */
  sidebarPlacement?: 'beside' | 'below';
  /**
   * Called when loading `list` ended or failed: the slices in the loaded
   * volume, the load errors so far and which `list` entries the slices are
   * (to tell whether everything in `list` is actually shown).
   */
  onLoadResult?: (result: DicomLoadResult) => void;
  /**
   * Actions on the slice on screen (e.g. a menu), requested with a right
   * click on the viewport or Shift+F10 / the Menu key on the focused
   * viewport. The viewer knows nothing of what they do. Only with it does
   * the viewer take the right button from dwv's tools; without it the
   * browser's own context menu stays.
   */
  renderContextActions?: (props: DicomContextActionsProps) => ReactNode;
  /**
   * Who stores the drawings of this viewer (issue #81; the same for the
   * viewer's lifetime). With it, `list` is downloaded before dwv decodes it,
   * so that each file's content hash is known. Never with `isClean`.
   */
  annotationHost?: DicomAnnotationHost;
}

/** An open measurement dialog (`custom.openRoiDialog`). */
interface MeasurementRequest {
  id: number;
  annotation: Annotation;
  /** dwv's save callback: one undo step for the label change. */
  onSave: RoiDialogSave;
  /** dwv data id of the stack shown when it was opened. */
  dataId: string | undefined;
  /** SOP Instance UID of the slice on screen when it was opened. */
  imageUid: string | undefined;
  /** The annotation's label expression when it was opened. */
  labelExpression: string;
}

/** The viewer's tools: dwv tools, and the two Draw shapes as their own tools. */
export const VIEWER_TOOLS = [
  'Scroll',
  'WindowLevel',
  'ZoomAndPan',
  'Ruler',
  'Rectangle',
] as const;
export type ViewerTool = (typeof VIEWER_TOOLS)[number];

/** Draw shapes (dwv shape names): length and the existing area tool. */
const DRAW_SHAPES: readonly ViewerTool[] = ['Ruler', 'Rectangle'];

const dwvTools: AppOptions['tools'] = {
  Scroll: { options: undefined },
  WindowLevel: { options: undefined },
  ZoomAndPan: { options: undefined },
  Draw: { options: ['Ruler', 'Rectangle'] },
};

/** dwv's draw style (`App#getStyle`), the parts the viewer adapts. */
interface DwvStyle {
  applyZoomScale(value: number): { x: number; y: number };
  getStrokeWidth(): number;
}

/** The pixel ratio dwv's draw styles scale screen-constant sizes by. */
let drawStylePixelRatio = 1;

/**
 * Keeps labels, anchors and strokes at their CSS size on the high-DPI
 * container. dwv's tools each own a Style instance (the Draw tool too), so
 * the shared Style class is adapted once, through the app's instance.
 */
const scaleDrawStyles = (style: DwvStyle | undefined) => {
  const proto = style && (Object.getPrototypeOf(style) as DwvStyle & { __hiDpi?: true });
  if (
    !proto ||
    proto.__hiDpi ||
    !Object.prototype.hasOwnProperty.call(proto, 'applyZoomScale') ||
    !Object.prototype.hasOwnProperty.call(proto, 'getStrokeWidth')
  ) {
    return;
  }
  const { applyZoomScale, getStrokeWidth } = proto;
  proto.applyZoomScale = function (this: DwvStyle, value: number) {
    return applyZoomScale.call(this, value * drawStylePixelRatio);
  };
  proto.getStrokeWidth = function (this: DwvStyle) {
    return getStrokeWidth.call(this) * drawStylePixelRatio;
  };
  proto.__hiDpi = true;
};

/**
 * Viewport height until the viewer's layout is measured (then it is
 * `fitViewportHeight`: the viewer is as high as the window).
 */
const VIEWPORT_HEIGHT_UNMEASURED = 'max(320px, calc(100vh - 280px))';

/**
 * https://ivmartel.github.io/dwv/
 * https://github.com/ivmartel/dwv
 * https://github.com/ivmartel/dwv-react
 * TODO: create grouping by seriesDescription for files
 */

/** `activeDataIdRef` while the previous load is removed (no dwv data id). */
const REPLACED_LOAD = 'replaced';
const LOAD_NOT_DISPLAYED = 'DICOM image stack could not be displayed. Reload this Series.';
/** Share of the progress bar for downloading, when that comes first. */
const DOWNLOAD_PROGRESS = 80;
const LOCAL_LOAD_FAILED =
  'The images could not be displayed. Choose another Series or other files.';

/** An event of a load that was replaced or cleaned in the meantime. */
const isStaleLoadEvent = (activeDataId: string | undefined, event: unknown) => {
  const dataId = (event as { dataid?: unknown } | null)?.dataid;
  return activeDataId !== undefined && dataId !== undefined && `${dataId}` !== activeDataId;
};

const count = (value: number) => value.toLocaleString('en-US');
const plural = (value: number, word: string) =>
  `${count(value)} ${word}${value === 1 ? '' : 's'}`;

/**
 * What the shown local stack is, from what dwv actually stored (never from
 * its `loadend` alone): still being completed, not the complete Series, or
 * complete images whose DICOM details dwv could not merge. The image count
 * is dwv's own (its slices).
 */
const LocalLoadStatus: FC<{ summary: LoadSummary; sliceCount: number }> = ({
  summary,
  sliceCount,
}) => {
  const status = loadStatus(summary);
  const shown = plural(sliceCount, 'image');
  if (status === 'pending') {
    return (
      <Alert severity="info" data-testid="local-load-pending">
        Still adding images:{' '}
        {summary.attributed
          ? `${count(summary.stored + summary.failed)} of ${count(summary.expected)} files processed`
          : `${plural(summary.expected, 'file')} handed to the viewer`}{' '}
        ({shown} shown so far).
      </Alert>
    );
  }
  if (status !== 'issues') return null;
  const missing = missingInputs(summary);
  const metadata = summary.storedWithErrors;
  return (
    <>
      {missing !== 0 && (
        <Alert severity="warning" data-testid="local-load-incomplete">
          <strong>Incomplete stack:</strong>{' '}
          {missing === undefined
            ? `${plural(summary.errorEvents, 'load error')} could not all be matched to files, so images may be missing`
            : `${count(missing)} of ${plural(summary.expected, 'file')} could not be added, so this is not the complete Series`}{' '}
          ({shown} shown). Use Clean to choose another Series.
        </Alert>
      )}
      {metadata > 0 && (
        <Alert severity="warning" data-testid="local-load-metadata-errors">
          <strong>DICOM details incomplete:</strong> the images of{' '}
          {plural(metadata, 'file')} were added and are shown, but dwv then reported
          errors for them (e.g. duplicate or missing Instance Numbers), so their
          DICOM details may be incomplete or wrong.
        </Alert>
      )}
      {missing === 0 && metadata === 0 && (
        <Alert severity="warning" data-testid="local-load-errors">
          <strong>Load errors:</strong> {plural(summary.errorEvents, 'error')} reported
          although every file was added ({shown} shown): images or their DICOM
          details may be incomplete.
        </Alert>
      )}
    </>
  );
};

/** The browser's next frame (a timer where frames are not available). */
const requestFrame = (callback: () => void) =>
  typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame(callback)
    : window.setTimeout(callback, 16);
const cancelFrame = (id: number) =>
  typeof window.cancelAnimationFrame === 'function'
    ? window.cancelAnimationFrame(id)
    : window.clearTimeout(id);

/** dwv's draw layers of `app` (none when it cannot tell). */
const drawLayersOf = (app: App) => {
  try {
    return app.getDrawLayers() ?? [];
  } catch {
    return [];
  }
};
/** A draw layer's Konva layer and its container (dwv `DrawLayer`). */
const konvaOf = (drawLayer: ReturnType<App['getDrawLayers']>[number]) => ({
  layer: drawLayer.getKonvaLayer() as unknown as GuardLayer,
  container: drawLayer.getKonvaStage?.()?.container?.() ?? null,
});
/**
 * Removes this viewer's label guards from its draw layers (unmount, a new
 * load): unguarded layers are hidden (`DicomViewer.labelGuard`).
 */
const releaseLabelGuards = (app: App) => {
  for (const drawLayer of drawLayersOf(app)) {
    try {
      const { layer, container } = konvaOf(drawLayer);
      detachLabelGuard(layer, container);
    } catch {
      // A layer dwv already disposed of.
    }
  }
};
/**
 * Repaints the draw layers now (their labels follow the policy again), in
 * the same task as the change: a value no longer verified is never shown
 * for another frame. A layer whose repaint or guard fails is concealed
 * (`redrawLabelGuard`).
 */
const redrawDrawLayers = (app: App) => {
  for (const drawLayer of drawLayersOf(app)) {
    try {
      const { layer, container } = konvaOf(drawLayer);
      redrawLabelGuard(layer, container);
    } catch {
      // A layer dwv already disposed of (its Konva layer is gone).
    }
  }
};
/** What the toolbar and labels show of a volume calibration (changes only). */
const volumeKey = (volume: VolumeCalibration) =>
  volume.status === 'verified'
    ? JSON.stringify([volume.status, volume.calibration, volume.sliceUids.size])
    : `${volume.status}:${volume.code}`;
const UNKNOWN_VOLUME: VolumeCalibration = { status: 'unavailable', code: 'notLoaded' };

/**
 * Frees everything dwv holds: `reset` only empties the display, so each
 * data (decoded volume) is removed with `abortLoad`, which also stops it
 * when still loading. Inputs dwv no longer tracks (after an early
 * `loadend`) may still be read, but cannot recreate removed data: dwv then
 * reports "Cannot find data to update" for them (a stale `error`).
 */
const releaseDwvData = (app: App) => {
  releaseLabelGuards(app);
  app.abortAllLoads();
  for (const dataId of app.getDataIds()) app.abortLoad(dataId);
  app.reset();
};

export const DicomViewer: FC<DicomViewerProps> = ({
  list = [],
  canLoadUrls,
  getRequestHeaders,
  urlBatchSize,
  isClean,
  onCurrentItemChange,
  toolbar,
  sidebarItemIcon,
  renderSidebar,
  leadingPanel,
  sidebarPlacement = 'beside',
  onLoadResult,
  renderContextActions,
  annotationHost: givenAnnotationHost,
}) => {
  /** The public viewer never stores anything, whatever it is given. */
  const annotationHost = isClean ? undefined : givenAnnotationHost;
  const annotationHostRef = useRef(annotationHost);
  annotationHostRef.current = annotationHost;
  /** The whole viewer (laid out over the page in focus mode). */
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** Everything the viewer shows (as high as its content). */
  const contentRef = useRef<HTMLDivElement | null>(null);
  /** The viewport (CSS size). */
  const viewportRef = useRef<HTMLDivElement | null>(null);
  /** Viewport height (CSS px) once measured (`fitViewportHeight`). */
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  const focusMode = useFocusMode(rootRef, () =>
    rootRef.current?.querySelector<HTMLElement>('[data-testid="focus-mode-toggle"]') ?? null
  );
  /** dwv's layer container (device pixels, scaled back by CSS). */
  const containerRef = useRef<HTMLDivElement | null>(null);
  const appRef = useRef<App>(null);
  const isMountedRef = useRef(false);
  /**
   * dwv has set up this App's keyboard shortcuts (its toolbox, on the first
   * view layer of a load) and the viewer is mounted: only then may they be
   * switched on (issue #82). Never for an App not set up yet or disposed.
   */
  const shortcutsLiveRef = useRef(false);
  /**
   * Which load a queued shortcut check belongs to: every reset (Clean, a
   * replacement) starts a new one, so a check of the previous load never
   * makes the shortcuts live (issue #82, F2).
   */
  const shortcutsLoadRef = useRef(0);
  const theme = useTheme();
  const matches = useMediaQuery(theme.breakpoints.down('sm'));
  const [layout, setLayout] = useState<HiDpiLayout | null>(null);
  const [loadedItemsMapping, setLoadedItemsMapping] = useState<
    Record<string, string>
  >({});
  const [loadedSlicesMapping, setLoadedSlicesMapping] = useState<
    Record<string, string>
  >({});
  const defaultSelectedTool = 'Select Tool';
  const [items, setItems] = useState<Item[]>([]);
  const [sliceCount, setSliceCount] = useState<number>(0);
  /** Presented errors only (`presentLoadError`), never dwv's raw messages. */
  const [loadErrorEvents, setLoadErrorEvents] = useState<DicomLoadError[]>([]);
  const [loadProgress, setLoadProgress] = useState(0);
  const [isLoadSuccessful, setIsLoadSuccessful] = useState(false);
  const [isShowDropbox, setIsShowDropbox] = useState(false);
  const [canScroll, setCanScroll] = useState(false);
  const [selectedTool, setSelectedTool] = useState(defaultSelectedTool);
  const [canWindowLevel, setCanWindowLevel] = useState(false);
  const [isDataLoaded, setIsDataLoaded] = useState(false);
  const [loadStateError, setLoadStateError] = useState<string | null>(null);
  const [currentMetaData, setCurrentMetaData] = useState<
    Record<string, DataElement>
  >({});
  /**
   * The measurement calibration of the loaded volume, as last published to
   * the toolbar (`DicomViewer.measurementPolicy`); undefined: nothing loaded.
   */
  const [volumeCalibration, setVolumeCalibration] = useState<VolumeCalibration>();
  const [currentImageId, setCurrentImageId] = useState<string | undefined>();
  /** What the current load stored or failed (`DicomViewer.loadAccount`). */
  const [loadAccount, setLoadAccount] = useState<LoadSummary | null>(null);
  const loadTrackerRef = useRef<LoadTracker | null>(null);
  /**
   * The DICOM header of each item dwv reported for the current load
   * (`loaditem`), copied before dwv merges it into the volume's metadata.
   */
  const instanceHeadersRef = useRef<InstanceHeader[]>([]);
  /**
   * The volume's calibration, verified from dwv and the load (`getVolume`):
   * recomputed when stale (`volumeStaleRef`, set by every load event).
   */
  const volumeRef = useRef<VolumeCalibration | null>(null);
  const volumeStaleRef = useRef(true);
  /**
   * dwv's slice UIDs of a data id, as last read (`showStack` or
   * `computeVolume`); cleared by every load event, so read once per change.
   */
  const sliceUidsRef = useRef<{ dataId: string; uids: (string | undefined)[] } | null>(null);
  /** What the toolbar and labels last showed (`publishVolume`). */
  const publishedVolumeKeyRef = useRef<string | undefined>(undefined);
  /** Inputs of the load about to start (read on its `loadstart`). */
  const loadInputsRef = useRef<readonly unknown[]>([]);
  /** With an annotation host: the running download of `list`. */
  const abortDownloadRef = useRef<(() => void) | null>(null);
  /** Its files by object URL (what dwv is given, and reports as source). */
  const downloadedRef = useRef<Map<unknown, DownloadedInput>>(new Map());
  /** Its failed requests, reported once dwv started the load. */
  const failedDownloadsRef = useRef<FailedInput[]>([]);
  /** The files dwv decoded, for the annotation host. */
  const loadedFilesRef = useRef<LoadedDicomFile[]>([]);
  /** dwv data id of the load the annotation host knows. */
  const hostedDataIdRef = useRef<string | undefined>(undefined);
  /**
   * What dwv reported and is not shown yet: published together, at most
   * once per frame (`reconcileFrameRef`), so a large stack completed after
   * dwv's early `loadend` is not re-read and re-rendered per slice.
   */
  const itemSourcesRef = useRef<Record<string, string>>({});
  const itemSourcesChangedRef = useRef(false);
  const pendingErrorsRef = useRef<DicomLoadError[]>([]);
  const reconcileFrameRef = useRef<number | null>(null);
  /** dwv data id of the load whose (possibly early) `loadend` came. */
  const endedDataIdRef = useRef<string | undefined>(undefined);
  /** dwv data id whose stack is set up in the viewer (tools, metadata). */
  const shownDataIdRef = useRef<string | undefined>(undefined);
  /**
   * dwv reported a position out of the volume (no image on screen) and no
   * valid slice since: re-reading the stack never takes a slice from dwv's
   * index then, only a valid `positionchange` does.
   */
  const invalidPositionRef = useRef(false);
  /**
   * dwv data id of the current load (from `loadstart`); events of another
   * load are stale. dwv never reuses data ids.
   */
  const activeDataIdRef = useRef<string | undefined>(undefined);
  const isCleanRef = useRef(isClean);
  isCleanRef.current = isClean;
  /**
   * Whether the view is dwv's fit (it follows the viewport when resized),
   * or zoom/pan the user set (kept on resize: `refitKeepingView`).
   */
  const followsFitRef = useRef(true);
  /** Container size dwv was last fitted to (none: not fitted yet). */
  const fittedSizeRef = useRef<ContainerSize | null>(null);
  /** The default image list (standalone viewer): expanded or collapsed. */
  const [isImageListExpanded, setIsImageListExpanded] = useState(true);
  const toggleImageList = useCallback(() => setIsImageListExpanded((value) => !value), []);
  /** Without a custom one, the default image list (not on small screens). */
  const showImageList = !renderSidebar && !matches && items.length > 0;
  /** Panels next to the viewport (without any: full width). */
  const panelsBeside =
    (!!renderSidebar || !!leadingPanel || showImageList) && sidebarPlacement === 'beside';

  const selectedToolRef = useRef(defaultSelectedTool);
  const onChangeTool = (tool: string) => {
    if (appRef.current) {
      setSelectedTool(tool);
      selectedToolRef.current = tool;
      if (DRAW_SHAPES.includes(tool as ViewerTool)) {
        appRef.current.setTool('Draw');
        appRef.current.setToolFeatures({ shapeName: tool });
        // dwv binds interaction to the active layer only, and the other
        // tools make the view layer active (below): back to the draw layer,
        // or drawings already made can no longer be selected, edited, moved
        // or deleted (Issue #68). None yet: the first drawing creates it.
        const lg = appRef.current.getActiveLayerGroup();
        const drawLayer = lg?.getDrawLayers()[0];
        if (lg && drawLayer) lg.setActiveLayerById(drawLayer.getId());
        return;
      }
      appRef.current.setTool(tool);
      const lg = appRef.current.getActiveLayerGroup();
      if (lg) {
        lg.setActiveLayer(0);
      }
    }
  };
  const canRunTool = (tool: string) => {
    switch (tool) {
      case 'Scroll':
        return canScroll;
      case 'WindowLevel':
        return canWindowLevel;
      case 'Ruler':
      case 'Rectangle':
        return !annotationHost || annotationHost.drawEnabled;
      default:
        return true;
    }
  };
  /** Fit to the viewport (zoom and pan reset). */
  const onReset = () => {
    if (appRef.current) {
      appRef.current.resetZoomPan();
      followsFitRef.current = true;
    }
  };
  /** One image pixel per device pixel, centred ("Actual pixels" 1:1). */
  const onActualPixels = () => {
    const app = appRef.current;
    const container = containerRef.current;
    const layerGroup = app?.getActiveLayerGroup();
    const viewLayer = layerGroup?.getBaseViewLayer();
    if (!app || !container || !layerGroup || !viewLayer) return;
    const viewController = viewLayer.getViewController();
    const size = viewController.getImageSize();
    const spacing = viewController.get2DSpacing();
    const width = container.offsetWidth;
    const height = container.offsetHeight;
    const zoom = actualPixelsZoom(width, height, {
      columns: size.get(0),
      rows: size.get(1),
      columnSpacing: spacing.x,
      rowSpacing: spacing.y,
    });
    if (zoom === null) return;
    app.resetZoomPan();
    const planePos = viewLayer.displayToMainPlanePos(
      new Point2D(width / 2, height / 2)
    );
    layerGroup.addScale(
      zoom - 1,
      viewController.getPlanePositionFromPlanePoint(planePos)
    );
    layerGroup.draw();
  };
  /**
   * Removes the loaded (or still loading) data. Events of an aborted load
   * that arrive later are ignored (`isStaleLoadEvent`).
   */
  const cancelReconcile = () => {
    if (reconcileFrameRef.current === null) return;
    cancelFrame(reconcileFrameRef.current);
    reconcileFrameRef.current = null;
  };
  /** Forgets everything the current load reported but not yet shown. */
  const forgetLoad = () => {
    cancelReconcile();
    loadTrackerRef.current = null;
    instanceHeadersRef.current = [];
    volumeRef.current = null;
    volumeStaleRef.current = true;
    sliceUidsRef.current = null;
    publishedVolumeKeyRef.current = undefined;
    endedDataIdRef.current = undefined;
    itemSourcesRef.current = {};
    itemSourcesChangedRef.current = false;
    pendingErrorsRef.current = [];
    shownDataIdRef.current = undefined;
    invalidPositionRef.current = false;
    releaseDownload();
  };
  /** Stops the download of `list` and frees what dwv no longer needs of it. */
  const releaseDownload = () => {
    abortDownloadRef.current?.();
    abortDownloadRef.current = null;
    for (const { objectUrl } of downloadedRef.current.values()) URL.revokeObjectURL(objectUrl);
    downloadedRef.current = new Map();
    failedDownloadsRef.current = [];
    loadedFilesRef.current = [];
  };
  /** The annotation host forgets the load before dwv removes it. */
  const releaseHost = () => {
    hostedDataIdRef.current = undefined;
    annotationHostRef.current?.onRelease();
  };
  const resetViewer = () => {
    releaseHost();
    // Set first: aborting emits events of the old load synchronously too.
    activeDataIdRef.current = REPLACED_LOAD;
    forgetLoad();
    // At once: no measurement dialog outlives its load (Clean, a new one).
    closeMeasurement();
    // No data, no shortcuts (issue #82): dwv's reset keeps its window
    // listener; a hold ending now must not switch it on. On again when dwv
    // sets them up for the next load (`viewlayeradd`).
    shortcutsLiveRef.current = false;
    shortcutsLoadRef.current += 1;
    appRef.current?.getToolboxController()?.enableShortcuts(false);
    if (appRef.current) releaseDwvData(appRef.current);
    followsFitRef.current = true;
    setLoadAccount(null);
    setItems([]);
    setSliceCount(0);
    setLoadProgress(0);
    setIsLoadSuccessful(false);
    setCurrentImageId(undefined);
    setCurrentMetaData({});
    setVolumeCalibration(undefined);
    setIsDataLoaded(false);
    setLoadStateError(null);
    setCanWindowLevel(false);
    setSelectedTool(defaultSelectedTool);
    selectedToolRef.current = defaultSelectedTool;
    setCanScroll(false);
    setLoadedSlicesMapping({});
    setLoadedItemsMapping({});
    setLoadErrorEvents([]);
  };
  const onClean = () => {
    resetViewer();
    setIsShowDropbox(true);
  };
  /**
   * One local stack (standalone mode). The previous one is removed first,
   * so two loads never mix; Clean, or a failed load, shows the import again.
   */
  const onLoadFiles = (files: File[]) => {
    const app = appRef.current;
    if (!app) return;
    resetViewer();
    setIsShowDropbox(false);
    loadInputsRef.current = files;
    try {
      app.loadFiles(files);
    } catch {
      // e.g. no dwv loader for the files: nothing will be loaded.
      setLoadStateError(LOCAL_LOAD_FAILED);
      setIsShowDropbox(true);
    }
  };
  // Stable: memoised slice rows receive it. Only a request: nothing loaded
  // yet (no view layer) or an index out of the volume changes nothing, and
  // the slice on screen is still only what dwv reports (positionchange).
  const jumpTo = useCallback((i: number) => {
    // dwv's bounds check lets a NaN index through.
    if (!Number.isInteger(i) || i < 0) return;
    const lg = appRef.current?.getActiveLayerGroup();
    // A drawing tool keeps the draw layer active: move the group's image.
    const vl = lg?.getActiveViewLayer() ?? lg?.getBaseViewLayer();
    if (vl) {
      const vc = vl.getViewController();
      // Beyond the volume dwv would show no image at all (valid: false).
      if (i >= vc.getImageSize().get(2)) return;
      const vals = vc.getCurrentIndex().getValues();
      vals[2] = i;
      vc.setCurrentIndex(new Index(vals), false);
    }
  }, []);

  /**
   * The slice on screen now, from dwv itself (never from React state, which
   * may not have caught up with dwv's last event): the current load's
   * shown stack, a valid position inside it and its SOP Instance UID.
   * Null when any is missing.
   */
  const getDisplayedImage = useCallback(() => {
    const app = appRef.current;
    const dataId = shownDataIdRef.current;
    if (!app || !dataId || activeDataIdRef.current !== dataId || invalidPositionRef.current) {
      return null;
    }
    const image = app.getData(dataId)?.image;
    const vc = app.getViewLayersByDataId(dataId)?.[0]?.getViewController();
    if (!image || !vc) return null;
    const loadedCount = image.getGeometry().getSize().get(2);
    const vals = vc.getCurrentIndex().getValues();
    const index = vals[2];
    if (!Number.isInteger(index) || index < 0 || index >= loadedCount) return null;
    const imageUid = image.getImageUid(new Index(vals));
    return imageUid ? { imageUid, index, loadedCount } : null;
  }, []);
  /** That slice with the entry this load reported for its UID. */
  const getShownSlice = useCallback((): DicomShownSlice | null => {
    const shown = getDisplayedImage();
    const source = shown ? itemSourcesRef.current[shown.imageUid] : undefined;
    return shown && source ? { ...shown, source } : null;
  }, [getDisplayedImage]);

  /** The SOP Instance UIDs of a stack's slices, read from dwv once per load event. */
  const readSliceUids = useCallback((app: App, dataId: string): (string | undefined)[] => {
    const cached = sliceUidsRef.current;
    if (cached && cached.dataId === dataId) return cached.uids;
    const uids: (string | undefined)[] = [];
    const image = app.getData(dataId)?.image;
    const vc = app.getViewLayersByDataId(dataId)?.[0]?.getViewController();
    if (image && vc) {
      const vals = vc.getCurrentIndex().getValues();
      const count = image.getGeometry().getSize().get(2);
      for (let i = 0; i < count; i++) {
        const idxVals = [...vals];
        idxVals[2] = i;
        uids.push(image.getImageUid(new Index(idxVals)));
      }
      sliceUidsRef.current = { dataId, uids };
    }
    return uids;
  }, []);

  /**
   * The current load's volume calibration, verified now from dwv (its
   * slices, spacing and unit), the load account and each item's own header
   * (`DicomViewer.measurementPolicy`). Unavailable when anything cannot be
   * read.
   */
  const computeVolume = useCallback((): VolumeCalibration => {
    const app = appRef.current;
    const dataId = activeDataIdRef.current;
    const tracker = loadTrackerRef.current;
    if (!app || !dataId || dataId === REPLACED_LOAD || !tracker || tracker.dataId !== dataId) {
      return { status: 'unavailable', code: 'noImages' };
    }
    try {
      const vc = app.getViewLayersByDataId(dataId)?.[0]?.getViewController();
      const sliceUids = readSliceUids(app, dataId);
      return verifyVolume({
        load: tracker.summary(),
        instances: instanceHeadersRef.current,
        sliceUids,
        dwvSpacing: vc?.get2DSpacing(),
        dwvLengthUnit: vc?.getLengthUnit(),
      });
    } catch {
      return { status: 'unavailable', code: 'notVerified' };
    }
  }, [readSliceUids]);
  /** `computeVolume`, again only after a load event made it stale. */
  const getVolume = useCallback((): VolumeCalibration => {
    if (volumeStaleRef.current || !volumeRef.current) {
      volumeRef.current = computeVolume();
      volumeStaleRef.current = false;
    }
    return volumeRef.current;
  }, [computeVolume]);

  /** An open request for context actions (one at a time). */
  const [contextRequest, setContextRequest] = useState<{
    id: number;
    anchorPosition: { top: number; left: number };
    slice: DicomShownSlice | null;
  } | null>(null);
  const contextRequestIdRef = useRef(0);
  const hasContextActions = !!renderContextActions;
  /** Closes the open request; with `id`, only if it is that request. */
  const closeContextActions = useCallback((id?: number) => {
    setContextRequest((request) => (id === undefined || request?.id === id ? null : request));
  }, []);
  // dwv's keyboard shortcuts listen on the window, before the menu (issue
  // #82): off from the request (taken here, synchronously) until the menu
  // is gone, however it ends (closed, another slice, a load, unmount).
  const holdMenuShortcuts = useViewerShortcutHold(!!contextRequest);
  const openContextActions = (anchorPosition: { top: number; left: number }) => {
    holdMenuShortcuts();
    contextRequestIdRef.current += 1;
    setContextRequest({
      id: contextRequestIdRef.current,
      anchorPosition,
      slice: getShownSlice(),
    });
  };
  const viewportCentre = () => {
    const rect = viewportRef.current?.getBoundingClientRect();
    return rect
      ? { top: rect.top + rect.height / 2, left: rect.left + rect.width / 2 }
      : { top: 0, left: 0 };
  };
  const onViewportContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    // No actions (e.g. the standalone viewer): the browser's own menu.
    if (!hasContextActions) return;
    // A long press on a touch screen is dwv's (touch tools), not a request.
    if ((event.nativeEvent as PointerEvent).pointerType === 'touch') return;
    event.preventDefault();
    // From the keyboard (no pointer position): the viewport's centre.
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    openContextActions(
      fromKeyboard ? viewportCentre() : { top: event.clientY, left: event.clientX }
    );
  };
  const onViewportKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!hasContextActions) return;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      openContextActions(viewportCentre());
    }
  };
  // Only ever about the slice it was requested on: closed once the viewer
  // reports another slice (or none) on screen. (Reporting the requested
  // slice itself, e.g. dwv's event handled after the request, keeps it.)
  useEffect(() => {
    setContextRequest((request) =>
      request && request.slice?.imageUid === currentImageId ? request : null
    );
  }, [currentImageId]);

  /**
   * The open measurement dialog (dwv's double click on a drawing): the
   * annotation, dwv's save callback, the load it was opened in and the
   * label expression it had then. The ref is the same, updated at once
   * (a save or dwv event never acts on a request that was closed). The
   * dialog's Close and Save name their request: a stale one (of a dialog
   * replaced since) never closes or saves the newer one.
   */
  const [measurementRequest, setMeasurementRequest] = useState<MeasurementRequest | null>(null);
  const measurementRequestRef = useRef<MeasurementRequest | null>(null);
  const measurementRequestIdRef = useRef(0);
  /** Re-reads the open measurement after dwv changed the annotation. */
  const [, setMeasurementRevision] = useState(0);
  /** Closes the open request; with `id`, only if it is that request. */
  const closeMeasurement = useCallback((id?: number) => {
    if (id !== undefined && measurementRequestRef.current?.id !== id) return;
    measurementRequestRef.current = null;
    setMeasurementRequest(null);
  }, []);
  /** Whether the annotation is in this viewer's own current dwv data. */
  const ownsAnnotation = useCallback((annotation: Annotation) => {
    const app = appRef.current;
    if (!app || !isMountedRef.current) return false;
    return app
      .getDataIds()
      .some((dataId) => !!app.getData(dataId)?.annotationGroup?.getList().includes(annotation));
  }, []);
  /**
   * The calibration the dialog's annotation is measured in: the volume's,
   * while the annotated image is on screen (a valid position of the stack
   * shown, in the load the dialog was opened in, the slice it was opened
   * on); otherwise unavailable.
   */
  const getAnnotatedVolume = (request: MeasurementRequest): VolumeCalibration => {
    const app = appRef.current;
    const dataId = shownDataIdRef.current;
    if (
      !app ||
      !isMountedRef.current ||
      !dataId ||
      dataId !== request.dataId ||
      activeDataIdRef.current !== dataId
    ) {
      return UNKNOWN_VOLUME;
    }
    const imageUid = request.annotation.referencedSopInstanceUID;
    if (!imageUid || imageUid !== request.imageUid) return UNKNOWN_VOLUME;
    if (getDisplayedImage()?.imageUid !== imageUid) return UNKNOWN_VOLUME;
    if (!app.getData(dataId)?.image?.includesImageUid(imageUid)) return UNKNOWN_VOLUME;
    return getVolume();
  };
  /**
   * The only change the dialog makes: a changed label, saved explicitly,
   * through dwv's own callback (one undo step, from the label dwv saw when
   * the dialog opened). Only for the open request `id`, checked again now:
   * its annotation still in this viewer's current data, with the label it
   * was opened with, on the slice still on screen (valid, of the same load).
   */
  const saveMeasurementLabel = (id: number, labelExpression: string) => {
    const request = measurementRequestRef.current;
    if (!request || request.id !== id) return;
    closeMeasurement(id);
    const { annotation } = request;
    if (
      !isMountedRef.current ||
      labelExpression === request.labelExpression ||
      annotation.textExpr !== request.labelExpression ||
      !request.dataId ||
      !request.imageUid ||
      shownDataIdRef.current !== request.dataId ||
      activeDataIdRef.current !== request.dataId ||
      annotation.referencedSopInstanceUID !== request.imageUid ||
      getDisplayedImage()?.imageUid !== request.imageUid ||
      !appRef.current?.getData(request.dataId)?.image?.includesImageUid(request.imageUid) ||
      !ownsAnnotation(annotation)
    ) {
      return;
    }
    // dwv's callback reads the new expression from the annotation.
    annotation.textExpr = labelExpression;
    try {
      request.onSave(annotation);
    } catch (error) {
      annotation.textExpr = request.labelExpression;
      throw error;
    }
  };
  // dwv's keyboard shortcuts listen on the window, before any dialog:
  // off while the dialog is open (Delete would remove the drawing, Ctrl+Z
  // undo, Ctrl+Shift+arrows change the slice), taken when dwv requests it.
  const holdDialogShortcuts = useViewerShortcutHold(!!measurementRequest);

  // And with the load (Clean, a replacement).
  useEffect(() => {
    setContextRequest(null);
    closeMeasurement();
  }, [isDataLoaded, closeMeasurement]);
  // dwv 0.35 takes every mouse button for the primary one: a right click
  // would pan, change the window/level, scroll, or start, select or move a
  // drawing. With context actions the right button only requests them:
  // stopped at the viewport before dwv's (and Konva's) own listeners, the
  // left button untouched. Without them nothing changes.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!hasContextActions || !viewport) return;
    const stopRightButton = (event: MouseEvent) => {
      if (event.button === 2) event.stopPropagation();
    };
    const names = ['mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'pointerdown', 'pointerup'];
    for (const name of names) viewport.addEventListener(name, stopRightButton as EventListener, true);
    return () => {
      for (const name of names) {
        viewport.removeEventListener(name, stopRightButton as EventListener, true);
      }
    };
  }, [hasContextActions]);

  // High-DPI container: sized before dwv first fits the image, and on
  // every viewport resize or pixel-ratio change.
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const coarse =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(any-pointer: coarse)').matches;
    const update = () => {
      const ratio = effectivePixelRatio(window.devicePixelRatio, coarse);
      drawStylePixelRatio = ratio;
      setLayout(hiDpiLayout(viewport.clientWidth, viewport.clientHeight, ratio));
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);

  // The viewport takes the height the rest of the viewer leaves in the
  // window (Issue #69): measured from the actual layout, so load and error
  // messages and a wrapped toolbar are accounted for, again whenever the
  // viewer or the window is resized (focus mode included).
  useLayoutEffect(() => {
    const root = rootRef.current;
    const content = contentRef.current;
    const viewport = viewportRef.current;
    if (!root || !content || !viewport) return;
    const update = () => {
      // From the viewer's top (focus mode: its padding included).
      const above = viewport.getBoundingClientRect().top - root.getBoundingClientRect().top;
      setViewportHeight(fitViewportHeight(window.innerHeight, above));
    };
    update();
    window.addEventListener('resize', update);
    if (typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', update);
    }
    // The content changes size with anything above the viewport (also in
    // focus mode, where the viewer itself keeps the window's size).
    const observer = new ResizeObserver(update);
    observer.observe(content);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [focusMode.isFocus]);

  // dwv reads the container size when it fits: refit after a change. The
  // fit follows the viewport. In both viewers, zoom/pan the user set (e.g.
  // "Actual pixels") keeps its magnification and centre (Issues #57, #69):
  // panels collapsed, the window resized or focus mode toggled.
  useEffect(() => {
    const app = appRef.current;
    if (!isDataLoaded) fittedSizeRef.current = null;
    if (!layout || !isDataLoaded || !app) return;
    const previous = fittedSizeRef.current;
    const next = { width: layout.width, height: layout.height };
    fittedSizeRef.current = next;
    // (dwv's fit emits no zoom/pan events; keeping the view does, but only
    // runs once the view no longer follows the fit.)
    if (followsFitRef.current || !previous) app.fitToContainer();
    else refitKeepingView(app, previous, next);
  }, [layout, isDataLoaded]);

  useEffect(() => {
    isMountedRef.current = true;
    if (appRef.current) {
      // StrictMode's remount of the same App (development): its shortcuts
      // stay off (the first cleanup switched them off and freed its data)
      // until dwv sets them up again on the next load.
      const kept = appRef.current;
      return () => {
        releaseHost();
        releaseDownload();
        isMountedRef.current = false;
        shortcutsLiveRef.current = false;
        kept.getToolboxController()?.enableShortcuts(false);
      };
    }

    const app = new App();
    const viewConfig0 = new ViewConfig(containerRef?.current?.id ?? '');
    const viewConfigs = { '*': [viewConfig0] };
    const options = new AppOptions(viewConfigs);
    options.tools = dwvTools;
    app.init(options);

    // Draw layers render at one canvas pixel per device pixel already
    // (high-DPI container): no extra Konva pixel ratio on top of it.
    const konva = (window as { Konva?: { pixelRatio: number } }).Konva;
    if (konva) konva.pixelRatio = 1;
    scaleDrawStyles(app.getStyle() as DwvStyle | undefined);

    /**
     * What dwv's image of a load holds (all frames): tells whether an input
     * was stored before dwv reported an error for it.
     */
    const storedSize = (dataId: unknown) =>
      app.getData(`${dataId}`)?.image?.getGeometry().getSize().getTotalSize() ?? 0;

    /**
     * Puts the stack dwv holds now into the viewer: slice count and slice
     * UIDs every time (slices can still be appended after dwv's `loadend`),
     * tools and the "loaded" state once per load. False when dwv has
     * nothing to show (yet).
     */
    const showStack = (dataId: string) => {
      const image = app.getData(dataId)?.image;
      const vc = app.getViewLayersByDataId(dataId)?.[0]?.getViewController();
      if (!image || !vc) return false;

      // (The tags table only: measurements never read the merged metadata.)
      const metaRoot = app.getMetaData(dataId);
      if (metaRoot) setCurrentMetaData(metaRoot);
      const vals = vc.getCurrentIndex().getValues();
      const sliceCount = image.getGeometry().getSize().get(2);
      const _loadedSlicesMapping: typeof loadedSlicesMapping = {};
      for (let i = 0; i < sliceCount; i++) {
        const idxVals = [...vals];
        idxVals[2] = i;
        _loadedSlicesMapping[i] = image.getImageUid(new Index(idxVals));
      }
      sliceUidsRef.current = { dataId, uids: Object.values(_loadedSlicesMapping) };
      setLoadedSlicesMapping(_loadedSlicesMapping);
      setSliceCount(sliceCount);
      // The slice on screen is dwv's own position, every time: dwv picks the
      // first one itself (before every slice arrived) without a
      // `positionchange`, and slices added later can be sorted in before it.
      // Never the first or last slice assumed: the Series review votes on it.
      // None while dwv shows no image (a position out of the volume).
      const shown = vals[2];
      setCurrentImageId(
        !invalidPositionRef.current && Number.isInteger(shown) && shown >= 0 && shown < sliceCount
          ? _loadedSlicesMapping[shown]
          : undefined
      );
      if (shownDataIdRef.current === dataId) return true;

      shownDataIdRef.current = dataId;
      // dwv shows a new stack fitted.
      followsFitRef.current = true;
      setLoadStateError(null);
      const canScroll = vc.canScroll();
      if (vc.isMonochrome()) setCanWindowLevel(true);
      if (canScroll) setCanScroll(true);
      onChangeTool(canScroll ? 'Scroll' : 'ZoomAndPan');
      setIsShowDropbox(sliceCount === 0);
      setIsDataLoaded(true);
      return true;
    };

    /**
     * After dwv's `loadend` (possibly too early) and after later changes:
     * shows the stack, or reports a failure once every input was accounted
     * for.
     */
    const settle = (dataId: string) => {
      if (!isMountedRef.current || isStaleLoadEvent(activeDataIdRef.current, { dataid: dataId })) {
        return;
      }
      if (showStack(dataId)) return;
      // dwv's loadend came early: inputs may still be added.
      if (loadTrackerRef.current && !loadTrackerRef.current.summary().settled) return;
      // Never report a stack as loaded if it cannot be shown: Complete
      // Review requires a verified rendered stack.
      setLoadStateError(LOAD_NOT_DISPLAYED);
      setIsDataLoaded(false);
      setIsLoadSuccessful(false);
      setSliceCount(0);
      setLoadedSlicesMapping({});
      setCurrentImageId(undefined);
      // Standalone: back to the imported Series list (Clean needs data).
      if (isCleanRef.current) setIsShowDropbox(true);
    };

    /**
     * Shows a changed volume calibration: in the toolbar, and on the labels
     * (repainted; each label reads the policy when painted anyway).
     */
    const publishVolume = () => {
      const volume = getVolume();
      const key = volumeKey(volume);
      if (key === publishedVolumeKeyRef.current) return;
      publishedVolumeKeyRef.current = key;
      setVolumeCalibration(volume);
      redrawDrawLayers(app);
      if (hostedDataIdRef.current !== undefined) annotationHostRef.current?.onVolumeChange();
    };
    /** Tells the annotation host about a load once all of it is accounted for. */
    const publishToHost = () => {
      const host = annotationHostRef.current;
      const dataId = shownDataIdRef.current;
      if (
        !host ||
        !dataId ||
        hostedDataIdRef.current === dataId ||
        activeDataIdRef.current !== dataId ||
        !loadTrackerRef.current?.summary().settled ||
        !loadTrackerRef.current.summary().ended
      ) {
        return;
      }
      hostedDataIdRef.current = dataId;
      const isCurrent = () =>
        isMountedRef.current &&
        activeDataIdRef.current === dataId &&
        hostedDataIdRef.current === dataId;
      const sliceIndexOf = (imageUid: string) => {
        if (!isCurrent()) return null;
        const uids = readSliceUids(app, dataId);
        const index = uids.indexOf(imageUid);
        return index >= 0 && uids.lastIndexOf(imageUid) === index ? index : null;
      };
      const shownImageUid = () => (isCurrent() ? getDisplayedImage()?.imageUid : undefined);
      host.onLoad({
        app,
        dwv,
        dataId,
        divId: viewConfig0.divId,
        files: [...loadedFilesRef.current],
        getVolume,
        isCurrent,
        sliceIndexOf,
        shownImageUid,
        showImage: (imageUid) => {
          const index = sliceIndexOf(imageUid);
          if (index === null) return false;
          jumpTo(index);
          // What dwv shows now, never what was asked for.
          return shownImageUid() === imageUid;
        },
        refreshTool: () => {
          if (VIEWER_TOOLS.includes(selectedToolRef.current as ViewerTool))
            onChangeTool(selectedToolRef.current);
        },
      });
    };
    /** A load event: the volume's calibration is verified again. */
    const volumeChanged = () => {
      volumeStaleRef.current = true;
      sliceUidsRef.current = null;
    };

    /**
     * Publishes what dwv reported since the last time, at once (one React
     * render), and once dwv's `loadend` came re-reads its stack. Reads the
     * refs when it runs: after Clean, a replacement or unmount there is
     * nothing (left) to publish, and it holds no dwv data itself.
     */
    const reconcile = () => {
      reconcileFrameRef.current = null;
      if (!isMountedRef.current) return;
      if (itemSourcesChangedRef.current) {
        itemSourcesChangedRef.current = false;
        setLoadedItemsMapping({ ...itemSourcesRef.current });
      }
      const errors = pendingErrorsRef.current;
      if (errors.length) {
        pendingErrorsRef.current = [];
        setLoadErrorEvents((state) => [...state, ...errors]);
      }
      if (loadTrackerRef.current) setLoadAccount(loadTrackerRef.current.summary());
      if (endedDataIdRef.current !== undefined) settle(endedDataIdRef.current);
      // After the stack was re-read (its slice UIDs are read once).
      publishVolume();
      publishToHost();
    };
    /** At most one reconciliation per frame, however many events come. */
    const scheduleReconcile = () => {
      if (reconcileFrameRef.current === null) {
        reconcileFrameRef.current = requestFrame(reconcile);
      }
    };

    app.addEventListener('loadstart', (event: { dataid?: unknown }) => {
      if (event?.dataid === undefined) return;
      const dataId = `${event.dataid}`;
      // A measurement dialog is never about the stack being replaced.
      closeMeasurement();
      activeDataIdRef.current = dataId;
      shownDataIdRef.current = undefined;
      invalidPositionRef.current = false;
      endedDataIdRef.current = undefined;
      loadTrackerRef.current = createLoadTracker(dataId, loadInputsRef.current);
      instanceHeadersRef.current = [];
      volumeChanged();
      setLoadAccount(loadTrackerRef.current.summary());
      // "Verifying calibration…" at once (the old volume's labels with it).
      publishVolume();
      // Files that could not be downloaded: failed inputs of this load.
      for (const failed of failedDownloadsRef.current.splice(0))
        onLoadFailure({ ...failed, dataid: dataId });
    });
    app.addEventListener('loadend', (event: DicomLoadEndEvent) => {
      // An in-flight load can finish while this viewer is being removed,
      // or after it was replaced by another Series.
      if (!isMountedRef.current || isStaleLoadEvent(activeDataIdRef.current, event)) return;
      loadTrackerRef.current?.ended();
      volumeChanged();
      endedDataIdRef.current = `${event.dataid}`;
      // The (first) stack is shown right away.
      cancelReconcile();
      reconcile();
    });
    // A slice is in the image only once dwv stored it (`loaditem` comes
    // before dwv tries to append it). Shown in the next frame: after dwv's
    // own handling (it stores the first slice, then renders it).
    const onDataChange = (event: { dataid?: unknown }) => {
      if (!isMountedRef.current || isStaleLoadEvent(activeDataIdRef.current, event)) return;
      loadTrackerRef.current?.stored();
      volumeChanged();
      scheduleReconcile();
    };
    app.addEventListener('dataadd', onDataChange);
    app.addEventListener('dataupdate', onDataChange);

    // dwv keeps reading the files it no longer tracks after an early
    // loadend (they cannot be aborted): their progress, with the old data
    // id, can come after Clean or a replacement.
    app.addEventListener('loadprogress', (event: DicomLoadProgressEvent) => {
      if (!isMountedRef.current || isStaleLoadEvent(activeDataIdRef.current, event)) return;
      // Decoding follows the download, when there was one.
      setLoadProgress(
        downloadedRef.current.size
          ? DOWNLOAD_PROGRESS + (event.loaded * (100 - DOWNLOAD_PROGRESS)) / 100
          : event.loaded
      );
    });
    app.addEventListener('load', (event: unknown) => {
      if (!isMountedRef.current || isStaleLoadEvent(activeDataIdRef.current, event)) return;
      setIsLoadSuccessful(true);
    });
    app.addEventListener(
      'positionchange',
      (event: DicomPositionChangeEvent) => {
        // dwv also fires it without `data` (e.g. when a drawing starts):
        // throwing here would abort dwv's event dispatch (and the drawing).
        // A removed stack's layers are unbound by dwv, and between Clean (or
        // a replacement) and the next load nothing is shown; a slice change
        // of a replaced load (its data id) is never the slice on screen.
        if (
          !isMountedRef.current ||
          activeDataIdRef.current === REPLACED_LOAD ||
          isStaleLoadEvent(activeDataIdRef.current, event)
        ) {
          return;
        }
        // Out of the volume: no image on screen, so none to vote on (the
        // draw layer's own events, without an image, are always valid).
        // A measurement is only about the slice it was opened on: closed on
        // another slice or none (the draw layer's events keep it).
        if (event.valid === false) {
          invalidPositionRef.current = true;
          setCurrentImageId(undefined);
          closeMeasurement();
          return;
        }
        const imageUid = event.data?.imageUid;
        if (imageUid) {
          invalidPositionRef.current = false;
          setCurrentImageId(imageUid);
          const request = measurementRequestRef.current;
          if (request && request.imageUid !== imageUid) closeMeasurement();
        }
      }
    );
    // The file of each image UID (the item may still fail to be appended).
    app.addEventListener('loaditem', (event: DicomLoadItemEvent) => {
      if (!isMountedRef.current || isStaleLoadEvent(activeDataIdRef.current, event)) return;
      loadTrackerRef.current?.item(event.source, storedSize(event.dataid));
      // This item's own header, before dwv merges it (it loses the tags of
      // slices with duplicate or missing Instance Numbers there).
      const header = snapshotInstanceHeader(event.data);
      instanceHeadersRef.current.push(header);
      volumeChanged();
      scheduleReconcile();
      let name = '';
      const downloaded = downloadedRef.current.get(event.source);
      if (downloaded) {
        name = downloaded.source;
        loadedFilesRef.current.push({ source: name, header, sha256: downloaded.sha256 });
        // Read and decoded: dwv needs the file no more.
        URL.revokeObjectURL(downloaded.objectUrl);
      } else if (typeof event.source === 'string') {
        name = event.source;
      } else {
        if (event.source instanceof File) {
          name = event.source.name;
        }
      }
      const uid = getImageUid(event.data);
      if (uid) {
        itemSourcesRef.current[uid] = name;
        itemSourcesChangedRef.current = true;
        scheduleReconcile();
      }
    });
    // dwv 0.35 fires load failures as `error` and `abort` (its App sets
    // these types; there are no `loaderror` / `loadabort` events). Each
    // failed input comes with its source; an error without one is dwv
    // giving up on the whole load (e.g. no loader for the files). An error
    // can also come after dwv stored the image (metadata merge).
    const onLoadFailure = (event: DicomLoadErrorEvent) => {
      if (!isMountedRef.current || isStaleLoadEvent(activeDataIdRef.current, event)) return;
      const tracker = loadTrackerRef.current;
      if (tracker && event.source === undefined) tracker.failedAll();
      else tracker?.failed(event.source, storedSize(event.dataid));
      volumeChanged();
      // A failure after the volume was verified: unavailable at once.
      if (volumeRef.current?.status === 'verified') publishVolume();
      // Kept only as presented: dwv's message can carry patient details.
      pendingErrorsRef.current.push(presentLoadError(event, loadInputsRef.current));
      scheduleReconcile();
    };
    app.addEventListener('error', onLoadFailure);
    // dwv sets up (and switches on) its keyboard shortcuts itself on the
    // first view layer of each load (`toolboxController.init()`, right after
    // this event, in the same call): after it, at once, they are live for
    // this viewer, and off again while a dialog or menu holds them (issue
    // #82). Never for a disposed viewer, a replaced App, or a load reset
    // since (Clean, a replacement: F2).
    app.addEventListener('viewlayeradd', () => {
      const load = shortcutsLoadRef.current;
      queueMicrotask(() => {
        if (!isMountedRef.current || appRef.current !== app || shortcutsLoadRef.current !== load) return;
        shortcutsLiveRef.current = true;
        if (areViewerShortcutsSuspended()) app.getToolboxController()?.enableShortcuts(false);
      });
    });
    app.addEventListener('abort', onLoadFailure);
    app.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!isMountedRef.current) return;
      // dwv's own undo and redo keys: not past a saved version the user took.
      const host = annotationHostRef.current;
      if (host && event.ctrlKey && !event.shiftKey) {
        if (event.key === 'z' && !host.canUndo()) return;
        if (event.key === 'y' && !host.canRedo()) return;
      }
      app.defaultOnKeydown(event);
    });
    // Zoom or pan by a tool (or "Actual pixels"): kept on resize.
    const onViewChange = () => {
      followsFitRef.current = false;
    };
    app.addEventListener('zoomchange', onViewChange);
    app.addEventListener('offsetchange', onViewChange);
    /**
     * The calibration a draw layer's drawings are measured in: the volume's
     * when the layer belongs to the stack on screen (its reference view
     * layer is one of that stack's), otherwise unavailable.
     */
    const volumeOfDrawLayer = (
      drawLayer: ReturnType<App['getDrawLayers']>[number]
    ): VolumeCalibration => {
      const dataId = shownDataIdRef.current;
      if (!isMountedRef.current || !dataId || activeDataIdRef.current !== dataId) {
        return UNKNOWN_VOLUME;
      }
      const referenceId = drawLayer.getReferenceLayerId();
      const ownImage = (app.getViewLayersByDataId(dataId) ?? []).some(
        (viewLayer) => viewLayer.getId() === referenceId
      );
      return ownImage ? getVolume() : UNKNOWN_VOLUME;
    };
    /**
     * The label text of a drawing of `drawLayer` (its own data: this
     * viewer's annotations only), from the one measurement policy.
     * Undefined: no annotation yet (a drawing still being drawn).
     */
    const labelResolver =
      (drawLayer: ReturnType<App['getDrawLayers']>[number]) =>
      (groupId: string, kind: MeasurementKind) => {
        const annotation = app.getData(drawLayer.getDataId())?.annotationGroup?.find(groupId);
        if (!annotation) return undefined;
        const readout = readMeasurement(annotation, volumeOfDrawLayer(drawLayer));
        // Not the measurement of its group's shape: not dwv's Ruler / Rectangle.
        if (readout.kind !== kind) return UNAVAILABLE_TEXT;
        return canvasLabelText(readout, parseLabelExpression(annotation.textExpr, kind));
      };
    // dwv adds a draw layer on the first drawing of a stack (and for data
    // with annotations). Each of this viewer's draw layers:
    // - draws the Ruler as a thin line, without perpendicular end ticks over
    //   the edges of what is measured (Issue #68);
    // - shows measurement labels only through the policy (Issue #80): the
    //   guard is attached, the layer repainted and only then shown.
    app.addEventListener('drawlayeradd', () => {
      for (const drawLayer of drawLayersOf(app)) {
        try {
          keepRulerEndTicksHidden(drawLayer.getKonvaLayer());
        } catch {
          // Ticks shown: dwv's own drawing, not a measurement.
        }
        try {
          const { layer, container } = konvaOf(drawLayer);
          attachLabelGuard(layer, labelResolver(drawLayer), container);
        } catch {
          // The layer stays hidden (never shown unguarded).
        }
      }
    });
    // The drawing of an open measurement dialog: removed (deleted, its
    // creation undone) closes the dialog; changed (anchors, label) shows
    // the measurement again.
    app.addEventListener('annotationremove', (event: { data?: unknown }) => {
      const request = measurementRequestRef.current;
      if (isMountedRef.current && request && event?.data === request.annotation) {
        closeMeasurement();
      }
    });
    app.addEventListener('annotationupdate', (event: { data?: unknown }) => {
      const request = measurementRequestRef.current;
      if (isMountedRef.current && request && event?.data === request.annotation) {
        setMeasurementRevision((revision) => revision + 1);
      }
    });
    // No `app.onResize` on window resizes: the viewport's resize (window
    // resizes included) refits through the layout above, which keeps the
    // user's zoom/pan.

    /**
     * With an annotation host: downloads and hashes the files, then hands
     * exactly those bytes to dwv's own URL loader (`hashedDownload`).
     */
    const loadHashed = async (urls: string[], headers: Record<string, string>) => {
      const download = downloadHashed({
        urls,
        headers,
        batchSize: urlBatchSize,
        onProgress: (finished) => {
          if (isMountedRef.current) setLoadProgress((finished / urls.length) * DOWNLOAD_PROGRESS);
        },
      });
      abortDownloadRef.current = download.abort;
      const results = await download.done;
      // Aborted: unmounted or replaced meanwhile.
      if (!results || !isMountedRef.current) return;
      abortDownloadRef.current = null;
      const files = results.filter(isDownloaded);
      downloadedRef.current = new Map(files.map((file) => [file.objectUrl, file]));
      failedDownloadsRef.current = results.filter(
        (result): result is FailedInput => !isDownloaded(result)
      );
      // Every requested file is an input of the load, at its own position.
      loadInputsRef.current = results.map((result) =>
        isDownloaded(result) ? result.objectUrl : result.source
      );
      if (files.length) {
        app.loadURLs(
          files.map((file) => file.objectUrl),
          urlBatchSize === undefined ? {} : { batchSize: urlBatchSize }
        );
        return;
      }
      // Nothing for dwv to load: the same outcome as when all its requests fail.
      loadTrackerRef.current = createLoadTracker('', loadInputsRef.current);
      for (const failed of failedDownloadsRef.current.splice(0)) onLoadFailure(failed);
      setLoadStateError(LOAD_NOT_DISPLAYED);
    };

    if (list?.length) {
      Promise.resolve(getRequestHeaders?.() ?? {}).then((headers) => {
        // Unmounted while the headers were being resolved.
        if (!isMountedRef.current || (canLoadUrls && !canLoadUrls())) return;
        if (annotationHostRef.current) {
          void loadHashed(list, headers);
          return;
        }
        loadInputsRef.current = list;
        app.loadURLs(list, {
          ...(urlBatchSize === undefined ? {} : { batchSize: urlBatchSize }),
          requestHeaders: Object.entries(headers).map(([name, value]) => ({
            name,
            value,
          })),
        });
      });
    } else {
      setIsShowDropbox(true);
    }
    appRef.current = app;

    return () => {
      releaseHost();
      isMountedRef.current = false;
      // dwv's window listener goes with the viewer (dwv's reset keeps it).
      shortcutsLiveRef.current = false;
      app.getToolboxController()?.enableShortcuts(false);
      // Requests still in flight belong to this viewer only (e.g. the
      // previous Series): stop them before the next viewer loads, and free
      // the decoded data.
      activeDataIdRef.current = REPLACED_LOAD;
      forgetLoad();
      releaseDwvData(app);
    };
    // All of them are stable: the dwv App is still created once.
  }, [closeMeasurement, getVolume, getDisplayedImage, jumpTo, readSliceUids]);

  // dwv's dialog hook is module-global: requests for this viewer's own
  // drawings come here (`DicomViewer.roiDialog`), as long as it is mounted.
  useEffect(
    () =>
      registerRoiDialogOwner({
        owns: ownsAnnotation,
        open: (annotation, onSave) => {
          // Off before React renders the dialog (issue #82).
          holdDialogShortcuts();
          measurementRequestIdRef.current += 1;
          const request: MeasurementRequest = {
            id: measurementRequestIdRef.current,
            annotation,
            onSave,
            dataId: shownDataIdRef.current,
            imageUid: getDisplayedImage()?.imageUid,
            labelExpression: annotation.textExpr,
          };
          measurementRequestRef.current = request;
          setMeasurementRequest(request);
        },
        // Off at any time; on only for a mounted viewer whose shortcuts dwv
        // has set up (never one not loaded yet, nor one disposed).
        setShortcutsEnabled: (enabled) => {
          if (enabled && (!isMountedRef.current || !shortcutsLiveRef.current)) return;
          appRef.current?.getToolboxController()?.enableShortcuts(enabled);
        },
      }),
    [ownsAnnotation, getDisplayedImage, holdDialogShortcuts]
  );
  // Unmounted: nothing of it is saved later.
  useEffect(() => () => {
    measurementRequestRef.current = null;
  }, []);

  // No stack at all: nothing to restore annotations on.
  useEffect(() => {
    if (loadStateError) annotationHostRef.current?.onLoadFailed();
  }, [loadStateError]);
  // A drawing tool that is no longer allowed is put away.
  const drawAllowed = !annotationHost || annotationHost.drawEnabled;
  useEffect(() => {
    if (!drawAllowed && DRAW_SHAPES.includes(selectedToolRef.current as ViewerTool))
      onChangeTool(canScroll ? 'Scroll' : 'ZoomAndPan');
  }, [drawAllowed, canScroll]);

  // Also when slices are appended after dwv's (early) loadend.
  useEffect(() => {
    if (isDataLoaded) {
      const _loadedItems = [];
      for (let i = 0; i < sliceCount; i++) {
        const imageUid = loadedSlicesMapping[i];
        _loadedItems.push({
          imageUid,
          source: loadedItemsMapping[imageUid],
          index: i,
        });
      }
      setItems(_loadedItems);
    }
  }, [isDataLoaded, sliceCount, loadedSlicesMapping, loadedItemsMapping]);

  useEffect(() => {
    if (
      onLoadResult &&
      (isDataLoaded || loadErrorEvents.length || loadStateError)
    ) {
      const loadedSources: string[] = [];
      if (isDataLoaded) {
        for (let i = 0; i < sliceCount; i++) {
          const source = loadedItemsMapping[loadedSlicesMapping[i]];
          if (source) loadedSources.push(source);
        }
      }
      onLoadResult({
        sliceCount: isDataLoaded ? sliceCount : 0,
        errorCount: loadErrorEvents.length + (loadStateError ? 1 : 0),
        metadataErrorCount: loadErrorEvents.filter((e) => e.category === 'metadata').length,
        loadedSources,
      });
    }
  }, [
    isDataLoaded,
    sliceCount,
    loadErrorEvents,
    loadStateError,
    loadedItemsMapping,
    loadedSlicesMapping,
    onLoadResult,
  ]);

  /** SOP Instance UID -> slice index in the loaded volume. */
  const sliceIndexByUid = useMemo(() => {
    const result = new Map<string, number>();
    for (let i = 0; i < sliceCount; i++) {
      const uid = loadedSlicesMapping[i];
      if (uid) result.set(uid, i);
    }
    return result;
  }, [loadedSlicesMapping, sliceCount]);

  // Also re-resolved when the mappings fill in (the slice on screen may be
  // reported before its item or the volume's slice order is known). Always
  // reported, an unknown slice too: a position only for a slice of the shown
  // volume whose source this load reported, otherwise nothing (no previous
  // slice or Series is ever kept as the one on screen).
  useEffect(() => {
    if (!onCurrentItemChange) return;
    const currentSource =
      currentImageId === undefined ? undefined : loadedItemsMapping[currentImageId];
    const index = currentImageId === undefined ? undefined : sliceIndexByUid.get(currentImageId);
    onCurrentItemChange(
      currentSource,
      currentSource === undefined || index === undefined
        ? undefined
        : { index, loadedCount: sliceCount }
    );
  }, [currentImageId, loadedItemsMapping, sliceIndexByUid, sliceCount, onCurrentItemChange]);

  return (
    // Focus mode lays the same viewer out over the page (and fullscreen
    // when allowed): nothing is remounted, dwv refits on the resize. Below
    // dialogs, menus and notifications, which stay usable. The content is
    // always as high as what it holds (it is what the viewport height is
    // measured on), in focus mode too.
    <Box
      ref={rootRef}
      data-testid="dicom-viewer"
      data-focus-mode={focusMode.isFocus}
      sx={
        focusMode.isFocus
          ? {
              position: 'fixed',
              inset: 0,
              zIndex: theme.zIndex.drawer,
              p: 1,
              overflow: 'auto',
              overscrollBehavior: 'contain',
              bgcolor: 'background.default',
            }
          : undefined
      }
    >
      <Stack ref={contentRef} spacing={2}>
        {loadProgress !== 100 && loadProgress !== 0 && (
          <LinearProgress variant="determinate" value={loadProgress} />
        )}
        {loadStateError && <Alert severity="error">{loadStateError}</Alert>}
        {isClean && loadAccount && (isDataLoaded || loadStatus(loadAccount) === 'pending') && (
          <LocalLoadStatus summary={loadAccount} sliceCount={sliceCount} />
        )}
        {/*
          Custom panels sit on both sides of the toolbar and viewport (or below
          them) and are always rendered: they keep their state when the
          placement changes, and the viewport takes the width they leave (e.g.
          when one is collapsed; dwv refits in place on the resize). So does
          the default image list (standalone viewer). The toolbar is centred
          over the viewport only.
        */}
        <Stack
          data-testid="dicom-viewport-row"
          direction={panelsBeside ? 'row' : 'column'}
          spacing={panelsBeside ? 1 : 2}
          useFlexGap
        >
          {!!leadingPanel && (
            <Box
              data-testid="dicom-viewer-leading"
              sx={{ display: 'flex', flexShrink: 0, order: panelsBeside ? 0 : 3 }}
            >
              {leadingPanel}
            </Box>
          )}
          <Stack
            data-testid="dicom-viewer-main"
            spacing={2}
            sx={{ flex: panelsBeside ? 1 : undefined, minWidth: 0, order: 1 }}
          >
            <DicomViewerTools
              tools={VIEWER_TOOLS}
              selectedTool={selectedTool}
              onChangeTool={onChangeTool}
              onReset={onReset}
              onActualPixels={onActualPixels}
              canRunTool={canRunTool}
              isDataLoaded={isDataLoaded}
              metaData={currentMetaData}
              volumeCalibration={volumeCalibration}
              isLoadSuccessful={
                isDataLoaded &&
                isLoadSuccessful &&
                !loadStateError &&
                !loadErrorEvents.length
              }
              loadErrorEvents={loadErrorEvents}
              onClean={isClean ? onClean : undefined}
              // Also after a failed or stuck load: back to the import.
              canClean={isDataLoaded || !!loadStateError || loadErrorEvents.length > 0}
              isFocusMode={focusMode.isFocus}
              onToggleFocusMode={focusMode.toggle}
              actions={toolbar}
            />
            <Box
              ref={viewportRef}
              data-testid="dicom-viewport"
              onContextMenu={onViewportContextMenu}
              onKeyDown={onViewportKeyDown}
              // With context actions, the keyboard reaches them too.
              tabIndex={hasContextActions ? 0 : undefined}
              aria-haspopup={hasContextActions ? 'menu' : undefined}
              aria-label={
                hasContextActions
                  ? 'DICOM image. Shift+F10 or the Menu key: actions on this slice'
                  : undefined
              }
              sx={{
                '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
                position: 'relative',
                height: viewportHeight ?? VIEWPORT_HEIGHT_UNMEASURED,
                width: '100%',
                minWidth: 0,
                overflow: 'hidden',
                bgcolor: 'common.black',
              }}
            >
              <div
                ref={containerRef}
                id="layerGroup0"
                // Scopes the rule that hides unguarded draw layers (#80).
                className="dicom-viewer-layers"
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  width: layout?.width ?? '100%',
                  height: layout?.height ?? '100%',
                  transform: layout ? `scale(${layout.scale})` : undefined,
                  transformOrigin: '0 0',
                }}
              />
              {/* Local files are only offered by the standalone viewer. */}
              <DicomViewerDropbox
                isShow={isShowDropbox && !!isClean}
                onLoadFiles={onLoadFiles}
              />
            </Box>
          </Stack>
          {!!renderSidebar && (
            <Box
              data-testid="dicom-viewer-sidebar"
              sx={{ display: 'flex', flexShrink: 0, order: 2 }}
            >
              {renderSidebar({ items, currentImageId, jumpTo })}
            </Box>
          )}
          {showImageList && (
            <Box
              data-testid="dicom-viewer-image-list"
              sx={{ display: 'flex', flexShrink: 0, order: 2 }}
            >
              <DicomViewerSidebar
                currentImageId={currentImageId}
                items={items}
                icon={sidebarItemIcon}
                onJumpTo={jumpTo}
                expanded={isImageListExpanded}
                onToggle={toggleImageList}
              />
            </Box>
          )}
        </Stack>
        <DicomViewerFooter />
        {!!contextRequest && !!renderContextActions && (
          // One mount per request (it captures its slice when it mounts).
          // dwv's shortcuts are off while it is open (they listen on the
          // window, in the capture phase: no handler here can stop them);
          // this only keeps its keys from the page's own handlers.
          <Box
            key={contextRequest.id}
            onKeyDown={(event) => event.stopPropagation()}
            sx={{ display: 'contents' }}
          >
            {renderContextActions({
              anchorPosition: contextRequest.anchorPosition,
              slice: contextRequest.slice,
              getShownSlice,
              // Bound to its request: a stale one never closes a newer menu.
              onClose: () => closeContextActions(contextRequest.id),
            })}
          </Box>
        )}
        {!!measurementRequest &&
          (() => {
            // One mount per opened drawing, its actions bound to it. Read
            // when rendered (and again on dwv's update of it, or a change of
            // the volume's calibration), from dwv's quantification through
            // the same policy as the label on the image, which it shows.
            const { id, annotation } = measurementRequest;
            const readout = readMeasurement(annotation, getAnnotatedVolume(measurementRequest));
            const label = parseLabelExpression(annotation.textExpr, readout.kind);
            return (
              <DicomViewerMeasurementDialog
                key={id}
                readout={readout}
                labelExpression={measurementRequest.labelExpression}
                labelText={canvasLabelText(readout, label)}
                noteLines={label.noteLines}
                labelHint={annotationHost?.labelHint}
                onClose={() => closeMeasurement(id)}
                onSaveLabel={(labelExpression) => saveMeasurementLabel(id, labelExpression)}
              />
            );
          })()}
      </Stack>
    </Box>
  );
};
