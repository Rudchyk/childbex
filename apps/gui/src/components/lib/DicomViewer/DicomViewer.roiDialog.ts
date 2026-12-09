/**
 * dwv 0.35 opens its annotation dialog through one module-global hook,
 * `custom.openRoiDialog(annotation, onSave)` (a double click on a drawing;
 * `window.prompt` without it). Every mounted viewer registers here, and the
 * hook hands each request to the viewer whose own dwv data holds that
 * annotation: never to another viewer, and never to the browser's prompt.
 * The hook is installed while at least one viewer is registered and the
 * previous one restored after the last leaves.
 *
 * dwv's keyboard shortcuts (Delete/Backspace removes the selected drawing,
 * Ctrl+Z/Y undo/redo, Ctrl+Shift+arrows change slice, Ctrl+Space the
 * crosshair) listen on the window in the capture phase: no handler in a
 * dialog or menu can stop them. While a measurement dialog or the review
 * context menu (issue #82) is open they are switched off in every
 * registered viewer (`ToolboxController#enableShortcuts`, dwv's own switch)
 * and back on when the last holder releases them. Each viewer switches
 * them on only once dwv has set them up for its current load, and off
 * again after dwv switches them on by itself during a hold (a new load).
 */
import { useCallback, useLayoutEffect, useRef } from 'react';
import { custom, type Annotation } from 'dwv';

export type RoiDialogSave = (annotation: Annotation) => void;

export interface RoiDialogOwner {
  /** Whether the annotation is in this viewer's own (current) dwv data. */
  owns: (annotation: Annotation) => boolean;
  /** Opens the viewer's dialog for it; `onSave` is dwv's (one undo step). */
  open: (annotation: Annotation, onSave: RoiDialogSave) => void;
  /** Switches the viewer's dwv keyboard shortcuts on or off. */
  setShortcutsEnabled: (enabled: boolean) => void;
}

/** One entry per registration (the same owner may register again). */
const owners: { owner: RoiDialogOwner }[] = [];
/** The hook before the first viewer registered (dwv's default: none). */
let previousOpenRoiDialog: unknown;
/** Measurement dialogs open now (any viewer). */
let openDialogs = 0;

const openRoiDialog = (annotation: Annotation, onSave: RoiDialogSave) => {
  const entry = owners.find(({ owner }) => {
    try {
      return owner.owns(annotation);
    } catch {
      return false;
    }
  });
  // No viewer holds it (e.g. one being removed): nothing is opened or saved.
  entry?.owner.open(annotation, onSave);
};

/** Registers a mounted viewer; returns how to unregister it. */
export const registerRoiDialogOwner = (owner: RoiDialogOwner) => {
  if (!owners.length) {
    previousOpenRoiDialog = custom.openRoiDialog;
    custom.openRoiDialog = openRoiDialog;
  }
  const entry = { owner };
  owners.push(entry);
  if (openDialogs) owner.setShortcutsEnabled(false);
  return () => {
    const index = owners.indexOf(entry);
    if (index === -1) return;
    owners.splice(index, 1);
    // Another component may have taken the hook over meanwhile: kept.
    if (!owners.length && custom.openRoiDialog === openRoiDialog) {
      custom.openRoiDialog = previousOpenRoiDialog;
    }
  };
};

/**
 * Keeps dwv's keyboard shortcuts off while a measurement dialog (or the
 * review context menu) is open; returns how to release it (once; the last
 * release switches them on).
 */
export const suspendViewerShortcuts = () => {
  openDialogs += 1;
  if (openDialogs === 1) for (const { owner } of owners) owner.setShortcutsEnabled(false);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openDialogs -= 1;
    if (openDialogs === 0) for (const { owner } of owners) owner.setShortcutsEnabled(true);
  };
};

/** Whether any dialog or menu holds dwv's shortcuts off now. */
export const areViewerShortcutsSuspended = () => openDialogs > 0;

/**
 * One overlay's hold on dwv's shortcuts (issue #82): held exactly while
 * `active`. `hold()` takes it at once, in the code that requests the
 * overlay (before React renders it: no key reaches dwv in between). After
 * every commit the hold is reconciled with `active`: kept while it is open,
 * released when it is not (also when a request was dropped before it was
 * ever rendered), and at unmount (StrictMode's simulated one included; its
 * remount takes it again while still open).
 */
export const useViewerShortcutHold = (active: boolean) => {
  const releaseRef = useRef<(() => void) | null>(null);
  const hold = useCallback(() => {
    releaseRef.current ??= suspendViewerShortcuts();
  }, []);
  const release = useCallback(() => {
    releaseRef.current?.();
    releaseRef.current = null;
  }, []);
  // No dependencies on purpose: after every commit.
  useLayoutEffect(() => {
    if (active) hold();
    else release();
  });
  useLayoutEffect(() => release, [release]);
  return hold;
};
