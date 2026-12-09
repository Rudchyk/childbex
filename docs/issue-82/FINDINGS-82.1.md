# Issue #82 — Phase 82.1: investigation findings

For: the independent reviewer and the owner, before any implementation.

- **Branch:** `fix/82-dwv-keyboard-isolation`.
- **Base:** `main` at `80e2f2dbbf44ced240d0dd8e4b75ac54f201de0b`, the verified merge of PR #105.
- **Production code:** unchanged. This phase adds only this report and a browser probe (`docs/issue-82/verify/`).
- **Data:** synthetic DICOM only.
- **Excluded:** no Docker, Codex, GitHub Actions, PR or deployment.

## Summary

1. **The leak is real and reproduced** in real dwv 0.35.1, with the production build, in the private viewer, at DPR 1 and 2. While the review context menu is open, these change the drawings or the slice:
   - Delete and Backspace delete the selected Ruler;
   - Ctrl+Z and Ctrl+Y undo and redo;
   - Ctrl+Shift+↑/↓ change the slice.

   This happens whether the menu was opened with the mouse or with Shift+F10.
2. **Why:**
   - The menu suspends nothing.
   - Its React `onKeyDown={stopPropagation}` wrapper cannot help: dwv listens on `window` in the capture phase, which runs before any React handler.
3. **The measurement dialog's suspension (PR #79) works.** Delete and the real slice shortcut Ctrl+Shift+↑ change nothing while it is open.
4. **Lifecycle leak, reproduced:** an unmounted viewer leaves dwv's window `keydown` listener behind. With no viewer mounted, one listener remains; after the private viewer mounts again there are two.
5. **Found by reading dwv, not reproduced in a browser:**
   - dwv switches the shortcuts back on (`toolboxController.init()` → `enableShortcuts(true)`) whenever a load adds a base view layer, even during a suspension;
   - a viewer that registers before its first load is not protected either.
6. **Proposal:** the smallest safe fix is in the GUI only, reusing PR #79's `suspendViewerShortcuts`. It does not patch dwv and adds no window keyboard listener (§5).

## 1. The mechanism today

