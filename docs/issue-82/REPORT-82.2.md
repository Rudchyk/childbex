# Issue #82 — Phase 82.2: implementation report

Branch `fix/82-dwv-keyboard-isolation`, based on `80e2f2d` (main after
PR #105). Synthetic DICOM only. The GUI is the only scope: no backend,
database, dependency, Docker, CI or deployment changes. There is no PR or
merge. The #80 measurement code is unchanged.

**Outcome:** P1–P5 are implemented. dwv's keyboard shortcuts are off
whenever the review menu or the measurement dialog is open, in every
tested configuration. One finding outside P1–P5 is still open, F1 below:
with the review menu open, Ctrl+Space casts a vote, through MUI's menu
item rather than dwv. It needs a reviewer decision.

## 1. Changes

### Production code

| File | Change |
| --- | --- |
| `DicomViewer.roiDialog.ts` | **P1.** `useViewerShortcutHold(active)` is one overlay's hold on the existing PR #79 count (`suspendViewerShortcuts`). `hold()` takes it synchronously, at most once. A layout effect with no dependencies runs after every commit and releases the hold once the overlay is gone, also when a request was dropped before it was rendered. Unmount releases it, including StrictMode's simulated unmount. `areViewerShortcutsSuspended()` reports whether any hold is active. |
| `DicomViewer.tsx` | **P2.** The context menu takes the hold in `openContextActions`, before React renders it. It is released however the menu ends: closed, another slice, another image, Clean, or unmount. `onClose` is bound to its own request, so a stale close never closes a newer menu. |
| | **P3.** The measurement dialog uses the same hold, taken in `open` (dwv's request), instead of the previous `useEffect`. |
| | **P4.** On `viewlayeradd`, a microtask marks this App's shortcuts as live. If a hold is active, it switches them off again, because dwv's `toolboxController.init()` has switched them on by itself in the same call. The microtask returns at once for an unmounted viewer or a replaced App. |
| | **P5.** Main cleanup and StrictMode cleanup mark the shortcuts not live and switch them off. `setShortcutsEnabled(true)` is refused for a viewer that is not mounted, or whose shortcuts dwv has not set up yet. |

There is no global keyboard interceptor, and dwv is not patched or wrapped:
the only switch used is dwv's own `ToolboxController#enableShortcuts`.

### Tests

| File | What |
| --- | --- |
| `DicomViewer.roiDialog.spec.ts` | `areViewerShortcutsSuspended`; `useViewerShortcutHold` with a normal and a StrictMode wrapper, and two overlapping holders. 11/11 pass. |
| `DicomViewer.measurementDialog.spec.tsx` | The fake load fires `viewlayeradd` and switches shortcuts on, as dwv does. New suite "Keyboard isolation (issue #82)": every `afterEach` asserts that no hold is left. It covers:<br>• the three openers (right click, Shift+F10, ContextMenu key) switching off before render;<br>• release on another slice, on another image after a load, and on Clean;<br>• a stale `onClose`;<br>• the menu and dialog overlapping, in both orders;<br>• two viewers, one unmounted during a hold;<br>• a viewer not yet loaded, which is never switched on;<br>• a load during a hold, switched off again after the microtask;<br>• microtask guards: hold released, no hold, unmounted, App replaced;<br>• unmount with and without the menu open;<br>• StrictMode;<br>• the public viewer taking no hold.<br>57/57 pass. |
| `DicomViewer.spec.tsx`, `SeriesImages.voteTarget.spec.tsx` | The dwv App mocks gain `getToolboxController`, which real dwv always has and P5 now calls. Without it, unmount threw in 62 voteTarget tests. 116/116 and 73/73 (with AddPatient) pass. |

### Harness

- **`docs/issue-82/verify/accept.mjs` and `check-accept.mjs` (new):** the real-dwv acceptance matrix described in §3. `probe.mjs` and `summarize.mjs` are unchanged: they produced the 82.1 evidence.
- **`docs/issue-80/verify/run.mjs` and `check.mjs` (condition 6):** the `dialog-keys` step now presses **Ctrl+Shift**+ArrowUp/Down, which is dwv's slice shortcut. Up to Phase 80.3 it pressed Ctrl+arrows, which dwv ignores. It records the barcode after each arrow key, and is preceded by a positive control with the dialog closed (the slice changes, then returns).
  - `check.mjs` gains two checks: the control, and that the slice is kept.
  - `docs/issue-80/results/**` is untouched. Re-checking those historical results with the new `check.mjs` would fail the two new checks, because those runs have no such fields; their recorded evidence stays as it was.

## 2. Reviewer conditions

| # | Condition | How it is met | Evidence |
| --- | --- | --- | --- |
| 1 | Reuse the PR #79 suspension; no global interceptors or dwv monkey-patching | Holds are counted by the same `suspendViewerShortcuts`, and the switch is dwv's own `enableShortcuts`. The page instrumentation that logs listeners is in the test page only (`accept.mjs`), not in the app. | §1 |
| 2 | Guard P4 microtasks | The microtask checks `isMountedRef` and `appRef.current === app`, and switches off only while a hold is active. | Jest: guards for a released hold, no hold, unmount and a replaced App. Browser: "load" case in §3. |
| 3 | StrictMode and cleanup never re-enable on disposed or uninitialised viewers; every cleanup path; overlapping holders | `shortcutsLiveRef` is cleared on every cleanup path, and `setShortcutsEnabled(true)` is refused when the viewer is not live. Holds are released per holder, and the last release re-enables. | Jest: StrictMode (hook and viewer), overlapping menu and dialog in both orders, two holders, two viewers, unmount during a hold, a not-yet-loaded viewer. Browser: lifecycle case. |
| 4 | Stronger browser assertions | Each tested key has a positive control: the same key, the same shape selected, nothing open, and it must act. Without a passing control, the case is NOT RUN, never PASS. Isolation cases check:<br>• drawing counts and geometry (both shapes' points);<br>• the slice (barcode);<br>• the crosshair;<br>• vote requests (mock API trace);<br>• dwv's listener count;<br>• undo/redo history after closing (Ctrl+Z then Ctrl+Y act on the same Ruler).<br>Keys: Delete and Backspace (Ruler and Rectangle selected), Ctrl+Z, Ctrl+Y, Ctrl+Shift+ArrowUp/Down, Ctrl+Space. Openers: right click, Shift+F10, ContextMenu key. | §3 |
| 5 | Load during suspension and multiple viewer lifecycles with real dwv where feasible | **Load during a hold:** covered in real dwv. Shift+F10 opens the menu before the first image arrives (files delayed 4 s). Page instrumentation shows dwv adding its listener while the menu is open, then removing it in the same task.<br>**Several viewers at once:** not feasible in real dwv, because no app page shows two viewers. Covered by jest with the fake App only.<br>**Sequential viewer lifecycle:** covered in real dwv (private, none, public, none, private again). | §3, §4 |
| 6 | Correct the #80 harness: Ctrl+Shift+ArrowUp/Down with the dialog open, without rewriting history | Done as described in §1, Harness. | §3.2 |

## 3. Results

### 3.1 Real-dwv acceptance (`accept.mjs` → `check-accept.mjs`)

Production build, dwv 0.35.1, Chrome 159.0.8154.34, Windows 11, private
viewer, 3 synthetic slices. Each configuration has 44 cases.

| Case group | Per configuration | DPR 1 headless | DPR 2 headless | DPR 1 headed | DPR 2 headed |
| --- | --- | --- | --- | --- | --- |
| Positive controls (nothing open) | 9 | 9 PASS | 9 PASS | 9 PASS | 9 PASS |
| Menu, right click: Delete / Backspace × Ruler / Rectangle, Ctrl+Z, Ctrl+Y, Ctrl+Shift+Up/Down | 8 | 8 PASS | 8 PASS | 8 PASS | 8 PASS |
| Menu, Shift+F10: Delete / Backspace (Ruler), Ctrl+Z, Ctrl+Y, Ctrl+Shift+Up/Down | 6 | 6 PASS | 6 PASS | 6 PASS | 6 PASS |
| Menu, ContextMenu key: the same 6 keys | 6 | 6 PASS | 6 PASS | 6 PASS | 6 PASS |
| **Menu, each opener: Ctrl+Space** | 3 | **3 FAIL** | **3 FAIL** | **3 FAIL** | **3 FAIL** |
| Delete with no pause after the right click | 1 | PASS | PASS | PASS | PASS |
| Menu closed with Escape, then Delete acts again | 1 | PASS | PASS | PASS | PASS |
| Dialog open: Delete, Backspace, Ctrl+Z, Ctrl+Shift+Up/Down, Ctrl+Space | 6 | 6 PASS | 6 PASS | 6 PASS | 6 PASS |
| Shift+F10, ArrowDown, Enter: exactly one vote, on the slice on screen | 1 | PASS | PASS | PASS | PASS |
| Focus mode: menu open, Delete isolated, Escape closes only the menu | 1 | PASS | PASS | PASS | PASS |
| First image arrives while the menu is open (P4) | 1 | PASS | PASS | PASS | PASS |
| Lifecycle: viewers / dwv window keydown listeners | 1 | PASS | PASS | PASS | PASS |
| **Total** | 44 | 41 / 3 FAIL | 41 / 3 FAIL | 41 / 3 FAIL | 41 / 3 FAIL |

- **Overall:** 164 PASS, 12 FAIL, 0 NOT RUN, across 176 cases (`results/82.2/check-accept-82.2.json`).
- **The 12 FAILs** are all F1 (§4). In them dwv was isolated: its listener count was 0 and the crosshair, drawings and slice were unchanged. The failure is the vote request and the menu closing.
- **Load case evidence:** in every configuration, dwv added its listener while the menu was open and removed it in the same task, for example at DPR 1 headless:
  `add tick 348 (menu open) → remove tick 348 (menu open) → add (menu closed, image shown, #70)`.
- **Lifecycle,** in every configuration, as viewers/listeners:
  `loaded 1/1; noViewer 0/0; publicViewer 1/0; noViewer 0/0; privateAgain 1/1; noViewer 0/0`.

**Attempts not counted:**
- **First DPR 2 headless run** (`accept-82.2-dpr2-attempt1-instrumentation-error.json`): its 44 cases matched the counted run, 41 PASS and the same 3 F1 FAILs. A fourth FAIL is the "console errors" check, which fails the run on page exceptions. It caught two caused by the test instrumentation, not the app: Chrome evaluated the new-document script again in a reused window, and its top-level `const` was declared twice. The script is now block-scoped and runs once per window. The counted run is the clean re-run.
- **First DPR 1 headless run and the DPR 1 headed run** wrote complete results, then stayed open until `timeout` ended them (exit 143 and 124): `accept.mjs` lacked an explicit `process.exit`, which is now added. Their results are counted; neither has console errors.

### 3.2 #80 regression with the corrected harness

| Run | Runs | Checks | Passed | Failed |
| --- | --- | --- | --- | --- |
| Headless, full manifest (`check-report-80-regression-headless.json`) | 55 / 55 | 4480 | 4480 | 0 |
| Headed: patient and privatePatient at DPR 1 and 2 (`check-report-80-regression-headed-patient.json`) | 4 / 4 | 868 in these runs | 868 | 0 |

- **Headed report:** it also lists 51 "run recorded" failures, one for each manifest run not included in this targeted partial run. These are expected, not regressions.
- **Condition 6 checks:** they ran in patient@1 and patient@2, headless and headed:
  - control: barcode 1 → 2 → 1 with the dialog closed;
  - dialog open: barcode 1 after Ctrl+Shift+ArrowUp, and 1 after Ctrl+Shift+ArrowDown.

### 3.3 Local gates

| Gate | Result |
| --- | --- |
| `npx nx run gui:test --skip-nx-cache` | 1318 / 1319 pass. 1 FAIL: `AddPatient.flow.spec.tsx` › "creates exactly one patient and uploads to it", a wait timed out (32 s in the full run). It passes alone (13 s). The same test also fails in a full run of the unchanged base `80e2f2d`, alongside one zip-timing test: 1317 / 1319 there. It imports nothing from the viewer or dwv, so it is a load-dependent flake that already existed. |
| `npx nx run gui:lint` | 0 errors, 97 warnings, none in a changed file |
| `npx nx run gui:typecheck` | pass |
| `npx nx run gui:build` | pass |

## 4. Open finding F1: Ctrl+Space in the review menu casts a vote

- **Observed:** with the review menu open, the first item is focused. Ctrl+Space closes the menu and sends one vote request for that item. This happened in all 4 configurations and with all 3 openers.
- **Cause:** MUI `ButtonBase` (`@mui/material/ButtonBase/ButtonBase.js`, `handleKeyUp`) calls `onClick` on a Space keyup without checking modifier keys. A user pressing dwv's crosshair shortcut while the menu is open therefore activates the focused menu item.
- **Not dwv:** dwv's listener was off (0) and the crosshair did not appear.
- **Existing behaviour:** the menu (`ReviewContextMenu.tsx`) is unchanged by this branch, so this is inferred to happen on main too. That is from the code; it was not measured on main.
- **Why it is not fixed here:** the fix is outside the approved P1–P5 and touches the review menu, not the viewer's shortcut handling.
- **Proposed P6 (small, GUI only, needs approval):** in `ReviewContextMenu.tsx`, give each menu item an `onKeyUp` that calls `preventDefault()` when `key === ' '` and Ctrl, Meta or Alt is held. ButtonBase calls `onKeyUp` before its click check and skips the click when the event's default is prevented. Plain Space and Enter keep working.
  - **Tests:** a jest test for Ctrl+Space, Space and Enter on a menu item. In `check-accept.mjs`, the Ctrl+Space menu cases would be expected to PASS.

## 5. Coverage limits and risks

- **Several viewers mounted at once:** jest with the fake App only (no page has two).
- **StrictMode:** development only; covered in jest and not in the production build.
- **P4 depends on dwv 0.35.1's order:** `viewlayeradd`, then `toolboxController.init()` in the same call. The jest fake pins this order, and the browser load case checks the result. A dwv upgrade must re-run `accept.mjs`.
- **Rectangle cases** use the right-click opener only. The two keyboard openers are tested with the Ruler.
- **Physicians:** no physician review is involved in this phase. Issue #80's D5/E6 review is still pending separately.

## 6. Reproduce

```sh
npx nx run gui:build
mkdir -p <out>/dicom
node docs/issue-80/verify/serve.mjs dist/apps/gui 4383 <out>/dicom &
node docs/issue-82/verify/accept.mjs http://localhost:4383 <out> 9333 1
node docs/issue-82/verify/accept.mjs http://localhost:4383 <out> 9333 2
HEADED=1 node docs/issue-82/verify/accept.mjs http://localhost:4383 <out> 9333 1
HEADED=1 node docs/issue-82/verify/accept.mjs http://localhost:4383 <out> 9333 2
node docs/issue-82/verify/check-accept.mjs <out>/check.json <out>/accept-82.2-*.json
# #80 regression (its own fixtures root)
node docs/issue-80/verify/serve.mjs dist/apps/gui 4384 <out80>/dicom &
node docs/issue-80/verify/run.mjs http://localhost:4384 <out80> 9500
node docs/issue-80/verify/check.mjs <out80>/results.json <out80>/report.json
HEADED=1 node docs/issue-80/verify/run.mjs http://localhost:4384 <out80> 9750 patient,privatePatient
node docs/issue-80/verify/check.mjs <out80>/results-partial.json <out80>/report-headed.json
```
