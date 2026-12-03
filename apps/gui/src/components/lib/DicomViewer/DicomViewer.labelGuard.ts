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
 *   draw layer before it reports the layer (`drawlayeradd`).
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

const setText = (node: GuardTextNode, text: string) => {
  if (node.text() !== text) node.text(text);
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
 * Sets every label of `layer` to its guarded text (now). False when the
 * layer's labels could not even be found: nothing on it can be trusted.
 */
export const guardLayerLabels = (layer: GuardLayer, resolve: LabelResolver) => {
  let nodes: GuardTextNode[];
  try {
    nodes = layer.find('Text');
    if (!Array.isArray(nodes)) return false;
  } catch {
    return false;
  }
  for (const node of nodes) {
    try {
      setText(node, labelText(node, resolve));
    } catch {
      try {
        setText(node, UNAVAILABLE_TEXT);
      } catch {
        // Nothing more can be done for this node.
      }
    }
  }
  return true;
};

/**
 * Guards `layer` (again: attaching replaces the listener), repaints it at
 * once and only then shows its container. A layer whose labels cannot be
 * guarded is hidden again (its container loses the attribute), in the same
 * task as the paint, so the browser never shows it.
 */
export const attachLabelGuard = (
  layer: GuardLayer,
  resolve: LabelResolver,
  container?: Element | null
) => {
  let guarded = true;
  layer.off(LABEL_GUARD_EVENT);
  layer.on(LABEL_GUARD_EVENT, () => {
    guarded = guardLayerLabels(layer, resolve);
    if (!guarded) container?.removeAttribute(LABEL_GUARD_ATTRIBUTE);
  });
  // A synchronous draw (in the same task as dwv's paint of the new layer):
  // the guarded labels are painted before the browser shows a frame.
  layer.draw();
  if (guarded) container?.setAttribute(LABEL_GUARD_ATTRIBUTE, LABEL_GUARD_ON);
};

/** Removes the guard: the layer is hidden again (never shown unguarded). */
export const detachLabelGuard = (layer: GuardLayer, container?: Element | null) => {
  container?.removeAttribute(LABEL_GUARD_ATTRIBUTE);
  layer.off(LABEL_GUARD_EVENT);
};