| Part | Where | What it does |
| --- | --- | --- |
| dwv's shortcuts | `ToolboxController#enableShortcuts(flag)` (dwv 0.35.1) | Adds or removes one `window` `keydown` listener, **capture phase**, which passes the key to the selected tool's `keydown`. The Draw tool deletes the selected drawing on Delete or Backspace. Every tool forwards the key to `App#onKeydown`; the viewer sends it to `app.defaultOnKeydown`, which handles Ctrl+Z and Ctrl+Y (undo and redo), Ctrl+Shift+arrows (slice) and Ctrl+Space (crosshair). |
| dwv's re-enable | `App#addViewLayer` → `toolboxController.init()` | Runs `enableShortcuts(true)` each time a load adds a **base** view layer. The `viewlayeradd` event fires *before* that `init()`, in the same call. |
| PR #79 suspension | `DicomViewer.roiDialog.ts`: `suspendViewerShortcuts()` and `registerRoiDialogOwner()` | A module-global count of holders. The first hold switches every registered viewer's shortcuts off; the last release switches them on again. Each release takes effect only once, and a viewer registered during a hold starts with its shortcuts off. |
| Measurement dialog | `DicomViewer.tsx:923` | `useEffect(() => (isMeasurementOpen ? suspendViewerShortcuts() : undefined), [isMeasurementOpen])` |
| Review context menu (#70) | `DicomViewer.tsx:1665–1680`, `ReviewContextMenu.tsx` | **No suspension.** A `<Box onKeyDown={(e) => e.stopPropagation()}>` wrapper only stops React bubbling, after dwv has already acted. |
| Unmount | `DicomViewer.tsx:1397–1405` (`releaseDwvData` → `app.reset()`) | Does **not** call `enableShortcuts(false)`; `app.reset()` does not remove the listener either. |

## 2. Reproduction

**Probe:** `docs/issue-82/verify/probe.mjs`. It reuses the #80 harness:
- `cdp.mjs`, a real Chrome over CDP with real input events;
- `make-dicom.mjs`, the `privatePatient` fixture (3 CT slices);
- `serve.mjs`, the mock API.

**What it does:**
- It draws one Ruler on the middle slice and selects it by clicking its label, as a user does.
- It records the drawings, the Ruler's geometry and the slice, read from a barcode burnt into the synthetic image.
- It reads the window's `keydown` listeners through `DOMDebugger.getEventListeners`.
- `summarize.mjs` classifies each case: a menu case counts only if that run's control (C0) for the same key worked.

**Commands:**
```sh
npx nx run gui:build
node docs/issue-80/verify/serve.mjs dist/apps/gui 4382 <out>/dicom
node docs/issue-82/verify/probe.mjs http://localhost:4382 <out> 9851 1           # headless DPR 1
node docs/issue-82/verify/probe.mjs http://localhost:4382 <out> 9852 2           # headless DPR 2
HEADED=1 node docs/issue-82/verify/probe.mjs http://localhost:4382 <out> 9861 1  # real DPR 1
HEADED=1 node docs/issue-82/verify/probe.mjs http://localhost:4382 <out> 9862 2  # real DPR 2
node docs/issue-82/verify/summarize.mjs <out>/probe-82.1-*.json
```

The results are in `docs/issue-82/results/82.1/`. Each cell is a before → after change.

| Case | Headless DPR 1 | Headless DPR 2 | Headed DPR 1 | Headed DPR 2 |
| --- | --- | --- | --- | --- |
| C0 control, no menu: Delete | CONTROL ok (rulers 1→0) | CONTROL ok (rulers 1→0) | CONTROL ok (rulers 1→0) | CONTROL ok (rulers 1→0) |
| C0 control, no menu: Ctrl+Z | CONTROL ok (rulers 1→0) | CONTROL ok (rulers 1→0) | CONTROL ok (rulers 1→0) | CONTROL ok (rulers 1→0) |
| C0 control, no menu: Ctrl+Shift+ArrowUp | CONTROL ok (slice 2→3) | CONTROL ok (slice 2→3) | CONTROL ok (slice 2→3) | CONTROL ok (slice 2→3) |
| C0 control, no menu: Ctrl+Shift+ArrowDown | CONTROL ok (slice 2→1) | CONTROL ok (slice 2→1) | CONTROL ok (slice 2→1) | CONTROL ok (slice 2→1) |
| C1 mouse-opened menu: Delete | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) |
| C1 mouse-opened menu: Backspace | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) |
| C1 mouse-opened menu: Ctrl+Z | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) |
| C1 mouse-opened menu: Ctrl+Y | **LEAK** (rulers 0→1) | **LEAK** (rulers 0→1) | **LEAK** (rulers 0→1) | **LEAK** (rulers 0→1) |
| C1 mouse-opened menu: Ctrl+Shift+ArrowUp | **LEAK** (slice 2→3) | **LEAK** (slice 2→3) | **LEAK** (slice 2→3) | **LEAK** (slice 2→3) |
| C1 mouse-opened menu: Ctrl+Shift+ArrowDown | **LEAK** (slice 2→1) | **LEAK** (slice 2→1) | **LEAK** (slice 2→1) | **LEAK** (slice 2→1) |
| C1 mouse-opened menu: Ctrl+ArrowUp | ISOLATED | ISOLATED | ISOLATED | ISOLATED |
| C2 Shift+F10 menu: Delete | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) |
| C2 Shift+F10 menu: Backspace | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) |
| C2 Shift+F10 menu: Ctrl+Z | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) |
| C2 Shift+F10 menu: Ctrl+Shift+ArrowUp | **LEAK** (slice 2→3) | **LEAK** (slice 2→3) | **LEAK** (slice 2→3) | **LEAK** (slice 2→3) |
| C2 Shift+F10 menu: Ctrl+Shift+ArrowDown | **LEAK** (slice 2→1) | **LEAK** (slice 2→1) | **LEAK** (slice 2→1) | **LEAK** (slice 2→1) |
| C3 Delete with no pause after the right click | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) | **LEAK** (rulers 1→0) |
| C4 menu closed with Escape, then Delete | RESTORED (rulers 1→0) | RESTORED (rulers 1→0) | RESTORED (rulers 1→0) | RESTORED (rulers 1→0) |
| C5 measurement dialog open: Delete, Ctrl+Shift+ArrowUp | ISOLATED | ISOLATED | ISOLATED | ISOLATED |

**Reading the table:**
- **C0 (no menu)** proves the shortcut is live, and that the probe can see its effect.
- **C1 / C2: every dwv shortcut that changes something leaks** through the open menu, whichever way it was opened. Ctrl+Shift+↑/↓ also closes the menu: the viewer closes a menu whose slice is no longer on screen. The vote target therefore stays correct, but the slice still changed.
- **Ctrl+↑ (without Shift)** is not a dwv shortcut. Nothing changes, menu or not.
- **C3:** Delete sent with no pause after the right click: the Ruler was deleted. With no suspension at all today, this case only gives a baseline for the timing check after the fix.
- **C4:** the shortcuts work again after Escape (today they were never off).
- **C5:** with the dialog open, dwv has 0 window listeners, and nothing changes.

