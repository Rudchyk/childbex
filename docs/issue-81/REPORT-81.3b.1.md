> **Historical execution record (OD-S10).** Commands using the retired PostgreSQL E2E stack are not current instructions. See [EVIDENCE-81.md](EVIDENCE-81.md) for restored scripts and deferred scenario ports. F25 remains open.

# Issue #81: Phase 81.3b.1 report (integration safety corrections)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Branch:** `feat/81-dicom-annotation-persistence`. **Reviewed base:** `fd3b924` (81.3b, CONDITIONAL FAIL). **Commits:** §10.

**Scope:** review findings F20–F25 only. No backend, database, sharing or #85 work. No PR, merge, deployment or Phase 81.4 work. REPORT-81.3b and its evidence are unchanged.

## 1. Summary

| Finding | Result |
|---|---|
| F20 authorization ownership | **Corrected** (§2) |
| F21 conflict resolution atomicity | **Corrected** (§3) |
| F22 temporary mode | **Corrected** (§4) |
| F23 annotation identification | **Corrected** (§5) |
| F24 rollback configuration, read-only notice | **Corrected** (§6) |
| F25 stalled, failed, replaced and unauthorized loads | **Corrected** (§7) |
| F25 progressive display with persistence on | **OPEN: owner decision needed** (§7.3). On a 50 Mbit/s connection the first of 361 slices appears after 31.4 s, not 0.8 s |

| Check | Result |
|---|---|
| New regression tests on this branch | **37/37 PASS** |
| The same tests on `fd3b924` (36; one control was added later) | 27 FAIL, 9 PASS (§8.1) |
| Full GUI suite, 6 workers | **1695/1695 tests, 79/79 suites PASS** |
| Typecheck; lint | **PASS**; 0 errors, 99 warnings (as before) |
| Production builds: persistence on, persistence off, default API mode | **PASS** |
| Browser smoke, persistence on / off | **26/26 / 5/5 PASS** |
| #82 and #80 browser checks | #80: **55/55 runs, 4480/4480 checks PASS**. #82: **102 PASS, 0 FAIL, 2 N/A**. Both after a correction of the scripts (§8.3) |
| Real backend end to end, owner-guided acceptance | **NOT RUN** (Phase 81.4) |

## 2. F20: authorization ownership

- **One check, from #100.** `authorizedGeneration` (`auth/reauth.ts`) compares token, adapter, subject and capability signature with the registered session and returns its generation. The DICOM loader of #100 now uses the same function.
- **Requests.** The check runs before each fetch, again after a token refresh, and before and after 401 recovery. A request belongs to one generation.
- **Queues.** A change is sent automatically only in the generation it was completed in. After a new login, also of the same user, it is held as "Not confirmed as saved: the session changed". Only **Retry** or **Keep mine** continues it; an unknown request keeps its key and body.
- **Logout** does not continue a request of a replaced session.
- **Viewer.** Captured commands, late restores and all panel actions need current workspace ownership.
- **Control:** an ordinary token refresh keeps the generation, so a 401 is recovered and saving continues.

## 3. F21: conflict resolution

- **Order.** "Use saved version" is verified, then drawn. Only then is the local draft given up. "Discard my change" works the same way.
- **On failure** the previous drawing is put back, draft and conflict stay, and the panel says "Your version is kept" with a code. If dwv cannot put the drawing back either, the draft stays in memory and is reported as not shown.
- **Injected failures:** quantification, one failed draw, every draw failing, a failed removal, and a failed draw during a discard.

## 4. F22: temporary mode

- A deletion on a temporary load is kept as a local, unsent deletion. Before, it was sent as a DELETE.
- Change, delete, undo and redo of a saved annotation after a verified load becomes temporary send nothing.
- An unknown request from before is still reconciled with its own key and body. The temporary deletion is not added to it.
- Without a secure context, drawing failed to be tracked, because `randomUUID` does not exist there. Identifiers now fall back to `getRandomValues`. Confirmed in Chrome on a plain http origin.

## 5. F23: which annotation is meant

- Each unsaved annotation has a number, its kind and its slice, for example "Annotation 2 … Ruler, slice 5".
- **Show** opens that slice and puts a frame with the number around the drawing. The association is the annotation's id and SOP Instance UID, not its position in a list. The frame is HTML over the canvas. It changes no drawing, label or value, and disappears on another slice.
- Deleted here: the place of the saved version is framed and marked "(saved version)".
- Not showable on these images: reported with a code, without a Show button, and the slice on screen stays.
- Unsaved annotations of another Series are listed as a link to it, in the panel and the logout dialog.

