/**
 * Issue #81 Phase 81.3b: annotation persistence in the project-aware private
 * Viewer, end to end in the page: the real ProjectReviewViewer, DicomViewer
 * and dwv 0.35.1, synthetic DICOM files and the fake annotation API.
 */
import '../../modules/annotationViewer/testing/browserParts';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Annotation, App, DrawController } from 'dwv';
import * as dwv from 'dwv';
import { StrictMode } from 'react';
import {
  REVIEWER_A,
  REVIEWER_B,
  createViewerHarness,
  drawOn,
} from '../../modules/annotationViewer/testing/viewerHarness';
import { syntheticDicom } from '../../modules/annotationViewer/testing/syntheticDicom';

const mockApps: App[] = [];
jest.mock('dwv', () => {
  const real = jest
    .requireActual('../../modules/annotationViewer/testing/realDwv')
    .loadRealDwv(jest.requireActual);
  class TrackedApp extends real.App {
    constructor() {
      super();
      mockApps.push(this as unknown as App);
    }
  }
  return { ...real, App: TrackedApp };
});

type Harness = Awaited<ReturnType<typeof createViewerHarness>>;
type Geometry = { geometry: { points: number[][] } };
let h: Harness;

const start = async (slices?: number) => {
  h = await createViewerHarness({ dwv, slices });
  render(h.ui);
  await saved();
};
beforeEach(() => {
  mockApps.length = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  h.dispose();
  jest.restoreAllMocks();
});

const until = (check: () => void) => waitFor(check, { timeout: 4000 });
const pause = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
const gate = () => {
  let open: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { closed, open };
};

// What the user sees and does.
const status = () =>
  screen.getByRole('region', { name: 'Annotation save status', hidden: true });
const statusSays = (text: RegExp) => until(() => expect(status().textContent).toMatch(text));
const saved = () => statusSays(/All changes saved/);
const button = (name: string | RegExp) =>
  screen.getByRole('button', { name, hidden: true }) as HTMLButtonElement;
const click = (name: string | RegExp) => fireEvent.click(button(name));
const ruler = () => button('Ruler (length)');
const draw = () => {
  fireEvent.click(ruler());
  act(() => drawOn([50, 50], [150, 100]));
};
/** Restored: drafts are listed at once, but drawn only then. */
const ready = () => until(() => expect(ruler().disabled).toBe(false));
/** Draws the ruler every test starts from: [5, 5] to [15, 10], saved. */
const drawSaved = async () => {
  draw();
  await until(() => expect(rows()).toHaveLength(1));
  await saved();
};
const key = (letter: 'z' | 'y') =>
  act(() => {
    fireEvent.keyDown(window, { key: letter, ctrlKey: true });
  });
const go = (to: string | number) =>
  act(() => {
    void h.router.navigate(to as never);
  });
