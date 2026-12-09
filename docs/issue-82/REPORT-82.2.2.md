# Issue #82 — Phase 82.2.2: F2 and F3

Branch `fix/82-dwv-keyboard-isolation`, on top of Phase 82.2.1 (`3f08f39`).
Synthetic DICOM only. The GUI is the only scope: no backend, database,
dependency, Docker, CI or deployment changes. There is no PR or merge. The
#80 measurement code is unchanged, and earlier evidence (`results/82.2`,
`results/82.2.1`) is untouched.

**Outcome:** F2 and F3 are reproduced by tests that fail on `3f08f39` and
fixed with small changes. The real-dwv matrix at DPR 1 and 2, headless and
headed, gives 206 PASS, 0 FAIL, 0 NOT RUN, 2 N/A. The N/A rows are real
fullscreen in headless Chrome. The #80 regression passes.

## 1. F2: a stale `viewlayeradd` check after Clean or replacement

- **Problem:** P4's check after dwv's setup runs in a microtask queued by `viewlayeradd`. If the viewer is reset on the same App before that microtask runs, the old check still set `shortcutsLiveRef` to true. The reset is Clean, or a replacement load through `onLoadFiles`; both go through `resetViewer`. The check passed every guard it had (mounted, same App), so a hold ending afterwards switched dwv's shortcuts on for a viewer with no data.
- **Regression test** (`DicomViewer.measurementDialog.spec.tsx`, run once for Clean and once for a replacement load): in one task, the previous load's `viewlayeradd` fires and the viewer is reset; then the microtasks run.
  - On `3f08f39` both tests fail: a hold released afterwards switched dwv on (`[false, true]`).
  - With the fix, nothing is switched on until the next load sets the shortcuts up; then holds work as before (`[false, true]`).
  - The test's dropbox mock now captures `onLoadFiles`, so the replacement path can be driven.
- **Fix** (`DicomViewer.tsx`, 4 lines): `shortcutsLoadRef`, a load counter. `resetViewer` advances it. Each `viewlayeradd` captures it, and its microtask returns when the load has changed since. A check from a previous load can no longer mark shortcuts live. It cannot re-enable them either: the check only ever switches them off, during a hold.

## 2. F3: Enter auto-repeat after the modifier is released

- **Problem:** the 82.2.1 guard refused Ctrl/Meta/Alt+Enter only on that keydown. MUI's `ButtonBase` acts on every Enter keydown, including auto-repeats. With Ctrl released while Enter stayed held, the next repeat (`repeat: true`, no modifier) passed the guard and voted, or discarded the draft.
- **Chrome check:** a CDP probe confirmed Chrome delivers exactly this sequence: `Enter` with Ctrl, Ctrl up, then `Enter` with `repeat: true` and `ctrlKey: false`.
- **Regression tests:**
  - **`menuKeyGuard.spec.tsx`:** for each of Ctrl, Meta and Alt, an Enter press with the modifier released and two auto-repeats, on a vote item and on Discard. All three fail on `3f08f39`.
  - **`menuKeyGuard.spec.tsx`, existing behaviour:** a plain Enter after a refused gesture, or after a lost keyup, still activates. A held plain Enter still acts on its repeats, as before.
  - **`SeriesImages.voteTarget.spec.tsx`,** with the real review menu: the same held Enter on a vote (no vote, menu open) and on Discard (draft kept), then plain Enter discards. It fails against the 82.2.1 guard (mutation check, run and restored).
- **Fix** (`menuKeyGuard.ts`): Enter is now tracked as a gesture, exactly like Space. If its press began modified, the whole press is refused, auto-repeats included, until its keyup; a plain non-repeat keydown starts a new gesture. Ctrl/Meta/Alt+Enter stays refused. Plain Enter and Space, clicks and arrow navigation are unchanged.

## 3. Results

### 3.1 Focused tests

| Suite | Result |
| --- | --- |
| `DicomViewer.measurementDialog.spec.tsx` | 61 / 61 |
| `DicomViewer.spec.tsx` | 116 / 116 |
| `DicomViewer.roiDialog.spec.ts` | 11 / 11 |
| `review/menuKeyGuard.spec.tsx` | 19 / 19 |
| `SeriesImages.voteTarget.spec.tsx` | 65 / 65 |

### 3.2 Real-dwv acceptance (`accept.mjs` → `check-accept.mjs`)

