/**
 * Issue #80: the label guard, on real Konva (the version dwv 0.35 draws
 * with), laid out as dwv lays out its Ruler / Rectangle drawings (shape
 * group > Konva.Label "label" > Konva.Text "text"). Painting is recorded
 * from the canvas 2D context (`fillText`): what would be on screen.
 * jsdom has no canvas, so the 2D context is a recording stub.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LABEL_GUARD_ATTRIBUTE,
  LABEL_GUARD_EVENT,
  LABEL_GUARD_ON,
  attachLabelGuard,
  detachLabelGuard,
  guardLayerLabels,
  redrawLabelGuard,
  type GuardLayer,
  type LabelResolver,
} from './DicomViewer.labelGuard';
import { PREVIEW_TEXT, UNAVAILABLE_TEXT } from './DicomViewer.measurementPolicy';

// The browser build (the package's main entry needs the node `canvas`).
const Konva = require('konva/lib/index.js').default ?? require('konva/lib/index.js');

/** Every text painted on any canvas, in order. */
let painted: string[] = [];
const recordingContext = (canvas: HTMLCanvasElement) => {
  const state: Record<string | symbol, unknown> = {
    canvas,
    fillText: (text: string) => painted.push(String(text)),
    strokeText: (text: string) => painted.push(String(text)),
    measureText: (text: string) => ({
      width: String(text).length * 6,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2,
      fontBoundingBoxAscent: 8,
      fontBoundingBoxDescent: 2,
    }),
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    createLinearGradient: () => ({ addColorStop: () => undefined }),
    createRadialGradient: () => ({ addColorStop: () => undefined }),
    createPattern: () => ({}),
    isPointInPath: () => false,
    getLineDash: () => [],
  };
  return new Proxy(state, {
    get: (target, key) => (key in target ? target[key] : () => undefined),
    set: (target, key, value) => {
      target[key] = value;
      return true;
    },
  });
};
beforeAll(() => {
  jest
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation(function (this: HTMLCanvasElement) {
      return recordingContext(this) as never;
    });
});
beforeEach(() => {
  painted = [];
});

/** A dwv draw layer: its div (class "layer drawLayer"), stage and layer. */
const drawLayer = () => {
  const container = document.createElement('div');
  container.className = 'layer drawLayer';
  document.body.appendChild(container);
  const stage = new Konva.Stage({ container, width: 200, height: 200 });
  const layer = new Konva.Layer({ listening: false });
  stage.add(layer);
  return { container, stage, layer };
};
/** A dwv drawing: its group (`id`: the annotation's tracking UID) and label. */
const drawing = (
  layer: InstanceType<typeof Konva.Layer>,
  groupName: string,
  id: string,
  nativeText: string
) => {
  const group = new Konva.Group({ name: groupName, id, draggable: true });
  const label = new Konva.Label({ name: 'label', x: 10, y: 10 });
  const text = new Konva.Text({ name: 'text', text: nativeText, fontSize: 12 });
  label.add(new Konva.Tag({ name: 'tag' }));
  label.add(text);
  group.add(new Konva.Line({ name: 'shape', points: [0, 0, 50, 50], stroke: 'yellow' }));
  group.add(label);
  layer.add(group);
  return { group, label, text };
};
const asGuardLayer = (layer: unknown) => layer as GuardLayer;
/** A resolver of fixed texts by drawing id (undefined: being drawn). */
const resolverOf = (texts: Record<string, string | undefined>) =>
  jest.fn<ReturnType<LabelResolver>, Parameters<LabelResolver>>((id) => texts[id]);

afterEach(() => {
  document.body.innerHTML = '';
});

