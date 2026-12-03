# Issue #80 — Phase 80.2: commands and results

Local only, on the uncommitted working tree of `fix/80-dicom-measurement-calibration`
(base `a3a3a0e`, 80.1 evidence `fa68bf6`). Synthetic data only.
`<out>` is any scratch directory outside the repository.

## Unit, lint, typecheck, build

| Command | Result |
| --- | --- |
| `npx nx run gui:test --skip-nx-cache` | 45 suites; 1243 passed, 1 failed: `AddPatient.flow.spec.tsx` › "creates exactly one patient and uploads to it" (`uploading` instead of `completed`; not touched by this change) |
| `npx jest -c apps/gui/jest.config.ts AddPatient.flow` | 1 suite, 11/11 passed (the failure above is load-dependent timing) |
| Same full suite on the unchanged base `fa68bf6` (temporary worktree, same `node_modules`), `npx jest -c apps/gui/jest.config.ts`, twice | 44 suites; 1146 passed, 1 failed both times: the same AddPatient test, same assertion; it passes 11/11 alone at the base |
| `npx jest -c apps/gui/jest.config.ts DicomViewer` | 21 suites, 791/791 passed |
| `npx nx run gui:lint --skip-nx-cache` | 0 errors, 97 warnings; in changed files only the pre-existing `react-hooks/exhaustive-deps` warning on the viewer's mount effect (`DicomViewer.tsx:1405`, same effect and warning at `a3a3a0e`) |
| `npx nx run gui:typecheck --skip-nx-cache` | passed |
| `npx nx run gui:build --skip-nx-cache` | passed (the build the browser runs used) |

Changed and new specs (all passing): `DicomViewer.measurementPolicy.spec.ts` 113,
`DicomViewer.labelGuard.spec.ts` 20, `DicomViewer.labelGuard.integration.spec.tsx` 10,
`DicomViewer.dwvLabel.spec.tsx` 13, `DicomViewer.spec.tsx` 116,
`DicomViewer.measurementDialog.spec.tsx` 43.

## Real dwv in the production build (headless Chrome)

```sh
npx nx run gui:build
node docs/issue-80/verify/serve.mjs dist/apps/gui 4380 <out>/dicom &
node docs/issue-80/verify/run.mjs http://localhost:4380 <out> 9500
node docs/issue-80/verify/check.mjs <out>/results.json <out>/report.json
node docs/issue-80/verify/orphans.mjs http://localhost:4380 <out> 9600
```

Result: 37 of 37 manifest runs recorded, 2735 checks, **2735 passed, 0 failed,
0 XFAIL** (`check-report.json`; per run: `summary.json`).

Orphan diagnostic (`orphans-diagnostic.json`, not an acceptance check): five
Series (patient, dupInstance, dupInstanceMixed, noInstance, mixed), drawings on
two slices, eight slice changes, a plain click with the Ruler: **no drawing
without an annotation** at any step; every drawing in its position group,
visible only on its own slice, with the policy's text.

## Files

| File | Content |
| --- | --- |
| `summary.json` | Per run: expectation, toolbar, Ruler label on the canvas, dialog (value, code, basis), Copy, instance drawn on, steps, paints, checks. |
| `check-report.json` | Every check of `check.mjs` with its detail. |
| `orphans-diagnostic.json` | The orphan diagnostic per step. |
| `ASSERTION-CHANGES.md` | Browser expectations changed after the first run: original, corrected, observed dwv behaviour, and why no safety criterion was weakened. |
