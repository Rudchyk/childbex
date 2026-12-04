# Issue #82 — Phase 82.2.1: P6 and lifecycle corrections

Branch `fix/82-dwv-keyboard-isolation`, on top of Phase 82.2 (`e0c0c4a`).
Synthetic DICOM only. The GUI is the only scope: no backend, database,
dependency, Docker, CI or deployment changes. There is no PR or merge. The
#80 measurement code is unchanged.

**Outcome:** the review menu no longer acts on a modified Space or Enter. A
demonstrated `shortcutsLiveRef` issue on Clean and on data replacement is
corrected. The real-dwv matrix passes at DPR 1 and 2, headless and headed:
202 PASS, 0 FAIL, 0 NOT RUN, 2 N/A. The N/A rows are real fullscreen in
headless Chrome.

## 1. Changes

### P6: modified keys never activate a review menu item

- **The guard (`review/menuKeyGuard.ts`, new):** `useModifiedKeyActivationGuard()` returns two capture-phase handlers, spread on the review menu (`ReviewContextMenu.tsx`), which run before any item.
  - A **Space** press is one gesture, from its keydown to its keyup. If it began with Ctrl, Meta or Alt held, its keydown and keyup are both refused, even when the modifier is released first. Auto-repeats keep the gesture as it began.
  - A Space **keyup** with a modifier held is refused too.
  - **Ctrl/Meta/Alt+Enter** is refused at keydown.
- **How it refuses:** `preventDefault()` plus `stopPropagation()`. MUI's `ButtonBase` (MUI 7.3.4) clicks on a Space keyup unless the default is prevented, and on an Enter keydown regardless, so the event must not reach the item at all.
- **What it does not touch:** plain Space, plain Enter, mouse clicks, Shift and the arrow keys. A modified keydown whose keyup never arrives (focus left) does not block the next plain Space.
- **Items covered:** all actionable menu items, because the guard is on the menu: the three votes, "Show the review form", "Discard the unsaved changes" and "Read the votes again".
- **Not changed:** no global keyboard interceptor, and no change to dwv.

### Item 6: `shortcutsLiveRef` on Clean and data replacement

- **Demonstrated** (jest, before the fix):
  - dwv's `App#reset()` empties the stage and undo stack but keeps the toolbox and its window keydown listener.
  - After Clean, `shortcutsLiveRef` stayed `true`. A hold ending after Clean switched dwv's shortcuts on for a viewer with no data: `[false, true]`. The same happened for a hold kept across Clean and released later.
- **Fix:** `resetViewer`, the single path for Clean and for a local replacement through `onLoadFiles`, now sets `shortcutsLiveRef` to false and switches dwv's shortcuts off before freeing the data. They come back when dwv sets them up for the next load (`viewlayeradd`, P4), and stay off if a hold is active then.
  - A different Series remounts the viewer, which the unmount cleanup already covers (P5).
- **One existing #77 assertion changed:** "closes on Clean at once; its Save is refused after" expected shortcuts back on right after Clean. It now expects the hold released, shortcuts off until the next load, then on after it. Its measurement assertion is unchanged: the stale Save is refused.

### Tests

| File | What | Result |
| --- | --- | --- |
| `review/menuKeyGuard.spec.tsx` (new) | Real MUI Menu/MenuItem.<br>• Ctrl, Meta and Alt each with Space on a vote item and on Discard.<br>• Each modifier with Enter.<br>• Each modifier released before the Space keyup, with an auto-repeat.<br>• A modifier pressed during a held Space.<br>• A plain Space after a refused gesture.<br>• A lost keyup.<br>• Plain Space, plain Enter, click and Shift+Space still activate.<br>• Arrow navigation. | 14/14 |
| `SeriesImages.voteTarget.spec.tsx` | The real `ReviewContextMenu` in the Series page:<br>• Ctrl/Meta/Alt with Space or Enter on a vote, also with Ctrl released first: no vote, menu open.<br>• Plain Space and plain Enter then vote, once each.<br>• Ctrl+Space and Alt+Enter on Discard keep the draft; plain Space discards it with no vote. | 64/64 |
| `DicomViewer.measurementDialog.spec.tsx` | • Clean with the menu open: shortcuts off.<br>• A hold ending after Clean: nothing switched on.<br>• Next load: on, and menu holds work again.<br>• A hold across Clean, then a load during another hold: off, then on at release.<br>• The #77 assertion above. | 59/59 |

