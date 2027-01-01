> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# Issue #81: test matrix (Phase 81.1, 81.1.1, 81.1.2, 81.2b, 81.2c, 81.2d, 81.3a.1, 81.3b and 81.3b.1)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

## Legend and sources

**Results:**
- **PASS:** run and passed. For browser checks, at both DPR 1 and DPR 2.
- **FAIL:** run and failed (none at the time of the report).
- **NOT RUN:** belongs to a later phase, or needs authorization not given for 81.1.
- **N/A:** does not apply.

**Where the results are:**
- Browser checks (`spike/spike81.mjs`, real dwv 0.35.1 in headless Chrome 159, synthetic DICOM): [results/SUMMARY.md](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/SUMMARY.md), with raw evidence in `results/results-dpr1.json` and `results/results-dpr2.json`.
- Node tests (`spike/test/*.test.mjs`): `results/node-tests.txt`, 74/74 (the 44 Phase 81.1 tests, 23 review regressions, 7 hardening tests).
- Review regressions against the Phase 81.1 baseline (`spike/regress.mjs`): `results/regressions-baseline.txt`, `results/regressions-corrected.txt`, `results/regressions.json`.

**Stability:** Phase 81.1: the browser suite ran four times in full (DPR 1 ×2, DPR 2 ×2), 77/77 each time. Phase 81.1.1: the extended suite (77 earlier checks plus 11 R checks) ran twice at each DPR, 88/88 each time. The retained results are from one DPR 1 run and one DPR 2 run of the 81.1.1 suite.

## 1. #81 acceptance criteria → evidence

