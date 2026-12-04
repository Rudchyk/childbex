import { useRef, type KeyboardEvent } from 'react';

/** Ctrl, Meta (Cmd) or Alt held: a shortcut, not a menu activation. */
const isModified = (event: KeyboardEvent) => event.ctrlKey || event.metaKey || event.altKey;

/**
 * Keeps a modified Space or Enter (Ctrl, Meta or Alt held) from activating
 * a menu item (issue #82). MUI's menu items act on a plain Space keyup and
 * an Enter keydown whatever modifier is held, so dwv's Ctrl+Space
 * (crosshair) pressed with the review menu open used to cast a vote or
 * discard an unsaved draft. Spread the handlers on the menu: they run in
 * the capture phase, before any item.
 *
 * A Space press is one gesture from its keydown to its keyup: when it began
 * modified, its keyup is refused too, even if the modifier was released
 * first (Ctrl up, then Space up). A keyup with a modifier held is refused
 * as well. Plain Space and Enter, clicks and the arrow keys are untouched.
 */
export const useModifiedKeyActivationGuard = () => {
  /** The Space press now held began with a modifier. */
  const modifiedSpaceRef = useRef(false);
  const refuse = (event: KeyboardEvent) => {
    // Never reaches the item (MUI's Enter ignores `defaultPrevented`).
    event.preventDefault();
    event.stopPropagation();
  };
  return {
    onKeyDownCapture: (event: KeyboardEvent) => {
      if (event.key === ' ') {
        // Auto-repeats keep the gesture as it began (the modifier may be
        // released while Space is still held).
        if (isModified(event)) modifiedSpaceRef.current = true;
        else if (!event.repeat) modifiedSpaceRef.current = false;
        if (modifiedSpaceRef.current) refuse(event);
      } else if (event.key === 'Enter' && isModified(event)) {
        refuse(event);
      }
    },
    onKeyUpCapture: (event: KeyboardEvent) => {
      if (event.key !== ' ') return;
      const modified = modifiedSpaceRef.current || isModified(event);
      modifiedSpaceRef.current = false;
      if (modified) refuse(event);
    },
  };
};
