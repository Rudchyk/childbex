/**
 * Issue #77: a double click on a Ruler or Rectangle (dwv's
 * `custom.openRoiDialog`) opens the viewer's Measurement dialog instead of
 * the browser's prompt with a raw `{length}` / `{surface}` expression.
 * dwv is replaced by fake Apps (one per viewer) holding synthetic data:
 * the annotation objects, their quantification and dwv's save callback
 * (one undo step, as dwv's `UpdateAnnotationCommand`).
 */
import { StrictMode } from 'react';
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { custom } from 'dwv';
import { DicomViewer, type DicomContextActionsProps } from './DicomViewer';
import { areViewerShortcutsSuspended, suspendViewerShortcuts } from './DicomViewer.roiDialog';

type Listener = (event: unknown) => void;

/** A synthetic dwv annotation (the parts dwv and the dialog use). */
interface FakeAnnotation {
  textExpr: string;
  mathShape: object;
  quantification: unknown;
  referencedSopInstanceUID: string;
  getText: () => string;
}

/** One fake dwv App per viewer: its data, events and shortcut state. */
interface FakeApp {
  listeners: Record<string, Listener[]>;
  fire: (name: string, event: unknown) => void;
  annotations: FakeAnnotation[];
  meta: Record<string, unknown>;
  spacing: { x: number; y: number };
  lengthUnit: string;
  imageUids: string[];
  /** The slice dwv shows (its current index), of `imageUids`. */
  index: number;
  removed: boolean;
  enableShortcuts: jest.Mock;
  defaultOnKeydown: jest.Mock;
  loadURLs: jest.Mock;
}
const mockApps: FakeApp[] = [];

jest.mock('dwv', () => {
  const makeApp = () => {
    const app: FakeApp = {
      listeners: {},
      fire: (name, event) => app.listeners[name]?.forEach((listener) => listener(event)),
      annotations: [],
      meta: {},
      spacing: { x: 0.5, y: 0.5 },
      lengthUnit: 'unit.mm',
      imageUids: ['uid-0', 'uid-1'],
      // The annotations' image (uid-1) is on screen.
      index: 1,
      removed: false,
      enableShortcuts: jest.fn(),
      defaultOnKeydown: jest.fn(),
      loadURLs: jest.fn(),
    };
    mockApps.push(app);
    const viewController = {
      canScroll: () => true,
      isMonochrome: () => true,
      getCurrentIndex: () => ({ getValues: () => [0, 0, app.index] }),
      get2DSpacing: () => app.spacing,
      getLengthUnit: () => app.lengthUnit,
    };
    const image = {
      getGeometry: () => ({
        getSize: () => ({ get: () => app.imageUids.length, getTotalSize: () => app.imageUids.length }),
      }),
      getImageUid: (index: { values: number[] }) => app.imageUids[index.values[2]],
      includesImageUid: (uid: string) => app.imageUids.includes(uid),
    };
    return {
      init: jest.fn(),
      addEventListener: (name: string, listener: Listener) => {
        (app.listeners[name] ??= []).push(listener);
      },
      loadURLs: app.loadURLs,
      loadFiles: jest.fn(),
      reset: jest.fn(),
      abortAllLoads: jest.fn(),
      abortLoad: jest.fn(() => {
        app.removed = true;
      }),
      fitToContainer: jest.fn(),
      resetZoomPan: jest.fn(),
      defaultOnKeydown: app.defaultOnKeydown,
      getStyle: () => undefined,
      setTool: jest.fn(),
      setToolFeatures: jest.fn(),
      getActiveLayerGroup: () => ({
        setActiveLayer: jest.fn(),
        setActiveLayerById: jest.fn(),
        getDrawLayers: () => [],
      }),
      getMetaData: () => app.meta,
      getDataIds: () => (app.removed ? [] : ['0', 'annotations']),
      getData: (dataId: string) => {
        if (app.removed) return undefined;
        if (dataId === 'annotations') return { annotationGroup: { getList: () => app.annotations } };
        return dataId === '0' ? { image } : undefined;
      },
      getViewLayersByDataId: () => [{ getViewController: () => viewController }],
      getDrawLayers: () => [],
      getToolboxController: () => ({ enableShortcuts: app.enableShortcuts }),
    };
  };
  return {
    App: jest.fn().mockImplementation(makeApp),
    AppOptions: jest.fn().mockImplementation(() => ({})),
    ViewConfig: jest.fn(),
    Index: jest.fn().mockImplementation(function (this: { values: number[] }, values: number[]) {
      this.values = values;
    }),
    Point2D: jest.fn(),
    custom: {},
  };
});
jest.mock('./DicomViewerTools', () => ({
  DicomViewerTools: (props: {
    isFocusMode?: boolean;
    onToggleFocusMode?: () => void;
    onClean?: () => void;
  }) => (
    <>
      <button
        type="button"
        data-testid="focus-mode-toggle"
        aria-pressed={!!props.isFocusMode}
        onClick={props.onToggleFocusMode}
      >
        Focus mode
      </button>
      {props.onClean && (
        <button type="button" data-testid="clean" onClick={props.onClean}>
          Clean
        </button>
      )}
    </>
  ),
}));
/** The props of every dialog rendered (its Close and Save, kept stale). */
interface DialogProps {
  onClose: () => void;
  onSaveLabel: (labelExpression: string) => void;
}
const mockDialogProps: DialogProps[] = [];
jest.mock('./DicomViewerMeasurementDialog', () => {
  const actual = jest.requireActual('./DicomViewerMeasurementDialog');
  const { createElement } = jest.requireActual('react');
  return {
    DicomViewerMeasurementDialog: (props: DialogProps) => {
      mockDialogProps.push(props);
      return createElement(actual.DicomViewerMeasurementDialog, props);
    },
  };
});
jest.mock('./DicomViewerSidebar', () => ({ DicomViewerSidebar: () => null }));
jest.mock('./DicomViewerFooter', () => ({ DicomViewerFooter: () => null }));
// The local import: only its request to load files (a replacement load).
let mockLoadFiles: ((files: File[]) => void) | undefined;
jest.mock('./DicomViewerDropbox', () => ({
  DicomViewerDropbox: ({ onLoadFiles }: { onLoadFiles: (files: File[]) => void }) => {
    mockLoadFiles = onLoadFiles;
    return null;
  },
}));

