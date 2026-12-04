/**
 * The measurement labels a viewer paints on its draw layers (Issue #80).
 *
 * dwv 0.35 builds each Ruler / Rectangle label from the annotation's label
 * expression with its own, unverified quantification (`Annotation#getText`),
 * on every creation preview frame, edit, undo, redo and slice change. This
 * guard replaces the text of every label of a draw layer right before Konva
 * paints it (the layer's `beforeDraw` event fires before Konva clears and
 * paints the layer: `Layer#drawScene`), with the text of the viewer's one
 * measurement policy. Nothing is patched: it is Konva's public event API,
 * one namespaced listener per layer of this viewer.
 *
 * Fails closed:
 * - a label whose drawing cannot be resolved or whose structure is not
 *   dwv's Ruler / Rectangle label, or any error, is "Measurement
 *   unavailable" (only dwv's drawing still being drawn, which has no
 *   annotation yet, shows "…");
 * - a draw layer is invisible until its guard is attached and has
 *   repainted it (`DicomViewer.css`: dwv's `drawLayer` class without
 *   `data-measurement-labels`): dwv can paint existing annotations of a new
 *   draw layer before it reports the layer (`drawlayeradd`);
 * - a layer any of whose labels could not be rewritten and read back, or
 *   whose guard could not be attached, run or paint (no container, a
 *   throwing listener registration, a failed first paint or repaint), is
 *   concealed at once, by its container and by Konva's own visibility
 *   (`concealLayer`): no old or dwv label stays on screen.
 *
 * Text is only set when it differs (Konva ignores an unchanged value), so a
 * change schedules at most one more draw and never a loop.
 */
import {
  PREVIEW_TEXT,
  UNAVAILABLE_TEXT,
  type MeasurementKind,
} from './DicomViewer.measurementPolicy';

/** The Konva node API the guard uses (Konva 9, as dwv 0.35 draws). */
export interface GuardNode {
  name(): string;
  id(): string;
  getParent(): GuardNode | null | undefined;
}
export interface GuardTextNode extends GuardNode {
  text(): string;
  text(text: string): unknown;
}
/** A draw layer's Konva layer (`DrawLayer#getKonvaLayer`). */
export interface GuardLayer {
  find(selector: string): GuardTextNode[];
  on(event: string, handler: () => void): unknown;
  off(event: string): unknown;
  draw(): unknown;
  /** Konva's own visibility: a hidden layer is cleared and paints nothing. */
  visible(): boolean;
  visible(visible: boolean): unknown;
}

/** Konva event, namespaced: one guard listener per layer. */
export const LABEL_GUARD_EVENT = 'beforeDraw.measurementLabels';
/** Set on a draw layer's container once guarded: it is shown from then on. */
export const LABEL_GUARD_ATTRIBUTE = 'data-measurement-labels';
export const LABEL_GUARD_ON = 'guarded';

/** dwv 0.35 shape groups (`*Factory#getGroupName`) and their measurement. */
const SHAPE_GROUPS: Record<string, MeasurementKind> = {
  'ruler-group': 'length',
  'rectangle-group': 'area',
};
/** dwv 0.35 groups the drawings of one image position (`DrawLayer`). */
const POSITION_GROUP = 'position-group';

/**
 * The label text for a drawing of this layer (`groupId`: dwv's shape group
 * id, the annotation's tracking UID); undefined: no annotation (a drawing
 * still being drawn). May throw: the label is then unavailable.
 */
export type LabelResolver = (groupId: string, kind: MeasurementKind) => string | undefined;

/**
 * Sets `text` on a node and reads it back: true only when the node now
 * holds exactly that text (a setter that throws or ignores the value is a
 * failure). Text is only set when it differs (Konva ignores an unchanged
 * value), so a change schedules at most one more draw and never a loop.
 */
const rewrite = (node: GuardTextNode, text: string) => {
  try {
    if (node.text() !== text) node.text(text);
    return node.text() === text;
  } catch {
    return false;
  }
};

/** The guarded text of one Konva text node of a draw layer. */
const labelText = (node: GuardTextNode, resolve: LabelResolver) => {
  // dwv: shape group > Konva.Label "label" > Konva.Text "text".
  const label = node.getParent();
  const group = label?.getParent();
  const kind = group ? SHAPE_GROUPS[group.name()] : undefined;
  if (node.name() !== 'text' || label?.name() !== 'label' || !group || !kind) {
    return UNAVAILABLE_TEXT;
  }
  const id = group.id();
  if (typeof id !== 'string' || !id) return UNAVAILABLE_TEXT;
  const text = resolve(id, kind);
  if (text !== undefined) return text;
  // No annotation: dwv's drawing in progress is a shape group directly on
  // the layer (the Draw tool's temporary group); one in a position group
  // is a drawing dwv left without its annotation (an orphan): unavailable.
  return group.getParent()?.name() === POSITION_GROUP ? UNAVAILABLE_TEXT : PREVIEW_TEXT;
};

