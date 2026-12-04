/**
 * Issue #80: the measurement labels the viewer paints, end to end through
 * DicomViewer (its load events, draw layers, toolbar and Measurement
 * dialog), on real Konva layers laid out as dwv 0.35 lays out its Ruler /
 * Rectangle drawings. dwv itself is a fake App per viewer: synthetic
 * headers, annotations whose own (dwv) label text is deliberately wrong.
 * Painting is recorded from the canvas 2D context (`fillText`).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { custom } from 'dwv';
import { DicomViewer } from './DicomViewer';
import { LABEL_GUARD_ATTRIBUTE } from './DicomViewer.labelGuard';

const Konva = require('konva/lib/index.js').default ?? require('konva/lib/index.js');

type Listener = (event: unknown) => void;
/** dwv's text on every label: what must never be painted. */
const DWV_TEXT = '86.33 mm';

interface FakeAnnotation {
  id: string;
  textExpr: string;
  mathShape: object;
  quantification: unknown;
  referencedSopInstanceUID: string;
}
interface FakeDrawLayer {
  container: HTMLDivElement;
  stage: InstanceType<typeof Konva.Stage>;
  layer: InstanceType<typeof Konva.Layer>;
  api: Record<string, () => unknown>;
}
interface FakeApp {
  listeners: Record<string, Listener[]>;
  fire: (name: string, event: unknown) => void;
  annotations: FakeAnnotation[];
  drawLayers: FakeDrawLayer[];
  spacing: { x: number; y: number };
  imageUids: string[];
  index: number;
  removed: boolean;
  loadURLs: jest.Mock;
}
const mockApps: FakeApp[] = [];