describe('label guard on real Konva', () => {
  it('paints the policy’s text, never dwv’s, from the very first paint', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', '86.33 mm');
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBeNull();

    attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container);

    expect(painted).toEqual(['25 mm']);
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe(LABEL_GUARD_ON);
  });

  it('replaces dwv’s text on every later paint (edits, undo, redo, slice change)', () => {
    const { container, layer } = drawLayer();
    const { text } = drawing(layer, 'ruler-group', 'a1', '86.33 mm');
    attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container);
    painted = [];
    for (const native of ['NaN mm', '{length}', '99.99 mm']) {
      // dwv updates its label, then paints.
      text.text(native);
      layer.draw();
    }
    expect(painted).toEqual(['25 mm', '25 mm', '25 mm']);
  });

  it('passes the measurement of the shape group: length for a Ruler, area for a Rectangle', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'r', 'x');
    drawing(layer, 'rectangle-group', 'q', 'y');
    const resolve = resolverOf({ r: '1 mm', q: '2 cm²' });
    attachLabelGuard(asGuardLayer(layer), resolve, container);
    expect(resolve).toHaveBeenCalledWith('r', 'length');
    expect(resolve).toHaveBeenCalledWith('q', 'area');
    expect(painted.sort()).toEqual(['1 mm', '2 cm²']);
  });

  it('paints a multiline label (the measurement, then the user’s notes)', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', 'Lesion 86.33 mm');
    attachLabelGuard(
      asGuardLayer(layer),
      resolverOf({ a1: '25 mm\nNote: Lesion\nNote: second line' }),
      container
    );
    expect(painted).toEqual(['25 mm', 'Note: Lesion', 'Note: second line']);
  });

  it('a drawing dwv left without its annotation (in a position group) is unavailable', () => {
    const { container, layer } = drawLayer();
    const position = new Konva.Group({ name: 'position-group', id: '#0-0-2' });
    layer.add(position);
    const { group } = drawing(layer, 'ruler-group', 'orphan', '86.33 mm');
    position.add(group);
    attachLabelGuard(asGuardLayer(layer), resolverOf({}), container);
    expect(painted).toEqual([UNAVAILABLE_TEXT]);
  });

  it('a drawing still being drawn (no annotation yet) shows the preview mark', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'tmp', '12.34 mm');
    attachLabelGuard(asGuardLayer(layer), resolverOf({}), container);
    expect(painted).toEqual([PREVIEW_TEXT]);
  });

  it.each([
    ['an unknown shape group', 'circle-group', 'label', 'text', 'c1'],
    ['a text outside a label', 'ruler-group', 'other', 'text', 'a1'],
    ['an unnamed text', 'ruler-group', 'label', 'caption', 'a1'],
    ['a group without id', 'ruler-group', 'label', 'text', ''],
  ])('%s: unavailable, never dwv’s text', (_, groupName, labelName, textName, id) => {
    const { container, layer } = drawLayer();
    const group = new Konva.Group({ name: groupName, id });
    const label = new Konva.Label({ name: labelName });
    label.add(new Konva.Text({ name: textName, text: '86.33 mm' }));
    group.add(label);
    layer.add(group);
    attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm', c1: '1 mm' }), container);
    expect(painted).toEqual([UNAVAILABLE_TEXT]);
  });

  it('a text directly on the layer (no group): unavailable', () => {
    const { container, layer } = drawLayer();
    layer.add(new Konva.Text({ name: 'text', text: '86.33 mm' }));
    attachLabelGuard(asGuardLayer(layer), resolverOf({}), container);
    expect(painted).toEqual([UNAVAILABLE_TEXT]);
  });

  it('a resolver that throws: unavailable for that label, the others unaffected', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'bad', '86.33 mm');
    drawing(layer, 'ruler-group', 'good', '1 mm');
    const resolve: LabelResolver = (id) => {
      if (id === 'bad') throw new Error('broken annotation');
      return '25 mm';
    };
    attachLabelGuard(asGuardLayer(layer), resolve, container);
    expect(painted).toEqual([UNAVAILABLE_TEXT, '25 mm']);
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe(LABEL_GUARD_ON);
  });

  it('a layer whose labels cannot be found is hidden (its container loses the mark)', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', '86.33 mm');
    attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container);
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe(LABEL_GUARD_ON);
    jest.spyOn(layer, 'find').mockImplementation(() => {
      throw new Error('unexpected structure');
    });
    layer.draw();
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBeNull();
  });

  it('never attached when its first guard fails: stays hidden', () => {
    const { container, layer } = drawLayer();
    jest.spyOn(layer, 'find').mockImplementation(() => 'not a list' as never);
    attachLabelGuard(asGuardLayer(layer), resolverOf({}), container);
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBeNull();
  });

  it('sets text only when it differs: no redraw loop, no extra change events', () => {
    const { container, layer } = drawLayer();
    const { text } = drawing(layer, 'ruler-group', 'a1', '86.33 mm');
    const changes = jest.fn();
    text.on('textChange', changes);
    // Konva's batched draws: animation frames, run here one round at a time.
    const frames: FrameRequestCallback[] = [];
    const raf = jest
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((frame) => frames.push(frame));
    try {
      attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container);
      expect(changes).toHaveBeenCalledTimes(1);
      // The change asks for (at most) one more draw; that draw changes
      // nothing and asks for none: it converges.
      let rounds = 0;
      while (frames.length && rounds < 5) {
        rounds++;
        frames.splice(0).forEach((frame) => frame(0));
      }
      expect(frames).toHaveLength(0);
      expect(rounds).toBeLessThanOrEqual(1);
      layer.draw();
      layer.draw();
      expect(changes).toHaveBeenCalledTimes(1);
      expect(frames).toHaveLength(0);
    } finally {
      raf.mockRestore();
    }
  });

  it('attaching again replaces the listener (one guard per layer)', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', '86.33 mm');
    const first = resolverOf({ a1: 'first' });
    const second = resolverOf({ a1: 'second' });
    attachLabelGuard(asGuardLayer(layer), first, container);
    attachLabelGuard(asGuardLayer(layer), second, container);
    first.mockClear();
    second.mockClear();
    painted = [];
    layer.draw();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(painted).toEqual(['second']);
    expect(layer.eventListeners.beforeDraw).toHaveLength(1);
  });

  it('detaching hides the layer and removes only its own listener', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', '86.33 mm');
    const other = jest.fn();
    layer.on('beforeDraw.rulerEndTicks', other);
    attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container);
    detachLabelGuard(asGuardLayer(layer), container);
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBeNull();
    expect(
      (layer.eventListeners.beforeDraw ?? []).map((l: { name: string }) => l.name)
    ).toEqual(['rulerEndTicks']);
    expect(LABEL_GUARD_EVENT).toBe('beforeDraw.measurementLabels');
  });

  it('isolates viewers: each layer paints its own viewer’s policy', () => {
    const a = drawLayer();
    const b = drawLayer();
    // The same tracking UID in both (e.g. the same annotation file).
    drawing(a.layer, 'ruler-group', 'same', 'dwv A');
    drawing(b.layer, 'ruler-group', 'same', 'dwv B');
    attachLabelGuard(asGuardLayer(a.layer), resolverOf({ same: '25 mm' }), a.container);
    attachLabelGuard(asGuardLayer(b.layer), resolverOf({ same: '10 px' }), b.container);
    painted = [];
    a.layer.draw();
    b.layer.draw();
    expect(painted).toEqual(['25 mm', '10 px']);
    detachLabelGuard(asGuardLayer(a.layer), a.container);
    painted = [];
    b.layer.draw();
    expect(painted).toEqual(['10 px']);
    expect(b.container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe(LABEL_GUARD_ON);
  });

  it('guardLayerLabels reports a layer it cannot read', () => {
    const broken = { find: () => { throw new Error('x'); } } as unknown as GuardLayer;
    expect(guardLayerLabels(broken, resolverOf({}))).toBe(false);
  });
});