/**
 * Sets every label of `layer` to its guarded text (now). True only when
 * every text node of the layer was found and now holds its guarded text
 * (or, when that could not be set, "Measurement unavailable"): false means
 * some label on the layer may still be dwv's own or an old one, so nothing
 * on it can be shown.
 */
export const guardLayerLabels = (layer: GuardLayer, resolve: LabelResolver) => {
  let nodes: GuardTextNode[];
  try {
    nodes = layer.find('Text');
    if (!Array.isArray(nodes)) return false;
  } catch {
    return false;
  }
  let safe = true;
  for (const node of nodes) {
    let text: string;
    try {
      text = labelText(node, resolve);
    } catch {
      text = UNAVAILABLE_TEXT;
    }
    if (rewrite(node, text)) continue;
    if (text !== UNAVAILABLE_TEXT && rewrite(node, UNAVAILABLE_TEXT)) continue;
    safe = false;
  }
  return safe;
};

/**
 * Hides a layer by every means there is, and never throws: its container
 * loses the guard attribute (`DicomViewer.css` hides it), and Konva's own
 * visibility is turned off (Konva then hides the layer's canvas, and a
 * paint in progress clears it and draws nothing: inside `beforeDraw` this
 * removes the old pixels too, with or without a container).
 */
export const concealLayer = (layer: GuardLayer, container?: Element | null) => {
  try {
    container?.removeAttribute(LABEL_GUARD_ATTRIBUTE);
  } catch {
    // The Konva visibility below still hides it.
  }
  try {
    if (layer.visible() !== false) layer.visible(false);
  } catch {
    // The container attribute above still hides it.
  }
};

/** The guard of a layer: how often it ran, and whether its last run was safe. */
interface GuardState {
  runs: number;
  safe: boolean;
}
const guards = new WeakMap<GuardLayer, GuardState>();

/**
 * Guards `layer` (again: attaching replaces the listener), repaints it at
 * once and only then shows it. Returns whether it is shown.
 *
 * On every paint (`beforeDraw`, before Konva clears and paints the layer)
 * the guard rewrites every label; the layer is shown only when that fully
 * succeeded and it has a container to show. Otherwise, and on any error
 * (attaching the listener, the first paint, a paint without the guard
 * running), it is concealed (`concealLayer`) in the same task, so the
 * browser never shows an old or dwv's own label. A later fully guarded
 * paint shows it again.
 */
export const attachLabelGuard = (
  layer: GuardLayer,
  resolve: LabelResolver,
  container?: Element | null
) => {
  // Hidden (CSS) until this guard has painted it; Konva's visibility is
  // left as is, so a layer already shown is not cleared for a frame.
  try {
    container?.removeAttribute(LABEL_GUARD_ATTRIBUTE);
  } catch {
    concealLayer(layer, container);
    return false;
  }
  const state: GuardState = { runs: 0, safe: false };
  try {
    guards.set(layer, state);
    layer.off(LABEL_GUARD_EVENT);
    layer.on(LABEL_GUARD_EVENT, () => {
      state.runs += 1;
      let safe = false;
      try {
        safe = !!container && guardLayerLabels(layer, resolve);
        if (safe && container) {
          container.setAttribute(LABEL_GUARD_ATTRIBUTE, LABEL_GUARD_ON);
          if (layer.visible() !== true) layer.visible(true);
        }
      } catch {
        safe = false;
      }
      state.safe = safe;
      if (!safe) concealLayer(layer, container);
    });
    // A synchronous draw (in the same task as dwv's paint of the new
    // layer): the guarded labels are painted before the browser shows a
    // frame.
    layer.draw();
  } catch {
    state.safe = false;
    concealLayer(layer, container);
    return false;
  }
  if (state.runs === 0 || !state.safe) {
    state.safe = false;
    concealLayer(layer, container);
    return false;
  }
  return true;
};

/**
 * Repaints a guarded layer now (after an invalidation: its labels follow the
 * policy again, in the same task). Conceals it when it is not guarded, the
 * paint fails, or the guard did not run or failed during it. Never throws.
 */
export const redrawLabelGuard = (layer: GuardLayer, container?: Element | null) => {
  const state = guards.get(layer);
  if (!state) {
    concealLayer(layer, container);
    return false;
  }
  const runs = state.runs;
  try {
    layer.draw();
  } catch {
    state.safe = false;
    concealLayer(layer, container);
    return false;
  }
  if (state.runs === runs || !state.safe) {
    state.safe = false;
    concealLayer(layer, container);
    return false;
  }
  return true;
};

/**
 * Removes the guard: the layer is hidden again (never shown unguarded), by
 * its container, or by Konva's visibility when it has none.
 */
export const detachLabelGuard = (layer: GuardLayer, container?: Element | null) => {
  guards.delete(layer);
  if (container) {
    try {
      container.removeAttribute(LABEL_GUARD_ATTRIBUTE);
    } catch {
      concealLayer(layer, container);
    }
  } else {
    concealLayer(layer, container);
  }
  layer.off(LABEL_GUARD_EVENT);
};