const LEAVE = 'Leave with unsaved annotations?';
const leave = async (to: string | number) => {
  go(to);
  await until(() => expect(screen.getByText(LEAVE)).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
};
const isElsewhere = () => until(() => expect(screen.getByText('Elsewhere')).toBeTruthy());

// What dwv holds and shows.
const app = () => mockApps[mockApps.length - 1];
const layers = () => app().getDrawLayers();
const drawn = (): Annotation[] =>
  layers().flatMap((layer) => layer.getDrawController().getAnnotationGroup()?.getList() ?? []);
const points = (annotation: Annotation) => {
  const shape = annotation.mathShape as { getBegin(): dwv.Point2D; getEnd(): dwv.Point2D };
  return [shape.getBegin(), shape.getEnd()].map((p) => [p.getX(), p.getY()]);
};
/** Whether this drawing is visible on the slice on screen. */
const onScreen = (annotation: Annotation) =>
  layers().some((layer) => !!layer.getKonvaStage().findOne(`#${annotation.trackingUid}`)?.isVisible());
/** A completed dwv command on the only annotation, as dwv's tools make it. */
const command = (
  run: (controller: DrawController, annotation: Annotation, push: App['addToUndoStack']) => void
) =>
  act(() => {
    const annotation = drawn()[0];
    const layer = layers().find((l) => l.getDrawController().getAnnotation(annotation.trackingUid));
    if (!layer) throw new Error('The annotation has no layer');
    run(layer.getDrawController(), annotation, app().addToUndoStack);
  });
const update = (next: Record<string, unknown>) =>
  command((controller, annotation, push) => {
    const before = Object.fromEntries(
      Object.keys(next).map((name) => [name, annotation[name as keyof Annotation]])
    );
    controller.updateAnnotationWithCommand(annotation.trackingUid, before, next, push);
  });
const remove = () =>
  command((controller, annotation, push) =>
    controller.removeAnnotationWithCommand(annotation.trackingUid, push)
  );
const line = (x0: number, y0: number, x1: number, y1: number) => {
  // dwv does not export its Line.
  const Line = (drawn()[0].mathShape as object).constructor as new (
    begin: dwv.Point2D,
    end: dwv.Point2D
  ) => object;
  return { mathShape: new Line(new dwv.Point2D(x0, y0), new dwv.Point2D(x1, y1)) };
};

// The server.
const rows = () => [...h.server.db.rows.values()];
const writes = () => h.server.writes();
const lists = () => h.server.log.filter((request) => request.method === 'GET');
const unsaved = () => h.runtime().registry.unsaved();
/** Another tab of the same user changed the stored annotation. */
const changeElsewhere = (change: (representation: Geometry) => void) => {
  const row = rows()[0];
  const representation = structuredClone(row.representation) as Geometry;
  change(representation);
  Object.assign(row, { representation, revision: row.revision + 1 });
};
const SERVER_POINTS = [
  [1.5, 2.25],
  [20.125, 21],
];

describe('restore and lifecycle', () => {
  it('restores before drawing is possible, and restores a saved drawing exactly', async () => {
    h = await createViewerHarness({ dwv });
    const answer = gate();
    h.server.beforeRespond = () => answer.closed;
    render(h.ui);
    await until(() => expect(lists()).toHaveLength(1));
    expect(ruler().disabled).toBe(true);
    expect(status().textContent).toContain('Loading annotations…');
    answer.open();
    await saved();
    expect(ruler().disabled).toBe(false);

    await drawSaved();
    expect(points(drawn()[0])).toEqual([[5, 5], [15, 10]]);
    expect(rows()[0]).toMatchObject({
      ownerId: REVIEWER_A,
      projectId: h.first.projectId,
      seriesId: h.first.seriesId,
      patientImageId: h.first.images[0].id,
      imageSha256: h.first.images[0].sha256,
      imageFingerprint: h.first.images[0].fingerprint,
    });

    go('/elsewhere');
    await isElsewhere();
    go('/series/first');
    await saved();
    expect(drawn()).toHaveLength(1);
    expect(points(drawn()[0])).toEqual([[5, 5], [15, 10]]);
    expect(onScreen(drawn()[0])).toBe(true);
    // Without an undo entry and without another write.
    expect(app().getCurrentStackIndex()).toBe(0);
    expect(writes()).toHaveLength(1);
  });

  it('saves every completed change once under one id, and never a measured value', async () => {
    await start();
    await drawSaved();
    const step = async (change: () => void, revision: number) => {
      change();
      await until(() => expect(rows()[0].revision).toBe(revision));
      await saved();
    };
    await step(() => update(line(4, 4, 12, 18)), 2);
    await step(() => update({ labelPosition: new dwv.Point2D(7.5, 9.25) }), 3);
    await step(() => update({ textExpr: '{length} synthetic note' }), 4);
    expect(rows()[0].representation).toMatchObject({
      geometry: { points: [[4, 4], [12, 18]] },
      label: { expression: '{length} synthetic note', position: [7.5, 9.25] },
    });
    await step(remove, 5);
    expect(rows()[0].deleted).toBe(true);
    await step(() => key('z'), 6);
    expect(rows()[0].deleted).toBe(false);
    expect(drawn()).toHaveLength(1);
    await step(() => key('y'), 7);
    expect(rows()[0].deleted).toBe(true);
    expect(drawn()).toHaveLength(0);
    expect(rows()).toHaveLength(1);
    expect(writes()).toHaveLength(7);

    const bodies = writes().flatMap((w) => (w.body ? [JSON.parse(w.body)] : []));
    expect(bodies).toHaveLength(5);
    for (const body of bodies) {
      expect(Object.keys(body).sort()).toEqual([
        'imageFingerprint',
        'imageSha256',
        'patientImageId',
        'representation',
      ]);
      expect(Object.keys(body.representation).sort()).toEqual([
        'geometry',
        'image',
        'kind',
        'label',
        'schemaVersion',
        'style',
      ]);
      expect(JSON.stringify(body)).not.toMatch(/quantif|"value"|"unit"/i);
    }
  });

  it('shows a restored or undone annotation on its own slice only', async () => {
    await start();
    await drawSaved();
    const scroll = (by: 1 | -1) =>
      act(() => {
        const helper = app().getActiveLayerGroup()?.getPositionHelper();
        if (by > 0) helper?.incrementPositionAlongScroll();
        else helper?.decrementPositionAlongScroll();
      });
    remove();
    await until(() => expect(rows()[0].deleted).toBe(true));
    await saved();
    scroll(1);
    key('z');
    await until(() => expect(rows()[0].deleted).toBe(false));
    await saved();
    expect(drawn()).toHaveLength(1);
    expect(onScreen(drawn()[0])).toBe(false);
    scroll(-1);
    expect(onScreen(drawn()[0])).toBe(true);

    // Restored by a load that starts on another slice.
    const [, second] = h.first.images;
    const row = rows()[0];
    const representation = structuredClone(row.representation) as { image: { sopInstanceUid: string } };
    representation.image.sopInstanceUid = second.sop;
    Object.assign(row, {
      representation,
      patientImageId: second.id,
      imageSha256: second.sha256,
      imageFingerprint: second.fingerprint,
    });
    h.runtime().registry.discard(REVIEWER_A);
    go('/elsewhere');
    await isElsewhere();
    go('/series/first');
    await saved();
    expect(drawn()).toHaveLength(1);
    expect(onScreen(drawn()[0])).toBe(false);
    scroll(1);
    expect(onScreen(drawn()[0])).toBe(true);
  });

  it('runs the same in StrictMode: one queue, no duplicate', async () => {
    h = await createViewerHarness({ dwv });
    render(<StrictMode>{h.ui}</StrictMode>);
    await saved();
    await drawSaved();
    expect(drawn()).toHaveLength(1);
    expect(writes()).toHaveLength(1);
  });
});

describe('the loaded bytes', () => {
  it('hashes what dwv decodes, at most 8 downloads at a time, the token sent to the API only', async () => {
    await start(20);
    const api = h.files.requests.filter((r) => !r.url.startsWith('blob:'));
    const local = h.files.requests.filter((r) => r.url.startsWith('blob:'));
    expect(api.map((r) => r.url)).toEqual(h.first.images.map((i) => i.url));
    expect(new Set(api.map((r) => r.headers.authorization))).toEqual(
      new Set([`Bearer ${h.adapter.token}`])
    );
    expect(local).toHaveLength(20);
    expect(local.every((r) => Object.keys(r.headers).length === 0)).toBe(true);
    expect(h.files.running.max).toBe(8);
    // Nothing of the files is kept once they are decoded.
    expect(h.files.objectUrls.size).toBe(0);
  });

  it('a file that cannot be downloaded: drawing is temporary, says so, and is never sent', async () => {
    h = await createViewerHarness({ dwv });
    h.files.files.set(h.first.images[2].url, 404);
    render(h.ui);
    await statusSays(/Not saved: temporary.*incompleteLoad/);
    expect(ruler().disabled).toBe(false);
    draw();
    await statusSays(/Annotation 1: Not saved: temporary/);
    await pause();
    expect(h.server.log).toHaveLength(0);
    expect(button('Complete Review').disabled).toBe(true);
    go('/elsewhere');
    await until(() => expect(screen.getByText(LEAVE)).toBeTruthy());
  });

  it('no file can be downloaded: no drawing, no annotation request', async () => {
    h = await createViewerHarness({ dwv });
    for (const image of h.first.images) h.files.files.set(image.url, 403);
    render(h.ui);
    await statusSays(/unavailable.*loadFailed/);
    expect(ruler().disabled).toBe(true);
    expect(h.server.log).toHaveLength(0);
  });

  it('leaving during the download stops it and frees the files', async () => {
    h = await createViewerHarness({ dwv, slices: 12 });
    const answer = gate();
    h.files.beforeRespond = (url) => (url === h.first.images[0].url ? undefined : answer.closed);
    render(h.ui);
    await until(() => expect(h.files.objectUrls.size).toBe(1));
    go('/elsewhere');
    await until(() => expect(h.files.running.now).toBe(0));
    const sent = h.files.requests.length;
    answer.open();
    await pause();
    expect(h.files.requests).toHaveLength(sent);
    expect(h.files.objectUrls.size).toBe(0);
    expect(h.server.log).toHaveLength(0);
  });

  it('other bytes of the same instance: the stored annotation is refused and reported', async () => {
    await start();
    await drawSaved();
    go('/elsewhere');
    await isElsewhere();
    h.files.files.set(h.first.images[0].url, syntheticDicom({ index: 0, pixel: 3 }));
    go('/series/first');
    await statusSays(/1 annotation could not be shown/);
    expect(drawn()).toHaveLength(0);
    click(/could not be shown/);
    expect(screen.getByTestId('annotation-reports').textContent).toContain('imageVersionMismatch');
    expect(rows()[0].deleted).toBe(false);
    expect(writes()).toHaveLength(1);
  });
});

describe('listing the stored annotations (F18)', () => {
  it('a failed list keeps drawing off until it is loaded', async () => {
    h = await createViewerHarness({ dwv });
    h.server.faults.push('http500');
    render(h.ui);
    await statusSays(/Saved annotations could not be loaded \(HTTP_500\)/);
    expect(ruler().disabled).toBe(true);
    click('Load annotations again');
    await saved();
    expect(ruler().disabled).toBe(false);
  });

  /** A write acknowledged while a list answered before it is still on its way. */
  const commitWhileListing = async (change: () => void, sent: number) => {
    const put = gate();
    h.server.beforeHandle = (r) => (r.method === 'PUT' ? put.closed : undefined);
    change();
    await until(() => expect(writes()).toHaveLength(sent));
    await leave('/elsewhere');
    await isElsewhere();
    const list = gate();
    let held = false;
    h.server.beforeRespond = (r) => {
      if (r.method !== 'GET' || held) return undefined;
      held = true;
      return list.closed;
    };
    go('/series/first');
    await until(() => expect(held).toBe(true));
    put.open();
    await until(() => expect(unsaved()).toHaveLength(0));
    return list;
  };

  it('missing from the list, acknowledged meanwhile: listed again and shown', async () => {
    await start();
    const list = await commitWhileListing(draw, 1);
    list.open();
    await saved();
    expect(lists()).toHaveLength(3);
    expect(drawn()).toHaveLength(1);
    expect(status().textContent).not.toMatch(/could not be shown|note/);
  });

  it('the same, but deleted elsewhere since: not resurrected, and reported', async () => {
    await start();
    const list = await commitWhileListing(draw, 1);
    expect(h.server.deleteAs(REVIEWER_A, rows()[0].id, 1).status).toBe(200);
    list.open();
    await saved();
    expect(drawn()).toHaveLength(0);
    click('1 annotation note');
    expect(screen.getByTestId('annotation-reports').textContent).toContain('Deleted elsewhere');
    expect(rows()[0].deleted).toBe(true);
  });

  it('an older listed revision never replaces the acknowledged geometry', async () => {
    await start();
    await drawSaved();
    const list = await commitWhileListing(() => update(line(3, 3, 9, 9)), 2);
    list.open();
    await saved();
    expect(points(drawn()[0])).toEqual([[3, 3], [9, 9]]);
  });
});

describe('conflicts (F7)', () => {
  const conflict = async (change: (representation: Geometry) => void) => {
    await start();
    await drawSaved();
    changeElsewhere(change);
    update(line(3, 3, 9, 9));
    await statusSays(/Conflict: this annotation was changed elsewhere/);
  };
  const toServerPoints = (representation: Geometry) => {
    representation.geometry.points = SERVER_POINTS;
  };

  it('"Use saved version" draws the server state; undo does not go back past it', async () => {
    await conflict(toServerPoints);
    click('Use saved version');
    await saved();
    expect(points(drawn()[0])).toEqual(SERVER_POINTS);
    const sent = writes().length;
    key('z');
    await pause();
    expect(points(drawn()[0])).toEqual(SERVER_POINTS);
    expect(status().textContent).toContain('Undo and redo stop here');
    expect(writes()).toHaveLength(sent);
    // A later change undoes as usual.
    update(line(5, 6, 7, 8));
    await until(() => expect(rows()[0].revision).toBe(3));
    await saved();
    key('z');
    await until(() => expect(rows()[0].revision).toBe(4));
    expect(points(drawn()[0])).toEqual(SERVER_POINTS);
  });

  it('redo does not bring back what was undone before "Use saved version"', async () => {
    await start();
    await drawSaved();
    update(line(3, 3, 9, 9));
    await until(() => expect(rows()[0].revision).toBe(2));
    await saved();
    changeElsewhere(toServerPoints);
    key('z');
    await statusSays(/Conflict/);
    click('Use saved version');
    await saved();
    const sent = writes().length;
    key('y');
    await pause();
    expect(points(drawn()[0])).toEqual(SERVER_POINTS);
    expect(status().textContent).toContain('Undo and redo stop here');
    expect(writes()).toHaveLength(sent);
  });

  it.each([
    [
      'outside the image',
      (representation: Geometry) => {
        representation.geometry.points = [[1, 1], [900, 900]];
      },
    ],
    [
      'of another image version',
      () => {
        rows()[0].imageFingerprint = `v1:${'b'.repeat(64)}`;
      },
    ],
  ])('a saved version %s is refused: the draft stays drawn and unsaved', async (_what, change) => {
    await conflict(change);
    click('Use saved version');
    await statusSays(/cannot be shown on these images \(\w+\)\. Your version is kept/);
    expect(points(drawn()[0])).toEqual([[3, 3], [9, 9]]);
    expect(unsaved()).toHaveLength(1);
    click('Keep mine');
    await saved();
    expect(rows()[0].representation).toMatchObject({ geometry: { points: [[3, 3], [9, 9]] } });
  });

  it('"Use saved version" of a deleted annotation removes the drawing', async () => {
    await start();
    await drawSaved();
    h.server.deleteAs(REVIEWER_A, rows()[0].id, 1);
    update(line(3, 3, 9, 9));
    await statusSays(/Conflict/);
    click('Use saved version');
    await saved();
    expect(drawn()).toHaveLength(0);
    expect(rows()[0].deleted).toBe(true);
  });
});

it('F8, F17: what cannot be stored is shown as not saved, on its own image only', async () => {
  await start();
  await drawSaved();
  update(line(3, 3, 60, 60));
  await statusSays(/Annotation 1: Not saved: temporary/);
  const [first] = h.first.images;
  expect(unsaved()[0].entries[0].unpersistable?.binding).toEqual({
    patientImageId: first.id,
    imageSha256: first.sha256,
    imageFingerprint: first.fingerprint,
    sopInstanceUid: first.sop,
    sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
  });
  await leave('/elsewhere');
  await isElsewhere();
  go('/series/first');
  await ready();
  await statusSays(/Annotation 1: Not saved: temporary/);
  expect(points(drawn()[0])).toEqual([[3, 3], [60, 60]]);

  // The same SOP Instance UID with other bytes: kept and reported, not drawn.
  await leave('/elsewhere');
  await isElsewhere();
  const original = h.files.files.get(first.url) as ArrayBuffer;
  h.files.files.set(first.url, syntheticDicom({ index: 0, pixel: 3 }));
  go('/series/first');
  await statusSays(/1 annotation could not be shown/);
  expect(drawn()).toHaveLength(0);
  expect(unsaved()).toHaveLength(1);

  await leave('/elsewhere');
  await isElsewhere();
  h.files.files.set(first.url, original);
  go('/series/first');
  await ready();
  await statusSays(/Annotation 1: Not saved: temporary/);
  click('Discard my change');
  await saved();
  expect(points(drawn()[0])).toEqual([[5, 5], [15, 10]]);
  expect(writes()).toHaveLength(1);
});

describe('unknown outcomes', () => {
  it.each(['REVIEW_FROZEN', 'REVIEW_LOCKED', 'MUTATION_OUTCOME_UNKNOWN'])(
    '%s: the retry is the same request, key and body',
    async (code) => {
      await start();
      h.server.db.frozen = code === 'REVIEW_FROZEN';
      h.server.db.locked = code === 'REVIEW_LOCKED';
      if (code === 'MUTATION_OUTCOME_UNKNOWN') h.server.faults.push('outcomeUnknown');
      draw();
      await statusSays(new RegExp(code));
      h.server.db.frozen = false;
      h.server.db.locked = false;
      // A newer local state waits; the uncertain attempt goes first, as it was.
      update(line(3, 3, 9, 9));
      await pause();
      expect(writes()).toHaveLength(1);
      click('Retry');
      await saved();
      const [first, second, third] = writes();
      expect(second).toMatchObject({
        idempotencyKey: first.idempotencyKey,
        body: first.body,
        ifMatch: '"0"',
      });
      expect(third.idempotencyKey).not.toBe(first.idempotencyKey);
      expect(rows()[0]).toMatchObject({ revision: 2 });
    }
  );

  it('a lost response is never shown as saved, warns before a reload, and commits once', async () => {
    const reload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await start();
    h.server.faults.push('dropResponse');
    draw();
    await statusSays(/May or may not be saved/);
    expect(status().textContent).not.toContain('All changes saved');
    expect(reload()).toBe(true);
    click('Retry');
    await saved();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].revision).toBe(1);
    expect(reload()).toBe(false);
  });
});