describe('F2: fail closed on every guard failure (real Konva)', () => {
  const NATIVE = '86.33 mm';
  type KonvaText = InstanceType<typeof Konva.Text>;
  /** Makes a Konva text node's setter throw (or ignore) for some texts. */
  const breakSetter = (text: KonvaText, mode: 'throw' | 'ignore', when: (value: string) => boolean = () => true) => {
    const original = text.text.bind(text);
    (text as unknown as { text: (value?: string) => unknown }).text = (value?: string) => {
      if (value === undefined) return original();
      if (!when(value)) return original(value);
      if (mode === 'throw') throw new Error('synthetic setter failure');
      return text;
    };
  };
  const canvasOf = (layer: InstanceType<typeof Konva.Layer>) =>
    (layer.getCanvas() as unknown as { _canvas: HTMLCanvasElement })._canvas;
  const expectConcealed = (layer: InstanceType<typeof Konva.Layer>, container: Element | null) => {
    if (container) expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBeNull();
    expect(layer.visible()).toBe(false);
    // Konva hides the layer's canvas element itself.
    expect(canvasOf(layer).style.display).toBe('none');
  };

  it('the reviewer’s case: a setter that throws for the label and for "unavailable" hides the layer', () => {
    const { container, layer } = drawLayer();
    const { text } = drawing(layer, 'ruler-group', 'a1', NATIVE);
    breakSetter(text, 'throw');
    expect(guardLayerLabels(asGuardLayer(layer), resolverOf({ a1: '25 mm' }))).toBe(false);
    painted = [];
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(false);
    expectConcealed(layer, container);
    // The paint after the failed guard clears the layer and paints nothing.
    expect(painted).toEqual([]);
    // dwv's later paints never show its own text either.
    layer.draw();
    expect(painted).not.toContain(NATIVE);
    expect(painted).toEqual([]);
  });

  it('a setter that silently ignores the value is a failure too (read back)', () => {
    const { container, layer } = drawLayer();
    const { text } = drawing(layer, 'ruler-group', 'a1', NATIVE);
    breakSetter(text, 'ignore');
    painted = [];
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(false);
    expectConcealed(layer, container);
    expect(painted).toEqual([]);
  });

  it('a label that only takes "Measurement unavailable" is shown as unavailable', () => {
    const { container, layer } = drawLayer();
    const { text } = drawing(layer, 'ruler-group', 'a1', NATIVE);
    breakSetter(text, 'throw', (value) => value !== UNAVAILABLE_TEXT);
    painted = [];
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(true);
    expect(painted).toEqual([UNAVAILABLE_TEXT]);
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe(LABEL_GUARD_ON);
  });

  it('one bad label hides the whole layer, the good ones included', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'good', NATIVE);
    const { text } = drawing(layer, 'rectangle-group', 'bad', '9 cm²');
    breakSetter(text, 'throw');
    painted = [];
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ good: '1 mm', bad: '2 cm²' }), container)).toBe(false);
    expectConcealed(layer, container);
    expect(painted).toEqual([]);
  });

  it('listener registration that throws: hidden, also when it was guarded before', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', NATIVE);
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(true);
    const on = jest.spyOn(layer, 'on').mockImplementation(() => {
      throw new Error('synthetic registration failure');
    });
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(false);
    on.mockRestore();
    expectConcealed(layer, container);
    painted = [];
    layer.draw();
    expect(painted).toEqual([]);
  });

  it('missing container: never shown (nothing to mark), concealed by Konva', () => {
    const { layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', NATIVE);
    painted = [];
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), null)).toBe(false);
    expectConcealed(layer, null);
    expect(painted).toEqual([]);
    layer.draw();
    expect(painted).toEqual([]);
  });

  it('a failed first paint: hidden', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', NATIVE);
    const draw = jest.spyOn(layer, 'draw').mockImplementationOnce(() => {
      throw new Error('synthetic paint failure');
    });
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(false);
    draw.mockRestore();
    expectConcealed(layer, container);
  });

  it('a first paint during which the guard never ran: hidden', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', NATIVE);
    const draw = jest.spyOn(layer, 'draw').mockImplementationOnce(() => layer);
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(false);
    draw.mockRestore();
    expectConcealed(layer, container);
  });

  it('a failed repaint after invalidation (label setter): hidden at once, old label cleared', () => {
    const { container, layer } = drawLayer();
    const { text } = drawing(layer, 'ruler-group', 'a1', NATIVE);
    const texts: Record<string, string> = { a1: '25 mm' };
    attachLabelGuard(asGuardLayer(layer), (id) => texts[id], container);
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe(LABEL_GUARD_ON);
    // The volume is invalidated; the label can no longer be rewritten.
    texts.a1 = UNAVAILABLE_TEXT;
    breakSetter(text, 'throw');
    painted = [];
    expect(redrawLabelGuard(asGuardLayer(layer), container)).toBe(false);
    expectConcealed(layer, container);
    // Neither the old verified value nor dwv's text was painted again.
    expect(painted).toEqual([]);
  });

  it('a repaint that throws, or runs without the guard: hidden', () => {
    for (const failure of ['throw', 'skip'] as const) {
      const { container, layer } = drawLayer();
      drawing(layer, 'ruler-group', 'a1', NATIVE);
      attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container);
      const draw = jest.spyOn(layer, 'draw').mockImplementationOnce(() => {
        if (failure === 'throw') throw new Error('synthetic paint failure');
        return layer;
      });
      expect(redrawLabelGuard(asGuardLayer(layer), container)).toBe(false);
      draw.mockRestore();
      expectConcealed(layer, container);
    }
  });

  it('repainting a layer that was never guarded (or was detached) hides it', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', NATIVE);
    expect(redrawLabelGuard(asGuardLayer(layer), container)).toBe(false);
    expectConcealed(layer, container);
    const other = drawLayer();
    drawing(other.layer, 'ruler-group', 'b1', NATIVE);
    attachLabelGuard(asGuardLayer(other.layer), resolverOf({ b1: '1 mm' }), other.container);
    detachLabelGuard(asGuardLayer(other.layer), other.container);
    painted = [];
    expect(redrawLabelGuard(asGuardLayer(other.layer), other.container)).toBe(false);
    expectConcealed(other.layer, other.container);
    expect(painted).not.toContain(NATIVE);
  });

  it('detaching without a container conceals by Konva', () => {
    const { layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', NATIVE);
    detachLabelGuard(asGuardLayer(layer), null);
    expect(layer.visible()).toBe(false);
  });

  it('reattachment after a failure: shown again only after a fully guarded paint', () => {
    const { container, layer } = drawLayer();
    const { text } = drawing(layer, 'ruler-group', 'a1', NATIVE);
    const original = text.text;
    breakSetter(text, 'throw');
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(false);
    expectConcealed(layer, container);
    (text as unknown as { text: typeof original }).text = original;
    painted = [];
    expect(attachLabelGuard(asGuardLayer(layer), resolverOf({ a1: '25 mm' }), container)).toBe(true);
    expect(layer.visible()).toBe(true);
    expect(canvasOf(layer).style.display).not.toBe('none');
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe(LABEL_GUARD_ON);
    expect(painted).toEqual(['25 mm']);
  });

  it('a transient failure: concealed, then shown by the next fully guarded paint', () => {
    const { container, layer } = drawLayer();
    drawing(layer, 'ruler-group', 'a1', NATIVE);
    let broken = false;
    const resolve: LabelResolver = () => {
      if (broken) throw new Error('synthetic');
      return '25 mm';
    };
    attachLabelGuard(asGuardLayer(layer), resolve, container);
    // A throwing resolver is only "unavailable" (still safe, still shown).
    broken = true;
    painted = [];
    expect(redrawLabelGuard(asGuardLayer(layer), container)).toBe(true);
    expect(painted).toEqual([UNAVAILABLE_TEXT]);
    // A layer whose labels cannot be read is concealed, then recovers.
    const find = jest.spyOn(layer, 'find').mockImplementation(() => {
      throw new Error('synthetic');
    });
    painted = [];
    expect(redrawLabelGuard(asGuardLayer(layer), container)).toBe(false);
    expectConcealed(layer, container);
    expect(painted).toEqual([]);
    find.mockRestore();
    broken = false;
    painted = [];
    expect(redrawLabelGuard(asGuardLayer(layer), container)).toBe(true);
    expect(layer.visible()).toBe(true);
    expect(container.getAttribute(LABEL_GUARD_ATTRIBUTE)).toBe(LABEL_GUARD_ON);
    expect(painted).toEqual(['25 mm']);
  });
});

describe('unguarded draw layers are never shown (DicomViewer.css)', () => {
  it('hides a dwv draw layer of the viewer until it is marked guarded', () => {
    const css = readFileSync(join(__dirname, 'DicomViewer.css'), 'utf8');
    expect(css).toMatch(
      /\.dicom-viewer-layers \.drawLayer:not\(\[data-measurement-labels='guarded'\]\)\s*\{\s*visibility:\s*hidden;\s*\}/
    );
    expect(LABEL_GUARD_ATTRIBUTE).toBe('data-measurement-labels');
    expect(LABEL_GUARD_ON).toBe('guarded');
  });
});
