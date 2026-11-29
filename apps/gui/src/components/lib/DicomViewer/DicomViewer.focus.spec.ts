/**
 * Viewport height and focus mode (Issue #69): the viewport takes the height
 * the rest of the viewer leaves in the window; focus mode fills the window
 * (fullscreen when the browser allows it), exits with Escape, the toggle or
 * the browser, and restores the page's scroll position and keyboard focus.
 */
import { act, renderHook } from '@testing-library/react';
import {
  MIN_VIEWPORT_HEIGHT,
  VIEWPORT_BOTTOM_GAP,
  canUseNativeFullscreen,
  fitViewportHeight,
  hasOpenOverlay,
  makePageInert,
  useFocusMode,
} from './DicomViewer.focus';

describe('fitViewportHeight', () => {
  it('gives the viewport the window height less what is above it and the gap', () => {
    expect(fitViewportHeight(768, 137)).toBe(768 - 137 - VIEWPORT_BOTTOM_GAP);
    expect(fitViewportHeight(1080, 72)).toBe(1080 - 72 - VIEWPORT_BOTTOM_GAP);
    expect(fitViewportHeight(1080, 72, 0)).toBe(1008);
  });

  it('rounds down (never a fraction of a pixel too high)', () => {
    expect(fitViewportHeight(768.6, 100.2)).toBe(652);
  });

  it('keeps a usable height in a very short window', () => {
    expect(fitViewportHeight(400, 120)).toBe(MIN_VIEWPORT_HEIGHT);
  });

  it('ignores a negative offset (nothing is above the viewer top)', () => {
    expect(fitViewportHeight(768, -40)).toBe(768 - VIEWPORT_BOTTOM_GAP);
  });
});

describe('canUseNativeFullscreen', () => {
  const doc = (fullscreenEnabled: boolean, api = true) =>
    ({
      fullscreenEnabled,
      documentElement: { requestFullscreen: api ? () => Promise.resolve() : undefined },
      exitFullscreen: api ? () => Promise.resolve() : undefined,
    }) as unknown as Document;

  it('only when the page may use the Fullscreen API', () => {
    expect(canUseNativeFullscreen(doc(true))).toBe(true);
    expect(canUseNativeFullscreen(doc(false))).toBe(false);
    expect(canUseNativeFullscreen(doc(true, false))).toBe(false);
  });
});