describe('navigation', () => {
  it('Back and Forward are held while an annotation is not saved; nothing is lost', async () => {
    await start();
    h.server.faults.push('failBeforeCommit');
    draw();
    await statusSays(/May or may not be saved/);
    go(-1);
    await until(() => expect(screen.getByText(LEAVE)).toBeTruthy());
    expect(screen.getByRole('dialog').textContent).toContain('may or may not be saved: 1');
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    await until(() => expect(screen.queryByText(LEAVE)).toBeNull());
    expect(h.router.state.location.pathname).toBe('/series/first');
    expect(drawn()).toHaveLength(1);
    await leave(-1);
    await isElsewhere();
    go(1);
    await ready();
    await statusSays(/May or may not be saved/);
    expect(drawn()).toHaveLength(1);
    click('Retry');
    await saved();
    expect(rows()).toHaveLength(1);
  });

  it('a vote draft keeps its own warning; annotations never block voting or completion', async () => {
    await start();
    h.server.db.frozen = true;
    draw();
    await statusSays(/Saving paused/);
    expect(button('Complete Review').disabled).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: 'Abnormal' }));
    go('/elsewhere');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Discard unsaved review?')).toBeTruthy();
    expect(dialog.textContent).toContain('Leaving will discard it');
    expect(dialog.textContent).toContain('Some annotations are not saved yet');
    expect(within(dialog).getByRole('button', { name: 'Discard and leave' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    const vote = screen.getByRole('radio', { name: 'Abnormal', hidden: true }) as HTMLInputElement;
    expect(vote.checked).toBe(true);
  });

  it.each([
    ['Series', '/series/second', 'second'],
    ['project', '/series/other', 'otherProject'],
  ] as const)('another %s: a late answer stays with the first scope', async (_what, path, name) => {
    await start();
    const put = gate();
    h.server.beforeHandle = (r) => (r.method === 'PUT' ? put.closed : undefined);
    draw();
    await until(() => expect(writes()).toHaveLength(1));
    const old = app();
    await leave(path);
    await until(() => expect(app()).not.toBe(old));
    await until(() => expect(ruler().disabled).toBe(false));
    expect(drawn()).toHaveLength(0);
    expect(status().textContent).toContain('1 annotation not saved yet');
    put.open();
    await until(() => expect(status().textContent).not.toContain('not saved yet'));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ projectId: h.first.projectId, seriesId: h.first.seriesId });
    expect(drawn()).toHaveLength(0);
    draw();
    await until(() => expect(rows()).toHaveLength(2));
    expect(rows()[1]).toMatchObject({ projectId: h[name].projectId, seriesId: h[name].seriesId });
  });

  it('a list answered after the Series was left draws nothing anywhere', async () => {
    await start();
    await drawSaved();
    go('/elsewhere');
    await isElsewhere();
    const answer = gate();
    h.server.beforeRespond = (r) => (r.url.includes(h.first.seriesId) ? answer.closed : undefined);
    go('/series/first');
    await until(() => expect(lists()).toHaveLength(2));
    const left = app();
    go('/series/second');
    await saved();
    answer.open();
    await pause();
    expect(drawn()).toHaveLength(0);
    expect(left.getDrawLayers()).toHaveLength(0);
    expect(status().textContent).toContain('All changes saved');
  });
});

