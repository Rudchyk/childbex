/**
 * Issue #81 Phase 81.3b.1: regressions for the review findings F20–F25 in the
 * real ProjectReviewViewer, DicomViewer and dwv 0.35.1, with synthetic DICOM
 * files and the fake annotation API.
 */
import '../../modules/annotationViewer/testing/browserParts';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Annotation, App, DrawController } from 'dwv';
import * as dwv from 'dwv';
import { projectCapabilitySignature, tokenClaims } from '../../auth/projectCapabilities';
import { beginProjectSession, endProjectSession } from '../../auth/projectSession';
import {
  REVIEWER_A,
  createViewerHarness,
  drawOn,
} from '../../modules/annotationViewer/testing/viewerHarness';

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

let h: Awaited<ReturnType<typeof createViewerHarness>>;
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
const status = () =>
  screen.getByRole('region', { name: 'Annotation save status', hidden: true });
const statusSays = (text: RegExp) => until(() => expect(status().textContent).toMatch(text));
const saved = () => statusSays(/All changes saved/);
const button = (name: string | RegExp) =>
  screen.getByRole('button', { name, hidden: true }) as HTMLButtonElement;
const click = (name: string | RegExp) => fireEvent.click(button(name));
const ruler = () => button('Ruler (length)');
const draw = (from: [number, number] = [50, 50], to: [number, number] = [150, 100]) => {
  fireEvent.click(ruler());
  act(() => drawOn(from, to));
};
const ready = () => until(() => expect(ruler().disabled).toBe(false));
const rows = () => [...h.server.db.rows.values()];
const writes = () => h.server.writes();
const entries = () => h.runtime().registry.unsaved().flatMap((queue) => queue.entries);
const drawSaved = async () => {
  draw();
  await until(() => expect(rows()).toHaveLength(1));
  await saved();
};
const key = (letter: 'z' | 'y') =>
  act(() => {
    fireEvent.keyDown(window, { key: letter, ctrlKey: true });
  });
const go = (to: string) =>
  act(() => {
    void h.router.navigate(to);
  });
const reopen = async () => {
  go('/elsewhere');
  await until(() => expect(screen.queryByText('Elsewhere') ?? screen.queryByText('Leave')).toBeTruthy());
  const leave = screen.queryByRole('button', { name: 'Leave' });
  if (leave) fireEvent.click(leave);
  await until(() => expect(screen.getByText('Elsewhere')).toBeTruthy());
  go('/series/first');
  await ready();
};

const app = () => mockApps[mockApps.length - 1];
const layers = () => app().getDrawLayers();
const drawn = (): Annotation[] =>
  layers().flatMap((layer) => layer.getDrawController().getAnnotationGroup()?.getList() ?? []);
const points = (annotation: Annotation) => {
  const shape = annotation.mathShape as { getBegin(): dwv.Point2D; getEnd(): dwv.Point2D };
  return [shape.getBegin(), shape.getEnd()].map((p) => [p.getX(), p.getY()]);
};
const onScreen = (annotation: Annotation) =>
  layers().some((layer) => !!layer.getKonvaStage().findOne(`#${annotation.trackingUid}`)?.isVisible());
const command = (
  run: (controller: DrawController, annotation: Annotation, push: App['addToUndoStack']) => void,
  which = 0
) =>
  act(() => {
    const annotation = drawn()[which];
    const layer = layers().find((l) => l.getDrawController().getAnnotation(annotation.trackingUid));
    if (!layer) throw new Error('The annotation has no layer');
    run(layer.getDrawController(), annotation, app().addToUndoStack);
  });
const move = (x0: number, y0: number, x1: number, y1: number, which = 0) =>
  command((controller, annotation, push) => {
    const Line = (annotation.mathShape as object).constructor as new (
      begin: dwv.Point2D,
      end: dwv.Point2D
    ) => object;
    const next = { mathShape: new Line(new dwv.Point2D(x0, y0), new dwv.Point2D(x1, y1)) };
    controller.updateAnnotationWithCommand(
      annotation.trackingUid,
      { mathShape: annotation.mathShape },
      next,
      push
    );
  }, which);
const remove = (which = 0) =>
  command(
    (controller, annotation, push) =>
      controller.removeAnnotationWithCommand(annotation.trackingUid, push),
    which
  );
