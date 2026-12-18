# Issue #81 Phase 81.1: architecture audit and DWV roundtrip spike (report)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**For:** independent review, then owner architecture approval.
**Branch:** `feat/81-dicom-annotation-persistence`. Base: `origin/main` `42804ce494c757fdc45f49e1599dc9002c6fd9f9`.
**State:** Phase 81.1 committed as `ebb6c9d`; the Phase 81.1.1 hardening (§8) follows it on the same branch. Only files under `docs/issue-81/`. No production file is changed.
**Companion documents:** [DESIGN-81.md](DESIGN-81.md) (the proposal), [DECISIONS-81.md](DECISIONS-81.md) (owner decisions OD-1 … OD-18, all PENDING at the time of §1–§7 and approved in Phase 81.1.2, §9; plus the architecture-review clarifications), [TEST-MATRIX-81.md](TEST-MATRIX-81.md) (outcomes), [spike/README.md](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/README.md) (how to reproduce).

## 1. Outcome

**Persistence is feasible on the installed dwv 0.35.1, through public APIs only, with no patching.** The spike proved each part on real dwv in a browser, with real mouse and keyboard, synthetic DICOM, and the production #80 modules:

- **Geometry:** Ruler and Rectangle geometry, label expression (with notes), label position, colour and image binding survive a full reload bit-for-bit.
- **Measurements:** never stored. dwv recomputes them on restore, and they are shown only through the production #80 policy. They equal an independent oracle for anisotropic and isotropic spacing.
- **Restore:** adds no undo history and triggers no autosave. It is exact under DPR 1 and 2, zoom, pan, container resize, out-of-order arrival and partial loads. It is never duplicated, and stale callbacks are dropped.
- **Persistence boundaries:** every completed command (create, anchor edit, move, label move, label text, Delete, undo, redo) is a boundary. Previews and in-progress drags never are.
- **Fail closed:** identity, fingerprint, frame, schema and bounds problems all fail closed, per record.

**Results:**
- Browser suite: **77/77 PASS at DPR 1 and 77/77 PASS at DPR 2.** It was stable across four full runs.
- Node tests for the codec, the save queue and the reference API model: **44/44 PASS.**

**Not done in 81.1, by scope:**
- PostgreSQL, real HTTP and Keycloak, production GUI code, the public `/dwv` notice, navigation and logout guards, and owner manual acceptance.

These are NOT RUN, and assigned to later phases ([TEST-MATRIX-81.md](TEST-MATRIX-81.md) §1).

## 2. Scope compliance

| Constraint | Status |
|---|---|
| Phase 81.1 only; no production runtime changes | Kept. `git status` shows only untracked `docs/issue-81/**`, and `git diff` is empty. |
| No migrations or database mutations | Kept. No database was used. The schema is a proposal in DESIGN §5. |
| No real patient data | Kept. Synthetic DICOM only (`SYNTHETIC^PHANTOM`, test UID root `1.2.826.0.1.3680043.10.9999`), generated at run time outside the repository. `summarize.mjs` refuses to copy paths or patient identifiers. |
| No dependency upgrades | Kept. The installed `node_modules` is used read-only; dwv is served unmodified. |
| No Docker, GitHub Actions or Codex | Kept. `gh` was used only to read issue titles and the #81 body. |
| No commit, push, PR, merge or deployment | Kept. |
| #80 physician wording acceptance | Unchanged. It is still a clinical release gate. |

## 3. What was done

1. **Specifications read:** #81 (body, audit, sequencing), #80 acceptance and report, #82, #97/#98 (migrations and models) and #83. Issue titles were also checked for #84 and #85. The #99, #100 and #101 bodies were read for the dependency correction.
2. **dwv 0.35.1 inspection:** the installed package and its source map, plus an exploration probe (`spike/probe81.mjs`) run in the browser. Findings are in DESIGN §2 (W1–W9).
3. **Spike prototypes** (`spike/lib/`):
   - a strict v1 codec;
   - a dwv bridge (boundaries, hydration, stale guard);
   - a per-annotation save queue (OCC, idempotency, unknown commit, conflict, user switch);
   - an executable reference model of the proposed API rules.
