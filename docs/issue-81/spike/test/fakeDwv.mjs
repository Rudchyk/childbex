// Issue #81 Phase 81.1.1: a minimal stand-in for the dwv 0.35.1 surface the
// bridge uses, so the bridge's hydration and undo logic can run in Node
// against both the Phase 81.1 and the corrected modules. It parses the
// codec's own TID 1500 measurement groups back (like dwv's factory, the
// label position stays as strings). The real dwv is exercised by spike81.mjs.

class Point2D {
  constructor(x, y) { this.x = x; this.y = y; }
  getX() { return this.x; }
  getY() { return this.y; }
}
class Shape {
  constructor(begin, end) { this.begin = begin; this.end = end; }
  getBegin() { return this.begin; }
  getEnd() { return this.end; }
}
class Rectangle extends Shape {}
class Line extends Shape {}

const meaning = (item) => item.ConceptNameCodeSequence.value[0].CodeValue;

function annotationOf(group) {
  const items = group.ContentSequence.value;
  const scoord = items.find((i) => i.ValueType === 'SCOORD');
  const d = scoord.GraphicData.map(Number);
  const ref = scoord.ContentSequence.value[0].ReferencedSOPSequence.value[0];
  const label = items.find((i) => meaning(i) === '125309');
  const colour = items.find((i) => meaning(i) === '718499004');
  const lp = label?.ContentSequence?.value[0]?.GraphicData;
  return {
    trackingUid: items.find((i) => i.ValueType === 'UIDREF').UID,
    referencedSopInstanceUID: ref.ReferencedSOPInstanceUID,
    referencedSopClassUID: ref.ReferencedSOPClassUID,
    textExpr: label?.TextValue ?? '',
    colour: colour.TextValue,
    mathShape: d.length === 10 ? new Rectangle(new Point2D(d[0], d[1]), new Point2D(d[4], d[5])) : new Line(new Point2D(d[0], d[1]), new Point2D(d[2], d[3])),
    labelPosition: lp ? new Point2D(lp[0], lp[1]) : undefined,
    setViewController() {},
    canView: () => true,
    updateQuantification() {},
  };
}

export const fakeDwv = {
  Point2D,
  Rectangle,
  getElementsFromJSONTags: (tags) => tags,
  AnnotationGroupFactory: class {
    checkElements() { return null; }
    create(elements) {
      const groups = elements.ContentSequence.value[0].ContentSequence.value;
      const list = groups.map(annotationOf);
      return { getList: () => list };
    }
  },
};

export const policy = { measurementKind: (shape) => (shape instanceof Rectangle ? 'area' : 'length') };

/** A dwv App with one draw layer and a scriptable undo stack position. */
export function fakeApp() {
  const listeners = new Map();
  const annotations = new Map();
  const controller = {
    getAnnotation: (uid) => annotations.get(uid),
    addAnnotation: (a) => annotations.set(a.trackingUid, a),
    removeAnnotation: (uid) => annotations.delete(uid),
    getAnnotationGroup: () => ({ getList: () => [...annotations.values()] }),
  };
  const layer = { getReferenceLayerId: () => 'view-0', getDrawController: () => controller };
  const app = {
    index: 0,
    annotations,
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    removeEventListener: (type, fn) => listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn)),
    getCurrentStackIndex: () => app.index,
    getDrawLayers: () => [layer],
    getViewLayersByDataId: () => [{ getId: () => 'view-0', getViewController: () => ({}) }],
    createAnnotationData: () => ({}),
    addAndRenderAnnotationData: () => {},
    /** Fires a dwv undo-stack event for a command name, with dwv's index order. */
    fire(type, name) {
      const event = { type, target: { getCurrentCommand: () => ({ getName: () => name }) } };
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
  return app;
}

/** The bridge's `load` for one synthetic single-image load. */
export function fakeLoad({ sop, sopClassUid, imageId, fingerprint, sha256 }) {
  return {
    generation: 1, isCurrent: () => true, dataId: 'data-0', divId: 'v',
    volume: () => ({ status: 'verified', sliceUids: new Set([sop]) }),
    headersBySop: new Map([[sop, { sopClassUid: [sopClassUid], rows: ['256'], columns: ['256'] }]]),
    imageIdBySop: new Map([[sop, imageId]]),
    fingerprintBySop: new Map([[sop, fingerprint]]),
    sha256BySop: new Map([[sop, sha256]]),
  };
}

export const flush = () => new Promise((r) => setTimeout(r, 0));