| # | #81 criterion (abridged) | 81.1 evidence | Result | Remaining for later phases |
|---|---|---|---|---|
| AC1 | Create Ruler/Rectangle on different images; edit labels and anchors; delete; undo/redo; completed changes saved automatically | A1–A4, F1–F10, B2; `syncQueue.test` | PASS (spike) | Production GUI (81.3), real API (81.2) |
| AC2 | Restored after full reload, Series reopen, re-login, another device | A6–A12 (new page, new dwv App, state via JSON); E4 (another user gets nothing) | PASS (simulated) | Real re-login, another workstation, Keycloak: owner manual acceptance (81.4), **NOT RUN** → **PASS in 81.4c** with the local Keycloak (re-login, second window, second account; §2k). Another physical device and the production Keycloak: **NOT RUN** (#116) |
| AC3 | Exact geometry and image binding regardless of DPR, zoom, load order or partial load; no duplicates, no undo entries, no autosave echo | A7, A8, A11, A12, B1–B3, C0–C4, E1–E3, H1–H4 at DPR 1 and 2 | PASS | — |
| AC4 | Restored values follow #80; ambiguous cases show no unverified values | A9, A10 (production `readMeasurement` and `canvasLabelText`), C4, D12 | PASS | #80 physician wording: **clinical gate, open** |
| AC5 | Loading, saving, saved, error and conflict are distinguishable; unsaved is never shown as saved | Q1–Q4; `syncQueue.test` (states, `hasUnsaved`) | PASS (state model); **PASS in 81.3b** (§2g) | Full browser acceptance (81.4) |
| AC6 | No silent overwrite on network errors or concurrent tabs; explicit retry and conflict resolution with the draft kept; undo/redo uses the same checks | Q1–Q3, F6–F8, R3, R5, R6, R8, R9; `serverModel.test` (OCC, ABA, replay); `syncQueue.test`; `regressions.test` [F2], [F3], [F4] | PASS | — |
| AC7 | Access model: two radiologists, unauthorized requests, patient/Series/image substitution, user switch | E4, Q4, R4; `serverModel.test` (own-only, 401/403, uniform 404, image identity and content version); `regressions.test` [F1], [F6] | PASS (reference model) | Real Koa/Keycloak routes (81.2), **NOT RUN** |
| AC8 | Fast navigation, partial load, image change, logout, user switch and stale callbacks: no loss, duplication or wrong binding | C2–C4, E3, Q4, D1–D11 | PASS (partial); logout, account switch and route guard **PASS in 81.3b** (§2g) | Full browser acceptance (81.4) |
| AC9 | Public `/dwv` stays local: no clinical API, no browser storage, temporary notice | `DWVPage.spec.tsx`; browser smoke (§2g) | **PASS in 81.3b** | Full browser acceptance (81.4) |
| AC10 | Real isolated PostgreSQL: migration, constraints, authorization, concurrency, history; backup and rollback documented | Schema proposal (DESIGN §5); semantics in `serverModel.test` | **NOT RUN** (no DB in 81.1, by scope) | 81.2, with owner authorization |
| AC11 | GUI unit/integration and real DWV browser regressions, including #82 keys | G1, G2 (spike) | PASS (spike); GUI integration and browser smoke **PASS in 81.3b** (§2g) | #80/#82 browser scripts and full acceptance (81.4) |
| AC12 | Source DICOM unchanged; no regressions in votes, completion, snapshots or labels | Design §12; no production code changed (`git status`: only `docs/issue-81/`) | N/A in 81.1 | Regression check (81.2/81.3) |
| AC13 | Independent audit; access, deletion, retention and freeze decided; owner manual acceptance | Independent reviews of 81.1 and 81.1.1 accepted; [DECISIONS-81.md](DECISIONS-81.md) OD-1 … OD-18 **approved by the owner** (2026-12-11, N = 90 days) | Decisions: **APPROVED**. Manual acceptance: **NOT RUN** → **PASS in 81.4c** (owner, 26/26; §2k) | Owner manual acceptance (81.4); acceptance gates F7–F10 and PG (§2b) |

## 2. Phase 81.1 requirements → evidence

| Requirement (Phase 81.1 brief) | Checks / tests | Result |
|---|---|---|
| Exact geometry, identity and notes roundtrip (bit-identical doubles) | A4, A7, A8, A11; codec exact-match guard | PASS |
| Measurements recomputed via #80, never stored | A5, A9, A10, D7; `serverModel.test` (measured value refused) | PASS |
| Anisotropic (0.8 \ 0.5 mm) and isotropic (0.7 mm) spacing | A9-aniso, A9-iso (independent oracle) | PASS |
| DPR 1 and 2 | Whole browser suite at both | PASS |
| Zoom and pan | B1, B3 | PASS |
| Fullscreen | B1 (container resize + `fitToContainer`, the same dwv path as fullscreen) | PASS (emulated). The real Fullscreen API was already covered headed in #80, not re-run here |
| Out-of-order and partial loads | C0–C4 | PASS |
| No duplicates on repeated restore | E1, E2 | PASS |
| Hydration: no undo history, no autosave | H1–H4 | PASS |
| Create / edit / delete / undo / redo boundaries; previews never saved | F1–F10, A4 (label move, note via `openRoiDialog`) | PASS |
| Drag-to-trash delete | Source-verified only (`drawShapeHandler.js`: `addToUndoStack`) | **NOT RUN** in browser |
| Ambiguous metadata fails closed | C4, D1–D12, E2 | PASS |
| #82 compatibility | G1, G2 | PASS |
| Negative: image identity, fingerprint, unsupported frames | D1–D5, D11, D12 | PASS |
| Stale callbacks | E3 | PASS |
| Unknown commit reconciliation | Q1; `syncQueue.test`, `serverModel.test` (replay) | PASS |
| User switch | Q4; `syncQueue.test` | PASS |
| Project / own-only isolation, freezes, archived, trashed patient | `serverModel.test` | PASS (model) |

## 2a. Phase 81.1.1 review findings → evidence

Each finding has Node regressions in `spike/test/regressions.test.mjs` (tagged
[F1]–[F6]). `spike/regress.mjs` runs them against the Phase 81.1 modules,
extracted read-only from commit `ebb6c9d`, and against the corrected modules.
"Demonstrated" means the test fails on the 81.1 baseline for the reason the
finding describes (each failure message was inspected). "(guard)" tests check
behaviour that was already correct and must stay so: they pass on both.

| Finding | Regressions (baseline FAIL / total) | Corrected | Browser checks (DPR 1 and 2) | Design |
|---|---|---|---|---|
| F1 image content version | 4 / 4 | 4/4 PASS | R1-keep, R1-refresh (changed pixel bytes, same SOP UIDs and headers), R2 (stale client) | DESIGN §4, §6, I-invariants |
| F2 replay semantics | 2 / 3 (+1 guard: concurrent edits, linear history) | 3/3 PASS | R3 (502 after commit → replay), R5 (CHANGED_SINCE) | DESIGN §7.2, §7.4 |
| F3 unknown attempts across sessions | 5 / 5 | 5/5 PASS | R4 (the reviewer's ghost), R6 (reload keeps the local draft) | DESIGN §7.3, §8.1–8.5 |
| F4 per-record restore, undo after resolution | 4 / 4 (one is the OD-14 "not saved" case) | 4/4 PASS | R7 (bad id, dwv mismatch, null entry refused alone), R8 (undo across "take server" refused), R9 (later undo works), R10 (outside the image → "not saved") | DESIGN §7.5, §8.2, §8.3 |
| F5 invariants, ledger, purge | 3 / 3 | 3/3 PASS | — (database-level; modelled only) | DESIGN §5.1, §5.2, §10 |
| F6 uniform 404 | 3 / 4 (+1 guard: another user's replay) | 4/4 PASS | — (API-level) | DESIGN §6, §9 |

Totals: 23 regressions; 21 demonstrated on the baseline, 2 guards pass on both;
23/23 pass on the corrected models. Expected outcome confirmed by `regress.mjs`.

Seven earlier assertions were changed on purpose, because the corrected
contract differs (listed in REPORT §8.3): six in `serverModel.test.mjs` (the
replay flag and two row fields now sit in the new body; two uniform `404`s;
`IMAGE_BINDING_IMMUTABLE`) and the bounds test in `codec.test.mjs` (OD-12).
No assertion was weakened to make a test pass.

Still **NOT RUN** for the 81.1.1 items: PostgreSQL triggers and constraints for
I1–I10 (modelled in JavaScript only), the purge procedure, real HTTP/Koa/Keycloak
failure modes, and the production status and conflict UI.

## 2b. Mandatory implementation acceptance gates (Phase 81.1.2)

Recorded at owner approval. None is proven yet; each blocks acceptance of the
named phase.

| Gate | Phase | Must prove | Result |
|---|---|---|---|
| F7 | 81.3 | "Use saved version" validates image SHA-256, identity and geometry before applying the server state; a failing server state is not drawn | Core: **PASS in 81.3a** (`hydration.spec.ts` › gate F7; REPORT-81.3a §7.1). Viewer: **PASS in 81.3b** (§2g) |
| F8 | 81.3 | Unpersistable ("not saved") geometry does not silently disappear when the Series is reopened within the page lifetime | Core: **PASS in 81.3a** (`hydration.spec.ts` › gate F8; REPORT-81.3a §7.2); since 81.3a.1 shown again only on the same image (F17, §2f). Viewer: **PASS in 81.3b** (§2g) |
| F9 | 81.3 | A discarded queue is disposed: no request after discard, and a late in-flight response cannot revive it or touch dwv | Core: **PASS in 81.3a** (`queueRegistry.spec.ts` › gate F9; REPORT-81.3a §7.3); since 81.3a.1 no request is started after discard, including after token refresh and 401 recovery (F16, §2f). "Cannot touch dwv": **PASS in 81.3b** (§2g) |
| F10 | 81.2 | `kind` immutable: API refusal with no write; PostgreSQL I1 trigger and kind CHECK | **NOT RUN** (the reference model does not yet refuse at API level) → **PASS in 81.2b** (§2c) |
| PG | 81.2 | Negative SQL tests for every invariant I1–I10 (DESIGN §5.2): representation change without revision increment, revision skip/decrease, ledger consistency (owner/scope, one row per revision, created row, append-only), invalid JSON representations, identity changes, row delete, restore after purge, unauthorized purge | **NOT RUN** (needs an isolated local PostgreSQL, with owner authorization) → **PASS in 81.2b** (§2c) |

**Draft lifetime:** R6 and the F3 regressions prove that pending drafts survive
a **Series reload within the page lifetime**. Survival of a **full browser
reload** is not a requirement and is not claimed: drafts are in memory only.

## 2c. Phase 81.2b: backend requirements → real PostgreSQL evidence

These tests ran against `childbex_81_disposable`, a local, synthetic-only PostgreSQL 17.4 database, owner-authorized on 2026-12-13. They ran only through `scripts/issue81-postgres-runner.js` (REPORT-81.2b §3), with no mocks of the database, the #99 guards or the routes.

> **Corrected in 81.2c.** "No mocks" was too broad. PostgreSQL (`childbex_81_disposable`) and HTTP (a real Express server and the real `setupAPIRoutes`, Koa-style routes, #99 services and guards, over loopback) are real. **Keycloak authentication is simulated:** a fake `keycloak.protect()` builds the token content (`sub`, realm and client roles) from test headers, so token signature, expiry, issuer and the real Keycloak middleware are not exercised. The logger is mocked. The F14 tests spy on `sequelize.query` only to pause a request before its freeze check (every query still runs).

All tests are in `apps/be/src/services/annotations/annotation.integration.spec.ts`. Every negative test compares a full snapshot of the database before and after the request: annotations, ledger, images, projects, freezes and patients.

Evidence: `results/81.2b/annotation-run/` (30/30 PASS).

| Requirement | Test(s) | Result |
|---|---|---|
| Lifecycle, one ledger row per revision | lifecycle | PASS |
| No measured values, calibration or DICOM data stored | never stores measured values… | PASS |
| Strict validation (invalid JSON, missing keys, nulls, header syntax, case) | strict request validation; invalid representations and geometry (API 422 + DB CHECK, including > 8192 bytes) | PASS |
| Two projects sharing one Series | two projects sharing one physical Series | PASS |
| Two reviewers, no peer disclosure | two independent reviewers; peer and aggregate isolation | PASS |
| Wrong hierarchy (patient, Study, Series, non-member) | wrong hierarchy | PASS |
| Trusted / untrusted roles | roles | PASS |
| OD-4 archive → uniform 404, data kept, restore | archived project; archived project replay | PASS |
| F2 replay; authorization and scope before replay | idempotency and F2 replay; archived replay; two reviewers | PASS |
| OD-5/6 freeze and snapshot lock (`REVIEW_FROZEN`, `REVIEW_LOCKED`), replay during freeze | maintenance freeze; snapshot capture lock | PASS |
| Concurrency: identical and conflicting keys, edits, delete/restore races | concurrency; concurrent creates | PASS |
| Stale revisions, ABA | stale revisions and ABA | PASS |
| F1 SHA-256 mismatch, changed image | F1 image SHA-256 | PASS |
| No stored hash refused | no authoritative stored hash | PASS |
| Image identity / binding immutable | image identity and binding | PASS |
| F10 kind immutable (API + DB) | F10 | PASS |
| I1–I10 under direct SQL (I10 now DB-enforced) | PostgreSQL invariants I1–I10 | PASS |
| Tombstone retention, unauthorized purge, no purge job | retention | PASS |
| No annotation data in project reads / aggregates | peer and aggregate isolation | PASS |
| LEGACY / PROJECT_SCOPED isolation | LEGACY / PROJECT_SCOPED isolation | PASS |
| #99 patient protection | patient protection | PASS |
| Conditional rollback: empty, refusal (live, tombstone, purged), concurrency, reapply, #99 schema kept | migration 202612140000 rollback (3 tests) | PASS |
| Diagnosis of 81.2a failures | diagnosis (2 tests) | PASS |

## 2d. Phase 81.2c: review findings F11–F15 → evidence

Evidence: `results/81.2c/annotation-run/` (39/39 PASS with 81.2c); `results/81.2c/baseline-792160f/` (the same spec against the 792160f migration and service: 11 failed, 28 passed); `results/81.2c/baseline-792160f-runner/` (the 792160f runner exits 0 with a failed test). Harness: PostgreSQL (`childbex_81_disposable`) and HTTP (a real Express server and the real `setupAPIRoutes`, Koa-style routes, #99 services and guards, over loopback) are real. **Keycloak authentication is simulated:** a fake `keycloak.protect()` builds the token content (`sub`, realm and client roles) from test headers, so token signature, expiry, issuer and the real Keycloak middleware are not exercised. The logger is mocked. The F14 tests spy on `sequelize.query` only to pause a request before its freeze check (every query still runs).

| Finding | Requirement | Test(s) (`annotation.integration.spec.ts` unless named) | Against 792160f | 81.2c |
|---|---|---|---|---|
| F11 | `unchanged` with a contradicting `resultDeleted`; `restored` on a live row; creation at revision > 1; `purged` naming a wrong revision; duplicate purge; `updated`/`deleted` from a tombstone; steps out of revision order; an `unchanged` step naming an older revision; any step after a purge | F11 ledger consistency | FAIL (first case committed) | PASS |
| F11 | Valid no-ops (live and tombstone), idempotent replays and append-only history preserved | F11 (last block); lifecycle; idempotency and F2 replay; I1–I10 | — | PASS |
| F12 | The session setting alone authorizes nothing; premature purge (< 90 days); missing authorization record; record writable only by the purge role; reference/approver required; record append-only; `purged` ledger row needs the role; refusal names every missing condition | F12 purge authorization; retention | FAIL (setting alone passed the trigger) | PASS |
| F12 | Duplicate purge refused; finality after a purge (410, SQL cannot revive or touch it) | F12 (last block); retention; F11 | — | PASS (purged rows made by an owner fixture: no purge role exists in the test cluster) |
| F12 | A real authorized purge by the `childbex_annotation_purger` role | — | — | **NOT RUN**: the role is a cluster-level object outside the authorization (REPORT-81.2c §4) |
| F13 | Geometry inside the image; OD-12 label bounds (edges accepted); SOP Instance/Class UID match; multiframe, broken and missing-metadata images refused; all with an otherwise valid ledger | F13 live SQL writes | FAIL (off-image point committed) | PASS |
| F13 | A tombstone transition cannot change representation/fingerprint/calibration; a legitimate tombstone after the image changed is allowed | F13 (last blocks) | — | PASS |
| F14 | Retry looked up before the original committed, then refused by a freeze or the snapshot lock: reconciled as the replay; another reviewer still gets the uniform 404; new writes stay refused, nothing written (PUT and DELETE × freeze and lock) | F14 PUT/DELETE × freeze/snapshot lock (4 tests) | FAIL (409 REVIEW_*) | PASS |
| F14 | Retry refused while the original is still in flight: `409 MUTATION_OUTCOME_UNKNOWN`, nothing written; the kept key then replays | F14 PUT/DELETE in flight (2 tests) | FAIL (409 REVIEW_LOCKED) | PASS |
| F15 | Every Jest failure mode (nonzero exit, failed test with exit 0, unsuccessful report, suite runtime error, signal, timeout/spawn error, no report, no suite) fails the runner although the guard is clean | `issue81-postgres-runner.js --self-test` | old runner: exit 0 with 1 failed test (reproduced) | PASS |
| F15 | Cleanup (NOLOGIN) after a failed verification, a pre-launch failure and every Jest failure; cleanup failure reported with the test failure | `--self-test` (fake lock/role/spawn and a recording fake server) | — | PASS |
| F15 | One runner at a time: a second runner stops with exit 3 and changes nothing; `--check`/`--cleanup` refused during a run | `--self-test`; live: `results/81.2c/concurrent-runner-refused.txt` | — | PASS |
| F15 | Forwarded Jest arguments are allow-listed (only `--testPathPatterns=`/`--testNamePattern=` with safe characters); anything else stops before the lock | `--self-test` (21 refused forms) | — | PASS |

## 2e. Phase 81.2d: the legacy and #98/#99 PostgreSQL suites

These 15 suites were skipped in 81.2b/81.2c. Under the runner they now run in `issue81_<16 hex>` scratch schemas of `childbex_81_disposable` (`scripts/issue81-scratch-target.js`). Outside the runner their original code paths are unchanged. No assertion, timeout or test was changed.

| Suite | Tests | Branch (`results/81.2d/full-run/`) | Main baseline, same isolation (`results/81.2d/main-baseline/`) |
|---|---|---|---|
| `services/review.integration` | 67 | 65 pass, **2 fail** | 65 pass, **2 fail**: pre-existing (#99 irreversible migration `202612130000`) |
| `db/migrations.integration` | 18 | 17 pass, **1 fail** | 17 pass, **1 fail**: pre-existing (identical 53-line diff: #99's `legacy_dataset_snapshot_attributions`) |
| `services/hierarchy.integration` | 34 | PASS | PASS |
| `services/dataset-snapshot/dataset-snapshot.integration` | 25 | PASS | PASS |
| `db/backfill/dicom-metadata.integration` | 24 | PASS | PASS |
| `db/backfill/study-series.integration` | 22 | PASS | PASS |
| `services/project-read.integration` (#99) | 21 | PASS | PASS |
| `db/cleanup/duplicate-sop.integration` | 16 | PASS | PASS |
| `services/instance-dedup.integration` | 14 | PASS | PASS |
| `db/sop-unique.integration` | 11 | PASS | PASS |
| `db/backfill/review-state.integration` | 10 | PASS | PASS |
| `db/backfill/research-project.integration` (#98) | 9 | PASS | PASS |
| `db/project-archive-race.integration` (#99) | 9 | PASS | PASS |
| `db/cluster-removal.integration` | 6 | PASS | PASS |
| `db/research-project-foundation.integration` (#98) | 3 | PASS | PASS |
| **Total** | **289** | **286 pass, 3 fail** | **286 pass, 3 fail** (the same 3 tests) |

No #81 regression. The scratch-target refusals are covered by `issue81-postgres-runner.js --self-test`.

Still open: the acceptance gates F7–F9 at Viewer/browser level (81.3b; core level PASS in 81.3a, see REPORT-81.3a §7) and owner manual acceptance (81.4). The legacy `TEST_DATABASE_URL` suites and the #98/#99 disposable-database suites were **NOT RUN** against PostgreSQL in 81.2b (see REPORT-81.2b §8).

## 2f. Phase 81.3a.1: frontend core review findings F16–F19 → evidence

Review of `6f0fe8b` (81.3a). Requirement-to-test mapping of 81.3a itself: REPORT-81.3a §6.3. Tests: `apps/gui/src/modules/annotationPersistence/corrections.spec.ts` unless named. "Against 6f0fe8b": the final tests run with the 81.3a production sources and test fake restored (REPORT-81.3a.1 §5). Jest, in-memory fake of the implemented API, real transport and token refresher; no database, no browser.

| Finding | Requirement | Test(s) | Against 6f0fe8b | 81.3a.1 |
|---|---|---|---|---|
| F16 | Discard during the proactive token refresh: no fetch, though the same user stays signed in | "discard during the proactive token refresh…" | FAIL (PUT fetched after the refresh) | PASS |
| F16 | Discard during 401 recovery: no resend with the refreshed token of the same user | "discard during 401 recovery…" | FAIL (resent and committed) | PASS |
| F16 | A request already dispatched may still commit: reported as `inFlight`, never as cancelled; nothing follows it; snapshot frozen (F9) | "a request already dispatched may still commit…"; `queueRegistry.spec.ts` › F9 discard report (`inFlight`) | FAIL (no `inFlight` report) | PASS |
| F16 | Discard while hydration waits for the refresh: no list request | "discard while hydration waits…" | FAIL (GET sent) | PASS |
| F16 | The transport refuses a caller that is no longer live (`QUEUE_DISCARDED`), for writes and lists | "the transport refuses to start a request…" | FAIL (committed) | PASS |
| F17 | The encoder keeps image id, SOP identity, fingerprint and SHA-256 with unstorable geometry | "the encoder keeps the image id…" | FAIL (no binding) | PASS |
| F17 | Unchanged image reopened: the geometry comes back exactly, not clamped, never sent | "unchanged image reopened…"; `hydration.spec.ts` › gate F8 (now with the binding) | FAIL (no `notShown` report) | PASS |
| F17 | Changed bytes under the same SOP UID: not shown, kept in memory, never rebound | "changed file bytes under the same SOP UID…" | FAIL (redrawn on the other bytes) | PASS |
| F17 | Missing SHA-256 on the reopened load; another image id; another fingerprint: not shown | "the reopened load has no SHA-256…"; "another image id or another fingerprint…" | FAIL | PASS |
| F17 | No binding when drawn: never rebound to a later load | "no binding when it was drawn…" | FAIL | PASS |
| F18 | A save acknowledged during a delayed GET: the older listed revision is not drawn (the acknowledged state is) | "a save acknowledged while the GET was delayed…" | FAIL (revision 1 drawn) | PASS |
| F18 | A deletion acknowledged during a delayed GET: not resurrected | "a deletion acknowledged while the GET was delayed…" | FAIL (drawn and restored) | PASS |
| F18 | Equal revisions with contradictory representation, fingerprint or calibration basis, or live vs acknowledged deletion: fail closed, neither drawn nor adopted | "equal revisions with contradictory content…"; "a live record at the revision of an acknowledged deletion…" | FAIL | PASS |
| F18 | Adoption refused after drawing: never reported as restored (`notAdopted`) | "a record the queue refuses to adopt after drawing…" | FAIL | PASS |
| F19 | A 2xx whose current row at the applied revision differs in any one field (image id, SHA-256, fingerprint, calibration basis, representation) is malformed | "a 2xx whose current row … differs in any one field is malformed" | FAIL (fingerprint, calibration basis accepted) | PASS |
| F19 | An absent calibration basis equals the stored null (normalized) | "an absent calibration basis equals the stored null…" | PASS (control) | PASS |
| F19 | A replay whose later current row differs only in fingerprint or calibration basis is a conflict (`CHANGED_SINCE`), not acknowledged at current | "a replay whose later current row differs only…" | FAIL (acknowledged at current) | PASS |
| F19 | A replay whose later current row equals the desired state in every field is acknowledged at current | "…equals the desired state in every field…" | PASS (control) | PASS |
| F19 | The acknowledged state rebuilt from a server view keeps its calibration basis | "the acknowledged state rebuilt from a server view…" | FAIL (an equal state was resent) | PASS |
| F19 | Changing only the calibration basis is stored as an update, as the backend does | "end to end: changing only the calibration basis…" | FAIL (fake answered `unchanged`) | PASS |

Totals: 22 new tests; against 6f0fe8b 20 fail and the 2 controls pass; with 81.3a.1 all module tests pass (11 suites, 148/148). DWV integration: §2g.

## 2g. Phase 81.3b: Viewer integration → evidence

- `annotations.spec`: `ProjectReviewViewer.annotations.spec.tsx` (real Viewer and dwv 0.35.1, mock API).
- `dwvBridge.spec`: `annotationViewer/dwvBridge.spec.ts`.
- Smoke: `verify-81.3b/run.mjs`, evidence in [results/81.3b/](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/results.json).

| Requirement | Evidence | Result |
|---|---|---|
| Restore before drawing; a saved drawing comes back exactly | `annotations.spec` "restores before drawing is possible…"; smoke | PASS |
| Create, edit, move, label, note, delete, undo, redo: one write each, one id, no measured value | `annotations.spec` "saves every completed change once…"; smoke (draw, move, note, Delete, Ctrl+Z, Ctrl+Y) | PASS |
| SHA-256 of the bytes dwv decodes; at most 8 downloads at a time | `annotations.spec` "hashes what dwv decodes…"; smoke | PASS |
| Other bytes of the same instance: refused and reported | `annotations.spec` "other bytes of the same instance…" | PASS |
| F7 saved version verified before the draft is given up | `annotations.spec` "a saved version … is refused" (2); `dwvBridge.spec` "F7…" | PASS |
| Undo and redo never cross "Use saved version" | `annotations.spec` "undo does not go back past it", "redo does not bring back…"; smoke | PASS (redo: FAIL before the correction, REPORT-81.3b §4) |
| F8, F17 binding kept, never rebound | `dwvBridge.spec` "F17…" | PASS |
| F9, F16 nothing sent after a discard; a replaced load never changes the queue | `annotations.spec` "a discard sends nothing more"; `dwvBridge.spec` "a replaced or disposed load…" | PASS |
| F18 stale or not-adopted geometry is not left on screen | `annotations.spec` "an older listed revision…"; `dwvBridge.spec` "F18…" | PASS |
| A delayed list that omits an acknowledged annotation | `annotations.spec` "missing from the list…", "…deleted elsewhere since"; `omittedAcknowledged.spec.ts` | PASS |
| Same key and body for unknown outcomes (3 codes, lost response) | `annotations.spec` "unknown outcomes"; smoke | PASS |
| Series or project change, StrictMode, session change: late answers dropped or kept in their scope | `annotations.spec` "navigation", "the session changed…", "runs the same in StrictMode…" | PASS |
| Back/Forward, reload, logout and account switch with unresolved requests | `annotations.spec` "navigation", "logout and account switch"; smoke (reload, leave, logout) | PASS |
| Vote drafts keep their warning; annotations never block voting or completion | `annotations.spec` "a vote draft keeps its own warning…"; #100 suites | PASS |
| No clinical content in browser storage | `memoryOnly.spec.ts`; smoke | PASS |
| `/dwv` stays temporary, with the notice | `DWVPage.spec.tsx`; smoke | PASS |
| Full GUI suite | 6 workers: 1651/1651, one suite does not load on Windows. Default 19 workers: timeouts | PASS / **FAIL** (REPORT-81.3b §6.2) |
| GUI with the real backend; full browser and owner-guided acceptance | Phase 81.4 | **NOT RUN** |

## 2h. Phase 81.3b.1: review findings F20–F25 → evidence

- `corrections.spec`: `ProjectReviewViewer.corrections.spec.tsx` (real Viewer and dwv 0.35.1, mock API).
- `hashedDownload.spec`: `DicomViewer.hashedDownload.spec.ts`.
- Smoke and benchmark: evidence in [results/81.3b.1/](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81/results/81.3b.1).
- "Before" is the same test on `fd3b924`.

| Requirement | Evidence | Before | Now |
|---|---|---|---|
| F20 token, adapter, capabilities and generation checked before dispatch | `corrections.spec` "a token that was never registered…", "other capabilities…" | FAIL | PASS |
| F20 another adapter, or no session: nothing sent | `corrections.spec` "another adapter…", "no registered session…" | PASS | PASS |
| F20 no automatic 401 recovery or dispatch under a replaced session | `corrections.spec` "a 401 is not recovered…", "a session replaced during the token refresh…", "a later change waiting…" | FAIL | PASS |
| F20 explicit retry after a new login, same key and body | `corrections.spec` "a 401 is not recovered…" (second half) | FAIL | PASS |
| F20 late capture and logout respect ownership | `corrections.spec` "a drawing completed after…", "logging out does not continue…" | FAIL | PASS |
| F20 an ordinary token refresh does not interrupt saving | `corrections.spec` "an ordinary token refresh…" | NOT RUN | PASS |
| F21 draft and conflict survive a failed quantification, draw, removal or discard | `corrections.spec` "F21…" (5) | FAIL | PASS |
| F22 delete, undo, redo after a load became temporary send nothing | `corrections.spec` "deleting, undoing and redoing…"; smoke | FAIL | PASS |
| F22 an unknown earlier request is reconciled on its own | `corrections.spec` "an unknown request from before…" | FAIL | PASS |
| F22 no secure context, no `randomUUID` | `corrections.spec` "no secure context…"; smoke (plain http origin) | FAIL | PASS |
| F23 several annotations on one slice and on different slices | `corrections.spec` "shows each one…", "the marked one…"; smoke | FAIL | PASS |
| F23 deleted here; not showable without a jump; other Series | `corrections.spec` "deleted here…", "one that cannot be shown…", "unsaved annotations of another Series…" | FAIL | PASS |
| F24 persistence off: no request, notice, voting and viewing work | `corrections.spec` "F24…" (2); `annotationPersistence.spec.ts`; smoke with the disabled build | FAIL | PASS |
| F24 notice in the read-only project Viewer | `ProjectClinicalPages.spec.tsx` "says in the read-only Viewer…" | NOT RUN | PASS |
| F25 a stalled file or server ends the load | `hashedDownload.spec` (3); `corrections.spec` "a stalled file…", "no file ever arrives…"; benchmark | FAIL | PASS |
| F25 exact bytes, at most 8 requests, 361 files; failures, 401, abort, replacement | `hashedDownload.spec` (3); `corrections.spec` "the authorization expired…", "another Series replaces…"; benchmark | PASS | PASS |
| F25 progressive display as in #100 | Benchmark: first image 31.4 s instead of 0.8 s at 50 Mbit/s | **FAIL** | **FAIL** (owner decision, REPORT-81.3b.1 §7.3) |
| Full GUI suite, 6 workers | 1695/1695, 79/79 suites | | PASS |
| #80 and #82 browser checks | REPORT-81.3b.1 §8.3 | | PASS headless (#80: 4480/4480; #82: 102 PASS, 2 N/A); headed NOT RUN |
| GUI with the real backend; owner-guided acceptance | Phase 81.4 | | **NOT RUN** |

## 2i. Phase 81.4a: end to end

Production builds, real backend, PostgreSQL 17 and Keycloak. Evidence: [results/81.4a/](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81/results/81.4a), details in [REPORT-81.4a](REPORT-81.4a.md).

| Requirement | Evidence | Result |
|---|---|---|
| Persistence, second workstation | E2, E3 | PASS |
| Ownership and project isolation | E4, E5 | PASS |
| Conflicts and retries | E6, E7 | PASS |
| Temporary drafts, navigation | E8, E9 | PASS |
| Archived projects | E10 | PASS |
| Image identity | E11 | PASS |
| Votes, completion, browser storage, `/dwv`, logs | E12, E13, E16 | PASS |
| Token refresh, ended session | E14 | PASS; unsaved work when the session ends: **FAIL** (finding 2) |
| Logout | E15 | **FAIL**: 5 of 8 attempts ended the session (finding 1, also in #100) |
| Sign-in server answers late | E17 | **FAIL** (finding 3, also in #100) |
| Snapshots and labels identical with annotations (DESIGN §12) | `dataset-snapshot.integration.spec` "project annotations are no snapshot input…" | PASS |
| Persistence off; #83 and #100 loading unchanged | `disabled.mjs` D1–D6 | PASS (29/29) |
| #82 headed, DPR 1 and 2 | `issue-82-headed.json` | PASS (104/104) |
| #80 headed, DPR 1 and 2 | `issue-80-headed.json` | 8188/8192; 4 **FAIL** (fullscreen refused by Chrome), PASS when repeated alone |
| Owner's manual acceptance | [ACCEPTANCE-81.4](ACCEPTANCE-81.4.md) | **NOT RUN** |

## 2j. Phase 81.4b: session recovery (#114) integrated

Evidence: [results/81.4b/](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81/results/81.4b), details in [REPORT-81.4b](REPORT-81.4b.md). `recovery.spec` is `annotationViewer/sessionRecovery.spec.tsx` (22 tests; 20 fail on the merge without the integration). R and E are end-to-end scenarios with the real backend, PostgreSQL 17 and Keycloak. They replace the three FAIL results of §2i.

| Requirement | Evidence | 81.4a build | Now |
|---|---|---|---|
| Unsaved work survives the end of the session (finding 2) | `recovery.spec`; R1, E14 | FAIL | PASS |
| Unknown outcome survives and keeps its status | `recovery.spec`; R2 | FAIL | PASS |
| In flight: a late answer marks nothing saved and starts nothing | `recovery.spec`; R3 | FAIL | PASS |
| Nothing is sent by itself; Retry sends the same key and body | `recovery.spec`; R1–R4, R6 | not reachable | PASS |
| Another account sees and sends nothing; the owner can return | `recovery.spec`; R4 | not reachable | PASS |
| Confirmed discard (F9, F16) | `recovery.spec`; R5, R7 | not reachable | PASS |
| Token refresh stalls, late answer | `recovery.spec`; R6 | NOT RUN | PASS |
| A pending logout ends with its session | `recovery.spec` (2) | FAIL (merge without the integration) | PASS |
| One registration per tab, removed with its runtime | `recovery.spec` | FAIL (same) | PASS |
| Series and project navigation after recovery | R8 | NOT RUN | PASS |
| Read-only project Viewer: no annotation request | R9 | NOT RUN | PASS |
| Nothing in browser storage or cookies | R1–R4 | NOT RUN | PASS |
| Logout from a Series page (finding 1) | E15, 8 of 8 | FAIL | PASS |
| Sign-in server answers late (finding 3) | E17 | FAIL | PASS |
| Complete 81.4a matrix | E1–E17 | 73/76 | PASS (77/77) |
| Persistence off; #83 and #100 loading | D1–D6 | 29/29 | PASS (29/29 on the repeat; first run 28/29, REPORT-81.4b §5) |
| #114 matrix with the real Keycloak | `issue-114.json` | | PASS (56/56) |
| #82 headed, DPR 1 and 2 | `issue-82-headed.json` | 104/104 | PASS (104/104) |
| #80 headed, DPR 1 and 2 | `issue-80-headed.json` | 8188/8192 | PASS (8192/8192) |
| Full GUI suite, 3 workers | 83 suites | | PASS (1755/1755) |
| Annotation suites on PostgreSQL | `postgres-annotation.json` | 57/57 | PASS (57/57) |
| Full backend suite on PostgreSQL | `postgres-full.json` | | 805 PASS, 4 **FAIL**, none from this phase (REPORT-81.4b §5) |
| Owner's manual acceptance | [ACCEPTANCE-81.4](ACCEPTANCE-81.4.md) | | **NOT RUN** → **PASS in 81.4c** (§2k) |

Gates before clinical enablement, all open: #116, #117, the #80 physician wording acceptance, and F25 progressive loading. Purge stays disabled.

## 2k. Phase 81.4c: owner's manual acceptance

Details in [REPORT-81.4c](REPORT-81.4c.md). No code, test or script changed. The owner ran it on 2026-12-18 with the Phase 81.4b builds `dist/81.4b/gui-enabled`, `gui-disabled` and `be`; branch HEAD was `49d9573` (application code as in `d57ec4b`).

| Requirement | Evidence | Result |
|---|---|---|
| Owner's manual acceptance, steps 1–24 with saving on, 25–26 with saving off | [ACCEPTANCE-81.4](ACCEPTANCE-81.4.md) §3; the owner's verdict | **PASS** (26/26) |
| Messages for saving and recovery are hard to notice | Owner's observation | Not a defect of #81 and not blocking; moved to [#119](https://github.com/Rudchyk/childbex/issues/119), not implemented here |

Gates before clinical enablement, all still open: #116, #117, the #80 physician wording acceptance, and F25 progressive loading. Purge stays disabled. Saving stays off by default.

## 3. Node tests (`node --test "docs/issue-81/spike/test/*.test.mjs"`)

| File | Tests | Covers |
|---|---|---|
| `codec.test.mjs` | 7 | Strict v1 schema, bounds (OD-12 modes), notes, 2.25 tracking UID (PS3.5 §B.2 example), fingerprint, encode fails closed |
| `serverModel.test.mjs` | 25 | Auth and roles, idempotency and replay, mutation-key reuse, OCC, tombstone and restore, no resurrection, ABA, own-only, project isolation, uniform 404, image identity and content version, not-annotatable images, server-side validation, archived, maintenance freeze (+ replay), project freeze option, `imageChanged`, append-only history |
| `syncQueue.test.mjs` | 12 | Serialization and coalescing, never-sent create plus delete, network retry with the same attempt, unknown commit, change while in error, conflict (keep mine / take server), refusals (retryable vs not), user switch, adopt, deep-frozen states |
| `regressions.test.mjs` | 23 | Review findings F1–F6 (§2a). Runs against any model directory via `SPIKE81_LIB` |
| `hardening.test.mjs` | 7 | `planHydration` per-record refusals, unreadable records, duplicates, `mergeForHydration`, `classifyOutcome`, the queue registry, immutable identity fields with `checkInvariants` |

## 4. Limits of this evidence

- The "server" is an in-memory reference model, called in-page through a JSON roundtrip. There was no HTTP, Koa, Keycloak or PostgreSQL.
- Multi-tab conflicts are simulated by a direct model write (Q2, R5).
- Ambiguous HTTP failures (R3, R4) are injected in the page's transport, not produced by a real proxy or server.
- The changed-file case (R1, R2) uses a synthetic file whose pixel bytes were altered after generation; it does not exercise a real re-import (#101).
- The label-note dialog is driven through `dwv.custom.openRoiDialog`, the hook ChildBEx's #82 dialog owns, but with a stub instead of the production dialog. #82 shortcut suspension is driven through `enableShortcuts(false)`, not through the real context menu.
- Synthetic images only (CR-like, 256×256). The tests are not clinical validation.