/** One image's own DICOM header (tag -> values), as dwv's `loaditem` has it. */
type Header = Record<string, string[]>;
/** What a stack is loaded with: each image's header, dwv's spacing and unit. */
interface Stack {
  header: Header;
  spacing?: { x: number; y: number };
  lengthUnit?: string;
}
const SIZE_64: Header = { '00280010': ['64'], '00280011': ['64'] };
const IN_PLANE: Header = {
  ...SIZE_64,
  // A synthetic single-frame CT cross-sectional image (Issue #80 F1).
  '00080016': ['1.2.840.10008.5.1.4.1.1.2'],
  '00080060': ['CT'],
  '00080008': ['ORIGINAL', 'PRIMARY', 'AXIAL'],
  '00200037': ['1', '0', '0', '0', '1', '0'],
  '00200032': ['0', '0', '0'],
};
/** Pixel Spacing in the patient (0.5 mm), as dwv measures. */
const CALIBRATED: Stack = { header: { ...IN_PLANE, '00280030': ['0.5', '0.5'] } };
const ANISOTROPIC: Stack = {
  header: { ...IN_PLANE, '00280030': ['0.8', '0.4'] },
  spacing: { x: 0.4, y: 0.8 },
};
const DETECTOR: Stack = { header: { ...SIZE_64, '00181164': ['0.2', '0.2'] }, spacing: { x: 0.2, y: 0.2 } };
const PIXELS: Stack = { header: { ...SIZE_64 }, spacing: { x: 1, y: 1 }, lengthUnit: 'unit.pixel' };
/** dwv takes Pixel Aspect Ratio alone as a spacing in mm. */
const ASPECT_ONLY: Stack = { header: { ...SIZE_64, '00280034': ['1', '1'] }, spacing: { x: 1, y: 1 } };
/** Pixel Spacing in the header, but dwv measured with another spacing. */
const MISMATCHED: Stack = { ...CALIBRATED, spacing: { x: 0.7, y: 0.7 } };
/** dwv's elements of a header (tag -> { value }), with its SOP Instance UID. */
const elementsOf = (header: Header, uid: string) =>
  Object.fromEntries(
    Object.entries({ ...header, '00080018': [uid] }).map(([tag, value]) => [tag, { value }])
  );

const LINE = { getWorldLength: () => null };
const RECTANGLE = { getWorldSurface: () => null };
/** dwv's `replaceFlags` with its four significant digits. */
const resolve = (annotation: FakeAnnotation) =>
  annotation.textExpr.replace(/{(\w+)}/g, (flag, key: string) => {
    const entry = (annotation.quantification as Record<string, { value: number; unit: string }>)?.[key];
    const unit = entry?.unit === 'unit.cm2' ? 'cm2' : entry?.unit === 'unit.mm' ? 'mm' : 'pixel';
    return entry ? `${entry.value.toPrecision(4)} ${unit}` : flag;
  });
const annotation = (
  shape: 'ruler' | 'rectangle',
  value: number,
  unit: string,
  textExpr = shape === 'ruler' ? '{length}' : '{surface}'
): FakeAnnotation => {
  const result: FakeAnnotation = {
    textExpr,
    mathShape: shape === 'ruler' ? LINE : RECTANGLE,
    quantification: { [shape === 'ruler' ? 'length' : 'surface']: { value, unit } },
    referencedSopInstanceUID: 'uid-1',
    getText: () => resolve(result),
  };
  return result;
};

/** dwv's undo stack and the save callback it hands the dialog hook. */
const undoStack: { undo: () => void; redo: () => void }[] = [];
const dwvSave = (app: FakeApp, target: FakeAnnotation) => {
  // dwv captures the label when the dialog opens (drawShapeHandler).
  const original = target.textExpr;
  return jest.fn((saved: FakeAnnotation) => {
    const next = saved.textExpr;
    const apply = (textExpr: string) => {
      saved.textExpr = textExpr;
      app.fire('annotationupdate', { data: saved, keys: ['textExpr'] });
    };
    undoStack.push({ undo: () => apply(original), redo: () => apply(next) });
    apply(next);
  });
};
/** dwv's double click on a drawing. */
const doubleClick = (target: FakeAnnotation, onSave: jest.Mock) =>
  act(() => {
    (custom as { openRoiDialog: (a: unknown, s: unknown) => void }).openRoiDialog(target, onSave);
  });

/**
 * dwv loading a stack (data id "0") of the inputs `sources` into `app`:
 * each image's own header (`loaditem`), stored (`dataadd`, then
 * `dataupdate`), then `loadend`.
 */
const loadStack = (app: FakeApp, stack: Stack, sources: string[]) => {
  app.spacing = stack.spacing ?? { x: 0.5, y: 0.5 };
  app.lengthUnit = stack.lengthUnit ?? 'unit.mm';
  // A new load holds new data (StrictMode's first cleanup released any).
  app.removed = false;
  act(() => {
    app.fire('loadstart', { dataid: '0' });
    sources.forEach((source, i) => {
      app.fire('loaditem', { dataid: '0', source, data: elementsOf(stack.header, app.imageUids[i]) });
      app.fire(i === 0 ? 'dataadd' : 'dataupdate', { dataid: '0' });
      if (i === 0) {
        // As dwv 0.35: the first view layer of a load is announced, then
        // its toolbox set up, which switches the shortcuts on by itself.
        app.fire('viewlayeradd', { dataid: '0' });
        app.enableShortcuts(true);
      }
    });
    app.fire('loadend', { dataid: '0' });
  });
};
/** Shows a viewer whose stack (data id "0") is loaded; returns its dwv App. */
const renderLoaded = async (stack = CALIBRATED, ui = <DicomViewer list={['/a', '/b']} />) => {
  const view = render(ui);
  const app = mockApps[mockApps.length - 1];
  // The viewer asks dwv to load its list (its inputs) after a microtask.
  await waitFor(() => expect(app.loadURLs).toHaveBeenCalled());
  loadStack(app, stack, ['/a', '/b']);
  // The viewer's check after dwv's setup runs in a microtask.
  await act(async () => undefined);
  app.enableShortcuts.mockClear();
  return { ...view, app };
};
const dialog = () => screen.getByTestId('measurement-dialog');
const queryDialog = () => screen.queryByTestId('measurement-dialog');