**Lifecycle (C6).** "Viewers" are mounted viewers; "listeners" are window capture `keydown` listeners. The navigation is in-app (`history.pushState` and `popstate`). The values below are identical in all four runs.

| Point | Viewers / listeners | Expected |
| --- | --- | --- |
| Private viewer loaded | 1 / 1 | 1 / 1 |
| Navigated to a page without a viewer | **0 / 1** | 0 / 0 |
| Public viewer, nothing loaded | 1 / 1 | 1 / 0 (dwv adds its listener only on load) |
| Again a page without a viewer | **0 / 1** | 0 / 0 |
| Private viewer again, loaded | **1 / 2** | 1 / 1 |

The leaked listener belongs to an unmounted viewer's dwv App. It still calls that App's selected tool. The viewer's own `keydown` forwarding is guarded (`isMountedRef`), and the App's data is released, so no visible effect was seen. Still, it is a leak:
- it keeps the old App alive;
- it is never suspended, because it is no longer registered;
- it accumulates with each viewer remount.

## 3. Capture-phase ordering

- **dwv acts first.** dwv's listener is on `window`, in the capture phase: for any key, it runs before every element and before React's root listener. A handler inside the menu or dialog cannot stop it, whether it uses `stopPropagation`, `preventDefault` or `stopImmediatePropagation`.
- **The only supported control** is `ToolboxController#enableShortcuts(false)`. It removes dwv's listener itself, and it is what PR #79 uses.
- **The opening key.** Shift+F10 and the Menu key reach dwv before the menu exists. Neither is a dwv shortcut, so this is harmless.
- **Timing.** The dialog suspends today in a passive `useEffect`, after the commit.
  - React 19 treats `contextmenu`, `keydown` and dwv's native `dblclick` as discrete events. It renders and flushes their effects before the next task, so no later `keydown` task runs in between.
  - So the effect-based timing **was not shown to leak**; C3 cannot show it, because the menu suspends nothing yet.
  - The proposal still takes the hold **synchronously when the menu or dialog is requested**, so isolation does not depend on React's scheduling.

## 4. Overlapping holds and lifecycle

| Transition | Today | Risk |
| --- | --- | --- |
| Menu open (mouse, Shift+F10, Menu key) | No hold | **Leak (reproduced)** |
| Menu closed (Escape, selection, outside click, `onClose`) | — | — |
| Menu closed by a slice change or load change (`DicomViewer.tsx:826–830`, `926–929`) | — | A future hold must be released on these paths too, not only in `onClose`. |
| Dialog open or closed | Hold or release (effect) | Works (C5) |
| Menu and dialog together | Not possible in the UI today: both are modal, and the dialog's backdrop takes the right click and the viewport's keys | The counter already handles nesting: it restores only after the last release. Tested in `DicomViewer.roiDialog.spec.ts`. |
| A load adds a base view layer during a hold | dwv's `init()` re-enables **that** viewer's shortcuts | **Analysis.** In one viewer, the menu and dialog close on load changes, so it is unlikely there. With several viewers, a second viewer's load re-enables its own shortcuts during the first viewer's hold. |
| A viewer registered during a hold, before its first load | Switched off (a no-op: no toolbox listener yet); then its first load's `init()` switches it on | **Analysis:** the same gap. |
| Unmount, logout (in-app), Series replacement | No `enableShortcuts(false)` | **Leak (reproduced, C6)** |
| Logout with a full page reload | The page is discarded | None |
| React StrictMode (development only) | The App effect returns early on its second mount, keeping the App. The dialog effect re-acquires its hold. | No production effect. A fix that disables on unmount must re-enable on this remount. |
| Stale callbacks | The dialog's Close and Save carry the request id; each release takes effect once | The menu's hold must be tied to its request (`contextRequest.id`), so a stale `onClose` cannot release a newer menu's hold. |
| Focus mode and real fullscreen | Escape closes the menu first (`hasOpenOverlay`) | Unchanged |
| Public viewer | Has no context actions (`renderContextActions` is unset), so the browser shows its own menu | It must stay without a menu hold. |

## 5. Proposal: the smallest safe implementation

**Scope:** two production files, `DicomViewer.roiDialog.ts` and `DicomViewer.tsx`, plus tests.

**Not touched:**
- the measurement policy, the label guard and geometry;
- `ReviewContextMenu` voting;
- the Review API, the backend and dwv.

**No new window keyboard listener.**

### P1. One holder type for every overlay (`DicomViewer.roiDialog.ts`)