jest.mock('dwv', () => {
  const makeApp = () => {
    const app: FakeApp = {
      listeners: {},
      fire: (name, event) => app.listeners[name]?.forEach((listener) => listener(event)),
      annotations: [],
      drawLayers: [],
      spacing: { x: 0.5, y: 0.5 },
      imageUids: ['uid-0', 'uid-1'],
      index: 1,
      removed: false,
      loadURLs: jest.fn(),
    };
    mockApps.push(app);
    const viewController = {
      canScroll: () => true,
      isMonochrome: () => true,
      getCurrentIndex: () => ({ getValues: () => [0, 0, app.index] }),
      get2DSpacing: () => app.spacing,
      getLengthUnit: () => 'unit.mm',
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
      defaultOnKeydown: jest.fn(),
      getStyle: () => undefined,
      setTool: jest.fn(),
      setToolFeatures: jest.fn(),
      getActiveLayerGroup: () => ({
        setActiveLayer: jest.fn(),
        setActiveLayerById: jest.fn(),
        getDrawLayers: () => [],
      }),
      getMetaData: () => ({}),
      getDataIds: () => (app.removed ? [] : ['0', 'annotations']),
      getData: (dataId: string) => {
        if (app.removed) return undefined;
        if (dataId === 'annotations') {
          return {
            annotationGroup: {
              getList: () => app.annotations,
              find: (id: string) => app.annotations.find((a) => a.id === id),
            },
          };
        }
        return { image };
      },
      getViewLayersByDataId: () => [
        { getViewController: () => viewController, getId: () => 'view-0' },
      ],
      getDrawLayers: () => app.drawLayers.map((drawLayer) => drawLayer.api),
      getToolboxController: () => ({ enableShortcuts: jest.fn() }),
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
// The real toolbar (its calibration chip), without its data grids.
jest.mock('./DicomViewerTags', () => ({ DicomViewerTags: () => null }));
jest.mock('./DicomViewerErroredItems', () => ({ DicomViewerErroredItems: () => null }));
jest.mock('./DicomViewerSidebar', () => ({ DicomViewerSidebar: () => null }));
jest.mock('./DicomViewerFooter', () => ({ DicomViewerFooter: () => null }));
jest.mock('./DicomViewerDropbox', () => ({ DicomViewerDropbox: () => null }));

/*
 * Canvas: a recording 2D context; animation frames run explicitly.
 * `painted`: texts painted on a shown draw layer (guarded: the viewer's CSS
 * shows it); `hiddenPainted`: on a draw layer the CSS still hides.
 * `contents`: what each canvas holds now (cleared by Konva's clearRect).
 */
let painted: string[] = [];
let hiddenPainted: string[] = [];
const contents = new Map<HTMLCanvasElement, string[]>();
const isShown = (canvas: HTMLCanvasElement) =>
  canvas.closest('.drawLayer')?.getAttribute(LABEL_GUARD_ATTRIBUTE) === 'guarded';
let frames: FrameRequestCallback[] = [];
const runFrames = () =>
  act(() => {
    for (let round = 0; frames.length && round < 10; round++) {
      frames.splice(0).forEach((frame) => frame(0));
    }
  });
beforeAll(() => {
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    return recordingContext(this);
  });
});
/** A 2D context recording what it paints on `canvas`. */
const recordingContext = (canvas: HTMLCanvasElement) => {
  const state: Record<string | symbol, unknown> = {
    canvas,
    fillText: (text: string) => {
      contents.set(canvas, [...(contents.get(canvas) ?? []), String(text)]);
      (isShown(canvas) ? painted : hiddenPainted).push(String(text));
    },
    clearRect: () => contents.set(canvas, []),
    measureText: (text: string) => ({ width: String(text).length * 6 }),
    getLineDash: () => [],
  };
  return new Proxy(state, {
    get: (target, key) => (key in target ? target[key] : () => undefined),
    set: (target, key, value) => {
      target[key] = value;
      return true;
    },
  }) as never;
};

/* dwv-like data */
const SIZE_64 = { '00280010': ['64'], '00280011': ['64'] };
const CALIBRATED = {
  ...SIZE_64,
  // A synthetic single-frame CT cross-sectional image (Issue #80 F1).
  '00080016': ['1.2.840.10008.5.1.4.1.1.2'],
  '00080060': ['CT'],
  '00080008': ['ORIGINAL', 'PRIMARY', 'AXIAL'],
  '00200037': ['1', '0', '0', '0', '1', '0'],
  '00200032': ['0', '0', '0'],
  '00280030': ['0.5', '0.5'],
};
const elementsOf = (header: Record<string, string[]>, uid: string) =>
  Object.fromEntries(
    Object.entries({ ...header, '00080018': [uid] }).map(([tag, value]) => [tag, { value }])
  );
const LINE = { getWorldLength: () => null };
const ruler = (id: string, value: number, textExpr = '{length}'): FakeAnnotation => ({
  id,
  textExpr,
  mathShape: LINE,
  quantification: { length: { value, unit: 'unit.mm' } },
  referencedSopInstanceUID: 'uid-1',
});

/** A dwv draw layer holding the shapes of `annotations`, dwv's text on each. */
const addDrawLayer = (app: FakeApp, annotations: FakeAnnotation[]) => {
  const container = document.createElement('div');
  container.className = 'layer drawLayer';
  document.querySelector('.dicom-viewer-layers')?.appendChild(container);
  const stage = new Konva.Stage({ container, width: 200, height: 200 });
  const layer = new Konva.Layer({ listening: false });
  stage.add(layer);
  // dwv: finished drawings in their image position's group; the Draw
  // tool's drawing in progress ("tmp" here) directly on the layer.
  const position = new Konva.Group({ name: 'position-group', id: '#0-0-1' });
  layer.add(position);
  for (const annotation of annotations) {
    const group = new Konva.Group({ name: 'ruler-group', id: annotation.id });
    const label = new Konva.Label({ name: 'label' });
    label.add(new Konva.Tag({ name: 'tag' }));
    label.add(new Konva.Text({ name: 'text', text: DWV_TEXT }));
    group.add(new Konva.Line({ name: 'shape', points: [0, 0, 10, 10] }));
    group.add(label);
    (annotation.id.startsWith('tmp') ? layer : position).add(group);
  }
  const drawLayer: FakeDrawLayer = {
    container,
    stage,
    layer,
    api: {
      getKonvaLayer: () => layer,
      getKonvaStage: () => stage,
      getDataId: () => 'annotations',
      getReferenceLayerId: () => 'view-0',
    },
  };
  app.drawLayers.push(drawLayer);
  // dwv paints a new layer's existing annotations before it reports it.
  layer.draw();
  act(() => app.fire('drawlayeradd', { dataid: 'annotations' }));
  return drawLayer;
};
/** dwv loading `count` images of `header` (each its own `loaditem`). */
const loadStack = (app: FakeApp, header: Record<string, string[]>, dataId = '0') => {
  act(() => {
    app.fire('loadstart', { dataid: dataId });
    app.imageUids.forEach((uid, i) => {
      app.fire('loaditem', { dataid: dataId, source: `/${i}`, data: elementsOf(header, uid) });
      app.fire(i === 0 ? 'dataadd' : 'dataupdate', { dataid: dataId });
    });
    app.fire('loadend', { dataid: dataId });
  });
  runFrames();
};
const renderViewer = async (list = ['/0', '/1']) => {
  const view = render(<DicomViewer list={list} />);
  const app = mockApps[mockApps.length - 1];
  await waitFor(() => expect(app.loadURLs).toHaveBeenCalled());
  return { ...view, app };
};
/** What a draw layer shows now (nothing while hidden). */
const shownOf = (drawLayer: FakeDrawLayer) =>
  isShown(drawLayer.layer.getNativeCanvasElement())
    ? (contents.get(drawLayer.layer.getNativeCanvasElement()) ?? [])
    : [];
/** The label texts the layer paints now. */
const paintOf = (drawLayer: FakeDrawLayer) => {
  painted = [];
  drawLayer.layer.draw();
  return [...painted];
};

beforeEach(() => {
  mockApps.length = 0;
  painted = [];
  hiddenPainted = [];
  contents.clear();
  frames = [];
  jest.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => frames.push(frame));
  jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: jest.fn(() => Promise.resolve()) },
    configurable: true,
  });
});
afterEach(() => {
  (window.requestAnimationFrame as jest.Mock).mockRestore?.();
  (window.cancelAnimationFrame as jest.Mock).mockRestore?.();
});