**Mutation checks**, run, with nothing committed:
- `menuKeyGuard.spec.tsx` without the guard: 11 of 14 fail. The 3 that still pass are the plain-key, click and arrow tests, which must pass either way.
- The two Series-page tests with `{...keyGuard}` removed from the real menu: both fail.
- The two new Clean tests on the code before the fix: both fail.

## 2. Requirements

| # | Requirement | Met by | Evidence |
| --- | --- | --- | --- |
| 1 | Modified Space activates no item, voting and discarding included | P6 guard on the menu | jest (both files); browser: 3 openers × Ctrl+Space, and the draft case |
| 2 | Modifier released before Space keyup | Gesture flag from keydown to keyup | jest: each of Ctrl, Meta, Alt; browser: "Ctrl+Space (Ctrl up first)", real CDP key sequence, 3 openers, and the draft |
| 3 | Plain Space, Enter, clicks and keyboard navigation preserved | The guard ignores unmodified keys | jest: plain Space, plain Enter, click, Shift+Space, arrows; browser: "Shift+F10, ArrowDown, Enter: one vote"; draft control: plain Space discards |
| 4 | Focused regression tests, and the complete browser matrix at DPR 1 and 2 | §1 Tests; §3.1 | 4 configurations |
| 5 | Real fullscreen in headed tests; dwv listener before and after isolated keys | `accept.mjs` records `document.fullscreenElement` (never emulated) and dwv's window keydown listener count before the key, after it, and once the overlay is closed | §3.1 |
| 6 | `shortcutsLiveRef` on Clean and data replacement | Demonstrated and fixed (§1) | jest; browser: public viewer load, Clean, Open again, Clean |
| 7 | Affected #80 regression | `resetViewer` is shared with Clean and local loads | §3.2 |

The pasted GO was cut off at item 7 ("Run affected #80 regress…"). I read it as running the affected #80 regression and kept the standing rules: GUI only, no PR or merge, commit and push, stop for review.

## 3. Results

### 3.1 Real-dwv acceptance (`accept.mjs` → `check-accept.mjs`)

Production build, dwv 0.35.1, Chrome 159.0.8154.34, Windows 11, private
viewer with 3 synthetic slices; public viewer with the same 3 files.

| Group | DPR 1 headless | DPR 2 headless | DPR 1 headed | DPR 2 headed |
| --- | --- | --- | --- | --- |
| Positive controls: 10 keys, nothing open, dwv listener 1 before and after | 10 PASS | 10 PASS | 10 PASS | 10 PASS |
| Menu, right click: Delete/Backspace × Ruler/Rectangle, Ctrl+Z, Ctrl+Y, Ctrl+Shift+Up/Down, Ctrl+Space, Ctrl+Space (Ctrl up first) | 10 PASS | 10 PASS | 10 PASS | 10 PASS |
| Menu, Shift+F10: the same keys without the Rectangle | 8 PASS | 8 PASS | 8 PASS | 8 PASS |
| Menu, ContextMenu key: the same 8 keys | 8 PASS | 8 PASS | 8 PASS | 8 PASS |
| Delete right after the opening click | PASS | PASS | PASS | PASS |
| Escape, then Delete acts again | PASS | PASS | PASS | PASS |
| Dialog open: 6 keys | 6 PASS | 6 PASS | 6 PASS | 6 PASS |
| Dialog closed: dwv listener back (1) | PASS | PASS | PASS | PASS |
| Shift+F10, ArrowDown, Enter: exactly one vote, on the slice on screen | PASS | PASS | PASS | PASS |
| Draft: Ctrl+Space on Discard (both release orders) keeps it; plain Space discards it; no vote | PASS | PASS | PASS | PASS |
| Focus mode: menu open, Delete isolated, Escape closes only the menu | PASS | PASS | PASS | PASS |
| Real fullscreen in focus mode | N/A (headless) | N/A (headless) | PASS | PASS |
| First image arrives while the menu is open (P4) | PASS | PASS | PASS | PASS |
| Lifecycle, including public viewer Clean and reopen | PASS | PASS | PASS | PASS |
| **Total** | 50 + 1 N/A | 50 + 1 N/A | 51 | 51 |

What each isolation case requires:
- a passing control for the same key and shape;
- the menu open before the key;
- dwv's listener at 0 before and after the key, and back to 1 once the menu is closed;
- drawings, geometry, slice and crosshair unchanged;
- no vote request;
- the menu still open;
- undo/redo history intact.

**Real fullscreen, headed:** with the menu open in focus mode, `document.fullscreenElement` contains both the viewer and the menu. After Escape the menu is gone, while focus mode and fullscreen remain. This was observed at DPR 1 and DPR 2.

