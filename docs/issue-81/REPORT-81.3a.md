# Issue #81: Phase 81.3a report (production frontend persistence core)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Branch:** `feat/81-dicom-annotation-persistence`. **Reviewed and accepted:** `2518716` (81.2d). **Base:** origin/main `345d101` (unchanged). **New commits:** §10.

**Scope:**
- The approved frontend architecture (DESIGN-81 §3–§8, DECISIONS-81, TEST-MATRIX-81) as production TypeScript modules, written against the backend API as implemented in 81.2.
- New code only, under `apps/gui/src/modules/annotationPersistence/`. **No existing file changed** apart from the documents in §10.
- **Not mounted anywhere:** no Viewer integration, no activation, no route, no UI.
- **Untouched:** #100, #80 calibration and measurement display, #82 keyboard isolation, the backend, the database and migrations, purge, Docker, Codex and GitHub Actions. No simulated or fallback project scope. No PR, merge or deployment.
- No database was used: every test runs against an in-memory fake of the implemented API (§5).

## 1. Summary

| Area | Result |
|---|---|
| New production modules | 10 files, 2 201 lines (§2) |
| Module tests | 10 suites, **126/126 PASS** (§6) |
| Ported spike regressions | 12 `syncQueue` tests, the `[F2]`/`[F3]` regression tests, and the `[F3]`/`[F4]` hydration tests (§6.2) |
| Gates F7, F8, F9 at core level | **PASS** (§7). Viewer and browser level: **NOT RUN** (81.3b) |
| Mutation checks | 9 safety mutations: 8 caught; 1 equivalent mutant explained (§8) |
| Full GUI suite | 57 suites, 1 477 tests. One run fully green. Other runs had timing failures in existing DOM-heavy suites, which occur as often or more with this module excluded (A/B, §9.2). The new suites passed in every run |
| Lint, typecheck, build, `git diff --check` | **PASS** (§9) |
| Browser storage | None used, proven statically and at runtime (§7.4) |
| Measured values | Never read or sent (§7.5) |

## 2. Production modules

All modules are pure TypeScript: no DWV, no React, no browser storage. `index.ts` re-exports the public API and documents how 81.3b wires it.

