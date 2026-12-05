# Issue #80 — Phase 80.2.1: commands and results

Local only, on the uncommitted working tree of `fix/80-dicom-measurement-calibration`
(reviewed HEAD `e472f36`). Synthetic data only. `<out>` is any scratch
directory outside the repository.

## Unit, lint, typecheck, build

| Command | Result |
| --- | --- |
| `npx jest -c apps/gui/jest.config.ts DicomViewer` | 21 suites; 832/832 passed |
| `npx nx run gui:test --skip-nx-cache` | 45 suites; 1284 passed, 1 failed: `AddPatient.flow.spec.tsx` › "creates exactly one patient and uploads to it" (`uploading` instead of `completed`). This is the pre-existing failure reproduced on the unchanged base `fa68bf6` in Phase 80.2 (`../80.2/COMMANDS.md`); no AddPatient code or test was touched. |
| `npx jest -c apps/gui/jest.config.ts AddPatient.flow` | 1 suite, 11/11 passed |
| `npx nx run gui:lint --skip-nx-cache` | 0 errors, 97 warnings (as in 80.2). In changed files, only the pre-existing `react-hooks/exhaustive-deps` warning on the viewer's mount effect (`DicomViewer.tsx:1408`). |
| `npx nx run gui:typecheck --skip-nx-cache` | passed |
| `npx nx run gui:build --skip-nx-cache` | passed; this is the build the browser runs used (newer than every changed source file) |

Changed and new specs (all passing):

| Spec | Tests | Phase 80.2 |
| --- | --- | --- |
| `DicomViewer.measurementPolicy.spec.ts` | 139 | 113 |
| `DicomViewer.labelGuard.spec.ts` | 34 | 20 |
| `DicomViewer.labelGuard.integration.spec.tsx` | 11 | 10 |
| `DicomViewer.dwvLabel.spec.tsx` | 13 | 13 |
| `DicomViewer.spec.tsx` | 116 | 116 |
| `DicomViewer.measurementDialog.spec.tsx` | 43 | 43 |

## Real dwv in the production build (headless Chrome)

```sh
npx nx run gui:build
node docs/issue-80/verify/serve.mjs dist/apps/gui 4380 <out>/dicom &
node docs/issue-80/verify/run.mjs http://localhost:4380 <out> 9500
node docs/issue-80/verify/check.mjs <out>/results.json <out>/report.json
node docs/issue-80/verify/summarize.mjs <out>/results.json <out>/report.json <out>/summary.json
node docs/issue-80/verify/orphans.mjs http://localhost:4380 <out> 9600
```

**Final run:** 50 of 50 manifest runs recorded (48 scenarios: 35 from 80.2,
13 new). There were 3959 checks: **3959 passed, 0 failed, 0 XFAIL**, with no
driver error. The results are in `check-report.json`, and per run in
`summary.json`.

**First run of this phase:** 3959 checks, 3957 passed, 2 failed
(`check-report-run1-failures.json`).
- Both failures were in `contradictory@1`. Its dialogs showed
  `incompleteCalibration` instead of `contradictoryCalibration`: the fixture
  had a GEOMETRY Calibration Type without its Type 1C description, so the new
  F4 rule was reached first.
- The fixture was completed with a description, so that it still tests the
  contradiction (`../../REPORT-80.2.1.md` §2.3).
- The final run above is a complete re-run after that change.

**Orphan diagnostic** (`orphans-diagnostic.json`): this is not an acceptance
check. It covers the same five Series as 80.2, and found **no drawing
without an annotation** at any step.

## Files

| File | Content |
| --- | --- |
| `summary.json` | Per run: expectation, toolbar, Ruler label, dialog, Copy (Ruler and Rectangle), instance drawn on, steps, paints, label paints checked numerically, files completed, the draw-pending attempt and guard break/recover states, checks. |
| `check-report.json` | Every check of `check.mjs` with its detail (final run). |
| `check-report-run1-failures.json` | The two failed checks of the first run (above). |
| `orphans-diagnostic.json` | The orphan diagnostic per step. |
