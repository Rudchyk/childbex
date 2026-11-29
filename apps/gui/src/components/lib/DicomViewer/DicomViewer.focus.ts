import { RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** Room left under the viewport, to the bottom of the window (CSS px). */
export const VIEWPORT_BOTTOM_GAP = 16;
/**
 * Smallest viewport height (CSS px), e.g. in a very short window: below it
 * the viewer is higher than the window and the page scrolls.
 */
export const MIN_VIEWPORT_HEIGHT = 320;

/**
 * Viewport height (CSS px) with which the viewer, from its own top (load
 * and error messages, toolbar) to the bottom of the viewport, is exactly as
 * high as the window: the viewport takes all the height the rest of the
 * viewer leaves. The width is never limited by it, and the image keeps its
 * aspect ratio inside (dwv fits it).
 *
 * `aboveViewport` is how far the viewport's top is below the viewer's top.
 */
export const fitViewportHeight = (
  windowHeight: number,
  aboveViewport: number,
  gap = VIEWPORT_BOTTOM_GAP
) =>
  Math.max(
    MIN_VIEWPORT_HEIGHT,
    Math.floor(windowHeight - Math.max(0, aboveViewport) - gap)
  );

/** Whether the page may use the browser's Fullscreen API. */
export const canUseNativeFullscreen = (doc: Document = document) =>
  !!doc.fullscreenEnabled &&
  typeof doc.documentElement.requestFullscreen === 'function' &&
  typeof doc.exitFullscreen === 'function';

/** Where focus mode returns to. */
interface FocusReturn {
  focus: HTMLElement | null;
  scrollX: number;
  scrollY: number;
}

/**
 * Focus mode of the viewer whose root is `rootRef`: the root fills the
 * window (the caller lays it out from `isFocus`) and, when the browser
 * allows it, the document is shown fullscreen. The whole document goes
 * fullscreen, not the root, so dialogs, menus and tooltips (rendered in
 * `body`) stay visible; without the Fullscreen API (or when it is refused)
 * the root still fills the browser window.
 *
 * Nothing is remounted: only the layout changes. Escape (or leaving the
 * browser's fullscreen) and the toggle exit; exiting restores the page's
 * scroll position and the keyboard focus of when it was entered (or
 * `fallbackFocus`, e.g. the toggle, when that element is gone).
 */
export const useFocusMode = (
  rootRef: RefObject<HTMLElement | null>,
  fallbackFocus: () => HTMLElement | null
) => {
  const [isFocus, setIsFocus] = useState(false);
  const isFocusRef = useRef(false);
  /** Fullscreen requested for focus mode and not granted yet. */
  const pendingRef = useRef(false);
  /** The document is fullscreen for focus mode. */
  const nativeRef = useRef(false);
  const returnRef = useRef<FocusReturn | null>(null);
  const fallbackFocusRef = useRef(fallbackFocus);
  fallbackFocusRef.current = fallbackFocus;

  const leave = useCallback(() => {
    isFocusRef.current = false;
    setIsFocus(false);
  }, []);

  const enter = useCallback(() => {
    if (isFocusRef.current) return;
    const active = document.activeElement;
    returnRef.current = {
      focus: active instanceof HTMLElement && active !== document.body ? active : null,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
    };
    isFocusRef.current = true;
    setIsFocus(true);
    if (canUseNativeFullscreen() && !document.fullscreenElement) {
      pendingRef.current = true;
      document.documentElement.requestFullscreen().catch(() => {
        // Refused (e.g. not allowed here): the root fills the window only.
        pendingRef.current = false;
      });
    }
  }, []);

  const exit = useCallback(() => {
    if (!isFocusRef.current) return;
    if (nativeRef.current && document.fullscreenElement) {
      // Left once the browser has left fullscreen (`fullscreenchange`), so
      // the page is restored at its own size.
      document.exitFullscreen().catch(() => {
        nativeRef.current = false;
        leave();
      });
      return;
    }
    nativeRef.current = false;
    leave();
  }, [leave]);

  const toggle = useCallback(() => {
    if (isFocusRef.current) exit();
    else enter();
  }, [enter, exit]);

  useEffect(() => {
    const onChange = () => {
      if (document.fullscreenElement) {
        if (!pendingRef.current) return;
        pendingRef.current = false;
        // Focus mode exited while the request was pending: leave it again.
        if (isFocusRef.current) nativeRef.current = true;
        else document.exitFullscreen().catch(() => undefined);
        return;
      }
      // Escape, the toggle or the browser left fullscreen: so does focus
      // mode.
      if (nativeRef.current) {
        nativeRef.current = false;
        leave();
      }
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      // Never leave the page fullscreen without its viewer.
      if (nativeRef.current && document.fullscreenElement) {
        document.exitFullscreen().catch(() => undefined);
      }
    };
  }, [leave]);

  // Escape exits (the browser handles it itself in fullscreen), unless it
  // closes something of the page outside the viewer (a dialog or a menu).
  useEffect(() => {
    if (!isFocus) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target;
      if (
        target instanceof Node &&
        target !== document.body &&
        target !== document.documentElement &&
        !rootRef.current?.contains(target)
      ) {
        return;
      }
      exit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFocus, exit, rootRef]);

  // The page under the viewer neither scrolls nor shows its scrollbar.
  useLayoutEffect(() => {
    if (!isFocus) return;
    const { style } = document.documentElement;
    const overflow = style.overflow;
    style.overflow = 'hidden';
    return () => {
      style.overflow = overflow;
    };
  }, [isFocus]);

  // Back to where the page was, keyboard focus included.
  useLayoutEffect(() => {
    if (isFocus || !returnRef.current) return;
    const { focus, scrollX, scrollY } = returnRef.current;
    returnRef.current = null;
    window.scrollTo(scrollX, scrollY);
    const target = focus?.isConnected ? focus : fallbackFocusRef.current();
    target?.focus({ preventScroll: true });
  }, [isFocus]);

  return { isFocus, enter, exit, toggle };
};
