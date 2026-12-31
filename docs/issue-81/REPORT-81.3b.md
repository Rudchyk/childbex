# Issue #81: Phase 81.3b report (Viewer integration)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Branch:** `feat/81-dicom-annotation-persistence`. **Accepted base:** `3ec9fb2` (81.3a.1). **Merged in:** origin/main `e596e3b` (PR #113, #100). **Commits:** §9.

**Scope:** the approved persistence core is connected to the project-aware private Viewer of #100. No backend, database, migration, sharing, multi-frame, retention purge or #85 work. No PR, merge into main, deployment or Phase 81.4 work.

## 1. Summary

| Area | Result |
|---|---|
| Synchronization with main | Merge commit `2dabbd3`, no conflicts, no rebase. Main CI for `e596e3b`: success |
| Viewer integration tests (real `ProjectReviewViewer`, `DicomViewer` and dwv 0.35.1; mock API) | **34/34 PASS** |
| Bridge, codec and new core tests | **19/19 PASS** |
| Full GUI suite, 6 workers | **1651/1651 tests PASS**; 75 of 76 suites. One suite cannot load on Windows (§6.2) |
| Full GUI suite, default 19 workers | **FAIL**: 30 tests time out on this machine (§6.2) |
| Typecheck, lint (0 errors), production build in both API modes | **PASS** |
| Browser smoke (production build, headless Chrome, synthetic files, mock API) | **22/22 PASS** (§5) |
| Mutation checks of the new guards | 12/12 detected (§7) |
| Defect found by the browser smoke | 1, fixed with a regression test (§4) |
| Full browser acceptance, owner-guided acceptance, real backend end to end | **NOT RUN** (Phase 81.4) |

## 2. What was built

**New module `apps/gui/src/modules/annotationViewer/`**

| File | Responsibility |
|---|---|
| `dwvCodec.ts` | Stored representation → dwv annotation |
| `dwvBridge.ts` | One dwv load ↔ its save queue, at dwv's completed-command boundary |
| `seriesAnnotations.ts` | One Series: restore, then drawing; reports; retry, conflict and discard actions |
| `runtime.ts` | Queues and transport for the lifetime of the tab; reload guard |
| `useSeriesAnnotations.ts`, `AnnotationStatusPanel.tsx` | React binding and the save-status UI |
| `useGuardedLogout.tsx` | Logout waits up to 5 s for saves, then asks |

