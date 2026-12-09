/**
 * dwv's module-global dialog hook goes to the viewer that holds the
 * annotation, is installed only while viewers are mounted, and dwv's
 * window-level keyboard shortcuts are off while a dialog is open.
 */
import { createElement, StrictMode, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { custom, type Annotation } from 'dwv';
import {
  areViewerShortcutsSuspended,
  registerRoiDialogOwner,
  suspendViewerShortcuts,
  useViewerShortcutHold,
  type RoiDialogOwner,
} from './DicomViewer.roiDialog';

jest.mock('dwv', () => ({ custom: {} }));

const hook = () =>
  (custom as { openRoiDialog?: (annotation: Annotation, onSave: () => void) => void })
    .openRoiDialog;

const annotation = (name: string) => ({ name }) as unknown as Annotation;

/** A viewer holding these annotations. */
const owner = (...held: Annotation[]): RoiDialogOwner & { shortcuts: boolean[] } => {
  const shortcuts: boolean[] = [];
  return {
    shortcuts,
    owns: jest.fn((candidate: Annotation) => held.includes(candidate)),
    open: jest.fn(),
    setShortcutsEnabled: jest.fn((enabled: boolean) => shortcuts.push(enabled)),
  };
};

afterEach(() => {
  (custom as { openRoiDialog?: unknown }).openRoiDialog = undefined;
});

describe('registerRoiDialogOwner', () => {
  it('hands a request to the viewer holding the annotation only', () => {
    const a = annotation('a');
    const b = annotation('b');
    const first = owner(a);
    const second = owner(b);
    const unregisterFirst = registerRoiDialogOwner(first);
    const unregisterSecond = registerRoiDialogOwner(second);
    const onSave = jest.fn();

    hook()?.(b, onSave);
    expect(second.open).toHaveBeenCalledWith(b, onSave);
    expect(first.open).not.toHaveBeenCalled();

    hook()?.(a, onSave);
    expect(first.open).toHaveBeenCalledWith(a, onSave);
    expect(onSave).not.toHaveBeenCalled();
    unregisterSecond();
    unregisterFirst();
  });

  it('opens nothing (no prompt, no save) for an annotation no viewer holds', () => {
    const prompt = jest.spyOn(window, 'prompt').mockImplementation(() => 'changed');
    const viewer = owner(annotation('a'));
    const unregister = registerRoiDialogOwner(viewer);
    const onSave = jest.fn();
    hook()?.(annotation('stale'), onSave);
    expect(viewer.open).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    unregister();
    prompt.mockRestore();
  });

  it('skips a viewer whose ownership check throws (e.g. being removed)', () => {
    const a = annotation('a');
    const broken = owner(a);
    (broken.owns as jest.Mock).mockImplementation(() => {
      throw new Error('released');
    });
    const healthy = owner(a);
    const unregisterBroken = registerRoiDialogOwner(broken);
    const unregisterHealthy = registerRoiDialogOwner(healthy);
    hook()?.(a, jest.fn());
    expect(healthy.open).toHaveBeenCalledTimes(1);
    unregisterHealthy();
    unregisterBroken();
  });

  it('installs the hook while mounted and restores the previous one after the last', () => {
    const previous = jest.fn();
    (custom as { openRoiDialog?: unknown }).openRoiDialog = previous;
    const first = registerRoiDialogOwner(owner());
    const installed = hook();
    expect(installed).not.toBe(previous);
    const second = registerRoiDialogOwner(owner());
    expect(hook()).toBe(installed);
    first();
    expect(hook()).toBe(installed);
    second();
    expect(hook()).toBe(previous);
  });

  it('survives StrictMode’s mount, unmount, mount (and double unregister)', () => {
    const a = annotation('a');
    const viewer = owner(a);
    const unregister = registerRoiDialogOwner(viewer);
    unregister();
    expect(hook()).toBeUndefined();
    const again = registerRoiDialogOwner(viewer);
    unregister(); // a stale cleanup: does not remove the new registration
    hook()?.(a, jest.fn());
    expect(viewer.open).toHaveBeenCalledTimes(1);
    again();
    expect(hook()).toBeUndefined();
  });

  it('keeps a hook another component installed meanwhile', () => {
    const unregister = registerRoiDialogOwner(owner());
    const other = jest.fn();
    (custom as { openRoiDialog?: unknown }).openRoiDialog = other;
    unregister();
    expect(hook()).toBe(other);
  });
});

describe('suspendViewerShortcuts', () => {
  it('switches every viewer’s shortcuts off while any dialog is open', () => {
    const first = owner();
    const second = owner();
    const unregisterFirst = registerRoiDialogOwner(first);
    const unregisterSecond = registerRoiDialogOwner(second);

    const releaseOne = suspendViewerShortcuts();
    expect(first.shortcuts).toEqual([false]);
    expect(second.shortcuts).toEqual([false]);
    const releaseTwo = suspendViewerShortcuts();
    releaseOne();
    releaseOne(); // released once only
    expect(first.shortcuts).toEqual([false]);

    // A viewer mounted while a dialog is open starts without them.
    const late = owner();
    const unregisterLate = registerRoiDialogOwner(late);
    expect(late.shortcuts).toEqual([false]);

    releaseTwo();
    expect(first.shortcuts).toEqual([false, true]);
    expect(second.shortcuts).toEqual([false, true]);
    expect(late.shortcuts).toEqual([false, true]);
    unregisterLate();
    unregisterSecond();
    unregisterFirst();
  });
});

describe('areViewerShortcutsSuspended', () => {
  it('follows the holds', () => {
    expect(areViewerShortcutsSuspended()).toBe(false);
    const one = suspendViewerShortcuts();
    const two = suspendViewerShortcuts();
    expect(areViewerShortcutsSuspended()).toBe(true);
    one();
    one();
    expect(areViewerShortcutsSuspended()).toBe(true);
    two();
    expect(areViewerShortcutsSuspended()).toBe(false);
  });
});

describe('useViewerShortcutHold (issue #82)', () => {
  const strict = ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children);

  it.each([
    ['', undefined],
    [' (StrictMode)', strict],
  ])('holds while active, taken at once by hold(), released when inactive and at unmount%s', (_name, wrapper) => {
    const viewer = owner();
    const unregister = registerRoiDialogOwner(viewer);
    const { result, rerender, unmount } = renderHook(({ active }) => useViewerShortcutHold(active), {
      initialProps: { active: false },
      wrapper,
    });
    expect(viewer.shortcuts).toEqual([]);
    // Taken synchronously, before the overlay's state commits.
    act(() => result.current());
    expect(viewer.shortcuts).toEqual([false]);
    // Not committed as open: the next commit releases it.
    rerender({ active: false });
    expect(viewer.shortcuts).toEqual([false, true]);
    expect(areViewerShortcutsSuspended()).toBe(false);

    act(() => result.current());
    rerender({ active: true });
    // One hold only, however often it is taken.
    act(() => result.current());
    rerender({ active: true });
    expect(viewer.shortcuts).toEqual([false, true, false]);
    rerender({ active: false });
    expect(viewer.shortcuts).toEqual([false, true, false, true]);

    rerender({ active: true });
    expect(areViewerShortcutsSuspended()).toBe(true);
    unmount();
    expect(areViewerShortcutsSuspended()).toBe(false);
    expect(viewer.shortcuts.at(-1)).toBe(true);
    unregister();
  });

  it('two holders overlap: restored only after both are released, in either order', () => {
    const viewer = owner();
    const unregister = registerRoiDialogOwner(viewer);
    const a = renderHook(({ active }) => useViewerShortcutHold(active), { initialProps: { active: true } });
    const b = renderHook(({ active }) => useViewerShortcutHold(active), { initialProps: { active: true } });
    a.rerender({ active: false });
    expect(viewer.shortcuts).toEqual([false]);
    b.unmount();
    expect(viewer.shortcuts).toEqual([false, true]);
    a.unmount();
    expect(viewer.shortcuts).toEqual([false, true]);
    unregister();
  });
});