- Keep `suspendViewerShortcuts()` and its count.
- Add `areViewerShortcutsSuspended()`.
- Add a small hook, `useViewerShortcutHold()`, that returns `hold()`.
  - **When the hold is taken:** `hold()` is called synchronously in the code that requests the overlay. A commit-phase reconcile then keeps the hold while `open` is true and releases it when `open` is false, at unmount, and in StrictMode's simulated unmount.
  - **A request cancelled before it commits** is released by the reconcile that runs on every commit. It does not depend on `open` changing.

### P2. The context menu takes a hold (`DicomViewer.tsx`)

- `openContextActions()` calls `hold()` before `setContextRequest`, for the mouse, Shift+F10 and the Menu key.
- The hold is released when the request ends, by any path: `onClose`, a slice change, a load change or unmount.
- Its holder is keyed by request id, so a stale `onClose` releases nothing.
- The ineffective `stopPropagation` wrapper stays, with a corrected comment: it still keeps menu keys from page-level React handlers.

### P3. The measurement dialog uses the same hold

- The dwv hook's `open:` callback calls `hold()` synchronously, which replaces the `useEffect` at line 923.
- The behaviour stays the same, minus its dependence on effect timing.

### P4. Re-assert after dwv's own re-enable

- In the App's existing listener setup, add `app.addEventListener('viewlayeradd', …)`.
- During a hold, it queues a microtask that calls `enableShortcuts(false)`.
- `viewlayeradd` fires in the same call, just before `toolboxController.init()`. The microtask therefore runs right after `init()`, before any later keyboard task.
- This uses only dwv's public events and API.

### P5. Unmount

- The App effect's cleanup calls `app.getToolboxController()?.enableShortcuts(false)` before `releaseDwvData`.
- The StrictMode remount path (`appRef.current` already set) applies the current state again: enabled unless a hold is active. It does this only if dwv's toolbox was already initialised by a load, so nothing is enabled early.

### Why this design

- It uses dwv's only supported switch, the one PR #79 already relies on.
- Its single count meets the Issue's rule: shortcuts are restored only after all overlapping holders release.
- Alternatives considered and **rejected:**
  - **A window capture listener registered before dwv's that calls `stopImmediatePropagation`.** This is a global window keyboard override, which the Issue excludes. It also depends on listener registration order, which dwv's remove/add re-orders.
  - **Patching dwv's `ToolboxController` instance.** This is not a supported extension mechanism.
  - **Per-viewer counts.** Today's global count also covers several viewers, which the Issue requires.

### Risks

- **Every viewer's shortcuts go off while any overlay is open in any viewer.** This is today's dialog behaviour, now extended to the menu.
- **The P4 microtask relies on dwv 0.35.1's order** (`viewlayeradd`, then `init()` in the same call). A unit test pins this order through the mock, and the browser test checks the result. A dwv upgrade must re-check it.
- **P5 changes unmount.** Shortcuts stay off after unmount, which is correct; this also needs the StrictMode check.

## 6. Regression test matrix

**Status legend for the implementation phase:** PASS, FAIL, NOT RUN or N/A, recorded as actually run.

### Unit: `DicomViewer.roiDialog.spec.ts`

| ID | Case |
| --- | --- |
| U1 | A hold switches every registered owner off; the last release switches them on; double release is ignored. This exists today and is kept. |
| U2 | `areViewerShortcutsSuspended()` follows the holds. |
| U3 | `useViewerShortcutHold`: a hold taken and the request cancelled before commit is released. |
| U4 | Open → close → open again: one hold at a time, none leaked. |
| U5 | StrictMode: no leaked or doubled hold after mount, unmount and remount. |

### Integration: `DicomViewer.spec.tsx` and `DicomViewer.measurementDialog.spec.tsx`

These use the dwv mock with `enableShortcuts` and `viewlayeradd`.

| ID | Case |
| --- | --- |
| I1 | A right-click opens the menu and `enableShortcuts(false)` is called **synchronously in the event**. Shift+F10 and the Menu key do the same. |
| I2 | The menu closes (Escape, selection, outside click) → `enableShortcuts(true)` once. |
| I3 | The menu is closed by a slice change, or by a load change or Clean → released. |
| I4 | Unmount with the menu open → released. The own App gets `enableShortcuts(false)`, and other viewers return to enabled. |
| I5 | A stale `onClose` from a replaced menu does not release the current menu's hold. |
| I6 | Menu and dialog holds overlap, in any order: shortcuts are restored only after both are released. |
| I7 | Two viewers: a menu in A switches B off as well. Unmounting B during A's hold does not restore. |
| I8 | `viewlayeradd` during a hold → `enableShortcuts(false)` after the microtask. Not during a hold → no call. |
| I9 | Unmount without any overlay → `enableShortcuts(false)` on the own App (the listener is removed). |
| I10 | StrictMode render: a dev remount keeps the shortcuts in their correct state; no hold leaks at unmount. |
| I11 | Public viewer (no context actions): a right-click takes no hold and changes nothing. |
| I12 | The dialog keeps today's tests: `[[false], [true]]`, keys stay inside the dialog. |