4. **Browser driver** (`spike/spike81.mjs`): real input, both DPRs, and 77 checks with raw evidence ([results/](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81/results)).
5. **Backend and GUI re-audit** (§5).
6. **Design, decisions, test matrix:** the companion documents.

## 4. Findings

### 4.1 dwv (details: DESIGN §2)

| ID | Finding | Handling |
|---|---|---|
| W1 | Completed user changes all pass through the undo stack. `undoadd` and `undo` fire before the command runs. | Capture in a microtask after the command (F1–F8). |
| W2 | `DrawLayer.setAnnotationGroup` pushes undo entries for existing annotations. | Hydrate into an empty draw layer with `DrawController#addAnnotation` (H1–H4). |
| W3 | Annotation-group meta and `toDicom` SR output contain PatientName and PatientID (probe). | Never store groups or SRs. Store the minimal v1 object only. |
| W4 | `Line` is not exported. | Decode through the public `AnnotationGroupFactory` from a transient SR with no patient attributes, then verify the result field by field. |
| W5 | `trackingUid` collides across sessions. | Use a UUID `id`, with `2.25.<uuid>` as the tracking UID (A8). |
| W8 | `checkElements` throws without `ImplementationClassUID`. The SR label position is returned as strings. | Handled in the codec and guarded by its exact-match check. Discovered during this spike. |
| W9 | dwv fires `dataadd` for annotation data, under a new data id. | Production `isStaleLoadEvent` already ignores it. In the spike page, the missing filter made #80 `verifyVolume` report `incompleteLoad`, so every readout was "unavailable" until the filter was mirrored. **Keep this with a regression test** (R3). |

### 4.2 Defects found and fixed in the prototypes during the spike

These are worth carrying into production review.

- **Save queue:** `retry` re-sent an attempt that had been refused or never sent. That could resend a superseded state, for example a create after the user had already deleted the annotation. **Fixed:** only an unknown-outcome (network) attempt is retried as-is; everything else is rebuilt from the current desired state (`syncQueue.test`: "created and deleted before the server saw it", "maintenance freeze").
- **Bridge:** an id listed twice in one server response was restored once, but reported as refused and never adopted by the queue. **Fixed:** an id listed twice is refused in every copy (fail closed) (E2).

### 4.3 Backend re-audit

**Identity and roles:**
- `getAuthorizedReviewer` (`apps/be/src/api/v1/lib/review.helpers.ts:49`) derives the user from the token `sub`. It accepts reviewer roles from the realm **or from any client** in `resource_access` (`tokenRoles`, line 32).
- The annotation API should reuse that server-derived identity, with its own role set: `doctor`, `principle` (OD-2).
- Owner check recommended: whether roles from any client, rather than only the ChildBEx client, is intended. For annotations this is OD-17 (PENDING; proposal: realm plus the ChildBEx client only).

**Reads:**
- Patient, study, series and file reads only require authentication; they check no role.
- Annotation reads must check roles (DESIGN §9). Existing reads are not widened.

**Hierarchy:**
- Studies and series cascade from the patient (`202609291200-study-series.ts`).
- `patients_images.seriesId` is `ON DELETE NO ACTION`.
- #98 adds `project_series` with RESTRICT FKs and a no-detach trigger, plus `patients_images_series_id_id_unique` for composite FKs (`202612030000-research-project-foundation.ts`).
- Annotation FKs can follow the same pattern. They add no new blocking to patient deletion, which #98 already blocks for project Series (OD-8).

**Image identity:** the SOP UIDs, SOP Class, rows, columns, frames and `fileSha256` columns are all nullable. Writes must refuse incomplete identity (`IMAGE_NOT_ANNOTATABLE`).