const SERVER_POINTS = [
  [1.5, 2.25],
  [20.125, 21],
];
/** Another tab of the same user changed every stored annotation. */
const changeElsewhere = () => {
  for (const row of rows()) {
    const representation = structuredClone(row.representation) as {
      geometry: { points: number[][] };
    };
    representation.geometry.points = SERVER_POINTS;
    Object.assign(row, { representation, revision: row.revision + 1 });
  }
};

describe('F20: authorization ownership', () => {
  /** A PUT on its way, with `then` done before it is answered. */
  const whileSaving = async (then: () => void | Promise<void>) => {
    const put = gate();
    h.server.beforeRespond = (r) => (r.method === 'PUT' ? put.closed : undefined);
    draw();
    await until(() => expect(writes()).toHaveLength(1));
    await then();
    put.open();
    await pause();
  };

  it('a later change waiting behind a save is not sent under a new session of the same user', async () => {
    await start();
    await whileSaving(async () => {
      move(3, 3, 9, 9);
      await pause();
      h.signIn(REVIEWER_A);
    });
    expect(writes()).toHaveLength(1);
    expect(entries()).toMatchObject([{ status: 'blocked', code: 'SESSION_CHANGED' }]);
    // Signed in again: the user's own explicit retry, and only that, continues.
    await reopen();
    await pause();
    expect(writes()).toHaveLength(1);
    click('Retry');
    await saved();
    // 81.4b: the first save was confirmed only to the ended session, so it is
    // repeated as it was (the server recognises it) before the later change.
    const [first, again, later, ...more] = writes();
    expect(more).toHaveLength(0);
    expect(again).toMatchObject({
      idempotencyKey: first.idempotencyKey,
      body: first.body,
      outcome: 'replayed',
    });
    expect(later.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(rows()[0].revision).toBe(2);
    expect(rows()[0].representation).toMatchObject({ geometry: { points: [[3, 3], [9, 9]] } });
  });

  it('a 401 is not recovered with the token of a session that replaced the request’s own', async () => {
    await start();
    h.server.revokedTokens.add(h.adapter.token as string);
    await whileSaving(() => h.signIn(REVIEWER_A));
    expect(writes()).toHaveLength(1);
    expect(entries()).toMatchObject([{ unknown: true, status: 'blocked' }]);
    await reopen();
    click('Retry');
    await saved();
    const [first, second] = writes();
    expect(second).toMatchObject({ idempotencyKey: first.idempotencyKey, body: first.body });
  });

  it('a session replaced during the token refresh: the request is not sent', async () => {
    await start();
    let replaced = false;
    h.adapter.updateToken = async () => {
      if (!replaced) h.signIn(REVIEWER_A);
      replaced = true;
      return false;
    };
    draw();
    await pause();
    expect(replaced).toBe(true);
    expect(writes()).toHaveLength(0);
    expect(entries()).toMatchObject([{ status: 'blocked' }]);
  });

  it('an ordinary token refresh of the same session: a 401 is recovered and saving goes on by itself', async () => {
    await start();
    h.server.revokedTokens.add(h.adapter.token as string);
    h.adapter.updateToken = async (minValidity?: number) => {
      if (minValidity !== -1) return false;
      // As AuthProvider does it: registered before `updateToken` resolves.
      h.adapter.token = claimsToken({ sub: REVIEWER_A, v: 50, realm_access: { roles: ['doctor'] } });
      beginProjectSession(
        projectCapabilitySignature(tokenClaims(h.adapter.token), h.adapter.clientId) ?? '',
        false,
        h.adapter.token,
        h.adapter
      );
      return true;
    };
    draw();
    await until(() => expect(rows()).toHaveLength(1));
    await saved();
    move(3, 3, 9, 9);
    await until(() => expect(rows()[0].revision).toBe(2));
    await saved();
    const [first, again] = writes();
    expect(again).toMatchObject({ idempotencyKey: first.idempotencyKey, body: first.body });
  });

  const claimsToken = (claims: object) => `h.${btoa(JSON.stringify(claims))}.s`;
  it.each<[string, () => void]>([
    [
      'a token that was never registered',
      () => {
        h.adapter.token = claimsToken({ sub: REVIEWER_A, v: 99, realm_access: { roles: ['doctor'] } });
      },
    ],
    [
      'other capabilities than the registered ones',
      () => {
        h.adapter.token = claimsToken({ sub: REVIEWER_A, realm_access: { roles: ['doctor', 'extra'] } });
        beginProjectSession('another signature', false, h.adapter.token, h.adapter);
      },
    ],
    [
      'another adapter owns the session',
      () => {
        beginProjectSession(
          projectCapabilitySignature(tokenClaims(h.adapter.token), 'dashboard') ?? '',
          true,
          h.adapter.token,
          {}
        );
      },
    ],
    ['no registered session', () => void endProjectSession()],
  ])('%s: the waiting change and a list are not sent', async (_what, change) => {
    await start();
    const scope = h.server.scope;
    await whileSaving(() => {
      move(3, 3, 9, 9);
      change();
    });
    expect(writes()).toHaveLength(1);
    const sent = h.server.log.length;
    expect(await h.runtime().transport.list(scope, REVIEWER_A)).toEqual({
      kind: 'notSent',
      code: 'SESSION_CHANGED',
    });
    expect(h.server.log).toHaveLength(sent);
  });

  it('a drawing completed after the workspace lost its session never reaches the queue', async () => {
    await start();
    await drawSaved();
    h.signIn(REVIEWER_A);
    move(3, 3, 9, 9);
    await pause();
    expect(writes()).toHaveLength(1);
    expect(entries()).toHaveLength(0);
    // Not "saved": this workspace cannot save any more, and says so.
    expect(status().textContent).not.toContain('All changes saved');
    expect(status().textContent).toContain('unavailable');
    expect(ruler().disabled).toBe(true);
  });

  it('logging out does not continue an unknown request of a replaced session', async () => {
    await start();
    h.server.faults.push('dropResponse');
    draw();
    await statusSays(/May or may not be saved/);
    h.signIn(REVIEWER_A);
    await act(async () => {
      await h.runtime().registry.settleForLogout(REVIEWER_A);
    });
    expect(writes()).toHaveLength(1);
    expect(entries()).toMatchObject([{ unknown: true }]);
  });
});

describe('F22: temporary mode', () => {
  /** A late load error: the verified load is not verified any more. */
  const becomeTemporary = async () => {
    const [layer] = app().getViewLayersByDataId(app().getDataIds()[0]);
    const dataid = layer.getDataId();
    act(() => {
      lateError(dataid);
    });
    await statusSays(/Not saved: temporary/);
  };
  /** The viewer's own dwv `error` listener, called as dwv calls it. */
  const lateError = (dataid: string) => {
    for (const listener of errorListeners) listener({ type: 'error', dataid, source: undefined });
  };
  let errorListeners: ((event: object) => void)[] = [];
  beforeEach(() => {
    errorListeners = [];
    const add = dwv.App.prototype.addEventListener;
    jest
      .spyOn(dwv.App.prototype, 'addEventListener')
      .mockImplementation(function (this: App, type, listener) {
        if (type === 'error') errorListeners.push(listener as (event: object) => void);
        return add.call(this, type, listener);
      });
  });

  it('deleting, undoing and redoing a saved annotation sends nothing and is never "saved"', async () => {
    await start();
    await drawSaved();
    const stored = structuredClone(rows()[0]);
    await becomeTemporary();
    for (const step of [remove, () => key('z'), () => key('y')]) {
      step();
      await pause();
      expect(writes()).toHaveLength(1);
      expect(entries()).toMatchObject([{ status: 'notSaved' }]);
      expect(status().textContent).toContain('Not saved: temporary');
    }
    expect(drawn()).toHaveLength(0);
    expect(rows()[0]).toEqual(stored);

    // F8: a later, verified load neither sends it nor forgets it.
    await reopen();
    await pause();
    expect(writes()).toHaveLength(1);
    expect(drawn()).toHaveLength(0);
    await statusSays(/Annotation 1.*[Dd]elet/);
    click(/^Discard my change/);
    await saved();
    expect(points(drawn()[0])).toEqual([[5, 5], [15, 10]]);
    expect(writes()).toHaveLength(1);
  });

  it('changing, undoing and redoing a saved annotation sends nothing', async () => {
    await start();
    await drawSaved();
    await becomeTemporary();
    for (const step of [() => move(3, 3, 9, 9), () => key('z'), () => key('y')]) {
      step();
      await pause();
      expect(writes()).toHaveLength(1);
      expect(entries()).toMatchObject([{ status: 'notSaved' }]);
    }
  });

  it('a drawing made and deleted on a temporary load leaves nothing unsaved', async () => {
    await start();
    await becomeTemporary();
    draw();
    await pause();
    expect(entries()).toMatchObject([{ status: 'notSaved' }]);
    remove();
    await pause();
    expect(entries()).toHaveLength(0);
    key('z');
    await pause();
    expect(entries()).toMatchObject([{ status: 'notSaved' }]);
    expect(h.server.writes()).toHaveLength(0);
  });

  it('an unknown request from before is still reconciled as itself, without the temporary deletion', async () => {
    await start();
    h.server.faults.push('dropResponse');
    draw();
    await statusSays(/May or may not be saved/);
    await becomeTemporary();
    remove();
    await pause();
    expect(writes()).toHaveLength(1);
    click('Retry');
    await until(() => expect(writes()).toHaveLength(2));
    await pause();
    const [first, second] = writes();
    expect(second).toMatchObject({
      method: 'PUT',
      idempotencyKey: first.idempotencyKey,
      body: first.body,
    });
    expect(writes()).toHaveLength(2);
    expect(rows()[0]).toMatchObject({ revision: 1, deleted: false });
    expect(entries()).toMatchObject([{ status: 'notSaved', unknown: false }]);
  });

  it('no secure context (no subtle, no randomUUID): drawings are tracked as not saved', async () => {
    h = await createViewerHarness({ dwv });
    const secure = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { getRandomValues: secure.getRandomValues.bind(secure) },
    });
    try {
      render(h.ui);
      await statusSays(/Not saved: temporary.*imageVersionUnknown/);
      draw();
      await statusSays(/Annotation 1.*Not saved: temporary/);
      remove();
      await pause();
      key('z');
      await pause();
      expect(entries()).toMatchObject([{ status: 'notSaved' }]);
      expect(h.server.log).toHaveLength(0);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: secure });
    }
  });
});