let writeText: jest.Mock;
let prompt: jest.SpyInstance;
beforeEach(() => {
  mockApps.length = 0;
  mockDialogProps.length = 0;
  undoStack.length = 0;
  writeText = jest.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  prompt = jest.spyOn(window, 'prompt').mockImplementation(() => null);
});
afterEach(() => prompt.mockRestore());

describe('Measurement dialog', () => {
  it('shows a Ruler’s computed length, unit and calibration instead of the prompt', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 23.456, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));

    const view = within(dialog());
    expect(view.getByRole('dialog', { name: 'Measurement' })).toBeTruthy();
    expect(view.getByTestId('measurement-kind').textContent).toBe('Length');
    expect(view.getByTestId('measurement-value').textContent).toBe('23.46 mm');
    expect(view.getByTestId('measurement-calibration').textContent).toContain(
      'Calibrated (Pixel Spacing)'
    );
    expect(view.getByTestId('measurement-label').textContent).toContain('23.46 mm');
    for (const name of ['Edit label', 'Copy', 'Close']) {
      expect(view.getByRole('button', { name })).toBeTruthy();
    }
    expect(view.queryByText(/\{length\}/)).toBeNull();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('shows a Rectangle’s area in cm², dwv’s unit when calibrated', async () => {
    const { app } = await renderLoaded();
    const rectangle = annotation('rectangle', 2.5, 'unit.cm2');
    app.annotations.push(rectangle);
    doubleClick(rectangle, dwvSave(app, rectangle));
    expect(within(dialog()).getByTestId('measurement-kind').textContent).toBe('Area');
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('2.5 cm²');
  });

  it('reads the calibration of the annotated image (anisotropic, its own slice)', async () => {
    const { app } = await renderLoaded(ANISOTROPIC);
    const ruler = annotation('ruler', 40, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('40 mm');
  });

  it('qualifies detector-plane and uncalibrated values; never calls them patient sizes', async () => {
    const { app, unmount } = await renderLoaded(DETECTOR);
    const ruler = annotation('ruler', 10, 'unit.mm', '{length} (at detector)');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe(
      '10 mm (detector plane)'
    );
    expect(within(dialog()).getByTestId('measurement-calibration').dataset.level).toBe('qualified');
    expect(within(dialog()).getByTestId('measurement-calibration').dataset.basis).toBe('detector');
    // The user's own "(at detector)" is a note, never part of the value.
    expect(within(dialog()).getByTestId('measurement-label-text').textContent).toBe(
      '10 mm (detector plane)\nNote: (at detector)'
    );
    unmount();

    const pixels = await renderLoaded(PIXELS);
    const rectangle = annotation('rectangle', 200, 'unit.pixel');
    pixels.app.annotations.push(rectangle);
    doubleClick(rectangle, dwvSave(pixels.app, rectangle));
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('200 px²');
    expect(within(dialog()).getByTestId('measurement-calibration').textContent).toContain(
      'Not calibrated (image pixels)'
    );
  });

  it('shows an unavailable measurement, and nothing to copy, when it cannot be verified', async () => {
    const { app } = await renderLoaded(ASPECT_ONLY);
    const ruler = annotation('ruler', 10, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-unavailable')).toBeTruthy();
    expect(within(dialog()).queryByTestId('measurement-value')).toBeNull();
    expect(within(dialog()).getByRole('button', { name: 'Copy' })).toHaveProperty('disabled', true);
  });

  it('copies and closes without changing the annotation or adding an undo step', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm', 'Lesion {length}');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Copy' }));
    await waitFor(() =>
      expect(within(dialog()).getByTestId('measurement-copy-status').textContent).toBe('Copied')
    );
    expect(writeText).toHaveBeenCalledWith('Length: 25 mm — Calibrated (Pixel Spacing)');

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(ruler.textExpr).toBe('Lesion {length}');
    expect(onSave).not.toHaveBeenCalled();
    expect(undoStack).toHaveLength(0);
  });

  it('reports a failed copy and changes nothing', async () => {
    writeText.mockImplementation(() => Promise.reject(new Error('denied')));
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Copy' }));
    await waitFor(() =>
      expect(within(dialog()).getByTestId('measurement-copy-status').textContent).toBe('Copy failed')
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows the custom label separately from the measurement', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm', 'Lesion A');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('25 mm');
    expect(within(dialog()).getByTestId('measurement-label').textContent).toContain('Lesion A');
  });

  it('follows dwv’s update of the drawing (moved anchors) while open', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    act(() => {
      ruler.quantification = { length: { value: 50, unit: 'unit.mm' } };
      app.fire('annotationupdate', { data: ruler, keys: ['mathShape'] });
    });
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('50 mm');
  });
});