**Lifecycle,** as viewers/listeners, identical in all 4 configurations:
`loaded 1/1; noViewer 0/0; publicViewer 1/0; publicLoaded 1/1; publicCleaned 1/0; publicReloaded 1/1; publicCleanedAgain 1/0; noViewer 0/0; privateAgain 1/1; noViewer 0/0`.
"publicReloaded" uses the import result's **Open** button after Clean, which is the viewer's replacement path.

**Attempts not counted** (`results/82.2.1/attempts/`):
1. **First DPR 1 headless run:** aborted. After in-app navigation to `/dwv` the file input was not found; no result file. The harness then recorded diagnostics instead of aborting.
2. **Second DPR 1 headless run** (`accept-82.2.1-dpr1-attempt2-reload-input-missing.json`): all cases passed except lifecycle. The diagnostics showed that after Clean the dropbox shows the previous import's result, with no file input. That is the app's design, so the harness now reopens the Series from that result.
3. **First DPR 1 headed run** (`log-h1-d1-attempt1-reload-timeout.txt`): every case up to focus mode was recorded. Then the full page navigation of the load case showed no viewport within 30 s.
   - The cause is not established. In the counted re-run, `fullscreenBeforeReload` was false, so leftover fullscreen was not it.
   - The harness now records the fullscreen state before that navigation, leaves fullscreen if it is set, and saves a screenshot and the page's test ids on such a timeout.
   - The re-run passed. The DPR 2 headed run, made before this harness change, also passed that step.

### 3.2 #80 regression

| Run | Runs | Checks | Passed | Failed |
| --- | --- | --- | --- | --- |
| Headless, full manifest (`check-report-80-regression-headless.json`) | 55 / 55 | 4480 | 4480 | 0 |
| Headed: patient and privatePatient at DPR 1 and 2 (`check-report-80-regression-headed-patient.json`) | 4 / 4 | 868 in these runs | 868 | 0 |

The headed report also lists one "run recorded" failure for each manifest run not included in the targeted partial run. These are expected and are not regressions.

### 3.3 Local gates

| Gate | Result |
| --- | --- |
| `npx nx run gui:test --skip-nx-cache` | 1336 / 1337 pass. The 1 FAIL is `AddPatient.flow.spec.tsx` › "creates exactly one patient and uploads to it": a wait timed out under full-suite load. It is the same test that fails in a full run of the unchanged base `80e2f2d` (Phase 82.2 report §3.3) and passes alone. |
| `npx nx run gui:lint` | 0 errors, 97 warnings. One is in a changed file: `DicomViewer.tsx`, `react-hooks/exhaustive-deps` on the App effect's dependency list. The base `80e2f2d` has the same warning on the same effect (line 1408 there), so it is not new. |
| `npx nx run gui:typecheck` | pass |
| `npx nx run gui:build` | pass |

**Correction to the Phase 82.2 report:** §3.3 there says that none of the 97 lint warnings is in a changed file. The search behind that statement matched only upper-case drive letters, but eslint prints `c:\…`. In fact one warning is in `DicomViewer.tsx`, the existing one described above. The 82.2 report is left as committed.

## 4. Checker compatibility

`check-accept.mjs` now requires the new observations:
- the listener count after the key;
- the listener count once the overlay is closed;
- real fullscreen in headed runs;
- the public viewer's Clean and reopen, for runs that recorded them.

Re-checking the committed 82.2 results with it would fail their isolation cases and their headed fullscreen rows, because those runs did not record these fields. The 82.2 verdicts in `results/82.2/check-accept-82.2.json` came from the 82.2 checker (commit `96ea9d9`) and are unchanged.

## 5. Coverage limits and risks

- **Ctrl+Enter is refused too.** It is not a dwv shortcut, and the requirement asked that no modified key gesture activate an item. Shift is not treated as a modifier: Shift+Space and Shift+Enter still activate.
- **The guard depends on MUI 7.3.4's ButtonBase.** It acts on a Space keyup unless the default is prevented, and on an Enter keydown regardless. An MUI upgrade must re-run `menuKeyGuard.spec.tsx`. Those tests use real MUI components, so they would catch a change.
- **dwv's order:** P4 still depends on dwv 0.35.1's order (`viewlayeradd`, then `toolboxController.init()`), as noted in Phase 82.2.
- **Not tested in the browser:**
  - Alt and Meta with Space and Enter: Alt+Space can open the OS window menu in a headed browser. They are covered in jest.
  - Several viewers mounted at once: no page has two.
  - StrictMode: development only.
- **Clean during a hold** is jest only. In the browser, Clean is reachable only in the public viewer, which has no menu, and the dialog is modal there.