describe('F21: the draft is given up only once the saved version is on screen', () => {
  const conflict = async () => {
    await start();
    await drawSaved();
    changeElsewhere();
    move(3, 3, 9, 9);
    await statusSays(/Conflict: this annotation was changed elsewhere/);
  };
  const stillMine = async () => {
    await pause();
    expect(entries()).toMatchObject([{ status: 'conflict' }]);
    expect(status().textContent).not.toContain('All changes saved');
    expect(status().textContent).toContain('Your version is kept');
  };

  it('quantification fails after the check: draft, conflict and drawing stay', async () => {
    await conflict();
    const fail = jest.spyOn(dwv.Annotation.prototype, 'updateQuantification').mockImplementation(() => {
      throw new Error('synthetic');
    });
    click('Use saved version');
    await stillMine();
    expect(points(drawn()[0])).toEqual([[3, 3], [9, 9]]);
    expect(onScreen(drawn()[0])).toBe(true);
    // Undo still works: nothing was resolved.
    fail.mockRestore();
    click('Use saved version');
    await saved();
    expect(points(drawn()[0])).toEqual(SERVER_POINTS);
  });

  it('the draw layer fails once: the local drawing is put back', async () => {
    await conflict();
    const controller = layers()[0].getDrawController();
    const add = controller.addAnnotation.bind(controller);
    jest
      .spyOn(controller, 'addAnnotation')
      .mockImplementationOnce((annotation) => {
        add(annotation);
        throw new Error('synthetic');
      });
    click('Use saved version');
    await stillMine();
    expect(drawn()).toHaveLength(1);
    expect(points(drawn()[0])).toEqual([[3, 3], [9, 9]]);
    expect(onScreen(drawn()[0])).toBe(true);
    click('Keep mine');
    await saved();
    expect(rows()[0].representation).toMatchObject({ geometry: { points: [[3, 3], [9, 9]] } });
  });

  it('the draw layer keeps failing: the draft stays in memory and is reported as not shown', async () => {
    await conflict();
    const controller = layers()[0].getDrawController();
    const fail = jest.spyOn(controller, 'addAnnotation').mockImplementation(() => {
      throw new Error('synthetic');
    });
    click('Use saved version');
    await stillMine();
    expect(status().textContent).toMatch(/could not be shown/);
    fail.mockRestore();
    click('Keep mine');
    await saved();
    expect(rows()[0].representation).toMatchObject({ geometry: { points: [[3, 3], [9, 9]] } });
  });

  it('a saved deletion that dwv cannot apply: the draft stays', async () => {
    await start();
    await drawSaved();
    h.server.deleteAs(REVIEWER_A, rows()[0].id, 1);
    move(3, 3, 9, 9);
    await statusSays(/Conflict/);
    jest.spyOn(layers()[0].getDrawController(), 'removeAnnotation').mockImplementationOnce(() => {
      throw new Error('synthetic');
    });
    click('Use saved version');
    await stillMine();
    expect(points(drawn()[0])).toEqual([[3, 3], [9, 9]]);
  });

  it('"Discard my change" is as careful: a failed draw keeps the local change', async () => {
    await start();
    await drawSaved();
    move(3, 3, 60, 60);
    await statusSays(/Annotation 1.*Not saved: temporary/);
    const controller = layers()[0].getDrawController();
    const add = controller.addAnnotation.bind(controller);
    jest
      .spyOn(controller, 'addAnnotation')
      .mockImplementationOnce(() => {
        throw new Error('synthetic');
      })
      .mockImplementation(add);
    click(/^Discard my change/);
    await pause();
    expect(entries()).toMatchObject([{ status: 'notSaved' }]);
    expect(points(drawn()[0])).toEqual([[3, 3], [60, 60]]);
    click(/^Discard my change/);
    await saved();
    expect(points(drawn()[0])).toEqual([[5, 5], [15, 10]]);
  });
});

