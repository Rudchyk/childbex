# Issue #80 — Phase 80.3: commands and results

These checks ran locally on `fix/80-dicom-measurement-calibration`, using
synthetic data only. The production code is that of `1944c35`; later
commits change only documentation and the test harness. `<out>` is any
scratch directory outside the repository.

## Environment

| Item | Value |
| --- | --- |
| OS | Windows 11 Pro 10.0.26300 |
| Screen | 3840 × 2160 at 250 % scaling (native DPR 2.5) |
| Chrome | 159.0.8154.34, visible window (headed) |
| DPR | 1 and 2, set by `--force-device-scale-factor` (the real device pixel ratio, not CDP emulation) |
| Page viewport | 1366 × 768 CSS px; the window is sized around it |
| Fullscreen | the browser's real Fullscreen API (`run.mjs` records it and does not emulate it) |
| dwv | 0.35.1, production build |

## Commands

```sh
npx nx run gui:build
mkdir -p <out>/dicom
node docs/issue-80/verify/serve.mjs dist/apps/gui 4380 <out>/dicom &
HEADED=1 node docs/issue-80/verify/run.mjs http://localhost:4380 <out> 9500
node docs/issue-80/verify/check.mjs <out>/results.json <out>/report.json
node docs/issue-80/verify/summarize.mjs <out>/results.json <out>/report.json <out>/summary.json
# targeted re-run (patient at DPR 1 and 2)
HEADED=1 node docs/issue-80/verify/run.mjs http://localhost:4380 <out> 9750 patient
# headless regression of the same harness
node docs/issue-80/verify/run.mjs http://localhost:4380 <out> 9500
```

## Results

| Run | Runs | Checks | Passed | Failed | XFAIL |
| --- | --- | --- | --- | --- | --- |
| Headed, first full run (`check-report-headed-run1-failures.json`, failed checks only) | 55 / 55 | 4484 | 4462 | 22 | 0 |
| Headed, final (`check-report-headed.json`) | 55 / 55 | 4528 | 4526 | 2 | 0 |
| Headed, targeted re-run of `patient` (`check-report-headed-rerun-patient.json`) | 2 | 597 | 597 | 0 | 0 |
| Headless regression (`check-report-headless.json`) | 55 / 55 | 4476 | 4476 | 0 | 0 |

**The two failures of the final headed run** are kept as recorded (4526 of 4528, not re-labelled). Both are in `patient@2`:
- the browser refused real fullscreen with `TypeError: not granted`;
- as a consequence, the dialog was not inside a fullscreen element.

Chrome refuses fullscreen to a window that is not the foreground window,
even after a trusted click. A small probe page in this phase reproduced the
refusal, and `Page.bringToFront` lifted it. While that run was in progress,
another window took the foreground. The viewer then stayed in its in-page
focus mode, and every measurement check of the run passed.

The same run was granted real fullscreen in two other headed runs: the
first full headed run, and the targeted re-run. Both re-run runs record
`request → granted → real:on`.

**Earlier headed runs in this phase:**
- The first full run had 22 failed checks, all in one run: `petPatient`. dwv could not load the
  synthetic PET images, because dwv reads Series Date and Series Time for a
  PT image. These are Type 1 in the PET Series Module, and the fixture
  lacked them.
- `make-dicom.mjs` gained `seriesDate` and `seriesTime`, and the PET fixture
  now carries them. The final run above is a complete re-run after that
  change.
- In that first run, the 54 other runs passed every check.

Label paints checked against the independent value: **5051** visible
Ruler and Rectangle paints, in the final headed run.

## Files

| File | Content |
| --- | --- |
| `check-report-headed.json` | Every check of the final headed run. |
| `summary-headed.json` | Per run: toolbar, Ruler label, dialog, Copy, steps, paints and checks. |
| `check-report-headed-run1-failures.json` | The 22 failed checks of the first full headed run (all `petPatient`). |
| `check-report-headed-rerun-patient.json` | The `patient` checks of the targeted re-run. Checks of the other runs, which were not run, are left out. |
| `check-report-headless.json` | Every check of the headless regression. |
