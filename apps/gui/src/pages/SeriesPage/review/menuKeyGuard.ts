import { useRef, type KeyboardEvent } from 'react';

/** Ctrl, Meta (Cmd) or Alt held: a shortcut, not a menu activation. */
const isModified = (event: KeyboardEvent) => event.ctrlKey || event.metaKey || event.altKey;

/** The keys a menu item acts on (MUI: Space on keyup, Enter on keydown). */
type ActivationKey = ' ' | 'Enter';
const isActivationKey = (key: string): key is ActivationKey => key === ' ' || key === 'Enter';

/**
 * Keeps a modified Space or Enter (Ctrl, Meta or Alt held) from activating
 * a menu item (issue #82). MUI's menu items act on a plain Space keyup and
 * on every Enter keydown (auto-repeats included) whatever modifier is held,
 * so dwv's Ctrl+Space (crosshair) pressed with the review menu open used to
 * cast a vote or discard an unsaved draft. Spread the handlers on the menu:
 * they run in the capture phase, before any item.
 *
 * A press of Space or Enter is one gesture, from its keydown to its keyup:
 * when it began modified, all of it is refused (its auto-repeats and, for
 * Space, its keyup), even if the modifier is released first. A keyup with a
 * modifier held is refused as well. Plain Space and Enter, clicks and the
 * arrow keys are untouched.
 */
export const useModifiedKeyActivationGuard = () => {
  /** The press of each key now held began with a modifier. */
  const modifiedRef = useRef<Record<ActivationKey, boolean>>({ ' ': false, Enter: false });
  const refuse = (event: KeyboardEvent) => {
    // Never reaches the item (MUI's Enter ignores `defaultPrevented`).
    event.preventDefault();
    event.stopPropagation();
  };
  return {
    onKeyDownCapture: (event: KeyboardEvent) => {
      const { key } = event;
      if (!isActivationKey(key)) return;
      // Auto-repeats keep the gesture as it began (the modifier may be
      // released while the key is still held).
      if (isModified(event)) modifiedRef.current[key] = true;
      else if (!event.repeat) modifiedRef.current[key] = false;
      if (modifiedRef.current[key]) refuse(event);
    },
    onKeyUpCapture: (event: KeyboardEvent) => {
      const { key } = event;
      if (!isActivationKey(key)) return;
      const modified = modifiedRef.current[key] || isModified(event);
      modifiedRef.current[key] = false;
      if (modified) refuse(event);
    },
  };
};