describe('Measurement dialog: Edit label', () => {
  const openEditor = async (textExpr = '{length}') => {
    const loaded = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm', textExpr);
    loaded.app.annotations.push(ruler);
    const onSave = dwvSave(loaded.app, ruler);
    doubleClick(ruler, onSave);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Edit label' }));
    const input = within(dialog()).getByTestId('measurement-label-input') as HTMLInputElement;
    return { ...loaded, ruler, onSave, input };
  };

  it('edits the existing expression; the measurement stays visible and separate', async () => {
    const { input } = await openEditor('{length}');
    expect(input.value).toBe('{length}');
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('25 mm');
    expect(within(dialog()).getByRole('button', { name: 'Save label' })).toHaveProperty(
      'disabled',
      true
    );
  });

  it('saves a change once, through dwv’s callback, as one undo step', async () => {
    const { ruler, onSave, input } = await openEditor();
    fireEvent.change(input, { target: { value: 'Lesion A {length}' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save label' }));
    await waitFor(() => expect(queryDialog()).toBeNull());

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(ruler);
    expect(ruler.textExpr).toBe('Lesion A {length}');
    expect(undoStack).toHaveLength(1);
    act(() => undoStack[0].undo());
    expect(ruler.textExpr).toBe('{length}');
    act(() => undoStack[0].redo());
    expect(ruler.textExpr).toBe('Lesion A {length}');
  });

  it('saves with Enter too, still once', async () => {
    const { onSave, input } = await openEditor();
    fireEvent.change(input, { target: { value: 'Lesion' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    fireEvent.submit(input.closest('form') ?? document.createElement('form'));
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('never saves an unchanged label', async () => {
    const { onSave, input } = await openEditor();
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.change(input, { target: { value: '{length}' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(onSave).not.toHaveBeenCalled();
    expect(queryDialog()).not.toBeNull();
  });

  it('Cancel leaves the annotation unchanged', async () => {
    const { ruler, onSave, input } = await openEditor();
    fireEvent.change(input, { target: { value: 'changed' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(within(dialog()).queryByTestId('measurement-label-input')).toBeNull();
    expect(ruler.textExpr).toBe('{length}');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('Escape closes without saving, even with a changed draft', async () => {
    const { ruler, onSave, input } = await openEditor();
    fireEvent.change(input, { target: { value: 'changed' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(ruler.textExpr).toBe('{length}');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('refuses a save when the label changed after the dialog opened', async () => {
    const { ruler, onSave, input } = await openEditor();
    ruler.textExpr = 'changed elsewhere';
    fireEvent.change(input, { target: { value: 'mine' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save label' }));
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(onSave).not.toHaveBeenCalled();
    expect(ruler.textExpr).toBe('changed elsewhere');
  });
});

describe('Measurement dialog: keyboard', () => {
  it('switches dwv’s window shortcuts off while open and back on after', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(app.enableShortcuts.mock.calls).toEqual([[false]]);
    fireEvent.keyDown(within(dialog()).getByRole('button', { name: 'Close' }), { key: 'Escape' });
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(app.enableShortcuts.mock.calls).toEqual([[false], [true]]);
  });

  it('keeps keys typed in the dialog from the page and the viewer', async () => {
    const onWindowKey = jest.fn();
    window.addEventListener('keydown', onWindowKey);
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Edit label' }));
    const input = within(dialog()).getByTestId('measurement-label-input');
    for (const key of ['Delete', 'Backspace', 'z', 'ArrowUp']) {
      fireEvent.keyDown(input, { key, ctrlKey: key === 'z' });
    }
    expect(onWindowKey).not.toHaveBeenCalled();
    expect(app.defaultOnKeydown).not.toHaveBeenCalled();
    expect(app.annotations).toEqual([ruler]);
    window.removeEventListener('keydown', onWindowKey);
  });
});

describe('Measurement dialog: ownership and lifecycle', () => {
  it('opens in the viewer that holds the drawing, never in another one', async () => {
    render(
      <>
        <div data-testid="first">
          <DicomViewer list={['/a']} />
        </div>
        <div data-testid="second">
          <DicomViewer list={['/b']} />
        </div>
      </>
    );
    const [first, second] = mockApps;
    await waitFor(() => mockApps.forEach((app) => expect(app.loadURLs).toHaveBeenCalled()));
    // The first viewer shows an uncalibrated stack: read from its data,
    // the drawing's mm value would not be verifiable.
    first.imageUids = ['uid-1'];
    second.imageUids = ['uid-1'];
    first.index = 0;
    second.index = 0;
    loadStack(first, PIXELS, ['/a']);
    loadStack(second, CALIBRATED, ['/b']);
    const ruler = annotation('ruler', 25, 'unit.mm');
    second.annotations.push(ruler);
    doubleClick(ruler, dwvSave(second, ruler));
    expect(screen.getAllByTestId('measurement-dialog')).toHaveLength(1);
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('25 mm');
    expect(second.enableShortcuts).toHaveBeenCalledWith(false);
    // Both viewers' shortcuts are off: keys never reach either.
    expect(first.enableShortcuts).toHaveBeenCalledWith(false);
  });

  it('opens nothing for a drawing no mounted viewer holds (no prompt)', async () => {
    await renderLoaded();
    const stale = annotation('ruler', 25, 'unit.mm');
    const onSave = jest.fn();
    doubleClick(stale, onSave);
    expect(queryDialog()).toBeNull();
    expect(prompt).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('closes when the drawing is deleted (or its creation undone)', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    act(() => {
      app.annotations.splice(0, 1);
      app.fire('annotationremove', { data: ruler });
    });
    expect(queryDialog()).toBeNull();
    expect(app.enableShortcuts).toHaveBeenLastCalledWith(true);
  });

  it('closes on a new load; the old drawing is never saved', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    act(() => app.fire('loadstart', { dataid: '1' }));
    expect(queryDialog()).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows the measurement unavailable when the annotated image is not in the stack', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    ruler.referencedSopInstanceUID = 'uid-elsewhere';
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-unavailable').dataset.code).toBe('notLoaded');
  });

  it('unmounting removes its hook and releases its hold: its own dwv shortcuts are off for good; nothing is saved', async () => {
    const { app, unmount } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    unmount();
    expect((custom as { openRoiDialog?: unknown }).openRoiDialog).toBeUndefined();
    // Issue #82: the disposed viewer's window listener is removed (dwv's
    // reset keeps it), whatever the hold's release did before.
    expect(app.enableShortcuts).toHaveBeenLastCalledWith(false);
    expect(onSave).not.toHaveBeenCalled();
    expect(queryDialog()).toBeNull();
  });

  it('works under React StrictMode (effects mounted twice)', async () => {
    const { app, unmount } = await renderLoaded(
      CALIBRATED,
      <StrictMode>
        <DicomViewer list={['/a', '/b']} />
      </StrictMode>
    );
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    expect(screen.getAllByTestId('measurement-dialog')).toHaveLength(1);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Edit label' }));
    fireEvent.change(within(dialog()).getByTestId('measurement-label-input'), {
      target: { value: 'A' },
    });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save label' }));
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(onSave).toHaveBeenCalledTimes(1);
    unmount();
    expect((custom as { openRoiDialog?: unknown }).openRoiDialog).toBeUndefined();
  });
});

describe('Measurement dialog: focus mode', () => {
  it('opens over the viewer in focus mode; Escape closes the dialog, not focus mode', async () => {
    const { app } = await renderLoaded();
    fireEvent.click(screen.getByTestId('focus-mode-toggle'));
    expect(screen.getByTestId('dicom-viewer').dataset.focusMode).toBe('true');
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    // Rendered in body (outside the inert page), above the focus layer.
    expect(dialog().closest('[inert]')).toBeNull();
    fireEvent.keyDown(within(dialog()).getByRole('button', { name: 'Close' }), { key: 'Escape' });
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(screen.getByTestId('dicom-viewer').dataset.focusMode).toBe('true');
  });

  it('opens in the browser’s fullscreen (the whole document is fullscreen)', async () => {
    const requestFullscreen = jest.fn(() => {
      Object.defineProperty(document, 'fullscreenElement', {
        value: document.documentElement,
        configurable: true,
      });
      return Promise.resolve();
    });
    Object.defineProperty(document, 'fullscreenEnabled', { value: true, configurable: true });
    Object.defineProperty(document, 'exitFullscreen', {
      value: jest.fn(() => Promise.resolve()),
      configurable: true,
    });
    document.documentElement.requestFullscreen = requestFullscreen as never;
    try {
      const { app } = await renderLoaded();
      fireEvent.click(screen.getByTestId('focus-mode-toggle'));
      await waitFor(() => expect(requestFullscreen).toHaveBeenCalled());
      const ruler = annotation('ruler', 25, 'unit.mm');
      app.annotations.push(ruler);
      doubleClick(ruler, dwvSave(app, ruler));
      expect(document.fullscreenElement?.contains(dialog())).toBe(true);
      expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('25 mm');
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
      Object.defineProperty(document, 'fullscreenEnabled', { value: false, configurable: true });
    }
  });
});

describe('Measurement dialog: request identity and slice', () => {
  /** The Close and Save of the dialog rendered last (bound to its request). */
  const latestDialogProps = () => mockDialogProps[mockDialogProps.length - 1];
  /** dwv's slice change (or an out-of-volume position) in stack "0". */
  const showSlice = (app: FakeApp, index: number) =>
    act(() => {
      app.index = index;
      app.fire('positionchange', { dataid: '0', valid: true, data: { imageUid: app.imageUids[index] } });
    });

  it('a stale dialog’s Close and Save never close or save a newer request', async () => {
    const { app } = await renderLoaded();
    const a = annotation('ruler', 25, 'unit.mm');
    const b = annotation('ruler', 40, 'unit.mm');
    app.annotations.push(a, b);
    const saveA = dwvSave(app, a);
    const saveB = dwvSave(app, b);
    doubleClick(a, saveA);
    const staleA = latestDialogProps();
    doubleClick(b, saveB);
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('40 mm');

    act(() => staleA.onClose());
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('40 mm');
    act(() => staleA.onSaveLabel('Saved by A'));
    expect(queryDialog()).not.toBeNull();
    expect(saveA).not.toHaveBeenCalled();
    expect(saveB).not.toHaveBeenCalled();
    expect([a.textExpr, b.textExpr]).toEqual(['{length}', '{length}']);
    expect(undoStack).toHaveLength(0);

    // B's own Save still works, once.
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Edit label' }));
    fireEvent.change(within(dialog()).getByTestId('measurement-label-input'), {
      target: { value: 'B {length}' },
    });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save label' }));
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(saveB).toHaveBeenCalledTimes(1);
    expect([a.textExpr, b.textExpr]).toEqual(['{length}', 'B {length}']);
  });

  it('closes on another slice of the same stack; its Save is refused after', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    const stale = latestDialogProps();
    showSlice(app, 0);
    expect(queryDialog()).toBeNull();
    // Back on the slice: still a closed request.
    showSlice(app, 1);
    act(() => stale.onSaveLabel('late'));
    expect(onSave).not.toHaveBeenCalled();
    expect(ruler.textExpr).toBe('{length}');
  });

  it('stays open for the draw layer’s events and the same slice', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    act(() => app.fire('positionchange', { dataid: '0' }));
    act(() => app.fire('positionchange', { dataid: '0', valid: true }));
    showSlice(app, 1);
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('25 mm');
  });

  it('closes on an invalid position (no image on screen)', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    const stale = latestDialogProps();
    act(() => app.fire('positionchange', { dataid: '0', valid: false }));
    expect(queryDialog()).toBeNull();
    act(() => stale.onSaveLabel('late'));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('opened without a valid image on screen: unavailable, and nothing is saved', async () => {
    const { app } = await renderLoaded();
    act(() => app.fire('positionchange', { dataid: '0', valid: false }));
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    expect(within(dialog()).getByTestId('measurement-unavailable')).toBeTruthy();
    expect(within(dialog()).getByTestId('measurement-label-text').textContent).toBe(
      'Measurement unavailable'
    );
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Edit label' }));
    fireEvent.change(within(dialog()).getByTestId('measurement-label-input'), {
      target: { value: 'x' },
    });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save label' }));
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(onSave).not.toHaveBeenCalled();
  });

  it('a drawing of another slice than the one on screen is unavailable', async () => {
    const { app } = await renderLoaded();
    app.index = 0;
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-unavailable')).toBeTruthy();
    expect(within(dialog()).queryByTestId('measurement-calibration')).toBeNull();
  });

  it('shows no value once another slice is on screen, before dwv reports it', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('25 mm');
    // dwv moved on; an update re-reads the measurement first.
    act(() => {
      app.index = 0;
      app.fire('annotationupdate', { data: ruler, keys: ['mathShape'] });
    });
    expect(within(dialog()).getByTestId('measurement-unavailable')).toBeTruthy();
    expect(within(dialog()).queryByTestId('measurement-value')).toBeNull();
  });

  it('revalidates the slice on screen when saving, before dwv reports it', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Edit label' }));
    fireEvent.change(within(dialog()).getByTestId('measurement-label-input'), {
      target: { value: 'x' },
    });
    // dwv moved on; its positionchange has not been handled yet.
    app.index = 0;
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save label' }));
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(onSave).not.toHaveBeenCalled();
    expect(ruler.textExpr).toBe('{length}');
  });

  it('refuses a save when the load was replaced, even back on the same image UID', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    const stale = latestDialogProps();
    act(() => {
      app.fire('loadstart', { dataid: '1' });
      app.fire('loadend', { dataid: '1' });
    });
    expect(queryDialog()).toBeNull();
    act(() => stale.onSaveLabel('late'));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('closes on Clean at once; its Save is refused after', async () => {
    const { app } = await renderLoaded(CALIBRATED, <DicomViewer list={['/a', '/b']} isClean />);
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    const stale = latestDialogProps();
    fireEvent.click(screen.getByTestId('clean'));
    expect(queryDialog()).toBeNull();
    act(() => stale.onSaveLabel('late'));
    expect(onSave).not.toHaveBeenCalled();
    // The dialog's hold is released; with no data, dwv's shortcuts stay off
    // until its next load sets them up (issue #82, Phase 82.2.1).
    expect(areViewerShortcutsSuspended()).toBe(false);
    expect(app.enableShortcuts).toHaveBeenLastCalledWith(false);
    expect(app.enableShortcuts).not.toHaveBeenCalledWith(true);
    loadStack(app, CALIBRATED, ['/a', '/b']);
    await act(async () => undefined);
    expect(app.enableShortcuts).toHaveBeenLastCalledWith(true);
  });

  it('unmounted: a stale Save does nothing', async () => {
    const { app, unmount } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    app.annotations.push(ruler);
    const onSave = dwvSave(app, ruler);
    doubleClick(ruler, onSave);
    const stale = latestDialogProps();
    unmount();
    stale.onSaveLabel('late');
    stale.onClose();
    expect(onSave).not.toHaveBeenCalled();
    expect(ruler.textExpr).toBe('{length}');
  });

  it('under StrictMode, stale callbacks of A never reach B; B saves once', async () => {
    const { app } = await renderLoaded(
      CALIBRATED,
      <StrictMode>
        <DicomViewer list={['/a', '/b']} />
      </StrictMode>
    );
    const a = annotation('ruler', 25, 'unit.mm');
    const b = annotation('ruler', 40, 'unit.mm');
    app.annotations.push(a, b);
    const saveA = dwvSave(app, a);
    const saveB = dwvSave(app, b);
    doubleClick(a, saveA);
    const staleA = latestDialogProps();
    doubleClick(b, saveB);
    act(() => {
      staleA.onSaveLabel('A');
      staleA.onClose();
    });
    expect(screen.getAllByTestId('measurement-dialog')).toHaveLength(1);
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('40 mm');
    act(() => latestDialogProps().onSaveLabel('B'));
    await waitFor(() => expect(queryDialog()).toBeNull());
    expect(saveA).not.toHaveBeenCalled();
    expect(saveB).toHaveBeenCalledTimes(1);
    expect(undoStack).toHaveLength(1);
  });
});

describe('Measurement dialog: fail-closed presentation', () => {
  it('Pixel Aspect Ratio only: no label value, no calibration badge, nothing to copy', async () => {
    const { app } = await renderLoaded(ASPECT_ONLY);
    const ruler = annotation('ruler', 86.33, 'unit.mm');
    const getText = jest.spyOn(ruler, 'getText');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(dialog().textContent).not.toMatch(/86\.33|\d\s*mm\b/);
    expect(within(dialog()).queryByTestId('measurement-calibration')).toBeNull();
    expect(within(dialog()).getByTestId('measurement-label-text').textContent).toBe(
      'Measurement unavailable'
    );
    expect(getText).not.toHaveBeenCalled();
    expect(within(dialog()).getByRole('button', { name: 'Copy' })).toHaveProperty('disabled', true);
  });

  it('Pixel Spacing dwv did not measure with: no green calibration, no value', async () => {
    const { app } = await renderLoaded(MISMATCHED);
    const ruler = annotation('ruler', 17.5, 'unit.mm');
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-unavailable')).toBeTruthy();
    expect(within(dialog()).queryByTestId('measurement-calibration')).toBeNull();
    expect(dialog().textContent).not.toMatch(/17\.5|Calibrated \(Pixel Spacing\)/);
  });

  it('a malformed value whose dwv label throws: unavailable, no crash', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    ruler.quantification = { length: { value: '25', unit: 'unit.mm' } };
    ruler.getText = () => {
      throw new TypeError('e.toPrecision is not a function');
    };
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-unavailable')).toBeTruthy();
    expect(within(dialog()).getByTestId('measurement-label-text').textContent).toBe(
      'Measurement unavailable'
    );
  });

  it('never uses dwv’s own label resolution: a throwing one changes nothing', async () => {
    const { app } = await renderLoaded();
    const ruler = annotation('ruler', 25, 'unit.mm');
    ruler.getText = jest.fn(() => {
      throw new TypeError('broken');
    });
    app.annotations.push(ruler);
    doubleClick(ruler, dwvSave(app, ruler));
    expect(within(dialog()).getByTestId('measurement-value').textContent).toBe('25 mm');
    expect(within(dialog()).getByTestId('measurement-label-text').textContent).toBe('25 mm');
    expect(ruler.getText).not.toHaveBeenCalled();
  });
});

describe('Keyboard isolation (issue #82)', () => {
  /** The context menus the viewer renders, in order (a stand-in menu). */
  let menus: { props: DicomContextActionsProps; shortcutCallsAtRender: unknown[][] }[];
  let rendering: FakeApp | undefined;
  const renderMenu = (props: DicomContextActionsProps) => {
    menus.push({ props, shortcutCallsAtRender: [...(rendering?.enableShortcuts.mock.calls ?? [])] });
    return <div data-testid="context-menu" />;
  };
  const latestMenu = () => menus[menus.length - 1];
  const queryMenu = () => screen.queryByTestId('context-menu');
  const viewports = () => screen.getAllByTestId('dicom-viewport');
  const openByMouse = (viewport = viewports()[0]) =>
    fireEvent.contextMenu(viewport, { clientX: 40, clientY: 30 });
  const calls = (app: FakeApp) => app.enableShortcuts.mock.calls.map(([enabled]) => enabled);
  /** A loaded private-style viewer (with context actions). */
  const renderWithMenu = async () => {
    const view = await renderLoaded(CALIBRATED, <DicomViewer list={['/a', '/b']} renderContextActions={renderMenu} />);
    rendering = view.app;
    return view;
  };
  const flushMicrotasks = () => act(async () => undefined);
  const showSlice = (app: FakeApp, index: number) =>
    act(() => {
      app.index = index;
      app.fire('positionchange', { dataid: '0', valid: true, data: { imageUid: app.imageUids[index] } });
    });

  beforeEach(() => {
    menus = [];
    rendering = undefined;
  });
  afterEach(() => {
    // No test may leave a hold behind (it is module-global).
    expect(areViewerShortcutsSuspended()).toBe(false);
  });

  it.each([
    ['a right click', () => openByMouse()],
    ['Shift+F10', () => fireEvent.keyDown(viewports()[0], { key: 'F10', shiftKey: true })],
    ['the Menu key', () => fireEvent.keyDown(viewports()[0], { key: 'ContextMenu' })],
  ])('the menu opened by %s switches dwv’s shortcuts off before it renders, and on once it closes', async (_how, open) => {
    const { app } = await renderWithMenu();
    open();
    expect(queryMenu()).not.toBeNull();
    // Already off when the menu first rendered: no key reaches dwv meanwhile.
    expect(latestMenu().shortcutCallsAtRender).toEqual([[false]]);
    expect(areViewerShortcutsSuspended()).toBe(true);
    act(() => latestMenu().props.onClose());
    expect(queryMenu()).toBeNull();
    expect(calls(app)).toEqual([false, true]);
  });

  it('releases the hold when the menu ends without its own close: another slice, a new load’s image, Clean', async () => {
    const { app } = await renderLoaded(
      CALIBRATED,
      <DicomViewer list={['/a', '/b']} renderContextActions={renderMenu} isClean />
    );
    openByMouse();
    showSlice(app, 0);
    expect(queryMenu()).toBeNull();
    expect(calls(app)).toEqual([false, true]);

    // A new load: the menu (about the slice it was opened on) stays until
    // another image is on screen (#70), and the hold with it.
    app.enableShortcuts.mockClear();
    openByMouse();
    act(() => app.fire('loadstart', { dataid: '1' }));
    expect(queryMenu()).not.toBeNull();
    expect(areViewerShortcutsSuspended()).toBe(true);
    app.imageUids = ['uid-new-0', 'uid-new-1'];
    loadStack(app, CALIBRATED, ['/a', '/b']);
    showSlice(app, 0);
    expect(queryMenu()).toBeNull();
    expect(areViewerShortcutsSuspended()).toBe(false);
    await flushMicrotasks();
    expect(calls(app).at(-1)).toBe(true);

    // Clean: the menu goes with the data.
    openByMouse();
    expect(queryMenu()).not.toBeNull();
    fireEvent.click(screen.getByTestId('clean'));
    expect(queryMenu()).toBeNull();
    expect(areViewerShortcutsSuspended()).toBe(false);
  });

  it('Clean: no shortcuts for a viewer without data, even when a hold ends after it, until dwv sets them up for the next load', async () => {
    const { app } = await renderLoaded(
      CALIBRATED,
      <DicomViewer list={['/a', '/b']} renderContextActions={renderMenu} isClean />
    );
    openByMouse();
    fireEvent.click(screen.getByTestId('clean'));
    expect(queryMenu()).toBeNull();
    expect(areViewerShortcutsSuspended()).toBe(false);
    // dwv's reset keeps its window listener: the viewer switches it off.
    expect(calls(app).at(-1)).toBe(false);

    // Another overlay's hold ends meanwhile: still nothing switched on.
    app.enableShortcuts.mockClear();
    const release = suspendViewerShortcuts();
    release();
    expect(calls(app)).not.toContain(true);

    // The next load: dwv sets them up (on by itself), and they are live.
    loadStack(app, CALIBRATED, ['/a', '/b']);
    await flushMicrotasks();
    expect(calls(app).at(-1)).toBe(true);
    app.enableShortcuts.mockClear();
    openByMouse();
    act(() => latestMenu().props.onClose());
    expect(calls(app)).toEqual([false, true]);
  });

  it.each([
    ['Clean', () => fireEvent.click(screen.getByTestId('clean'))],
    ['a replacement load (local files)', () => mockLoadFiles?.([new File(['x'], 'b.dcm')])],
  ])('%s before the previous load’s queued setup check runs: that check never makes the shortcuts live (F2)', async (_how, reset) => {
    const { app } = await renderLoaded(
      CALIBRATED,
      <DicomViewer list={['/a', '/b']} renderContextActions={renderMenu} isClean />
    );
    // The previous load’s view layer is announced (its check is queued),
    // then, in the same task, the viewer is reset on the same App.
    act(() => {
      app.fire('viewlayeradd', { dataid: '0' });
      reset();
    });
    await flushMicrotasks();
    app.enableShortcuts.mockClear();
    // A hold ending now must not switch dwv's shortcuts on: no data yet.
    const release = suspendViewerShortcuts();
    release();
    expect(calls(app)).not.toContain(true);
    // The next load sets them up: live again.
    loadStack(app, CALIBRATED, ['/a', '/b']);
    await flushMicrotasks();
    app.enableShortcuts.mockClear();
    const again = suspendViewerShortcuts();
    again();
    expect(calls(app)).toEqual([false, true]);
  });

  it('a replacement load during a hold (Clean while the dialog is open): off until the next load, then held off', async () => {
    const { app } = await renderLoaded(CALIBRATED, <DicomViewer list={['/a', '/b']} isClean />);
    const release = suspendViewerShortcuts();
    fireEvent.click(screen.getByTestId('clean'));
    release();
    expect(calls(app)).not.toContain(true);
    // A load while another hold is taken: dwv's own switch-on is undone.
    const second = suspendViewerShortcuts();
    loadStack(app, CALIBRATED, ['/a', '/b']);
    await flushMicrotasks();
    expect(calls(app).at(-1)).toBe(false);
    second();
    expect(calls(app).at(-1)).toBe(true);
  });

  it('a stale menu’s close never closes a newer menu nor releases its hold', async () => {
    const { app } = await renderWithMenu();
    openByMouse();
    const stale = latestMenu().props;
    act(() => stale.onClose());
    openByMouse();
    app.enableShortcuts.mockClear();
    act(() => stale.onClose());
    expect(queryMenu()).not.toBeNull();
    expect(areViewerShortcutsSuspended()).toBe(true);
    expect(calls(app)).toEqual([]);
    act(() => latestMenu().props.onClose());
    expect(calls(app)).toEqual([true]);
  });

  it.each(['menu first', 'dialog first'])(
    'overlapping menu and dialog (%s): restored only after both are released',
    async (order) => {
      const { app } = await renderWithMenu();
      const ruler = annotation('ruler', 25, 'unit.mm');
      app.annotations.push(ruler);
      // The dialog itself is modal; another holder stands in for one of them.
      const other = order === 'menu first' ? undefined : suspendViewerShortcuts();
      openByMouse();
      const dialogHold = order === 'menu first' ? suspendViewerShortcuts() : undefined;
      act(() => latestMenu().props.onClose());
      expect(calls(app)).toEqual([false]);
      if (dialogHold) dialogHold();
      if (other) other();
      expect(calls(app)).toEqual([false, true]);

      // And with the real dialog: open, then the menu's hold ends first.
      app.enableShortcuts.mockClear();
      doubleClick(ruler, dwvSave(app, ruler));
      const menuHold = suspendViewerShortcuts();
      fireEvent.keyDown(within(dialog()).getByRole('button', { name: 'Close' }), { key: 'Escape' });
      await waitFor(() => expect(queryDialog()).toBeNull());
      expect(calls(app)).toEqual([false]);
      menuHold();
      expect(calls(app)).toEqual([false, true]);
    }
  );

  it('two viewers: a menu in one switches both off; unmounting the other meanwhile restores nothing', async () => {
    const { unmount: unmountSecond } = render(<DicomViewer list={['/b']} />);
    const second = mockApps[mockApps.length - 1];
    await waitFor(() => expect(second.loadURLs).toHaveBeenCalled());
    loadStack(second, CALIBRATED, ['/b']);
    const { app: first } = await renderWithMenu();
    second.enableShortcuts.mockClear();
    openByMouse(viewports()[1]);
    expect(calls(first)).toEqual([false]);
    expect(calls(second)).toEqual([false]);
    unmountSecond();
    expect(calls(first)).toEqual([false]);
    expect(calls(second)).toEqual([false, false]);
    act(() => latestMenu().props.onClose());
    expect(calls(first)).toEqual([false, true]);
    // The unmounted viewer's App is never switched on again.
    expect(calls(second)).toEqual([false, false]);
  });

  it('a viewer not loaded yet is never switched on by a release; dwv’s own setup is then checked', async () => {
    const { app: loaded } = await renderWithMenu();
    render(<DicomViewer list={['/b']} />);
    const pending = mockApps[mockApps.length - 1];
    await waitFor(() => expect(pending.loadURLs).toHaveBeenCalled());
    openByMouse(viewports()[0]);
    act(() => latestMenu().props.onClose());
    expect(calls(loaded)).toEqual([false, true]);
    expect(calls(pending)).toEqual([false]);

    // Its load during a hold: dwv switches its shortcuts on (setup); the
    // viewer switches them off again right after (a microtask, before any
    // key event), and on with the hold's release.
    pending.enableShortcuts.mockClear();
    openByMouse(viewports()[0]);
    loadStack(pending, CALIBRATED, ['/b']);
    expect(calls(pending)).toEqual([false, true]);
    await flushMicrotasks();
    expect(calls(pending)).toEqual([false, true, false]);
    act(() => latestMenu().props.onClose());
    expect(calls(pending)).toEqual([false, true, false, true]);
  });

  it('the check after dwv’s setup does nothing once the hold is released, the viewer unmounted or its App replaced', async () => {
    const { app, unmount } = await renderWithMenu();
    // Released before the microtask runs: nothing switched off.
    openByMouse();
    act(() => {
      app.fire('viewlayeradd', { dataid: '0' });
      latestMenu().props.onClose();
    });
    app.enableShortcuts.mockClear();
    await flushMicrotasks();
    expect(calls(app)).toEqual([]);

    // No hold: dwv's own switch stands.
    act(() => app.fire('viewlayeradd', { dataid: '0' }));
    await flushMicrotasks();
    expect(calls(app)).toEqual([]);

    // Unmounted before the microtask: never touched again after cleanup.
    const hold = suspendViewerShortcuts();
    act(() => app.fire('viewlayeradd', { dataid: '0' }));
    unmount();
    const atUnmount = calls(app).length;
    await flushMicrotasks();
    expect(calls(app)).toHaveLength(atUnmount);
    expect(calls(app).at(-1)).toBe(false);
    hold();
    expect(calls(app)).toHaveLength(atUnmount);
  });

  it('unmounting with the menu open releases the hold and switches its own dwv shortcuts off', async () => {
    const { app, unmount } = await renderWithMenu();
    openByMouse();
    unmount();
    expect(areViewerShortcutsSuspended()).toBe(false);
    expect(calls(app).at(-1)).toBe(false);
  });

  it('unmounting without any overlay switches its own dwv shortcuts off (dwv’s reset keeps its listener)', async () => {
    const { app, unmount } = await renderWithMenu();
    unmount();
    expect(calls(app)).toEqual([false]);
  });

  it('React StrictMode: no shortcut switched on before dwv’s setup, no hold leaked, off after unmount', async () => {
    const view = render(
      <StrictMode>
        <DicomViewer list={['/a', '/b']} renderContextActions={renderMenu} />
      </StrictMode>
    );
    const app = mockApps[mockApps.length - 1];
    await waitFor(() => expect(app.loadURLs).toHaveBeenCalled());
    // The development remount kept the App: nothing switched on.
    expect(calls(app)).not.toContain(true);
    // A hold and its release before any load: still nothing switched on.
    suspendViewerShortcuts()();
    expect(calls(app)).not.toContain(true);
    loadStack(app, CALIBRATED, ['/a', '/b']);
    await flushMicrotasks();
    app.enableShortcuts.mockClear();
    openByMouse();
    expect(calls(app)).toEqual([false]);
    act(() => latestMenu().props.onClose());
    expect(calls(app)).toEqual([false, true]);
    openByMouse();
    view.unmount();
    expect(areViewerShortcutsSuspended()).toBe(false);
    expect(calls(app).at(-1)).toBe(false);
  });

  it('the public viewer (no context actions) takes no hold: the browser’s own menu', async () => {
    const { app } = await renderLoaded();
    const event = createEvent.contextMenu(viewports()[0], { clientX: 40, clientY: 30 });
    fireEvent(viewports()[0], event);
    expect(event.defaultPrevented).toBe(false);
    fireEvent.keyDown(viewports()[0], { key: 'F10', shiftKey: true });
    expect(calls(app)).toEqual([]);
    expect(areViewerShortcutsSuspended()).toBe(false);
  });
});