**Series API binding:**
- The Series API does not return `sopInstanceUid`.
- The client binds by the image id it requested the file with (`SeriesImages.tsx` items mapping) plus the UID decoded from the file. The server cross-checks the UID.

**Lifecycle:**
- Projects are `ACTIVE` or `ARCHIVED`. There is no per-project dataset-freeze column yet, so it is needed only if OD-7 blocks.
- `ReviewFreeze` (global) and the snapshot advisory lock exist (`withReviewFreezeGuard`). The proposal respects the former (OD-5) and not the latter (OD-6).
- Patient trash and delete need `dashboard:admin`. Trashed patients must make annotation routes return 404 (`patients.api.routes.ts`, `destroyPatient`).

**Project context:** there is no project-scoped API yet (#99 open). The private viewer route has no project id yet (#100). 81.2 depends on #99 and 81.3b on #100; #101 is not a prerequisite (DECISIONS §1). This is a hard prerequisite for enabling persistence (DECISIONS: sequencing).

**#85:** no interaction while annotations are own-only (OD-13).

### 4.4 GUI audit

- **Router:** `createBrowserRouter` (react-router 6.29) is in use, so `useBlocker` is available for unsaved changes. Only the archive upload uses `beforeunload` today.
- **Logout:** goes through `keycloak.logout`, which needs a flush and confirm step (DESIGN §8.5).
- **Public `/dwv`:** `DWVPage` → `DicomViewer isClean`. Persistence must never be constructed there (DESIGN §11).
- **#82:** the label dialog is the `custom.openRoiDialog` hook owned by the #82 dialog. Its `onSave` is an undo command, so it is a persistence boundary (A4). Suspended shortcuts change and save nothing (G1, G2).

## 5. Risks

| ID | Risk | Mitigation |
|---|---|---|
| R1 | Restore depends on dwv's SR import path (no exported `Line`). | Exact-match verification per record; failures refuse instead of degrading. |
| R2 | A dwv upgrade could change command names, event order, SR parsing or coordinates. | Make `spike81.mjs`, ported into the GUI browser regressions, a mandatory gate for any dwv change. |
| R3 | `dataadd` for annotation data could corrupt #80 load accounting if `isStaleLoadEvent` is ever weakened. | Regression test in 81.3. |
| R4 | Drawing before hydration finishes would be dropped (the bridge ignores boundaries before hydration). | Gate the Draw tool until restore is complete (OD-14). |
| R5 | Free-text notes may contain identifiers. | Limit, no logging, UI hint (OD-16). Minimal history without snapshots (OD-10). |
| R6 | An unsaved draft is lost on a forced tab close. | Route and tab guards. In-memory only (no browser storage of medical data, by requirement). |
| R7 | The spike's server is a model, not PostgreSQL. | 81.2 must re-prove the semantics with real constraints and concurrency on an isolated local database. |

## 6. Recommended phase changes

1. **81.1a:** owner decisions OD-1 … OD-18 (PENDING at the time; approved in 81.1.2, §9), plus an independent review of this design. No implementation before approval.
2. **81.2 backend:**
   - Contents: migration (two tables, triggers), routes, validation (the same rules as `validateRecord`), and real-database tests for constraints, OCC, idempotent races, own-only, scope, freezes, archived and trashed cases. The model tests can be ported one to one.
   - Prerequisites: the accepted #99 project resolver (the earlier "or one shared function" option is withdrawn, §9.4), and owner authorization for an isolated local PostgreSQL with a backup.
3. **81.3 GUI**, split for reviewability:
   - **81.3a:** TypeScript codec, bridge and queue, as pure modules with unit tests.
   - **81.3b:** viewer integration, status UI, conflict UI, navigation and logout guards, the `/dwv` temporary notice, and no-storage tests.
   - Prerequisite: the project-aware Viewer and project id in the route (#100), on top of #99.
4. **81.4 regressions and acceptance:**
   - Port the spike's browser checks into the repository's DWV regressions, as the dwv upgrade gate.
   - Add non-interference checks: votes, completion, snapshots and labels unchanged.
   - Owner-headed manual acceptance with local backend and Keycloak and de-identified data: reload, re-login, another workstation.
5. **Out of #81:** multi-frame annotations and any sharing or visibility beyond own-only. Each would be a separate issue with its own decisions.
6. **Unchanged:** the #80 physician wording acceptance remains a clinical release gate.

## 7. Reproduce

The spike is archived: run these from the root of a checkout of the tag `issue-81-evidence` (for example `git worktree add ../childbex-issue-81-evidence issue-81-evidence`); see [spike/README.md](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/README.md).

```sh
node --test "docs/issue-81/spike/test/*.test.mjs"
node docs/issue-81/spike/spike81.mjs <out>/run1 1 4392 9492
node docs/issue-81/spike/spike81.mjs <out>/run2 2 4393 9493
node docs/issue-81/spike/regress.mjs <out>/reg
node docs/issue-81/spike/summarize.mjs <out>/run1/results-dpr1.json <out>/run2/results-dpr2.json <node-tests.txt> <out>/reg
```

Stop point: this phase ends here, for independent review and owner architecture approval.

## 8. Phase 81.1.1: architecture hardening after independent review

The independent review of `ebb6c9d` confirmed technical feasibility but
withheld architecture approval for 81.2 pending six corrections (F1–F6).
This section records what changed. Scope was unchanged: `docs/issue-81/` only,
synthetic data only, no production code, migrations, Docker, deployment, PR
or merge. Phase 81.2 is **not** started.

### 8.1 Findings and corrections

| Finding | Correction (design) | Model changes |
|---|---|---|
| **F1** Bind annotations to the DICOM content version | Each row stores `imageSha256` (= `patients_images."fileSha256"`), fixed at create and immutable. Create, update and restore must send the hash of the displayed bytes: a mismatch is `409 IMAGE_VERSION_MISMATCH`; a row whose image file changed is `409 IMAGE_CHANGED`; images without a stored hash are not annotatable. The write takes `FOR SHARE` on the image row. The header fingerprint is descriptive only. (DESIGN §4, §6) | `serverModel`, `codec` (`isSha256`), `hydration` (`imageVersionMismatch`, `imageChanged`), page hashes fetched bytes |
| **F2** Precise replay semantics | A 2xx body is `{id, revision, deleted, action, replayed, current}`: `revision` is the one **this** mutation applied, `current` the row now. The client acknowledges only the applied revision; if `current` moved on and differs from the desired state it reports `conflict` (`CHANGED_SINCE`). (DESIGN §7.2, §7.4) | `serverModel`, `syncQueue` |
| **F3** Unknown commits survive session changes | Outcomes are classed committed / not committed / unknown; only a listed set of refusals proves non-commit (`apiContract.mjs`). An unknown attempt is kept with its original scope, resent first, and survives "blocked", account switches and new loads. One queue per (subject, project, patient, Series) lives for the page. Hydration never overwrites a pending draft; `adopt` refuses non-clean entries. (DESIGN §7.3, §8.1–8.5) | `syncQueue` (registry), `hydration` (`mergeForHydration`), `spikeApi` |
| **F4** Independent restore; undo after resolution | Each record is validated and rebuilt on its own (`planHydration`, per-record `try/catch`); a bad id, an unreadable record or a dwv mismatch refuses only that record. After "take server", undo/redo of a command older than the resolution is refused before dwv runs it (key gate on `defaultOnKeydown`); "keep mine" sets no barrier. Unpersistable edits get the explicit `notSaved` state (OD-14). (DESIGN §7.5, §8.2–8.4) | `dwvBridge`, `hydration`, `syncQueue` (`markUnpersistable`), page key gate |
| **F5** PostgreSQL invariants, ledger, retention | Invariants I1–I10 (immutable identity fields, revision/history/ledger in one transaction, monotonic revisions, tombstone rules, purge rules). The ledger keeps owner, scope, a request **digest** and the applied outcome, never the representation or notes. Purge is a separately authorized procedure (dedicated role, transaction flag, dry run, batches, recorded approval, backup); restore after purge is `410 ANNOTATION_PURGED`. (DESIGN §5.1, §5.2, §10) | `serverModel` (`checkInvariants`, sealed identity fields, `purge`) |
| **F6** Uniform 404 | A foreign id, the author's id in another scope, and a mutation key replayed from another user or scope all answer the same `404 NOT_FOUND`. The scope check is the future #99 resolver, reused, not duplicated. (DESIGN §6, §9) | `serverModel` |

### 8.2 Owner decisions

The reviewer's recommendations are recorded in [DECISIONS-81.md](DECISIONS-81.md)
for **OD-12** (refuse measurement geometry outside the image, never clamp),
**OD-14** (explicit temporary unsaved mode), **OD-15** (authoritative image
identity) and **OD-18** (safe replay reconciliation). The model uses them as
the proposal so that they can be tested. **All decisions OD-1 … OD-18 remain
PENDING** until the owner approves them explicitly.

### 8.3 Existing assertions changed on purpose

| File | Test | Was | Now | Why |
|---|---|---|---|---|
| `serverModel.test.mjs` | idempotent create | `b.replayed` | `b.body.replayed` | The replay flag is part of the response body (F2) |
| `serverModel.test.mjs` | delete → tombstone | `d.body.representation` | `d.body.current.representation` | Row state is under `current` (F2) |
| `serverModel.test.mjs` | own-only | `ID_UNAVAILABLE` | `NOT_FOUND` | Uniform 404 (F6) |
| `serverModel.test.mjs` | project isolation | `SCOPE_MISMATCH` | status `404` (request now carries `imageSha256`) | Uniform 404 (F6); hash required (F1) |
| `serverModel.test.mjs` | never moves to another image | `SCOPE_MISMATCH` | `IMAGE_BINDING_IMMUTABLE` | Own row, same scope: a named refusal |
| `serverModel.test.mjs` | fingerprint returned | `body.imageFingerprint` | `body.current.imageFingerprint` | Row state is under `current` (F2) |
| `codec.test.mjs` | bounds | one image size outside allowed | points must lie on the image; old tolerance tested as the `'tolerateOutside'` option | OD-12 proposal now follows the reviewer |

The test fixtures also send `imageSha256` with each write. No assertion was
removed or weakened.

### 8.4 Evidence

- **Node:** 74/74 PASS (44 existing, 23 review regressions, 7 hardening tests): `results/node-tests.txt`.
- **Regressions against the 81.1 baseline** (`spike/regress.mjs`, modules extracted read-only from `ebb6c9d`): every finding is demonstrated on the baseline (21 of 23 tests fail there, each for the reason the finding describes; the 2 "(guard)" tests pass on both) and all 23 pass on the corrected models: `results/regressions-*.txt`, `results/regressions.json`. Among them is the reviewer's ghost case (unknown create → account switch → local delete reported as saved).
- **Browser:** 88/88 PASS at DPR 1 and at DPR 2 (77 earlier checks plus R1-keep, R1-refresh, R2–R10), each run twice: [results/SUMMARY.md](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/SUMMARY.md).
- Details: [TEST-MATRIX-81.md](TEST-MATRIX-81.md) §2a.

### 8.5 Remaining risks and limits

| ID | Risk | Mitigation |
|---|---|---|
| R8 | I1–I10 are modelled in JavaScript, not yet enforced by PostgreSQL triggers and constraints. | 81.2 ports `checkInvariants` cases to real-database tests on an isolated local database (owner authorization). |
| R9 | `patients_images."fileSha256"` is nullable: images without a stored hash are not annotatable. | Backfill question for #99/#101; refusing is the safe default. |
| R10 | The undo barrier relies on dwv command names and undo-stack event order (0.35.1). | Part of the dwv upgrade gate (risk R2 in §5). |
| R11 | Failure injection is in-page; real proxies may produce other ambiguous responses. | Everything not proven "not committed" is unknown and kept (§8.1 F3); 81.2/81.3b re-test with real HTTP. |
| R12 | A kept unknown attempt for another account is only resent when that account returns. | The guard lists it; discarding it is an explicit user action (DESIGN §8.5). |

### 8.6 Unchanged

- Sequencing: **81.2** (backend) depends on #99; **81.3b** (viewer integration) depends on #100; #101 is not a prerequisite.
- The #80 physician wording acceptance remains a clinical release gate.
- Reproduce as in §7, plus `node docs/issue-81/spike/regress.mjs <out>/reg`, and pass `<out>/reg` as the fourth argument to `summarize.mjs`.

Stop point: Phase 81.1.1 ended here, for independent review (accepted; see §9).

## 9. Phase 81.1.2: owner architecture approval

The independent architecture review of Phase 81.1.1 (`94f7e18`) was accepted.
**The owner explicitly approved every recommended default, OD-1 … OD-18**,
including the 81.1.1 reviewer recommendations for OD-12, OD-14, OD-15 and
OD-18, and **N = 90 days** for tombstone representation retention (OD-9).
Phase 81.1.2 is documentation only: no code, model, test or result changed.

### 9.1 What changed in the documents

| Document | Change |
|---|---|
| [DECISIONS-81.md](DECISIONS-81.md) | Status APPROVED; table column "Approved default"; N = 90; PENDING markers replaced; new section "Mandatory implementation acceptance gates" (F7–F10 and the 81.2 PostgreSQL negative tests); draft lifetime clarified; sequencing restated as dependency gates. |
| [DESIGN-81.md](DESIGN-81.md) | Status approved architecture; OD markers approved; `kind` named under I1 (F10); draft lifetime clarified in §7.3, §8.1, §8.5; new §14 acceptance gates. |
| [TEST-MATRIX-81.md](TEST-MATRIX-81.md) | AC13 decisions part approved; new §2b listing every gate as NOT RUN, with the phase that must prove it. |
| This report | This section. |

### 9.2 Mandatory implementation acceptance gates

| Gate | Phase | Requirement |
|---|---|---|
| F7 | 81.3 | "Use saved version" validates the image SHA-256, identity and geometry before applying the server state. |
| F8 | 81.3 | Unpersistable local geometry does not silently disappear when the Series is reopened. |
| F9 | 81.3 | Explicitly discarded queues are disposed and send nothing more, including after late in-flight responses. |
| F10 | 81.2 | Annotation `kind` is immutable at the API and PostgreSQL levels. |
| PG | 81.2 | Every PostgreSQL invariant (DESIGN §5.2) is proven by negative tests, including a representation change without a revision increment, ledger consistency and invalid JSON representations. |

F10 is new work: the 81.1.1 reference model refuses a kind change only in the
proposed PostgreSQL schema, not at its API level.

### 9.3 Clarification: lifetime of pending drafts

Pending drafts and unknown attempts survive **Series reloads within the page
lifetime** (the queue registry lives above the viewer). They do **not** survive
a **full browser reload**, tab close or crash, because medical drafts are kept
in memory only and never in browser storage. The R6 browser check covers a
Series reload, not a browser reload.

### 9.4 Gates that remain

- **81.2** depends on the accepted **#99** project resolver.
- **81.3b** depends on **#100**.
- **#101** is not a prerequisite.
- The **#80 physician wording acceptance** remains a mandatory clinical release gate.
- Owner manual acceptance (81.4) is still required.

Phase 81.2 is **not** started. No production code, migration, PR, merge or
deployment.

Stop point: Phase 81.1.2 ends here, for independent review.