describe('measurement labels through the viewer (Issue #80)', () => {
  it('existing annotations: hidden until guarded, then the policy’s text only', async () => {
    const { app } = await renderViewer();
    app.annotations.push(ruler('a1', 25));
    // Annotations arrive with the data, before the images finished loading.
    act(() => app.fire('loadstart', { dataid: '0' }));
    const drawLayer = addDrawLayer(app, app.annotations);
    // dwv painted its own text before reporting the layer: never shown.
    expect(hiddenPainted).toContain(DWV_TEXT);
    expect(drawLayer.container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe('guarded');
    // Shown from then on, with the pending volume: unavailable, no size.
    expect(shownOf(drawLayer)).toEqual(['Measurement unavailable']);
    expect(paintOf(drawLayer)).toEqual(['Measurement unavailable']);
    // No calibration claim in the toolbar while loading.
    expect(screen.queryByTestId('length-calibration')).toBeNull();

    act(() => {
      app.imageUids.forEach((uid, i) => {
        app.fire('loaditem', { dataid: '0', source: `/${i}`, data: elementsOf(CALIBRATED, uid) });
        app.fire(i === 0 ? 'dataadd' : 'dataupdate', { dataid: '0' });
      });
      app.fire('loadend', { dataid: '0' });
    });
    runFrames();
    // Verified: the layers are repainted with the measurement.
    expect(shownOf(drawLayer)).toEqual(['25 mm']);
    expect(paintOf(drawLayer)).toEqual(['25 mm']);
    expect(screen.getByTestId('length-calibration').dataset.status).toBe('verified');
  });

  it('canvas, dialog, Copy and toolbar agree; notes are never copied', async () => {
    const { app } = await renderViewer();
    loadStack(app, CALIBRATED);
    const annotation = ruler('a1', 35.3412, 'Lesion\nsecond line {length}');
    app.annotations.push(annotation);
    const drawLayer = addDrawLayer(app, [annotation]);
    const canvas = paintOf(drawLayer);
    expect(canvas).toEqual(['35.34 mm', 'Note: Lesion', 'Note: second line']);

    act(() =>
      (custom as { openRoiDialog: (a: unknown, s: unknown) => void }).openRoiDialog(
        annotation,
        jest.fn()
      )
    );
    const dialog = within(screen.getByTestId('measurement-dialog'));
    expect(dialog.getByTestId('measurement-value').textContent).toBe(canvas[0]);
    expect(dialog.getByTestId('measurement-label-text').textContent).toBe(canvas.join('\n'));
    expect(screen.getByTestId('length-calibration').textContent).toBe('mm · 0.5 × 0.5 mm/px');

    fireEvent.click(dialog.getByRole('button', { name: 'Copy' }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'Length: 35.34 mm — Calibrated (Pixel Spacing)'
      )
    );
    expect(String((navigator.clipboard.writeText as jest.Mock).mock.calls[0][0])).not.toMatch(
      /Lesion|second/
    );
  });

  it('a drawing being drawn (no annotation yet) paints the preview mark', async () => {
    const { app } = await renderViewer();
    loadStack(app, CALIBRATED);
    const drawLayer = addDrawLayer(app, [ruler('tmp', 1)]);
    expect(paintOf(drawLayer)).toEqual(['…']);
  });

  it('a drawing left without its annotation (orphan) is unavailable, never a preview', async () => {
    const { app } = await renderViewer();
    loadStack(app, CALIBRATED);
    // In its position group, but not in this viewer's annotations.
    const drawLayer = addDrawLayer(app, [ruler('orphan', 1)]);
    expect(paintOf(drawLayer)).toEqual(['Measurement unavailable']);
  });

  it('follows edits (anchors, label, undo/redo) through dwv’s own repaint', async () => {
    const { app } = await renderViewer();
    loadStack(app, CALIBRATED);
    const annotation = ruler('a1', 25);
    app.annotations.push(annotation);
    const drawLayer = addDrawLayer(app, [annotation]);
    annotation.quantification = { length: { value: 44.65, unit: 'unit.mm' } };
    expect(paintOf(drawLayer)).toEqual(['44.65 mm']);
    annotation.textExpr = 'Cyst';
    expect(paintOf(drawLayer)).toEqual(['Note: Cyst']);
    annotation.textExpr = '{length}';
    expect(paintOf(drawLayer)).toEqual(['44.65 mm']);
  });

  it('a new load: labels unavailable at once; a replacement layer is guarded too', async () => {
    const { app } = await renderViewer();
    loadStack(app, CALIBRATED);
    const annotation = ruler('a1', 25);
    app.annotations.push(annotation);
    const first = addDrawLayer(app, [annotation]);
    expect(paintOf(first)).toEqual(['25 mm']);

    act(() => app.fire('loadstart', { dataid: '1' }));
    // At once: the old stack's labels are repainted before a frame.
    runFrames();
    expect(shownOf(first)).toEqual(['Measurement unavailable']);
    expect(paintOf(first)).toEqual(['Measurement unavailable']);
    expect(screen.getByTestId('length-calibration').dataset.status).toBe('pending');

    // The next stack (data id "1") and its own new draw layer.
    act(() => {
      app.imageUids.forEach((uid, i) => {
        app.fire('loaditem', { dataid: '1', source: `/${i}`, data: elementsOf(CALIBRATED, uid) });
        app.fire(i === 0 ? 'dataadd' : 'dataupdate', { dataid: '1' });
      });
      app.fire('loadend', { dataid: '1' });
    });
    runFrames();
    const second = addDrawLayer(app, [annotation]);
    expect(second.container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe('guarded');
    expect(paintOf(second)).toEqual(['25 mm']);
  });

  it('a load error after verification: unavailable on the canvas at once (no frame)', async () => {
    const { app } = await renderViewer();
    loadStack(app, CALIBRATED);
    const annotation = ruler('a1', 25);
    app.annotations.push(annotation);
    const drawLayer = addDrawLayer(app, [annotation]);
    expect(shownOf(drawLayer)).toEqual(['25 mm']);
    act(() => app.fire('error', { dataid: '0', source: '/1', error: new Error('late') }));
    // Before any frame runs: repainted in the same task as the error.
    expect(shownOf(drawLayer)).toEqual(['Measurement unavailable']);
    runFrames();
    expect(screen.getByTestId('length-calibration').dataset.status).toBe('unavailable');
  });

  it('F2: a label that cannot be rewritten after an invalidation hides the layer (no old value)', async () => {
    const { app } = await renderViewer();
    loadStack(app, CALIBRATED);
    const annotation = ruler('a1', 25);
    app.annotations.push(annotation);
    const drawLayer = addDrawLayer(app, [annotation]);
    expect(shownOf(drawLayer)).toEqual(['25 mm']);
    // The Konva text node now refuses every new text (throws).
    const text = drawLayer.layer.findOne('Text');
    const read = text.text.bind(text);
    text.text = (value?: string) => {
      if (value === undefined) return read();
      throw new Error('synthetic setter failure');
    };
    act(() => app.fire('error', { dataid: '0', source: '/1', error: new Error('late') }));
    // In the same task: concealed, neither the old verified value nor dwv's text.
    expect(shownOf(drawLayer)).toEqual([]);
    expect(drawLayer.container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBeNull();
    expect(drawLayer.layer.visible()).toBe(false);
    runFrames();
    expect(shownOf(drawLayer)).toEqual([]);
  });

  it('unmount removes every guard: the layers are hidden, nothing guarded remains', async () => {
    const { app, unmount } = await renderViewer();
    loadStack(app, CALIBRATED);
    app.annotations.push(ruler('a1', 25));
    const drawLayer = addDrawLayer(app, app.annotations);
    unmount();
    expect(drawLayer.container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBeNull();
    expect(shownOf(drawLayer)).toEqual([]);
    expect(
      (drawLayer.layer.eventListeners.beforeDraw ?? []).filter(
        (listener: { name: string }) => listener.name === 'measurementLabels'
      )
    ).toHaveLength(0);
  });

  it('isolates two viewers (same annotation id, different calibrations)', async () => {
    const a = await renderViewer(['/0', '/1']);
    const b = await renderViewer(['/2', '/3']);
    loadStack(a.app, CALIBRATED);
    // The second viewer's images are not calibrated in the patient.
    b.app.spacing = { x: 1, y: 1 };
    loadStack(b.app, { ...SIZE_64, '00280034': ['1', '1'] });
    a.app.annotations.push(ruler('same', 25));
    b.app.annotations.push(ruler('same', 25));
    const layerA = addDrawLayer(a.app, a.app.annotations);
    const layerB = addDrawLayer(b.app, b.app.annotations);
    expect(paintOf(layerA)).toEqual(['25 mm']);
    expect(paintOf(layerB)).toEqual(['Measurement unavailable']);
  });

  it('never writes dwv’s module-wide label templates', async () => {
    const { app } = await renderViewer();
    loadStack(app, CALIBRATED);
    app.annotations.push(ruler('a1', 25));
    addDrawLayer(app, app.annotations);
    expect(custom).not.toHaveProperty('labelTexts');
  });

});

/** In every test: dwv's own text is never shown, and no shown canvas holds it. */
afterEach(() => {
  expect(painted).not.toContain(DWV_TEXT);
  for (const [canvas, texts] of contents) {
    if (isShown(canvas)) expect(texts).not.toContain(DWV_TEXT);
  }
});
