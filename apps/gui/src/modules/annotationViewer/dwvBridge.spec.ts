/**
 * Issue #81 Phase 81.3b: the bridge and the codec on the real dwv 0.35.1
 * (its annotation classes and controllers; the images are stand-ins).
 */
import './testing/browserParts';
import { randomUUID } from 'node:crypto';
import type { AnnotationRepresentation } from '../annotationPersistence';
import { encodeAnnotation } from '../annotationPersistence';
import { createRig } from '../annotationPersistence/testing/rig';
import { measurementKind } from '../../components/lib/DicomViewer/DicomViewer.measurementPolicy';
import { buildAnnotation } from './dwvCodec';
import { createDwvBridge } from './dwvBridge';
import { loadRealDwv } from './testing/realDwv';

const dwv = loadRealDwv(jest.requireActual);
const IMAGE = { sopInstanceUid: '1.2.3.4', sopClassUid: '1.2.840.10008.5.1.4.1.1.2', frame: null };
const rep = (over: Partial<AnnotationRepresentation> = {}): AnnotationRepresentation =>
  ({
    schemaVersion: 1,
    kind: 'ruler',
    image: IMAGE,
    geometry: { points: [[10.5, 20.25], [100.125, 80]] },
    label: { expression: '{length}', position: null },
    style: { colour: '#ffff80' },
    ...over,
  } as AnnotationRepresentation);

describe('representation → dwv annotation', () => {
  it.each<[string, Partial<AnnotationRepresentation>]>([
    ['a ruler', {}],
    ['a rectangle', { kind: 'rectangle', label: { expression: '{surface}', position: null } }],
    ['doubles that have no short decimal', { geometry: { points: [[0.1 + 0.2, 1 / 3], [Math.PI * 10, 1e-7]] } }],
    ['a moved label', { label: { expression: '{length} note', position: [33.3, 1 / 7] } }],
    ['an empty label', { label: { expression: '', position: [1, 2] } }],
    ['Unicode and SR delimiters', { label: { expression: 'нотатка \\ ^ = "x" 測', position: null } }],
  ])('%s reads back exactly', (_name, over) => {
    const stored = rep(over);
    const annotation = buildAnnotation(dwv, stored, '2.25.1');
    expect(annotation.trackingUid).toBe('2.25.1');
    const again = encodeAnnotation(annotation as never, {
      kindOf: measurementKind,
      image: { sopInstanceUid: IMAGE.sopInstanceUid, sopClassUid: IMAGE.sopClassUid, rows: 512, columns: 512 },
    });
    expect(again).toEqual({ ok: true, value: stored });
  });
});

/** An app with one slice, the real undo stack order and a real draw controller. */
const createStage = () => {
  const rig = createRig();
  const image = rig.server.images[0];
  const listeners = new Map<string, Set<(event: object) => void>>();
  const stack: { getName(): string; execute(): void; undo(): void }[] = [];
  let index = 0;
  const fire = (type: string) => {
    const current = stack[index - 1];
    for (const l of listeners.get(type) ?? []) l({ type, target: { getCurrentCommand: () => current } });
  };
  const controller = {
    getAnnotation: (uid: string) => annotations.get(uid),
    addAnnotation: (a: import('dwv').Annotation) => void annotations.set(a.trackingUid, a),
    removeAnnotation: (uid: string) => void annotations.delete(uid),
  };
  const annotations = new Map<string, import('dwv').Annotation>();
  const positions: unknown[] = [];
  const view = {
    getCurrentPosition: () => 'position',
    getCurrentIndex: () => 'index',
  };
  const app = {
    addEventListener: (type: string, l: (event: object) => void) =>
      void listeners.set(type, (listeners.get(type) ?? new Set()).add(l)),
    removeEventListener: (type: string, l: (event: object) => void) => void listeners.get(type)?.delete(l),
    getCurrentStackIndex: () => index,
    getViewLayersByDataId: () => [{ getId: () => 'view', getViewController: () => view }],
    getDrawLayers: () => [
      {
        getReferenceLayerId: () => 'view',
        getDrawController: () => controller,
        setCurrentPosition: (...args: unknown[]) => void positions.push(args),
      },
    ],
  };
  // dwv's order: `undoadd` and `undo` fire before the command runs, `redo` after.
  const run = (name: string, execute: () => void, undo: () => void) => {
    stack.length = index;
    stack.push({ getName: () => name, execute, undo });
    index += 1;
    fire('undoadd');
    execute();
  };
  let current = true;
  const bridge = createDwvBridge({
    dwv,
    app: app as never,
    dataId: '0',
    divId: 'layerGroup0',
    queue: rig.queue,
    isCurrent: () => current,
    index: rig.loadIndex(),
  });
  return {
    rig,
    image,
    bridge,
    annotations,
    positions,
    listeners,
    run,
    undo() {
      fire('undo');
      stack[index - 1].undo();
      index -= 1;
    },
    replace() {
      current = false;
    },
  };
};