describe('F23: which annotation an entry is about', () => {
  const shownUid = () => {
    const vc = app().getViewLayersByDataId(app().getDataIds()[0])[0].getViewController();
    return vc.getCurrentImageUid();
  };
  const scroll = (by: 1 | -1) =>
    act(() => {
      const helper = app().getActiveLayerGroup()?.getPositionHelper();
      if (by > 0) helper?.incrementPositionAlongScroll();
      else helper?.decrementPositionAlongScroll();
    });
  const marker = () => document.querySelector<HTMLElement>('[data-testid="annotation-marker"]');
  const frame = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  /** The marker frames this drawing, and not the other ones. */
  const marks = (annotation: Annotation) => {
    const node = layers()
      .map((layer) => layer.getKonvaStage().findOne(`#${annotation.trackingUid}`))
      .find(Boolean);
    const rect = node?.getClientRect();
    const style = marker()?.style;
    return (
      !!rect &&
      !!style &&
      Math.abs(parseFloat(style.left) + 6 - rect.x) < 0.01 &&
      Math.abs(parseFloat(style.top) + 6 - rect.y) < 0.01 &&
      Math.abs(parseFloat(style.width) - 12 - rect.width) < 0.01
    );
  };
  const bySop = (sop: string) => drawn().filter((a) => a.referencedSopInstanceUID === sop);
  const row = (n: number) =>
    screen.getByRole('group', { name: `Unsaved annotation ${n}`, hidden: true });

  /** Two annotations on slice 1 and one on slice 3, all three in conflict. */
  const threeConflicts = async () => {
    await start();
    const [first, , third] = h.first.images;
    draw([50, 50], [150, 100]);
    await until(() => expect(rows()).toHaveLength(1));
    draw([60, 200], [200, 280]);
    await until(() => expect(rows()).toHaveLength(2));
    scroll(1);
    scroll(1);
    expect(shownUid()).toBe(third.sop);
    draw([100, 100], [220, 160]);
    await until(() => expect(rows()).toHaveLength(3));
    await saved();
    const mine = rows().map((r) => structuredClone(r.representation));
    changeElsewhere();
    for (const which of [0, 1, 2]) move(2 + which, 2, 12 + which, 12 + 4 * which, which);
    await until(() => expect(entries().map((e) => e.status)).toEqual(['conflict', 'conflict', 'conflict']));
    return { first, third, mine };
  };

  it('shows each one on its own slice, marked with its number; nothing of it changes', async () => {
    const { first, third } = await threeConflicts();
    const before = drawn().map((a) => [points(a), a.textExpr, a.trackingUid]);
    const sent = writes().length;
    expect(row(1).textContent).toContain('Ruler, slice 1');
    expect(row(2).textContent).toContain('Ruler, slice 1');
    expect(row(3).textContent).toContain('Ruler, slice 3');

    click('Show annotation 2');
    await frame();
    expect(shownUid()).toBe(first.sop);
    expect(marker()?.textContent).toBe('Annotation 2');
    expect(bySop(first.sop).map(marks)).toEqual([false, true]);
    click('Show annotation 1');
    await frame();
    expect(document.querySelectorAll('[data-testid="annotation-marker"]')).toHaveLength(1);
    expect(bySop(first.sop).map(marks)).toEqual([true, false]);
    click('Show annotation 3');
    await frame();
    expect(shownUid()).toBe(third.sop);
    expect(marker()?.textContent).toBe('Annotation 3');
    expect(marks(bySop(third.sop)[0])).toBe(true);

    // The mark never stays on another slice.
    scroll(-1);
    await frame();
    expect(marker()).toBeNull();
    expect(drawn().map((a) => [points(a), a.textExpr, a.trackingUid])).toEqual(before);
    expect(writes()).toHaveLength(sent);
  });

  it('the marked one is the one that is resolved', async () => {
    await threeConflicts();
    const [one, two, three] = drawn().map((a) => a.trackingUid);
    const at = (uid: string) => points(drawn().find((a) => a.trackingUid === uid) as Annotation);
    click('Show annotation 2');
    await frame();
    const resolve = row(2).querySelectorAll('button');
    fireEvent.click([...resolve].find((b) => b.textContent === 'Use saved version') as Element);
    await until(() => expect(entries()).toHaveLength(2));
    expect(at(two)).toEqual(SERVER_POINTS);
    expect(at(one)).toEqual([[2, 2], [12, 12]]);
    expect(at(three)).toEqual([[4, 2], [14, 20]]);
    await frame();
    expect(marker()).toBeNull();
    // The others keep their numbers.
    expect(row(1)).toBeTruthy();
    expect(row(3)).toBeTruthy();
  });

  it('deleted here: the saved version is located, marked as such, and not drawn', async () => {
    await start();
    await drawSaved();
    changeElsewhere();
    remove();
    await statusSays(/Conflict/);
    scroll(1);
    expect(row(1).textContent).toMatch(/not drawn.*Ruler, slice 1/);
    click('Show annotation 1');
    await frame();
    expect(shownUid()).toBe(h.first.images[0].sop);
    expect(marker()?.textContent).toBe('Annotation 1 (saved version)');
    expect(drawn()).toHaveLength(0);
    expect(entries()).toMatchObject([{ status: 'conflict' }]);
  });

  it('one that cannot be shown is reported, and never leads to another image', async () => {
    await start();
    await drawSaved();
    move(3, 3, 60, 60);
    await statusSays(/Annotation 1: Not saved: temporary/);
    const { syntheticDicom } = jest.requireActual('../../modules/annotationViewer/testing/syntheticDicom');
    h.files.files.set(h.first.images[0].url, syntheticDicom({ index: 0, pixel: 3 }));
    await reopen();
    await statusSays(/could not be shown/);
    scroll(1);
    const shown = shownUid();
    expect(row(1).textContent).toMatch(/cannot be shown on these images \(imageVersionMismatch\)/);
    expect(screen.queryByRole('button', { name: 'Show annotation 1', hidden: true })).toBeNull();
    expect(shownUid()).toBe(shown);
    expect(marker()).toBeNull();
  });

  it('unsaved annotations of another Series name that Series as a link', async () => {
    await start();
    h.server.db.frozen = true;
    draw();
    await statusSays(/Saving paused/);
    go('/series/second');
    await until(() => expect(screen.queryByRole('button', { name: 'Leave' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await statusSays(/Other Series in this tab: 1 annotation not saved yet/);
    const { projectId, patientId, studyId, seriesId } = h.first;
    const path = `/projects/${projectId}/patients/${patientId}/studies/${studyId}/series/${seriesId}`;
    const links = () =>
      screen.getAllByRole('link', { name: /Open the Series/, hidden: true }).map((a) => a.getAttribute('href'));
    expect(links()).toEqual([path]);
    click('logout');
    await until(() => expect(screen.getByText('Log out with unsaved annotations?')).toBeTruthy());
    expect(links()).toEqual([path, path]);
  }, 15_000);
});

describe('F24: persistence switched off for the deployment', () => {
  const NAME = 'VITE_CHILDBEX_ANNOTATION_PERSISTENCE';
  const enabled = process.env[NAME];
  afterEach(() => {
    process.env[NAME] = enabled;
  });

  it.each([['DISABLED'], [undefined]])(
    '%s: the project Viewer works, says that annotations are not saved, and sends no annotation request',
    async (value) => {
      if (value === undefined) delete process.env[NAME];
      else process.env[NAME] = value;
      h = await createViewerHarness({ dwv });
      render(h.ui);
      await until(() => expect(button('Complete Review').disabled).toBe(false));
      expect(screen.getByText(/Annotations in this viewer are temporary and are not saved/)).toBeTruthy();
      expect(screen.queryByRole('region', { name: 'Annotation save status' })).toBeNull();
      draw();
      await pause();
      expect(drawn()).toHaveLength(1);
      remove();
      key('z');
      await pause();
      expect(drawn()).toHaveLength(1);
      expect(h.server.log).toHaveLength(0);
      expect(h.runtime().registry.unsaved()).toHaveLength(0);
      // Voting stays available, and the files are loaded as before #81.
      fireEvent.click(screen.getByRole('radio', { name: 'Abnormal' }));
      expect(button('Save vote').disabled).toBe(false);
      expect(h.files.requests.map((r) => r.url)).toEqual(h.first.images.map((i) => i.url));
    }
  );
});

describe('F25: loading never waits for a stalled file', () => {
  /** The viewer's 30 s limit, shortened. */
  const shortLimit = () => {
    const real = globalThis.setTimeout;
    jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) =>
        real(run, ms === 30_000 ? 200 : ms, ...(rest as []))) as typeof setTimeout);
  };

  it('a stalled file: the other slices are shown, as incomplete and temporary', async () => {
    shortLimit();
    h = await createViewerHarness({ dwv });
    h.files.stalled.set(h.first.images[1].url, 'partial');
    render(h.ui);
    await statusSays(/temporary/i);
    expect(app().getData(app().getDataIds()[0])?.image?.getGeometry().getSize().get(2)).toBe(2);
    expect(button('Complete Review').disabled).toBe(true);
    draw();
    await pause();
    expect(drawn()).toHaveLength(1);
    expect(writes()).toHaveLength(0);
    expect(h.files.running.now).toBe(0);
  });

  it.each([
    ['no file ever arrives', (url: string) => h.files.stalled.set(url, 'silent')],
    ['the authorization expired', (url: string) => h.files.files.set(url, 401)],
  ])('%s: the load ends with an error', async (_name, fail) => {
    shortLimit();
    h = await createViewerHarness({ dwv });
    for (const { url } of h.first.images) fail(url);
    render(h.ui);
    await until(() => expect(screen.queryByText(/could not be displayed/)).toBeTruthy());
    expect(button('Complete Review').disabled).toBe(true);
    expect(h.files.running.now).toBe(0);
    expect(h.files.requests).toHaveLength(3);
  });

  it('another Series replaces a stalled load: its requests end, nothing of it is kept', async () => {
    h = await createViewerHarness({ dwv });
    for (const { url } of h.first.images) h.files.stalled.set(url, 'partial');
    render(h.ui);
    await until(() => expect(h.files.running.now).toBe(3));
    go('/series/second');
    await saved();
    expect(h.files.running.now).toBe(0);
    expect(h.files.objectUrls.size).toBe(0);
    draw();
    await until(() => expect(rows()).toHaveLength(1));
    expect(h.second.images.map((i) => i.id)).toContain(rows()[0].patientImageId);
  });
});