| Module | Responsibility |
|---|---|
| `util.ts` | Deep-freeze and frozen copies, canonical JSON, UUIDv4 / SHA-256 / fingerprint / calibration-basis predicates |
| `representation.ts` | Schema v1 codec. `validateRepresentation` applies the backend's rules and codes, including OD-12: measurement points on the image, the label up to one image size outside, never clamped. `encodeAnnotation` turns a dwv annotation into a representation and fails closed. It never reads `quantification`. When the geometry is not storable it still returns the local representation (for F8). `trackingUidFor` gives the 2.25 UID form |
| `imageIdentity.ts` | `sha256Hex` over the exact decoded bytes; `imageFingerprint` (the spike's canonical `v1:` form, descriptive only, OD-15); strict `imageFactsFromHeader` (single-valued tags, positive integer size, single frame). `createLoadIndex` builds the load index; a SOP that appears twice is ambiguous. `encodeForSave` binds an annotation to the image id, SHA-256 and fingerprint of this load |
| `apiContract.ts` | Types for scope, payload, attempt, view and write response. `parseAnnotationView` (strict, frozen copy). `parseWriteResponse` validates the **applied** revision apart from the **current** one (§3.2). `classifyWriteResult` maps every HTTP result to committed / not committed / unknown |
| `saveQueue.ts` | Per-annotation immutable, revision-aware queue: coalescing, one request in flight per annotation, idempotent attempts, unknown-attempt reconciliation, conflicts, explicit retry, `keepMine`, verified `takeServer` (F7), `adopt` that never overwrites local state, `dispose` (F9) |
| `queueRegistry.ts` | Page-lifetime registry: one queue per (subject, project, patient, Series), so scopes never mix. A different Study for the same key is refused as a scope mismatch. Also: the unsaved list for guards, explicit `discard(subject)` (F9), and a bounded `settleForLogout` |
| `hydration.ts` | Per-record refusal plan, `mergeForHydration` (local drafts win; F8 "not saved" states are returned to be redrawn), `createServerStateCheck` (F7), and `hydrateSeries`, which is stale-gated before and after the list request and adopts only what was actually drawn |
| `transport.ts` | `fetch` transport bound to the attempt's own scope and subject: Idempotency-Key, If-Match, the exact body bytes, a timeout, and one resend after a 401 only with the same user's token (§4) |
| `selectors.ts` | Per-annotation and per-Series save state, priority order, DESIGN §8.4 wording, and `guardSummary` for navigation, unload and logout guards |
| `index.ts` | Public API and integration notes |

Test-only helpers (compiled by the app tsconfig, never imported by production code):
- `testing/fakeAnnotationServer.ts`: an in-memory fake of the implemented API. It follows the 81.2 order of checks (auth, scope, replay lookup, #99 guard, OCC, image binding, validation), the replay ledger, and injectable faults (failBeforeCommit, dropResponse, http502AfterCommit, malformedAfterCommit, outcomeUnknown, http500).
- `testing/rig.ts`: a test rig with the real transport and the real `createTokenRefresher`. Synthetic UUIDs, tokens, images and SHA-256 values only.

## 3. API contract (client side)

### 3.1 Endpoints, as implemented in 81.2

| Operation | Request | Success body |
|---|---|---|
| List | `GET /api/v1/projects/:p/patients/:pt/series/:s/annotations` | `{ items: [view & { imageChanged }] }` |
| Save | `PUT /api/v1/projects/:p/patients/:pt/studies/:st/series/:s/annotations/:id` with `Idempotency-Key` (lowercase UUIDv4), `If-Match: "<n>"`, body `{ patientImageId, imageSha256, imageFingerprint, calibrationBasis?, representation }` | `{ id, revision, deleted, action, replayed, current: view }` |
| Delete | `DELETE …/annotations/:id`, same headers, no body | same |

- `revision` is the revision this request applied. `current` is the row as it is now; after a replay it may be later.
- `201` ⇔ `action: created`, including a replay of a create.
- Paths are built from the attempt's own scope, and only from UUIDs. Anything else is refused locally (`INVALID_SCOPE`) and never reaches a URL.

### 3.2 Response validation (`parseWriteResponse`)

Let E be the expected revision sent in `If-Match`.

- **Applied revision.** It must follow from E and the operation:
  - PUT: `created` (E = 0 → 1), `updated` / `restored` (E + 1), `unchanged` (E);
  - DELETE: `deleted` (E + 1), `unchanged` (E).
- **Current revision:** `current.revision ≥ applied`, and `current.id` is the annotation.
- **When `current.revision == applied`:**
  - `current.deleted` must equal `deleted`;
  - for a PUT, the current state must be exactly the payload sent.
- **Current view:** strictly parsed (a purged-but-live view, a live view without representation, or a tombstone with one, is refused).
- **Any failure** means the response is malformed, and the outcome is **unknown**, never saved.
- **Acknowledgement** is at the **applied** revision. The current revision is acknowledged only when it equals the desired state. Otherwise the result is `CHANGED_SINCE`, a conflict (F2).

### 3.3 Outcome classification (`classifyWriteResult`)

| Class | Codes (status) | Queue behaviour |
|---|---|---|
| **Committed** | 2xx whose body passes §3.2 | ack the applied revision |
| **Not committed** (post-lookup refusals) | `INVALID_REQUEST` 400; `REVISION_CONFLICT`, `IMAGE_VERSION_MISMATCH`, `IMAGE_CHANGED`, `IMAGE_BINDING_IMMUTABLE`, `ANNOTATION_KIND_IMMUTABLE`, `PROJECT_FROZEN` 409; `ANNOTATION_PURGED` 410; `MUTATION_ID_REUSED`, `IMAGE_NOT_ANNOTATABLE`, `IMAGE_IDENTITY_MISMATCH`, `INVALID_ANNOTATION:<x>` 422 | conflict (`REVISION_CONFLICT` with a valid current view) or a non-retryable error; the draft is kept |
| **Unknown: same attempt** | `REVIEW_FROZEN`, `REVIEW_LOCKED`, `MUTATION_OUTCOME_UNKNOWN` (409) | the exact attempt (key and body) is kept and retried; nothing else is sent for that annotation until it is answered |
| **Unknown** | everything else: 401, 403, 404 (uniform, incl. archived project), 5xx, timeouts (`TIMEOUT`), network errors (`NETWORK`), malformed bodies, unknown codes, and a known code with the wrong status (`HTTP_<status>`) | as above |
| **Not sent** | `SESSION_CHANGED`: no token of the attempt's subject was available | blocked; a fresh attempt is rebuilt later, an unknown one is kept |

- **Deviation, noted for review.** DECISIONS-81 says the spike's `apiContract.mjs` is "updated in 81.3". It was **left unchanged** as 81.1 evidence (it still lists `MAINTENANCE_FROZEN` as not committed). The production `apiContract.ts` supersedes it, reflecting 81.2d.
- `ANNOTATION_KIND_IMMUTABLE` is new relative to the spike.

### 3.4 Client-only refusal codes

| Code | Meaning |
|---|---|
| `ambiguousImage` | the SOP occurs twice in the load |
| `imageNotAnnotatable` | multi-frame or unsupported header |
| `imageVersionUnknown` | no SHA-256 for the bytes of this load |
| `invalidState` | a state the server could never accept; not sent |
| `verifyFailed` | the F7 check threw |
| `INVALID_SCOPE` | scope not made of UUIDs |
| `CHANGED_SINCE` | the server changed after this request's applied revision |

## 4. Safety requirements and how they are met

| GO requirement | Mechanism |
|---|---|
| `REVIEW_FROZEN`, `REVIEW_LOCKED`, `MUTATION_OUTCOME_UNKNOWN` keep the exact key and body | `SAME_ATTEMPT_CODES` are unknown. The queue stores the `Attempt`, whose `body` is the exact JSON string, and retries that object |
| Network failures, malformed responses and ambiguous outcomes never report success | Only a 2xx that passes §3.2 is `committed`. Everything else is unknown or not committed. The selectors never show `saved` for an unknown, held or refused entry |
| Unknown attempts reconciled before a later mutation of the same annotation | `pump` sends the unknown attempt first; later states wait as `desired` |
| Applied revision validated apart from the current one | `parseWriteResponse` (§3.2) |
| Never silently overwrite local drafts | `mergeForHydration` prefers drafts. `adopt` refuses any held, unknown, in-flight, unsynced or "not saved" entry, and any older revision. `takeServer` is explicit and verified |
| Never an old user's request with another user's token | The transport reads the token, checks its subject against the attempt subject, and calls `fetch` in the same synchronous step after `ensureFreshToken`. After a 401 it resends only if the refreshed token is still that subject's |
| Original scope preserved across navigation, Series and session changes | Every attempt carries a frozen scope and subject; paths come from the attempt, never from the route. The registry isolates queues by subject, project, patient and Series |
| Drafts in memory only | No module references browser storage (§7.4) |
| F7, F8, F9 | §7 |
| No measured values persisted | §7.5. #80 stays the only display authority; this core does not display measurements |

## 5. Test approach

- Jest, `@jest-environment node`, except `memoryOnly.spec.ts`, which uses jsdom to observe the browser storage APIs. That file provides `structuredClone` and `TextDecoder` for jsdom only (browsers and Node have both); production code is unchanged.
- Tests run through the real transport, the real `createTokenRefresher` and the fake API (§2). They are deterministic: no wall-clock waits, ordering is controlled with deferred promises, and faults are injected per request.
- **No database, network, Docker or real DICOM data.**
- **NOT RUN until their phases:** DWV integration, the exact dwv SR rebuild, and real-browser acceptance (81.3b / 81.4).

## 6. Results

### 6.1 Module tests: 126/126 PASS

| Spec | Tests | Covers |
|---|---:|---|
| `representation.spec.ts` | 10 | schema v1, OD-12, codec fail-closed, no measured value, tracking UID |
| `imageIdentity.spec.ts` | 9 | SHA-256 of exact bytes, fingerprint, strict headers, binding fail-closed, out-of-bounds kept locally |
| `apiContract.spec.ts` | 12 | classification, same-attempt codes, applied vs current revision, malformed views, frozen results |
| `saveQueue.spec.ts` | 30 | ported spike queue tests, unknown outcomes, ordering and concurrency, adopt guards, OD-14, fail-closed input |
| `queueRegistry.spec.ts` | 10 | scope isolation, guard ordering, F9 discard, bounded logout |
| `hydration.spec.ts` | 26 | per-record refusal, draft merge, stale loads, malformed lists and records, F7, F8 |
| `transport.spec.ts` | 11 | request shape, subject binding incl. asynchronous refresh and 401, timeouts |
| `regressions.spec.ts` | 11 | `[F2]`, `[F3]`, scope and session across navigation |
| `selectors.spec.ts` | 4 | state mapping, Series priority, wording, guard summary |
| `memoryOnly.spec.ts` | 3 | no browser storage (static and runtime), no measured value in a PUT body |

Command: `npx jest -c apps/gui/jest.config.ts apps/gui/src/modules/annotationPersistence`.

### 6.2 Ported spike regressions

| Spike test | Production test |
|---|---|
| `syncQueue.test.mjs` (12) | `saveQueue.spec.ts` › "ported spike tests". Assertions the 81.2d contract changed are marked "81.2d": the maintenance freeze now keeps the same attempt |
| `regressions.test.mjs` `[F2]` | `regressions.spec.ts` › `[F2]`; `apiContract.spec.ts` › `parseWriteResponse` (F2); `saveQueue.spec.ts` › `CHANGED_SINCE` |
| `regressions.test.mjs` `[F3]` | `regressions.spec.ts` › `[F3]` (502 after commit, project switch, 404 and archived project not proof of non-commit, hydration vs unknown attempt) |
| `[F3]`/`[F4]` hydration | `hydration.spec.ts` › `planHydration` (F4), `mergeForHydration` (F3) |

### 6.3 Requirement-to-test mapping (GO validation list)

| GO item | Tests |
|---|---|
| Response ordering | `saveQueue` › "responses for different annotations may arrive in any order…", "a response that arrives after later local edits acknowledges only its own payload…" |
| Concurrent edits | `saveQueue` › "commands during an in-flight request coalesce…", conflict / `keepMine` / `takeServer`; `regressions` › `[F2]` "concurrent edits from two sessions of the same author" |
| Ambiguous retries | `saveQueue` › "unknown commit (response lost)…", "a malformed 2xx is never saved…", "a 500 is unknown…", the three same-attempt code tests, "an unknown attempt is reconciled before a later delete…"; `regressions` › `[F3]` |
| Session replacement | `transport` › subject binding (6 tests); `regressions` › "a session replaced during an asynchronous refresh…", "…while an unknown attempt is retried…"; `saveQueue` › "user switch…" |
| Scope isolation | `queueRegistry` › isolation (4 tests); `regressions` › "Series change, user switch and return…", "a retry after a project switch…"; `transport` › "a scope that is not made of UUIDs…"; `saveQueue` › "every attempt carries the queue scope and subject, frozen" |
| Hydration | `hydration` › `hydrateSeries` (7 tests), `mergeForHydration`; `regressions` › "a Series reopened within the page lifetime…" |
| Malformed records | `hydration` › `planHydration` (4 tests), "malformed records are refused one by one…", "a failed or malformed list restores nothing"; `apiContract` › "refuses malformed current views"; `transport` › "a non-JSON or malformed list is a failure, never an empty list" |
| Invalid geometry | `representation` › OD-12, "fails closed…", "geometry outside the image is not storable…"; `imageIdentity` › "geometry outside the image…"; `saveQueue` › OD-14 |
| Discarded queues with late responses | `queueRegistry` › gate F9 (4 tests) |

## 7. Gates F7–F9 and the storage and measurement rules (core level)

### 7.1 F7: "Use saved version" validates the server state first

`hydration.spec.ts` › gate F7 (4 tests) and `planHydration`:
- A valid server state is applied, and only then is the draft dropped.
- A tombstone is applied without drawing.
- Refused, leaving the conflict and the draft in place:
  - the image is not in this load;
  - another file version (SHA-256);
  - another image id;
  - another SOP Class;
  - a smaller image, which puts the geometry outside it;
  - an exact-rebuild mismatch, or a throwing check.

The exact dwv rebuild is a required `rebuild` callback that 81.3b supplies.

### 7.2 F8: "not saved" geometry survives reopening the Series

`hydration.spec.ts` › gate F8 (2 tests), `mergeForHydration` (F8, 2 tests); `imageIdentity` / `representation` "not saved with the local geometry":
- Out-of-bounds geometry is kept as `unpersistable.local`.
- On reopening, the server copy is hidden and the local geometry is returned to be drawn again as "not saved".
- A "not saved" state with no readable geometry is reported as `notKept`, never dropped silently.

### 7.3 F9: an explicitly discarded queue is completely disposed

`queueRegistry.spec.ts` › gate F9 (4 tests):
- A late in-flight response changes nothing, and nothing more is sent.
- An unknown attempt is not retried and not revived when the same user returns.
- A late response for the old queue never touches the new one.
- Discarding one user never touches another user's queues.

### 7.4 Memory only

`memoryOnly.spec.ts`:
- **Static:** no production file of the module mentions `localStorage`, `sessionStorage`, `indexedDB`, `IDBFactory`, `document.cookie`, `caches.` or `serviceWorker`.
- **Runtime (jsdom):** a full flow writes nothing through `Storage.prototype.setItem`, `indexedDB.open` or the `document.cookie` setter, and both storages stay empty. The flow is save, response lost, replayed retry, conflict, keep mine, hydrate, discard, and the exact server-side outcome sequence is asserted.

### 7.5 No measured value

- `encodeAnnotation` never reads `quantification`, and `validateRepresentation` refuses any extra key.
- `memoryOnly.spec.ts` encodes a dwv-like ruler carrying `quantification: { length: { value: 80.4, unit: 'mm' } }`. The PUT body has exactly the four payload keys, contains no value or unit, and keeps the label expression `{length}`.

## 8. Mutation checks

Each mutation was applied to one production line, the module tests were run, and the file was restored. The runner script was in the session scratchpad and is not committed. The working tree was verified unchanged after every round.

| Mutation | Result |
|---|---|
| M1 `REVIEW_FROZEN` classified as not committed | caught: 3 tests |
| M2 unknown attempt not kept | caught: 24 tests |
| M3 late response applied after discard (F9) | caught: 2 tests |
| M4 unverified server state accepted by `takeServer` (F7) | caught: 8 tests |
| M5 token subject not checked by the transport | caught: 5 tests |
| M6 applied / current consistency check skipped | caught: 2 tests |
| M7 "not saved" draft dropped on reopening (F8) | caught: 2 tests |
| M8 `adopt` guard removed entirely | caught: 3 tests |
| M8e `adopt` accepts an older revision | caught: 1 test |
| M8g `adopt`: the `status !== 'saved'` clause alone removed | **survives: equivalent mutant.** The other clauses already refuse every non-saved state: an unsynced draft, an unknown attempt, an in-flight request, an unpersistable state. The clause is kept as defence in depth |

- **Gap found and closed.** The first M8 round showed `adopt`'s own guards had no direct test, because hydration only adopts server-origin records. `saveQueue.spec.ts` › "adopt never overwrites local state" (2 tests) was added. M8 and M8e are now caught.

## 9. Lint, typecheck, build and full suite

### 9.1 Static checks

| Check | Command | Result |
|---|---|---|
| Lint | `npx nx lint gui` | **PASS**: 0 errors. 97 warnings, **none** in the new module (`npx eslint apps/gui/src/modules/annotationPersistence`: 0 problems) |
| Typecheck | `npx nx typecheck gui` (app and spec projects, and 3 dependencies) | **PASS** |
| Build | `npx nx build gui` | **PASS** |
| Whitespace | `git diff --check` | **PASS** |

- **Typecheck fix made in this phase.** The app project's declaration emit refused `createRig`, because it used the non-exported `Ledger` type of the test fake (TS4023). The other errors cascaded from that one. `Ledger` is now exported. `tsc -p apps/gui/tsconfig.app.json` alone had not shown this.
- **Prettier is not applied.** Most existing GUI files fail `prettier --check` too: the repository uses wider lines than Prettier's default 80 columns. The new files follow the existing style and were not reformatted.

### 9.2 Full GUI suite

Command: `npx jest -c apps/gui/jest.config.ts` (57 suites, 1 477 tests).

| Run | Result |
|---|---|
| 1 (`nx test gui`, first run) | ~30 failures in suites outside this module (`ReviewSync.rtk.spec.tsx`, `AddPatient.flow.spec.tsx`): load-dependent |
| 2 | 2 failures, both "Exceeded timeout of 5000 ms" (`AddPatient.flow`, `Patients.navigation`) |
| Those 3 suites alone | **94/94 PASS** |
| Baseline: **this module excluded** (`--testPathIgnorePatterns annotationPersistence`) | 1 failure, "Exceeded timeout of 5000 ms" (`localImport.sources.spec.ts`) |
| 3 | **57/57 suites, 1 477/1 477 PASS** |
| 4 (final tree) | 1 failure: the same `localImport.sources` timeout as the baseline; that suite alone: **8/8 PASS** |
| 5 (final tree, overlapping another Jest run of mine) | 15 failures in 4 existing suites |

**A/B on the final tree:** sequential, alternating, nothing else running.

| Run | Module | Failed / total | Failing suites (all outside the module) |
|---|---|---|---|
| A1 | excluded | **66** / 1 351 | 13 suites (localImport, DicomViewer, review, AddPatient, Patients, breadcrumbs, …) |
| B1 | included | **3** / 1 477 | `DicomViewerDropbox`, `AddPatient.flow`, `Patients.navigation` |
| A2 | excluded | **28** / 1 351 | `AddPatient.flow`, `ReviewSync.rtk` |
| B2 | included | **2** / 1 477 | `localImport.zip`, `AddPatient.flow` |

- **No production or test file outside the module imports it** (`grep` for `annotationPersistence` outside the module: none).
- **The failing suites are unchanged by this phase.** They fail with this module excluded just as often (above: more often), they move from run to run, and they pass alone.
- **What the failures are:** 5-second test timeouts, 1-second `findBy`/`waitFor` misses (`Unable to find an element`), and UI states asserted before they settled (an upload still `uploading`, an alert not yet removed).
- **Conclusion:** the existing DOM-heavy suites are timing-sensitive under parallel load on this machine; this is not caused by 81.3a. It is not claimed as a known pre-existing defect either: it is reported as observed, with the evidence above.
- **Recommendation:** a separate issue for these suites' timing sensitivity. Out of scope here.
- No timeout was raised and no assertion was changed to get any of these results. The new module's 10 suites passed in every run.

## 10. Commits and changed files

| File | Change |
|---|---|
| `apps/gui/src/modules/annotationPersistence/*.ts` (10 modules, 10 specs) | new |
| `apps/gui/src/modules/annotationPersistence/testing/*.ts` (2 helpers) | new, test-only |
| `docs/issue-81/REPORT-81.3a.md` | new |
| `docs/issue-81/TEST-MATRIX-81.md` | F7–F9 rows: core-level PASS, Viewer/browser NOT RUN |

Commits are listed in the push summary for review.

## 11. Deferred to 81.3b and later (NOT RUN)

1. **DWV bridge.** Subscribe to completed dwv commands and call `encodeForSave` → `submit` / `markUnpersistable`. Map measurement kinds. Keep dwv objects out of the queue (the queue already stores deep-frozen copies).
2. **SR factory and exact rebuild.** Draw accepted records through dwv's SR factory without an undo entry. Supply the `rebuild` check used by hydration and by `createServerStateCheck` (F7).
3. **Viewer hydration.** Call `hydrateSeries` after #80 verification (`verifyVolume === 'verified'`). Load the image SHA-256 from the exact decoded bytes. Draw F8 "not saved" states. Add an undo barrier after restoring.
4. **Conflict UI.** Keep mine / use saved version; re-apply the server state to dwv without undo history.
5. **Guards.** In-app navigation (`useBlocker`), `beforeunload`, and logout via `settleForLogout` then explicit `discard` (F9 at Viewer level: the late response must not touch dwv).
6. **Status UI.** `seriesSaveState` / `annotationSaveState` with the DESIGN §8.4 wording; the `/dwv` notice and its tests.
7. **Browser regressions and gates.** F7, F8 and F9 in a real browser; owner manual acceptance (81.4).
8. **Dependency.** Viewer activation needs #100 (real project scope). No simulated or fallback scope was added here.

## 12. Boundaries kept

- No Viewer integration or activation, and no change to #100, #80 or #82.
- No backend change, database access, migration or purge activation.
- No Docker, Codex worktree, GitHub Actions, PR, merge or deployment.
- No credentials, tokens or patient data anywhere: synthetic UUIDs, tokens and SHA-256 values only.
- The spike files are unchanged.