### Review: existing specs, re-run unchanged

| ID | Case |
| --- | --- |
| R1 | `SeriesImages.voteTarget.spec.tsx`: the vote target is the active slice. |
| R2 | `ReviewSync.rtk.spec.tsx`: draft protection, sync, conflict (#76). |
| R3 | `PatientImageVote` and review-form specs: a vote happens only after an explicit choice. |

### Real dwv in the browser

These use `probe.mjs`, extended into an acceptance mode, at headless DPR 1 and 2 and headed DPR 1 and 2.

| ID | Case | Expected after the fix |
| --- | --- | --- |
| B1 | C0 controls (no menu): Delete, Ctrl+Z, Ctrl+Shift+↑/↓ | CONTROL ok (the shortcuts still work) |
| B2 | C1 mouse-opened menu × {Delete, Backspace, Ctrl+Z, Ctrl+Y, Ctrl+Shift+↑, Ctrl+Shift+↓} | ISOLATED |
| B3 | C2 Shift+F10 menu × the same keys | ISOLATED |
| B4 | The same with a **Rectangle** selected | ISOLATED |
| B5 | C3 Delete with no pause after the right click | ISOLATED |
| B6 | Menu keyboard use: ↑/↓, Home/End, Enter on a vote item | One vote request, for the slice on screen, and no drawing or slice change |
| B7 | C4 Escape closes the menu, then Delete | RESTORED |
| B8 | C5 dialog open | ISOLATED (unchanged) |
| B9 | C6 lifecycle | `noViewer` 0 / 0; `privateAgain` 1 / 1 |
| B10 | Menu in focus mode with real fullscreen (headed) | ISOLATED; Escape closes the menu, not focus mode |
| B11 | #80 harness (`run.mjs`) | All checks PASS: measurement policy, label guard, dialog, Copy, vote, slice, focus |

### Gates

These follow the Issue's local mode:
- the full GUI test suite;
- lint;
- typecheck;
- the production build.

They run when authorized.

### Manual (owner, headed, private viewer)

- The menu keys, one by one, with a selected Ruler and then a Rectangle.
- Shift+F10 and the right click.
- Escape, then the shortcuts work again.
- Fullscreen.

## 7. Notes for the reviewer

- **#80 acceptance I2 coverage.** The Phase 80.3 harness's `dialog-keys` step pressed Ctrl+↑/↓ (CDP modifier 2: Ctrl only). dwv's slice shortcut is **Ctrl+Shift**+↑/↓. I2's "no slice change" was therefore not tested with the real slice shortcut.
  - This probe's C5 now shows that the dialog does block Ctrl+Shift+↑. The conclusion of #80's I2 holds, but its evidence for slices was weaker than stated.
  - B8 and B11 should use Ctrl+Shift.
- **Earlier probe attempts, none counted.** The results above are from the final probe, all four runs complete, with 0 console errors.
  - **Headed DPR 1, first attempt: invalid.** The probe selected the Ruler by clicking its line's midpoint, which missed in the headed window. Its control (C0) failed, so that run was discarded. The probe now selects by clicking the label, as the #80 harness does, and starts on the middle slice so both slice directions can move. `summarize.mjs` checks every menu case against its own control.
  - **Headed DPR 2, first attempt.** It started on the last slice, so Ctrl+Shift+↑ could not move. It was superseded by the middle-slice runs.
  - **Two later headed attempts** stalled at "0 of 3 slices loaded" and ended with no results. Chrome throttles a covered window, and the viewer's load never settled; a screenshot shows the image drawn but the load pending. The final headed runs pass `--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding` and `--disable-background-timer-throttling`.
  - **The one change to the #80 harness:** to pass these flags, `launch()` in `docs/issue-80/verify/cdp.mjs` gained an optional `args`. It defaults to none, so existing callers are unchanged.
- **Not reproduced in a browser:** the dwv `init()` re-enable during a hold, and the multi-viewer case. They are based on dwv's source (§1, §4) and covered by I7, I8 and U-tests in the proposal.
- **Ctrl+Space** (crosshair) goes through the same listener, so it is covered by the same fix. It was not probed, because it changes no drawing or slice.
