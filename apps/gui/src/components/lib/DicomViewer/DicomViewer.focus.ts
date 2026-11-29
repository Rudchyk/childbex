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
 * Makes the page around `root` inert (no Tab, pointer or screen reader):
 * the siblings of `root` and of each of its ancestors up to the app's
 * container in `body`. The children of `body` itself are left alone: MUI
 * dialogs, menus, tooltips and notifications are rendered there (also the
 * ones opened later) and stay usable. Returns how to undo it (only what it
 * made inert).
 */
export const makePageInert = (root: HTMLElement) => {
  const made: Element[] = [];
  for (
    let node: HTMLElement = root;
    node.parentElement && node.parentElement !== document.body;
    node = node.parentElement
  ) {
    for (const sibling of Array.from(node.parentElement.children)) {
      if (sibling === node || sibling.hasAttribute('inert')) continue;
      sibling.setAttribute('inert', '');
      made.push(sibling);
    }
  }
  return () => {
    for (const element of made) element.removeAttribute('inert');
  };
};

/** Open dialogs, menus and list popups (MUI renders them in `body`). */
const OPEN_OVERLAYS =
  '.MuiModal-root:not(.MuiModal-hidden), [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/**
 * Whether a dialog, menu or list popup outside `root` is open (in the
 * usable page): Escape closes it first, not focus mode.
 */
export const hasOpenOverlay = (root: HTMLElement | null) =>
  Array.from(document.querySelectorAll(OPEN_OVERLAYS)).some(
    (element) => !root?.contains(element) && !element.closest('[inert]')
  );

/**
 * Focus mode of the viewer whose root is `rootRef`: the root fills the
 * window (the caller lays it out from `isFocus`) and, when the browser
 * allows it, the document is shown fullscreen. The whole document goes
 * fullscreen, not the root, so dialogs, menus and tooltips (rendered in
 * `body`) stay visible; without the Fullscreen API (or when it is refused)
 * the root still fills the browser window. The page around the viewer is
 * inert meanwhile: Tab never reaches what it hides.
 *
 * Nothing is remounted: only the layout changes. Escape (once no dialog or
 * menu is open), leaving the browser's fullscreen and the toggle exit;
 * exiting restores the page's scroll position and the keyboard focus of
 * when it was entered (or `fallbackFocus`, e.g. the toggle, when that
 * element is gone).
 *
 * Fullscreen is only ever left when focus mode was granted it: never one
 * of another component. A request still pending when focus mode is exited
 * or the viewer unmounts is left again once granted; entering again while
 * it is pending (or while fullscreen is being left) makes no second
 * request, and the latest enter or exit wins.
 */
export const useFocusMode = (
  rootRef: RefObject<HTMLElement | null>,
  fallbackFocus: () => HTMLElement | null
) => {
  const [isFocus, setIsFocus] = useState(false);
  /** Focus mode wanted: the latest enter or exit. */
  const wantedRef = useRef(false);
  /** Focus mode's fullscreen request is pending. */
  const requestingRef = useRef(false);
  /** The document is fullscreen because focus mode was granted it. */
  const ownsFullscreenRef = useRef(false);
  /** Focus mode asked the browser to leave its fullscreen. */
  const leavingRef = useRef(false);
  const mountedRef = useRef(true);
  const returnRef = useRef<FocusReturn | null>(null);
  const fallbackFocusRef = useRef(fallbackFocus);
  fallbackFocusRef.current = fallbackFocus;

  /** Leaves focus mode's fullscreen; shown as wanted once it is left. */
  const leaveFullscreen = useCallback(() => {
    leavingRef.current = true;
    document.exitFullscreen().catch(() => {
      leavingRef.current = false;
      ownsFullscreenRef.current = false;
      if (mountedRef.current) setIsFocus(wantedRef.current);
    });
  }, []);

  const enter = useCallback(() => {
    if (wantedRef.current) return;
    wantedRef.current = true;
    if (!returnRef.current) {
      const active = document.activeElement;
      returnRef.current = {
        focus: active instanceof HTMLElement && active !== document.body ? active : null,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
      };
    }
    setIsFocus(true);
    // One request at a time; while fullscreen is being left, the page
    // stays in focus mode without it. Never over another fullscreen.
    if (requestingRef.current || leavingRef.current || ownsFullscreenRef.current) return;
    if (!canUseNativeFullscreen() || document.fullscreenElement) return;
    requestingRef.current = true;
    document.documentElement.requestFullscreen().then(
      () => {
        requestingRef.current = false;
        // Not (or no longer) this request's fullscreen: not to be managed.
        if (document.fullscreenElement !== document.documentElement) return;
        ownsFullscreenRef.current = true;
        // Exited, or unmounted, while the request was pending.
        if (!wantedRef.current || !mountedRef.current) leaveFullscreen();
      },
      () => {
        // Refused (e.g. not allowed here): the root fills the window only.
        requestingRef.current = false;
      }
    );
  }, [leaveFullscreen]);

  const exit = useCallback(() => {
    if (!wantedRef.current) return;
    wantedRef.current = false;
    if (leavingRef.current) return;
    if (ownsFullscreenRef.current && document.fullscreenElement === document.documentElement) {
      // Shown left once the browser has left fullscreen (`fullscreenchange`),
      // so the page is restored at its own size.
      leaveFullscreen();
      return;
    }
    setIsFocus(false);
  }, [leaveFullscreen]);

  const toggle = useCallback(() => {
    if (wantedRef.current) exit();
    else enter();
  }, [enter, exit]);

  useEffect(() => {
    mountedRef.current = true;
    const onChange = () => {
      // Entering is handled by the request; other fullscreens are not ours.
      if (document.fullscreenElement === document.documentElement || !ownsFullscreenRef.current) {
        return;
      }
      ownsFullscreenRef.current = false;
      const asked = leavingRef.current;
      leavingRef.current = false;
      // Left by the browser (e.g. its Escape): so is focus mode. Left on
      // request: focus mode as wanted now (entered again meanwhile: kept).
      if (!asked) wantedRef.current = false;
      if (mountedRef.current) setIsFocus(wantedRef.current);
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      mountedRef.current = false;
      document.removeEventListener('fullscreenchange', onChange);
      // Never leave the page fullscreen without its viewer (a request still
      // pending is left once granted).
      if (
        ownsFullscreenRef.current &&
        !leavingRef.current &&
        document.fullscreenElement === document.documentElement
      ) {
        leavingRef.current = true;
        document.exitFullscreen().catch(() => undefined);
      }
    };
  }, []);

  // Escape exits (the browser handles it itself in fullscreen), unless it
  // belongs to something else: an open dialog or menu closes first.
  useEffect(() => {
    if (!isFocus) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const root = rootRef.current;
      const target = event.target;
      if (
        target instanceof Node &&
        target !== document.body &&
        target !== document.documentElement &&
        !root?.contains(target)
      ) {
        return;
      }
      if (hasOpenOverlay(root)) return;
      exit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFocus, exit, rootRef]);

  // The page under the viewer neither scrolls, shows its scrollbar nor
  // takes keyboard focus.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!isFocus || !root) return;
    const { style } = document.documentElement;
    const overflow = style.overflow;
    style.overflow = 'hidden';
    const restorePage = makePageInert(root);
    return () => {
      style.overflow = overflow;
      restorePage();
    };
  }, [isFocus, rootRef]);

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