![Two drawings on one slice, the second one located](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/located-drawn.png?raw=true)

## 6. F24: rollback switch

`VITE_CHILDBEX_ANNOTATION_PERSISTENCE` (GUI build variable), independent of `VITE_CHILDBEX_API_MODE`:

| Value | Effect |
|---|---|
| `ENABLED` | Annotations of the project review Viewer are stored |
| `DISABLED` or not set | No annotation request, #100's own loader, notice "Annotations in this viewer are temporary and are not saved." |
| Anything else | The build fails |

- **Persistence is off by default.** A deployment that wants it must set `ENABLED`.
- It is a build-time value: a rollback means rebuilding and redeploying the GUI. Stored annotations stay on the server.
- Projects, voting, completion and viewing are unaffected. The read-only project Viewer now shows the same notice.

## 7. F25: DICOM loading

### 7.1 Method

`verify-81.3b.1/bench.mjs`: production builds, headless Chrome, a local HTTP/1.1 mock server with 15 ms per file, 361 synthetic slices of 512 × 512 × 16 bit (181 MB). The baseline is `e596e3b` (#100). Throttled means 50 Mbit/s and 20 ms latency, by Chrome. Times run from the first file request. Raw results: [results/81.3b.1/benchmark/](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81/results/81.3b.1/benchmark).

### 7.2 Measurements

| | #100 baseline | Persistence off | Persistence on |
|---|---|---|---|
| First image, not throttled (2 runs) | 0.32 / 0.33 s | 0.36 / 0.37 s | **2.56 / 2.58 s** |
| Complete, not throttled (2 runs) | 4.87 / 4.98 s | 4.75 / 4.70 s | 6.89 / 6.75 s |
| First image, throttled (1 run) | 0.78 s | 0.73 s | **31.4 s** |
| Complete, throttled (1 run) | 31.6 s | 31.4 s | 36.0 s |
| Peak memory of all Chrome processes, not throttled / throttled | 883 / 1050 MB | 881 / 1040 MB | 899 / 1059 MB |
| Requests open in the page, at most | 8 | 8 | 8 |
| Received by the server at once, at most (browser limit) | 6 | 6 | 6 |
| Another Series opened mid-load: first request cancelled | after 34 ms | after 45 ms | after 35 ms |

| Fault, persistence on | Result |
|---|---|
| One response stalls | The other 360 slices appear after 30.9 s; incomplete load reported at 34.5 s |
| The server stops answering after 50 files | Those 50 appear after 30.6 s; reported at 31.2 s; no request left open |
| One file answers 500 | 360 slices after 2.4 s; reported at 6.5 s |
| Authorization expires (401) after 50 files | 50 slices after 1.3 s; reported at 1.9 s |

In all four, the load is temporary and the review cannot be completed.

**Correction.** A response without data for 30 s now fails as that one file. A request that has not received anything may only be waiting for a connection, so it fails once nothing at all arrived for 30 s; then everything not downloaded yet fails too. Before, one stalled file kept the Viewer loading without end and without any image.

**Not changed:** dwv's own loader has no such limit. In the baseline, and with persistence off, a stalled file stays open (observed for 75 s), but the other slices are visible.

### 7.3 Decision for the owner: progressive display

With persistence on, no slice is shown before every file is downloaded. dwv's public API needs all URLs when a load starts, and it does not report the bytes it decodes. Exact-byte hashes therefore need the download first. I found no small and safe way around this, so nothing was redesigned.

| Option | First image | Cost and risk |
|---|---|---|
| A. Keep it | After the whole download | None. On slow connections the physician waits |
| B. Service worker that streams dwv's requests and hashes the same bytes | Likely as #100 (not measured) | New component with its own lifecycle and access to authorized responses; needs a security review |
| C. Show the first slice as a preview, then load the full stack | Likely early (not measured) | A second dwv load and a switch between the two; drawing must stay off until the switch |
| D. dwv loads progressively, a second download is hashed | As #100 | Hash and decoded bytes are not proven identical. Breaks the SHA-256 guarantee: not recommended |

**Recommendation:** A for 81.4 if reviewers use a fast local network; otherwise B, as its own issue.

## 8. Evidence

### 8.1 Regression tests

- `ProjectReviewViewer.corrections.spec.tsx` (real Viewer and dwv 0.35.1, mock API) and `DicomViewer.hashedDownload.spec.ts`.
- They were run on an unchanged copy of `fd3b924`, with the new specs and test helpers added. 27 of 36 failed:

| Finding | Failed on `fd3b924` | Examples |
|---|---|---|
| F20 | 7 of 9 | a second PUT under the new session; a 401 recovered with the new session's token |
| F21 | 5 of 5 | draft lost |
| F22 | 3 of 5 | a DELETE sent; `randomUUID is not a function` |
| F23 | 5 of 5 | no way to locate an annotation |
| F24 | 2 of 2 | no switch, no notice |
| F25 | 5 of 10 | loads that never end |

- The 9 that passed are controls: behaviour that was right before.
- The read-only notice and the parsing of the new variable have their own tests.

### 8.2 Changed existing tests and helpers

- `ProjectReviewViewer.dwv.spec.tsx` switches persistence on, because it tests the hashed loader. No assertion changed.
- The canvas stand-in (`testing/realDwv.ts`) reported every pixel as opaque, so Konva's hit test never ended for a second drawing on a slice. It now reports empty pixels unless painted.
- No timeout was increased and no assertion weakened.
- **Jest on Windows** (`cf5c196`, separate): the transform key for `keycloak-js` accepts both path separators. `keycloakAdapter.lifecycle.spec.ts` now loads and passes.

### 8.3 Browser

The one-time smoke script `verify-81.3b/run.mjs` is archived at the tag `issue-81-evidence`; run the first three lines from a checkout of that tag. `bench.mjs` is now in `scripts/issue81-e2e/`.

```
VITE_CHILDBEX_ANNOTATION_PERSISTENCE=ENABLED VITE_CHILDBEX_API_MODE=PROJECT_SCOPED npx nx build gui --skip-nx-cache
node docs/issue-81/verify-81.3b/run.mjs <outDir> [port]
PERSISTENCE=DISABLED DIST=<build without the variable> node docs/issue-81/verify-81.3b/run.mjs <outDir> [port]
node scripts/issue81-e2e/bench.mjs <build> <label> <outDir> [port]
```

- **Smoke:** [enabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/enabled.json), [disabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/disabled.json) and screenshots beside them. The first run with the new checks had 2 failures, both in the script: it expected a drawn frame for an annotation that was deleted, and it did not confirm leaving a page with unsaved work.
- **#80 and #82:** on a build in the default API mode, because these scripts use the legacy Viewer.
  - **#82** ([issue-82.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/regression/issue-82.json)), headless at DPR 1 and 2: 102 PASS, 0 FAIL, 2 N/A (real fullscreen is not possible headless). The #100 build gives the same numbers.
  - **#80** ([issue-80.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/regression/issue-80.json)), headless: 55 of 55 runs, 4480 of 4480 checks PASS.
  - Headed runs: **NOT RUN**.
- **Two corrections of these scripts.** No check was changed.
  - `bbda9d5`: the synthetic token had no roles. Since #100 roles come from the token only, so the #82 script stopped at the missing comment field, also on the #100 build.
  - `1b70623`: the first complete #80 run had 118 failed checks, in 7 runs of 6 scenarios. The notice on `/dwv` (DESIGN §11, added in 81.3b) moves the drawing area 56 px down. In the 1366 × 768 window some strokes then ended below its edge, and the drawing was never completed. The same scenarios were recorded without error on the #100 build, and passed on this branch with only the notice hidden. The script now scrolls by the height of the notice.

## 9. Limitations

- **Progressive display** is open (§7.3).
- **Benchmark:** one machine, a local server, one throttled run per build. Real latency, HTTP/2 and slow devices were not measured. Its detection of "incomplete load reported" reads this branch's wording, so it gives no such time for the other two builds.
- **The 30 s limit** is a choice, not a measured value. On a connection with longer silent gaps a file can fail although it would have arrived; the Series must then be reloaded.
- **A stalled load is not retried** by itself, and all images appear only after the stall has ended.
- **An unsaved annotation of another Series** can be located only after opening that Series.
- **The notice takes 56 px** above the viewer on `/dwv`, so on a small screen less of the image is visible without scrolling (§8.3).
- **The API is a mock** in all tests of this phase.
- Full suite with the default 19 workers: **NOT RUN** (timeouts on this machine, REPORT-81.3b §6.2).

The #80 physician wording review remains a mandatory clinical release gate.

## 10. Commits

| Commit | Content |
|---|---|
| `cf5c196` | Jest: `keycloak-js` transform on Windows |
| `88554c5` | F20–F23 |
| `3bf0977` | F24 |
| `9389a23` | F25 |
| `8d8537b` | Regression tests |
| `bbda9d5` | #80/#82 browser scripts: roles in the synthetic token |
| `1b70623` | #80 browser script: scroll past the notice |
| this commit | Report, test matrix, design note, browser scripts and evidence |