describe('logout and account switch (F9, F16)', () => {
  const confirm = () =>
    until(() => expect(screen.getByText('Log out with unsaved annotations?')).toBeTruthy());

  it('nothing unsaved: logs out at once', async () => {
    await start();
    click('logout');
    expect(h.logouts()).toBe(1);
  });

  it('waits for a save in progress, then logs out', async () => {
    await start();
    const put = gate();
    h.server.beforeHandle = (r) => (r.method === 'PUT' ? put.closed : undefined);
    draw();
    await until(() => expect(writes()).toHaveLength(1));
    click('logout');
    await until(() => expect(screen.getByText('Saving annotations…')).toBeTruthy());
    expect(h.logouts()).toBe(0);
    put.open();
    await until(() => expect(h.logouts()).toBe(1));
    expect(rows()).toHaveLength(1);
  });

  it('still unknown: "Stay signed in" keeps it; a discard sends nothing more', async () => {
    await start();
    h.server.faults.push('dropResponse', 'outcomeUnknown', 'outcomeUnknown');
    draw();
    await statusSays(/May or may not be saved/);
    click('logout');
    await confirm();
    expect(screen.getByRole('dialog').textContent).toContain('1 of them may or may not be saved');
    fireEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));
    await until(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(h.logouts()).toBe(0);
    expect(unsaved()).toHaveLength(1);

    click('logout');
    await confirm();
    const sent = writes().length;
    fireEvent.click(screen.getByRole('button', { name: 'Log out and discard' }));
    expect(h.logouts()).toBe(1);
    expect(unsaved()).toHaveLength(0);
    await until(() => expect(ruler().disabled).toBe(true));
    expect(status().textContent).toContain('discarded');
    update(line(3, 3, 9, 9));
    await pause();
    expect(writes()).toHaveLength(sent);
  });

  it('another account neither sends nor sees the drafts; their owner can finish them', async () => {
    await start();
    h.server.db.frozen = true;
    draw();
    await statusSays(/Saving paused/);
    await leave('/elsewhere');
    await isElsewhere();
    h.server.db.frozen = false;
    h.signIn(REVIEWER_B);
    go('/series/first');
    await saved();
    expect(drawn()).toHaveLength(0);
    expect(lists()[lists().length - 1].subject).toBe(REVIEWER_B);
    expect(status().textContent).not.toContain('not saved yet');
    await act(async () => {
      const [own] = h.runtime().registry.unsaved(REVIEWER_A);
      await h.runtime().registry.find(REVIEWER_A, own.scope)?.retry(own.entries[0].id);
    });
    expect(writes()).toHaveLength(1);
    go('/elsewhere');
    await isElsewhere();
    h.signIn(REVIEWER_A);
    go('/series/first');
    await ready();
    await statusSays(/the session changed/);
    expect(drawn()).toHaveLength(1);
    click('Retry');
    await saved();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].ownerId).toBe(REVIEWER_A);
    const [first, second] = writes();
    expect(second).toMatchObject({ idempotencyKey: first.idempotencyKey, body: first.body });
  });

  it('the session changed while the list was pending: nothing is drawn or enabled', async () => {
    h = await createViewerHarness({ dwv });
    const answer = gate();
    h.server.beforeRespond = () => answer.closed;
    render(h.ui);
    await until(() => expect(lists()).toHaveLength(1));
    h.signIn(REVIEWER_B);
    answer.open();
    await statusSays(/unavailable/);
    expect(ruler().disabled).toBe(true);
    expect(drawn()).toHaveLength(0);
  });
});

it('keeps drafts in memory only: no storage, database or cookie write', async () => {
  const set = jest.spyOn(Storage.prototype, 'setItem');
  const cookie = jest.spyOn(Document.prototype, 'cookie', 'set');
  const open = jest.fn();
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open } });
  try {
    await start();
    h.server.faults.push('dropResponse');
    draw();
    await statusSays(/May or may not be saved/);
    update({ textExpr: '{length} synthetic note' });
    await leave('/elsewhere');
    await pause();
    expect(set).not.toHaveBeenCalled();
    expect(cookie).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(globalThis, 'indexedDB');
  }
});
