# Issue #82 — merge of main `b55b3f3` into the branch

**What was merged:** `origin/main` at `b55b3f33ff6da6cf462510d169df3c7e72e96dde`, which brings in:
- #83 (PR #106): protected DICOM URL loading is bounded to 8 requests at a time.
- #109 (PR #110): the ReviewSync tests install fake timers before the store is created.

**How:** a merge commit (`e01694d`) on top of `fdc9286`. There was no rebase and no force push.

The data is synthetic only. Nothing was changed beyond the merge itself.

## 1. Merge

The merge needed no conflict resolution. Three files were changed on both
sides, and git merged them automatically:
- `DicomViewer.tsx`
- `DicomViewer.spec.tsx`
- `SeriesImages.voteTarget.spec.tsx`

**Merged files compared with both parents:**
- **The three files above:** each equals the #82 version (`fdc9286`) plus exactly main's additions.
  - In `DicomViewer.tsx` that is 4 lines: the `urlBatchSize` prop and `batchSize` in `loadURLs`.
  - The #82 keyboard-isolation code is unchanged.
- **`ReviewSync.rtk.spec.tsx` (the #109 fix):** identical to main.
- **`SeriesImages.tsx`:** identical to main.
- **`docs/issue-83/verify/*`:** identical to main.

## 2. Results

### 2.1 Unit tests and other checks

| Check | Result |
| --- | --- |
| Viewer and Series page tests (`DicomViewer/`, `SeriesPage/`), including ReviewSync | 1207 / 1208 pass. The 1 failure was `localImport.sources.spec.ts`; it passed 8 / 8 when re-run alone. Neither branch touches it. |
| `nx run gui:test` (full suite) | 1346 / 1347 pass. The 1 failure is the AddPatient flake that also fails on the base (82.2, 82.2.1); it passed 11 / 11 when re-run alone. `localImport.sources` passed in this run. |
| `nx run gui:lint` | 0 errors, 97 warnings. The only warning in a changed file existed before: `exhaustive-deps` on `DicomViewer.tsx`'s App effect. It now also lists #83's `urlBatchSize`. |
| `nx run gui:typecheck` | pass |
| `nx run gui:build` | pass |

### 2.2 Real-dwv checks on the merged build

These ran on the production build of the merge commit, with Chrome 159 and
the #80 local mock server.

| Check | Result |
| --- | --- |
| #83 loading smoke (`docs/issue-83/verify/series-load.mjs`, 361 slices) | **Normal load:** 361 / 361 requests, at most 8 in flight, 0 failed, Complete review enabled. **Injected 503:** Complete review disabled. **Reload without the failure:** recovers. See `series-load-83.txt`. |
| #82 keyboard isolation (`accept.mjs` → `check-accept.mjs`): DPR 1 and DPR 2 headless, DPR 2 headed | 154 PASS, 0 FAIL, 0 NOT RUN, 2 N/A. The N/A rows are real fullscreen in headless runs. Headed real fullscreen: PASS. |
| #80 targeted regression (`run.mjs` → `check.mjs`): `patient` and `privatePatient` at DPR 1 and 2; `privateDrawPending`, `privateFailedFile`, `privateMixed`, `privateMixedPresence` | 8 / 8 runs; 1193 / 1193 checks pass. The report's other failures are the expected "run recorded" rows for manifest runs not included. |

The evidence is in `results/merge-main-b55b3f3/`. Earlier evidence is unchanged.
