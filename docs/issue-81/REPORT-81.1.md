# Issue #81 Phase 81.1: architecture audit and DWV roundtrip spike (report)

**For:** independent review, then owner architecture approval.
**Branch:** `feat/81-dicom-annotation-persistence`. Base: `origin/main` `42804ce494c757fdc45f49e1599dc9002c6fd9f9`.
**State:** uncommitted, as the brief required. Only new files under `docs/issue-81/`. No production file is changed.
**Companion documents:** [DESIGN-81.md](DESIGN-81.md) (the proposal), [DECISIONS-81.md](DECISIONS-81.md) (owner decisions OD-1 … OD-18, all PENDING, plus the architecture-review clarifications), [TEST-MATRIX-81.md](TEST-MATRIX-81.md) (outcomes), [spike/README.md](spike/README.md) (how to reproduce).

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
4. **Browser driver** (`spike/spike81.mjs`): real input, both DPRs, and 77 checks with raw evidence ([results/](results/)).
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

1. **81.1a (now):** owner decisions OD-1 … OD-18 (all PENDING), plus an independent review of this design. No implementation before approval.
2. **81.2 backend:**
   - Contents: migration (two tables, triggers), routes, validation (the same rules as `validateRecord`), and real-database tests for constraints, OCC, idempotent races, own-only, scope, freezes, archived and trashed cases. The model tests can be ported one to one.
   - Prerequisites: #99's project resolver (or one shared function), and owner authorization for an isolated local PostgreSQL with a backup.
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

Run these from the repository root; see [spike/README.md](spike/README.md).

```sh
node --test "docs/issue-81/spike/test/*.test.mjs"
node docs/issue-81/spike/spike81.mjs <out>/run1 1 4392 9492
node docs/issue-81/spike/spike81.mjs <out>/run2 2 4393 9493
node docs/issue-81/spike/summarize.mjs <out>/run1/results-dpr1.json <out>/run2/results-dpr2.json <node-tests.txt>
```

Stop point: this phase ends here, for independent review and owner architecture approval.