**DicomViewer**
- It has an optional `annotationHost`. Without one it loads exactly as before.
- With one, each file is downloaded once, at most `batchSize` at a time (#83), with the headers #83 resolves.
- The bytes are hashed, and the same bytes are given to dwv as an object URL. So the stored SHA-256 is of the bytes dwv decodes.
- dwv reports neither bytes nor responses of its own requests; this avoids patching it.

**ProjectReviewViewer (#100)**
- The existing `useBlocker` also covers unsaved annotations. There is no second blocker.
- Vote and comment drafts keep their own condition and texts.
- Voting and completion never wait for annotations.

**Public `/dwv`:** shows "Annotations in this viewer are temporary and are not saved." It has no annotation host.

**Core change**
- A list requested before a save was acknowledged can omit that annotation entirely. `hydrateSeries` then lists again, at most 3 times.
- Still missing: the acknowledged state is drawn and reported as unconfirmed.
- Deleted elsewhere: not resurrected, and reported.

## 3. Mandatory safety gates at Viewer level

Test names are in `ProjectReviewViewer.annotations.spec.tsx` unless another file is given.

| Gate | Evidence | Result |
|---|---|---|
| F7 saved version verified and rebuilt before the draft is given up | "a saved version outside the image / of another image version is refused: the draft stays drawn and unsaved"; "`check` draws nothing…" (`dwvBridge.spec.ts`) | PASS |
| F8, F17 original binding passed; never rebound | "other bytes of the same instance: the stored annotation is refused and reported"; "F17: a state bound to another image version is removed from the screen, not shown" (`dwvBridge.spec.ts`) | PASS |
| F9, F16 nothing sent after a discard; in-flight stated as such | "still unknown: "Stay signed in" keeps it; a discard sends nothing more"; "a replaced or disposed load never changes the queue" (`dwvBridge.spec.ts`) | PASS |
| F18 not adopted: stale geometry replaced | "F18: a drawing that was not adopted is replaced by the state the queue holds" (`dwvBridge.spec.ts`); "an older listed revision never replaces the acknowledged geometry" | PASS |
| Delayed list omitting an acknowledged annotation | "missing from the list, acknowledged meanwhile: listed again and shown"; "the same, but deleted elsewhere since…"; `omittedAcknowledged.spec.ts` | PASS |
| F19 exact payload reconciliation | Core tests of 81.3a.1, unchanged; used through the same core | PASS |
| Same key and body after `REVIEW_FROZEN`, `REVIEW_LOCKED`, `MUTATION_OUTCOME_UNKNOWN`, lost response | "…: the retry is the same request, key and body" (3 codes); "a lost response is never shown as saved…" | PASS |
| Stale callbacks: Series, project, session, remount | "another Series / another project: a late answer stays with the first scope"; "the session changed while the list was pending…"; "runs the same in StrictMode…" | PASS |
| Drawing only after verification and restore | "restores before drawing is possible…"; "a failed list keeps drawing off until it is loaded" | PASS |
| Never a measured value | "saves every completed change once under one id, and never a measured value" | PASS |
| Navigation, logout, account switch with unresolved requests | "Back and Forward are held…"; "waits for a save in progress, then logs out"; "another account neither sends nor sees the drafts…" | PASS |
| Memory only | `memoryOnly.spec.ts`; browser smoke (storage, cookies, IndexedDB) | PASS |

## 4. Defect found and fixed in this phase

**Redo could bring back a state the user had given up.**
- *Sequence:* change, Ctrl+Z, conflict, "Use saved version", Ctrl+Y.
- *Cause:* the undo barrier was set at the current position of dwv's stack. A command already undone lies after that position, so it was not covered.
- *Effect:* redo drew the abandoned geometry over the saved version.
- *Correction:* the barrier covers every command that exists at the time of the choice. Later changes undo and redo as usual.
- *Test:* "redo does not bring back what was undone before "Use saved version"" failed before the correction and passes after it.

**Corrections to the 81.1 spike's facts.** After a programmatic add or an undo, dwv shows an annotation of another slice on the slice on screen until the next slice change. The bridge sets the position again in the same task ("shows a restored or undone annotation on its own slice only").

## 5. Browser smoke

The one-time smoke script `verify-81.3b/run.mjs` is archived at the tag `issue-81-evidence`; run it from a checkout of that tag. The end-to-end scripts in `scripts/issue81-e2e/` replace it.

```
VITE_CHILDBEX_API_MODE=PROJECT_SCOPED npx nx build gui --skip-nx-cache
node docs/issue-81/verify-81.3b/run.mjs <outDir> [port]
```

- **Evidence:** [results/81.3b/results.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/results.json) and 9 screenshots beside it.
- **Covered:** draw, move, note, reload and restore, off-slice, Delete / Ctrl+Z / Ctrl+Y, maintenance pause and identical retry, reload / leave / logout guards, conflict and "Use saved version", another Series, browser storage, `/dwv`.
- **Repeated:** 22/22 in three consecutive runs, and again on the build of the committed code.
- **Earlier runs failed.** One failure was the defect in §4. The others were errors in the script:
  - it took hold of the line where dwv's label connector covers it;
  - it did not open the label editor;
  - it dragged outside the viewport;
  - it assumed that a Series always opens on the same slice.
- **The opening slice varies.** dwv opens on whichever file it decodes first. In a loop of 42 loads each, the Viewer opened on another slice once with the annotation host and once without it, so this phase did not introduce it. In every inspected load the image, the review panel and the annotations agreed on the slice.

## 6. Checks

### 6.1 Static checks and builds

| Check | Result |
|---|---|
| `npx nx typecheck gui` | **PASS** |
| `npx nx lint gui` | **PASS**: 0 errors, 99 warnings |
| `npx nx build gui`, `PROJECT_SCOPED` and default mode | **PASS** |
| `git diff --check` | Reports only `HeaderAuth.tsx`: that file already uses CRLF line endings, which were kept |

### 6.2 Full GUI suite

| Run | Failed tests / total | Suites not passed |
|---|---|---|
| All, `--maxWorkers=6` | **0 / 1651** | `keycloakAdapter.lifecycle` (does not load) |
| All, default (19 workers) | 30 / 1651 | the same, `ReviewSync.rtk`, `AddPatient.flow`, `ProjectReviewViewer.browserHistory`, `ProjectReviewViewer.annotations` |
| New specs excluded, default (19 workers) | also fails | among others `ReviewSync.rtk`, `AddPatient.flow`, `Patients.navigation`, `browserHistory` |
| `ReviewSync.rtk`, `AddPatient.flow`, `browserHistory`, `annotations`, each alone | 0 / 77 | none |

- **Failures at 19 workers** are 5-second test timeouts and elements not found in time. They occur without the new specs too, and not with 6 workers. The new integration spec is itself heavy (about 45 s alone), so it adds to that load, and its first test was one of the 30.
- **`keycloakAdapter.lifecycle.spec.ts`** does not load on Windows: the Jest transform key in `apps/gui/jest.config.ts` (from #100) matches `/` only. With a temporary config that also accepts `\`, its test passes (1/1). The repository config was not changed.
- No timeout was increased and no assertion weakened.
- The #80, #82, #83, #99 and #100 GUI regression suites are part of these runs. Their browser scripts (`docs/issue-80`, `docs/issue-82`) were **NOT RUN** again.

**Changed existing tests**
- `ProjectReviewViewer.dwv.spec.tsx`: the source dwv reports is now the object URL. The request's URL and headers are asserted at the download instead.
- `DWVPage.spec.tsx`: one added check, for the notice.

## 7. Mutation checks

One production change at a time, the new specs run, the file restored. They ran before the correction in §4.

| Mutation | Result |
|---|---|
| Slice position not set again after a draw or undo | Detected |
| Undo barrier ignored | Detected |
| Binding not passed to `markUnpersistable` | Detected |
| Omitted acknowledged annotation not listed again | Detected |
| Unbounded downloads | Detected |
| Logout discard keeps the queues | Detected |
| Navigation not blocked by annotations | Detected |
| Saved version not verified | Detected |
| Session change not checked after the list | Detected |
| Undo keys not gated | Detected |
| Drawing allowed while loading | Detected |
| Object URLs not released | Detected |

## 8. Limitations

- **The first slice appears only after all files are downloaded**, because dwv gets the hashed bytes. Before, slices appeared progressively. The effect on large Series over a slow connection was not measured.
- **Memory:** the downloaded files stay in the browser's blob storage until dwv has decoded them.
- **Temporary mode is per load.** One failed file, an unverified volume or a missing Web Crypto (no HTTPS) makes the whole load temporary: drawing works, nothing is saved, and the panel says so.
- **Drafts live in the tab's memory only.** A confirmed reload or close loses them, after the browser's own question.
- **A restored annotation is not announced** when it lies on another slice than the one the Series opened on.
- **The navigation guard covers all unsaved annotations of the user in the tab**, also those of another Series (DESIGN §8.5).
- **The read-only project Viewer** does not restore annotations and has no temporary notice.
- **No separate GUI switch for persistence.** DESIGN §13 mentions one; only `VITE_CHILDBEX_API_MODE=PROJECT_SCOPED` selects the project Viewer.
- **The API is a mock** in all tests of this phase. GUI and real backend together: **NOT RUN**.
- **Browser Back and Forward** are covered by Jest with the real router, not in the browser smoke.

The #80 physician wording review remains a mandatory clinical release gate.

## 9. Commits

| Commit | Content |
|---|---|
| `2dabbd3` | Merge of origin/main (PR #113) |
| `058a4e8` | Core: acknowledged annotations missing from a stored list |
| `e99fc08` | DicomViewer: annotation host and hashed downloads |
| `d1955a6` | Annotation persistence in the project review Viewer |
| `cf148ea` | Viewer integration tests |
| `a819814` | `/dwv` temporary notice |
| `c8c6d6d` | Browser smoke script |
| this commit | Report, test matrix, smoke evidence |
