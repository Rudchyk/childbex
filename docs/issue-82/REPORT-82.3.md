# Issue #82 — Phase 82.3: owner manual acceptance

**Outcome:** PASS, 8 of 8 checks. One non-blocking observation is recorded
in section 3, with no code change.

## 1. Setup

- **Commit:** `64d53b9` on branch `fix/82-dwv-keyboard-isolation`. This is the Phase 82.2.2 code, which passed independent review.
- **Who and how:** the owner ran the checks by hand, guided by ChatGPT.
- **Browser:** headed Chrome 159 on Windows 11, at device pixel ratio 2, with real fullscreen.
- **Scenario:** `privatePatient` from the #80 manifest: 3 synthetic CT slices, spacing 0.8 × 0.5 mm.
  - It was opened with the existing #80 tools: `docs/issue-80/verify/open.mjs` and the mock API `serve.mjs`.
  - The app is the production build `dist/apps/gui`.
- **Data:** synthetic DICOM only. No patient data was used.
- **Automation:** none. No new scripts and no automated test runs; the only automation was opening the page.

## 2. Checks

| # | Check | Result |
| --- | --- | --- |
| 1 | Slice navigation, and keyboard isolation while the review menu is open | PASS |
| 2 | Delete and Backspace protection | PASS |
| 3 | Undo/Redo protection while isolated, and restoration afterwards | PASS |
| 4 | Ctrl+Space and Ctrl+Enter protection, including releasing the modifier before Enter (F3) | PASS |
| 5 | Intentional keyboard voting on the active slice | PASS |
| 6 | Unsaved draft protection | PASS |
| 7 | Shortcuts restored after Escape | PASS |
| 8 | Keyboard isolation in fullscreen | PASS |

The results are as reported by the owner. They are acceptance of the
viewer's keyboard behaviour only, and say nothing clinical.

## 3. Observation (non-blocking, no change made)

**What happens:** Ctrl+Z and Ctrl+Y (undo and redo) work with the English
keyboard layout but do nothing with the Ukrainian layout.

**Cause (from dwv 0.35.1's own code):**
- dwv's shortcut listener matches the character the key produces, `event.key` (`"z"`, `"y"`), not the physical key, `event.code`.
- With the Ukrainian layout, those keys produce `"я"` and `"н"`, so dwv does not recognise them.

**Scope:**
- This is dwv's behaviour, not something #82 introduced.
- Per the GO, there is no code change. A fix would be a separate Issue.

## 4. Scope of this phase

This phase changes documentation only.
- No production code changes.
- No merge, deployment or Issue #81 work.
- Earlier evidence (`results/82.2`, `82.2.1`, `82.2.2`) is untouched.
