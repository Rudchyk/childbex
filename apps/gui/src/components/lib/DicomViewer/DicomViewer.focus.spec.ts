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

describe('useFocusMode', () => {
  let root: HTMLDivElement;
  let toggle: HTMLButtonElement;
  let inside: HTMLButtonElement;
  let outside: HTMLButtonElement;
  let fullscreenElement: Element | null;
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
  /** The browser enters or leaves fullscreen. */
  const fullscreenChange = (element: Element | null) =>
    act(() => {
      fullscreenElement = element;
      document.dispatchEvent(new Event('fullscreenchange'));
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
    request.mockImplementation(() => Promise.resolve());
    exitFullscreen.mockImplementation(() => Promise.resolve());
    document.body.innerHTML = '';
    root = document.createElement('div');
    toggle = document.createElement('button');
    inside = document.createElement('button');
    outside = document.createElement('button');
    root.append(toggle, inside);
    document.body.append(root, outside);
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

  describe('with the Fullscreen API', () => {
    it('makes the whole document fullscreen (dialogs in body stay visible)', async () => {
      const { result } = setup();
      act(() => result.current.enter());
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.contexts[0]).toBe(document.documentElement);
      fullscreenChange(document.documentElement);
      await settle();
      expect(result.current.isFocus).toBe(true);
    });

    it('the toggle leaves fullscreen first, then focus mode', async () => {
      const { result } = setup();
      toggle.focus();
      act(() => result.current.enter());
      fullscreenChange(document.documentElement);
      act(() => result.current.toggle());
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      // Still on until the browser has left fullscreen.
      expect(result.current.isFocus).toBe(true);
      fullscreenChange(null);
      expect(result.current.isFocus).toBe(false);
      expect(scrollTo).toHaveBeenCalledWith(0, 240);
      expect(document.activeElement).toBe(toggle);
    });

    it('leaving fullscreen in the browser (Escape) exits focus mode', () => {
      const { result } = setup();
      act(() => result.current.enter());
      fullscreenChange(document.documentElement);
      fullscreenChange(null);
      expect(result.current.isFocus).toBe(false);
      expect(exitFullscreen).not.toHaveBeenCalled();
    });

    it('a refused request keeps the in-page focus mode', async () => {
      request.mockImplementation(() => Promise.reject(new Error('not granted')));
      const { result } = setup();
      act(() => result.current.enter());
      await settle();
      expect(result.current.isFocus).toBe(true);
      escape();
      expect(result.current.isFocus).toBe(false);
      expect(exitFullscreen).not.toHaveBeenCalled();
    });

    it('exited while the request was pending: fullscreen is left once granted', () => {
      const { result } = setup();
      act(() => result.current.enter());
      act(() => result.current.exit());
      expect(result.current.isFocus).toBe(false);
      fullscreenChange(document.documentElement);
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(result.current.isFocus).toBe(false);
    });

    it('never touches a fullscreen it did not request', () => {
      fullscreenElement = document.documentElement;
      const { result } = setup();
      act(() => result.current.enter());
      expect(request).not.toHaveBeenCalled();
      act(() => result.current.exit());
      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(result.current.isFocus).toBe(false);
    });

    it('leaves fullscreen when the viewer unmounts in focus mode', () => {
      const { result, unmount } = setup();
      act(() => result.current.enter());
      fullscreenChange(document.documentElement);
      unmount();
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(document.documentElement.style.overflow).toBe('');
    });
  });
});