// dwv needs a full image to accept an annotation's view; the stand-in accepts all.
beforeEach(() => {
  jest.spyOn(dwv.Annotation.prototype, 'setViewController').mockImplementation(() => undefined);
  jest.spyOn(dwv.Annotation.prototype, 'canView').mockReturnValue(true);
  jest.spyOn(dwv.Annotation.prototype, 'updateQuantification').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('bridge', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const restore = async (s: ReturnType<typeof createStage>) => {
    const id = randomUUID();
    const payload = s.rig.payload();
    await s.rig.queue.submit(id, { deleted: false, payload });
    expect(
      s.bridge.build([{ id, origin: 'server', representation: payload.representation, trackingUid: '', view: null }])
    ).toEqual({ restored: [id], refused: [] });
    return { id, payload, uid: [...s.annotations.keys()][0] };
  };

  it('restores without a command and sets the slice position again', async () => {
    const s = createStage();
    const { id } = await restore(s);
    expect(s.bridge.shownIds()).toEqual([id]);
    expect(s.positions).toEqual([['position', 'index']]);
    expect(s.rig.server.writes()).toHaveLength(1);
  });

  it('F18: a drawing that was not adopted is replaced by the state the queue holds', async () => {
    const s = createStage();
    const { id, payload, uid } = await restore(s);
    s.rig.server.db.frozen = true;
    await s.rig.queue.submit(id, {
      deleted: false,
      payload: { ...payload, representation: { ...payload.representation, label: { expression: 'newer', position: null } } },
    });
    expect(s.bridge.showQueueState(id)).toBeNull();
    expect(s.annotations.get(uid)?.textExpr).toBe('newer');
    // A local deletion leaves no drawing behind.
    await s.rig.queue.submit(id, { deleted: true });
    expect(s.bridge.showQueueState(id)).toBeNull();
    expect(s.bridge.shownIds()).toEqual([]);
  });

  it('F17: a state bound to another image version is removed from the screen, not shown', async () => {
    const s = createStage();
    const { id, payload } = await restore(s);
    const binding = {
      patientImageId: payload.patientImageId,
      imageSha256: 'f'.repeat(64),
      imageFingerprint: payload.imageFingerprint,
      sopInstanceUid: s.image.sopInstanceUid,
      sopClassUid: s.image.sopClassUid,
    };
    s.rig.queue.markUnpersistable(id, 'outOfBounds', payload.representation, binding);
    expect(s.bridge.showQueueState(id)).toBe('imageVersionMismatch');
    expect(s.bridge.shownIds()).toEqual([]);
    expect(s.rig.queue.hasUnsaved()).toBe(true);
  });

  it('F7: `check` draws nothing; a state dwv cannot rebuild is refused', async () => {
    const s = createStage();
    const id = randomUUID();
    expect(s.bridge.check(id, s.rig.payload().representation)).toBeNull();
    expect(s.annotations.size).toBe(0);
    jest.spyOn(dwv.AnnotationGroupFactory.prototype, 'create').mockImplementation(() => {
      throw new Error('synthetic');
    });
    expect(s.bridge.check(id, s.rig.payload().representation)).toBe('dwvMismatch');
  });

  it('undo past "Use saved version" is refused; around the gate it is never stored', async () => {
    const s = createStage();
    const { id, uid } = await restore(s);
    const annotation = s.annotations.get(uid) as import('dwv').Annotation;
    s.run(
      `UpdateAnnotation-${uid}`,
      () => void (annotation.textExpr = 'edited'),
      () => void (annotation.textExpr = '{length}')
    );
    await settle();
    expect(s.rig.server.db.rows.get(id)?.revision).toBe(2);
    expect(s.bridge.canUndo()).toBe(true);
    s.bridge.resetToQueueState(id);
    expect(s.bridge.canUndo()).toBe(false);
    s.undo();
    await settle();
    expect(s.rig.server.writes()).toHaveLength(2);
    expect(s.rig.queue.snapshot()[0]).toMatchObject({ status: 'notSaved', code: 'undoAcrossResolution' });
  });

  it('a replaced or disposed load never changes the queue', async () => {
    const s = createStage();
    const { uid } = await restore(s);
    const remove = () => s.run(`RemoveAnnotation-${uid}`, () => void s.annotations.delete(uid), () => undefined);
    s.replace();
    remove();
    await settle();
    s.bridge.dispose();
    expect([...s.listeners.values()].every((set) => set.size === 0)).toBe(true);
    expect(s.rig.server.writes()).toHaveLength(1);
    expect(s.rig.queue.hasUnsaved()).toBe(false);
  });
});