/** A promise settled by the test (the browser answering later). */
const deferred = () => {
  let resolve: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/**
 * The page: body > app container > (header, main > (viewer root, aside)),
 * and an element in `body` itself, where MUI renders dialogs, menus,
 * tooltips and notifications.
 */
describe('useFocusMode', () => {
  let app: HTMLDivElement;
  let header: HTMLElement;
  let aside: HTMLElement;
  let root: HTMLDivElement;
  let toggle: HTMLButtonElement;
  let inside: HTMLButtonElement;
  let outside: HTMLButtonElement;
  let fullscreenElement: Element | null;
  let requests: ReturnType<typeof deferred>[];
  let exits: ReturnType<typeof deferred>[];
  const scrollTo = jest.fn();
  const request = jest.fn();
  const exitFullscreen = jest.fn();

  /** The browser's Fullscreen API (jsdom has none). */
  const fullscreenApi = (enabled: boolean) => {
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => enabled });
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => fullscreenElement,
    });
    document.documentElement.requestFullscreen = request;
    document.exitFullscreen = exitFullscreen;
  };
  /** The browser enters or leaves fullscreen (`fullscreenchange`). */
  const fullscreenChange = (element: Element | null) => {
    fullscreenElement = element;
    document.dispatchEvent(new Event('fullscreenchange'));
  };
  /** The browser grants request `i`: fullscreen, then the promise. */
  const grant = (i = 0) =>
    act(async () => {
      fullscreenChange(document.documentElement);
      requests[i].resolve();
    });
  const refuse = (i = 0) =>
    act(async () => {
      requests[i].reject(new Error('not granted'));
    });
  /** The browser has left fullscreen (exit request `i`). */
  const left = (i = 0) =>
    act(async () => {
      fullscreenChange(null);
      exits[i].resolve();
    });
  const settle = () => act(async () => undefined);
  const escape = (target: EventTarget = document.body) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

  const setup = () =>
    renderHook(() => useFocusMode({ current: root }, () => toggle));

  beforeEach(() => {
    jest.clearAllMocks();
    fullscreenElement = null;
    requests = [];
    exits = [];
    request.mockImplementation(() => {
      const d = deferred();
      requests.push(d);
      return d.promise;
    });
    exitFullscreen.mockImplementation(() => {
      const d = deferred();
      exits.push(d);
      return d.promise;
    });
    document.body.innerHTML = '';
    app = document.createElement('div');
    header = document.createElement('header');
    header.append(document.createElement('a'));
    const main = document.createElement('main');
    aside = document.createElement('aside');
    root = document.createElement('div');
    toggle = document.createElement('button');
    inside = document.createElement('button');
    outside = document.createElement('button');
    root.append(toggle, inside);
    main.append(root, aside);
    app.append(header, main);
    document.body.append(app, outside);
    window.scrollTo = scrollTo;
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 240 });
    Object.defineProperty(window, 'scrollX', { configurable: true, value: 0 });
    fullscreenApi(true);
  });
  afterEach(() => {
    delete (document as { fullscreenEnabled?: boolean }).fullscreenEnabled;
    delete (document as { fullscreenElement?: Element | null }).fullscreenElement;
    document.documentElement.style.overflow = '';
  });

  describe('without the Fullscreen API (fallback)', () => {
    beforeEach(() => fullscreenApi(false));

    it('fills the window, exits with Escape and restores scroll and focus', () => {
      const { result } = setup();
      toggle.focus();
      act(() => result.current.toggle());
      expect(result.current.isFocus).toBe(true);
      expect(request).not.toHaveBeenCalled();
      // The page under the viewer neither scrolls nor shows its scrollbar.
      expect(document.documentElement.style.overflow).toBe('hidden');

      inside.focus();
      escape(inside);

      expect(result.current.isFocus).toBe(false);
      expect(document.documentElement.style.overflow).toBe('');
      expect(scrollTo).toHaveBeenCalledWith(0, 240);
      // Back on the element focused when it was entered.
      expect(document.activeElement).toBe(toggle);
    });

    it('exits with Escape on the page body too', () => {
      const { result } = setup();
      act(() => result.current.enter());
      escape(document.body);
      expect(result.current.isFocus).toBe(false);
    });

    it('stays when Escape closes something outside the viewer (a dialog, a menu)', () => {
      const { result } = setup();
      act(() => result.current.enter());
      escape(outside);
      expect(result.current.isFocus).toBe(true);
      // Or when it was handled already.
      act(() => {
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        event.preventDefault();
        inside.dispatchEvent(event);
      });
      expect(result.current.isFocus).toBe(true);
      act(() => {
        inside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(result.current.isFocus).toBe(true);
    });

    it.each([
      ['a dialog', (el: HTMLElement) => el.setAttribute('role', 'dialog')],
      ['a modal (MUI)', (el: HTMLElement) => el.classList.add('MuiModal-root')],
      ['a menu', (el: HTMLElement) => el.setAttribute('role', 'menu')],
      ['a list popup', (el: HTMLElement) => el.setAttribute('role', 'listbox')],
    ])('Escape closes %s first, even with focus left in the viewer; then exits', (_, make) => {
      const { result } = setup();
      inside.focus();
      act(() => result.current.enter());
      const overlay = document.createElement('div');
      make(overlay);
      document.body.append(overlay);
      escape(inside);
      escape(document.body);
      expect(result.current.isFocus).toBe(true);
      // Closed (MUI removes it): the next Escape is focus mode's.
      overlay.remove();
      escape(inside);
      expect(result.current.isFocus).toBe(false);
      expect(document.activeElement).toBe(inside);
    });

    it('a hidden (kept mounted) modal does not hold Escape back', () => {
      const { result } = setup();
      act(() => result.current.enter());
      const closed = document.createElement('div');
      closed.className = 'MuiModal-root MuiModal-hidden';
      document.body.append(closed);
      escape();
      expect(result.current.isFocus).toBe(false);
    });

    it('the toggle exits too; focus goes to the fallback when the element is gone', () => {
      const { result } = setup();
      inside.focus();
      act(() => result.current.enter());
      inside.remove();
      act(() => result.current.toggle());
      expect(result.current.isFocus).toBe(false);
      expect(document.activeElement).toBe(toggle);
    });

    it('ignores Escape once exited', () => {
      const { result } = setup();
      act(() => result.current.enter());
      act(() => result.current.exit());
      scrollTo.mockClear();
      escape();
      expect(result.current.isFocus).toBe(false);
      expect(scrollTo).not.toHaveBeenCalled();
    });
  });

  describe('keyboard: the page under the viewer', () => {
    beforeEach(() => fullscreenApi(false));

    it('is inert (no Tab) while in focus mode; dialogs, menus and notifications in body are not', () => {
      const { result } = setup();
      act(() => result.current.enter());
      expect(header.hasAttribute('inert')).toBe(true);
      expect(aside.hasAttribute('inert')).toBe(true);
      // The viewer and its ancestors stay usable, and so does everything
      // MUI renders in body (also opened later).
      expect(root.closest('[inert]')).toBeNull();
      expect(outside.closest('[inert]')).toBeNull();
      const later = document.createElement('div');
      document.body.append(later);
      expect(later.closest('[inert]')).toBeNull();

      escape(inside);
      expect(header.hasAttribute('inert')).toBe(false);
      expect(aside.hasAttribute('inert')).toBe(false);
    });

    it('keeps what was inert before', () => {
      header.setAttribute('inert', '');
      const { result } = setup();
      act(() => result.current.enter());
      act(() => result.current.exit());
      expect(header.hasAttribute('inert')).toBe(true);
      expect(aside.hasAttribute('inert')).toBe(false);
    });

    it('is usable again when the viewer unmounts in focus mode', () => {
      const { result, unmount } = setup();
      act(() => result.current.enter());
      unmount();
      expect(header.hasAttribute('inert')).toBe(false);
      expect(document.documentElement.style.overflow).toBe('');
    });

    it('makePageInert / hasOpenOverlay on their own', () => {
      const restore = makePageInert(root);
      expect([header, aside].every((el) => el.hasAttribute('inert'))).toBe(true);
      // An overlay in the inert page or in the viewer is not "open" for it.
      const hidden = document.createElement('div');
      hidden.setAttribute('role', 'dialog');
      header.append(hidden);
      const own = document.createElement('div');
      own.setAttribute('role', 'menu');
      root.append(own);
      expect(hasOpenOverlay(root)).toBe(false);
      restore();
      expect(header.hasAttribute('inert')).toBe(false);
    });
  });

  describe('with the Fullscreen API', () => {
    it('makes the whole document fullscreen (dialogs in body stay visible)', async () => {
      const { result } = setup();
      act(() => result.current.enter());
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.contexts[0]).toBe(document.documentElement);
      await grant();
      expect(result.current.isFocus).toBe(true);
      expect(exitFullscreen).not.toHaveBeenCalled();
    });

    it('the toggle leaves fullscreen first, then focus mode', async () => {
      const { result } = setup();
      toggle.focus();
      act(() => result.current.enter());
      await grant();
      act(() => result.current.toggle());
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      // Still on until the browser has left fullscreen.
      expect(result.current.isFocus).toBe(true);
      await left();
      expect(result.current.isFocus).toBe(false);
      expect(scrollTo).toHaveBeenCalledWith(0, 240);
      expect(document.activeElement).toBe(toggle);
      expect(header.hasAttribute('inert')).toBe(false);
    });

    it('leaving fullscreen in the browser (Escape) exits focus mode', async () => {
      const { result } = setup();
      act(() => result.current.enter());
      await grant();
      await act(async () => fullscreenChange(null));
      expect(result.current.isFocus).toBe(false);
      expect(exitFullscreen).not.toHaveBeenCalled();
    });

    it('a refused request keeps the in-page focus mode', async () => {
      const { result } = setup();
      act(() => result.current.enter());
      await refuse();
      expect(result.current.isFocus).toBe(true);
      escape();
      expect(result.current.isFocus).toBe(false);
      expect(exitFullscreen).not.toHaveBeenCalled();
    });

    it('exited while the request was pending: fullscreen is left once granted', async () => {
      const { result } = setup();
      act(() => result.current.enter());
      act(() => result.current.exit());
      expect(result.current.isFocus).toBe(false);
      await grant();
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      await left();
      expect(result.current.isFocus).toBe(false);
    });

    describe('unmounted while the request is pending', () => {
      it('granted later: leaves that fullscreen', async () => {
        const { result, unmount } = setup();
        act(() => result.current.enter());
        unmount();
        expect(exitFullscreen).not.toHaveBeenCalled();
        await grant();
        expect(exitFullscreen).toHaveBeenCalledTimes(1);
        await left();
      });

      it('refused later: nothing to leave', async () => {
        const { result, unmount } = setup();
        act(() => result.current.enter());
        unmount();
        await refuse();
        expect(exitFullscreen).not.toHaveBeenCalled();
      });

      it('granted to another element meanwhile: not touched', async () => {
        const { result, unmount } = setup();
        act(() => result.current.enter());
        unmount();
        await act(async () => {
          fullscreenChange(outside);
          requests[0].resolve();
        });
        expect(exitFullscreen).not.toHaveBeenCalled();
      });
    });

    it('enter -> exit -> enter while pending: one request, kept once granted', async () => {
      const { result } = setup();
      act(() => result.current.enter());
      act(() => result.current.exit());
      act(() => result.current.enter());
      expect(request).toHaveBeenCalledTimes(1);
      expect(result.current.isFocus).toBe(true);
      await grant();
      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(result.current.isFocus).toBe(true);
      // Still its own fullscreen: the toggle leaves it.
      act(() => result.current.toggle());
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      await left();
      expect(result.current.isFocus).toBe(false);
    });

    it('enter -> exit -> enter while leaving fullscreen: stays in focus mode (in page)', async () => {
      const { result } = setup();
      toggle.focus();
      act(() => result.current.enter());
      await grant();
      act(() => result.current.exit());
      act(() => result.current.enter());
      act(() => result.current.exit());
      act(() => result.current.enter());
      // No second request while the first fullscreen is being left.
      expect(request).toHaveBeenCalledTimes(1);
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      await left();
      // The latest wish wins: focus mode, without fullscreen now.
      expect(result.current.isFocus).toBe(true);
      expect(scrollTo).not.toHaveBeenCalled();
      escape(inside);
      expect(result.current.isFocus).toBe(false);
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(scrollTo).toHaveBeenCalledWith(0, 240);
      expect(document.activeElement).toBe(toggle);
    });

    it('a refused exit still leaves focus mode', async () => {
      const { result } = setup();
      act(() => result.current.enter());
      await grant();
      act(() => result.current.exit());
      await act(async () => exits[0].reject(new Error('refused')));
      expect(result.current.isFocus).toBe(false);
    });

    it('never touches a fullscreen it did not request', async () => {
      fullscreenElement = outside;
      const { result, unmount } = setup();
      act(() => result.current.enter());
      expect(request).not.toHaveBeenCalled();
      // The other component leaves its fullscreen: focus mode is not left.
      await act(async () => fullscreenChange(null));
      expect(result.current.isFocus).toBe(true);
      fullscreenElement = outside;
      act(() => result.current.exit());
      unmount();
      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(result.current.isFocus).toBe(false);
    });

    it('leaves fullscreen when the viewer unmounts in focus mode', async () => {
      const { result, unmount } = setup();
      act(() => result.current.enter());
      await grant();
      unmount();
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(document.documentElement.style.overflow).toBe('');
      expect(header.hasAttribute('inert')).toBe(false);
    });

    it('unmounted while leaving fullscreen: no second exit', async () => {
      const { result, unmount } = setup();
      act(() => result.current.enter());
      await grant();
      act(() => result.current.exit());
      unmount();
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      await left();
      await settle();
    });
  });
});