Production build, dwv 0.35.1, Chrome 159.0.8154.34, Windows 11. This is
the 82.2.1 matrix plus F3:
- **Draft case:** after Ctrl+Space in both release orders, Ctrl+Enter is pressed on Discard, Ctrl is released, and Enter auto-repeats. The draft must still be there, the menu open and no vote sent. The control, a plain Space, then discards it.
- **New vote case:** Shift+F10 focuses the first enabled vote. The same held Ctrl+Enter must not vote, with the menu open, dwv's listener at 0 and the drawings, slice and crosshair unchanged. The control is a plain Enter on the same item, which must send exactly one vote.

| Configuration | PASS | FAIL | NOT RUN | N/A |
| --- | --- | --- | --- | --- |
| DPR 1 headless | 51 | 0 | 0 | 1 (real fullscreen) |
| DPR 2 headless | 51 | 0 | 0 | 1 (real fullscreen) |
| DPR 1 headed | 52 | 0 | 0 | 0 |
| DPR 2 headed | 52 | 0 | 0 | 0 |
| **Total** | **206** | **0** | **0** | **2** |

- **F3 cases:** pass in all 4 configurations. In each, plain Enter on the vote sent one `vote:update`.
- **Lifecycle, including public viewer Clean and reopen:** in all 4 configurations, `publicLoaded 1/1; publicCleaned 1/0; publicReloaded 1/1; publicCleanedAgain 1/0`.
- **Real fullscreen (headed):** with the menu open, the viewer and the menu are inside `document.fullscreenElement`, and fullscreen stays after Escape.
- **F2 in the browser:** not reproducible from outside the page. It needs a reset in the same task as dwv's `viewlayeradd`, which a user or CDP cannot trigger. The browser covers the surrounding behaviour: Clean, reopen and Clean in the public viewer, and a load during a hold. F2 itself is covered in jest.

**Attempt not counted** (`results/82.2.2/attempts/accept-82.2.2-dpr2-headed-attempt1-no-real-fullscreen.json`):
- **Result:** in the first DPR 2 headed run, focus mode came on, but the browser held no fullscreen element. Every other case passed: 51 PASS, 1 FAIL.
- **Cause:** not established. That run recorded nothing about the fullscreen request.
- **Harness change:** `accept.mjs` now records `document.hasFocus()`, `fullscreenEnabled` and each `requestFullscreen` outcome; it only reads them.
- **Re-run:** focus true, enabled, request "granted", all cases PASS.
- **Which harness each run used:** the other three counted runs were made before this diagnostic change; the change alters no step.

### 3.3 #80 regression

| Run | Runs | Checks | Passed | Failed |
| --- | --- | --- | --- | --- |
| Headless, full manifest (`check-report-80-regression-headless.json`) | 55 / 55 | 4480 | 4480 | 0 |
| Headed: patient and privatePatient at DPR 1 and 2 (`check-report-80-regression-headed-patient.json`) | 4 / 4 | 868 in these runs | 868 | 0 |

The headed report also lists one "run recorded" failure for each manifest run not included in the targeted partial run. These are expected.

### 3.4 Local gates

| Gate | Result |
| --- | --- |
| `npx nx run gui:test --skip-nx-cache` | 1345 / 1345 pass. The load-dependent AddPatient flake from 82.2 and 82.2.1 did not occur in this run. |
| `npx nx run gui:lint` | 0 errors, 97 warnings. The only one in a changed file is the existing `react-hooks/exhaustive-deps` warning on `DicomViewer.tsx`'s App effect, also present on the base `80e2f2d` (82.2.1 report §3.3). |
| `npx nx run gui:typecheck` | pass |
| `npx nx run gui:build` | pass |

## 4. Checker

`check-accept.mjs` marks 82.2.2 runs with `phase: '82.2.2'` and requires
their F3 observations:
- a missing vote case is NOT RUN;
- the draft case's held-Enter result is required.

Re-checking the committed 82.2.1 results gives the same verdicts as before:
202 PASS, 0 FAIL, 2 N/A.

## 5. Limits

- **Alt and Meta with Enter** are covered in jest only, as in 82.2.1. In the browser Ctrl stands for all three modifiers.
- **A held plain Enter** still acts on each auto-repeat, as MUI does on main. The first press closes the menu, so in practice it acts once.
