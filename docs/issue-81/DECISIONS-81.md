# Issue #81: owner decisions (approved)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Status: APPROVED.** After the independent architecture review of Phase
81.1.1 was accepted, the owner explicitly approved **every recommended default,
OD-1 … OD-18**, recorded on 2026-12-11 (Phase 81.1.2). This includes:

- the reviewer recommendations recorded in 81.1.1 for OD-12 (refuse
  out-of-image measurement geometry, no clamping), OD-14 (explicit temporary
  unsaved mode), OD-15 (authoritative image identity) and OD-18 (safe replay
  reconciliation);
- **N = 90 days** for the retention of a tombstone's representation (OD-9).

The approved default of each decision is the one in the table below and in
[DESIGN-81.md](DESIGN-81.md). The alternatives column is kept as the record of
what was considered; none of the alternatives is chosen. Changing a decision
later needs a new explicit owner decision.

Approval covers the architecture. It does not start Phase 81.2, does not
authorize a migration on any database, and does not lift the dependency and
acceptance gates below ("Mandatory implementation acceptance gates",
"Sequencing").

The physician wording acceptance in #80 (D5/E6 of
`docs/issue-80/REPORT-80.3.md`) is **not** decided here. It remains a
**mandatory clinical release gate** for anything that shows restored measurements.

## Owner adjustments after the #99 merge (Phase 81.2b, 2026-12-13)

Phase 81.2a found that three approved defaults conflict with the merged #99
contract (REPORT-81.2a.md §3). The owner decided to **follow #99** and approved
the 81.2a implementation choices. These adjustments **supersede** the rows
marked below. The 2026-12-11 text stays in the table as the historical record.

| ID | Adjusted decision (owner, 2026-12-13) | Replaces |
|---|---|---|
| **OD-4** | **Archived project → uniform `404`** for annotation reads and writes, exactly like every #99 clinical route (no annotation-specific bypass of the project resolver). Annotations and their mutation history are **kept** unchanged while the project is archived; **restoring** the project makes them accessible again. A committed request is not replayed while the project is archived (the replay runs after the current scope checks). | "Read-only: list and show work, writes 409 `PROJECT_ARCHIVED`" |
| **OD-5** | The #99 freeze guard is reused as it is: during a maintenance freeze, new mutations are refused with **`409 REVIEW_FROZEN`** (not `MAINTENANCE_FROZEN`). Retryable by the future GUI; unsaved annotations stay available locally. Already committed idempotent requests are still **replayed** (after the current authorization and scope checks) without another write. | code `MAINTENANCE_FROZEN` |
| **OD-6** | Annotation mutations take the **shared #99 freeze/snapshot advisory lock** like every clinical write: while a snapshot capture (or other exclusive maintenance) holds it, new mutations get **`409 REVIEW_LOCKED`**, retryable. No separate snapshot lock is introduced, no mutation bypasses the shared guard, and #99 protections are not weakened. Replays are answered as for OD-5. | "No: annotation writes do not take the snapshot-capture lock" |
| OD-7 | **Unchanged:** a future project dataset freeze does not itself prohibit personal annotations. | — |
| Routes | Mutation routes include `studyId` (`…/patients/:patientId/studies/:studyId/series/:seriesId/annotations/:annotationId`), consistent with #99 writes. The list route is `…/patients/:patientId/series/:seriesId/annotations`. | DESIGN §6 paths without `studyId` |
| Tables | The `project_` naming convention: `project_image_annotations`, `project_image_annotation_mutations`. | `image_annotations`, `image_annotation_mutations` |
| Hash | The image SHA-256 is exposed **only** in authorized annotation responses (the caller's own annotations, after the #99 role and scope checks). #99 read responses stay without file hashes. | — |
| No hash | Annotation mutations are **refused** for images without an authoritative stored hash (`422 IMAGE_NOT_ANNOTATABLE`), including edits and restores of an annotation whose image later lost its hash (a delete stays possible). | — |
| Rollback | The migration's `down` is allowed **only while both tables are empty** (no live row, tombstone, purged row or ledger row). The check and the removal happen atomically under ACCESS EXCLUSIVE locks; only the migration's own objects are dropped by name (no CASCADE); a refused rollback changes nothing. | DESIGN §13 "no down" |

All other decisions (OD-1 … OD-3, OD-7 … OD-18, OD-9 = 90 days) are unchanged.
The client contract in 81.3 must treat `REVIEW_FROZEN` and `REVIEW_LOCKED` as
**not committed, retryable** (`NOT_COMMITTED_CODES`).

**Phase 81.2c (review corrections, no new owner decision; REPORT-81.2c.md):**
`409 MUTATION_OUTCOME_UNKNOWN` is a new **unknown-outcome** code: the client keeps the
same key and body and retries (DESIGN §6, §7.3). The purge procedure needs the role
`childbex_annotation_purger`, 90-day retention and a recorded authorization; until an
owner authorizes that role (and a non-owner runtime role), every purge fails closed
(DESIGN §10.3). This implements OD-9 and §5 below without changing them.

**Phase 81.2d (owner GO, 2026-12-14): client contract for 81.3 and purge gates.**
- **Supersedes the 81.2b sentence above:** `409 REVIEW_FROZEN`, `409 REVIEW_LOCKED` and `409 MUTATION_OUTCOME_UNKNOWN` must all **retain the original idempotency key and the identical request body**. The client retries that same attempt later; it never rebuilds it under a new key. `REVIEW_FROZEN` and `REVIEW_LOCKED` therefore leave `NOT_COMMITTED_CODES` in the 81.3 client contract (`spike/lib/apiContract.mjs` is updated in 81.3, not here). Rationale: a refusal at the freeze guard proves only that *this* request wrote nothing; an earlier request with the same key may still commit (REPORT-81.2c R2).
- **Physical purge stays disabled** (it fails closed: no `childbex_annotation_purger` role exists). Before any purge is enabled, these gates must be met (DESIGN §10.3): revision-bound authorization; retention timestamp integrity; defined DELETE behaviour after a purge; a real authorized purge test; and separation of a non-owner application role.

| ID | Question | Approved default (owner, 2026-12-11) | Alternatives considered (not chosen) |
|---|---|---|---|
| OD-1 | Who sees and edits an annotation? | **Own only:** the author lists, reads and edits their own annotations. Others get 404. | (a) Read-only for colleagues in the same project. This needs a visibility column, list filters, author display (OD-11) and a #85 blind-review rule (OD-13). (b) Admin read access: same, plus an audit of reads. Both need product and privacy approval. |
| OD-2 | Which roles may annotate? | **`doctor`, `principle`** (#84). `admin` is excluded, consistent with #97 (admin does not vote). | Include `admin`: one constant changes. This is not recommended, because admin is an administrative role. |
| OD-3 | Are annotations scoped to a project? | **Yes:** the key is (project, Series, image). The same physical Series in two projects has independent annotations. The FK is to `project_series`, as in #98. | Global per image (no project): simpler, but it leaks one project's work into another project's context and conflicts with #97/#99 isolation. |
| OD-4 | Archived project | **Superseded 2026-12-13 (81.2b, see above): uniform 404.** Originally: **Read-only:** list and show work, writes return 409 `PROJECT_ARCHIVED`. | Hidden entirely, or still writable. |
| OD-5 | Global maintenance freeze (`ReviewFreeze`) | **Adjusted 2026-12-13 (81.2b, see above): code `REVIEW_FROZEN`.** Originally: **Writes are refused** (409 `MAINTENANCE_FROZEN`, shown as "saving paused", retryable). Idempotent replays are still answered. | Allow writes: annotations do not affect review data, but the freeze is used for migrations and backfills. |
| OD-6 | Does an annotation write take the snapshot-capture advisory lock (`REVIEW_LOCKED`)? | **Superseded 2026-12-13 (81.2b, see above): yes, the shared #99 lock (`REVIEW_LOCKED`).** Originally: **No.** Annotations are not snapshot input, so there is no lock contention with snapshot capture. | Yes: annotation saves would wait or fail during snapshot capture for no data reason. |
| OD-7 | Project dataset freeze | **Writes allowed:** annotations are working notes, not dataset labels (`projectFreezeBlocksAnnotations: false`). | Block (409 `PROJECT_FROZEN`): one option in the model. Choose this if the owner wants frozen projects to be immutable as a whole. |
| OD-8 | Patient deletion | **Trash:** annotation routes return 404, and rows are kept and come back if the patient is restored. **Hard delete:** `ON DELETE RESTRICT`. #98 already blocks hard deletion of project Series, and annotations follow the future project purge procedure. **No CASCADE.** | CASCADE from `patients_images`: silent loss of clinical work, and inconsistent with #98. Not recommended. |
| OD-9 | Retention of deleted annotations | **Keep tombstones** (id, owner, revision, timestamps) and the history for as long as the patient exists. Keep the representation of a tombstone for **N = 90 days** (approved), then a separately authorized purge sets it to NULL. | Keep the representation forever (simplest, maximal audit). Or purge immediately (this breaks undo after reload and audit). |
| OD-10 | History content | **Minimal:** actor, action, revisions, mutation key, request hash, status, time. No representation snapshots, so free text is not duplicated. | Full before/after snapshots: stronger audit, more sensitive text stored twice. |
| OD-11 | Author display | **Nothing is displayed** (own-only). The owner is stored as the token `sub`, never a name. | If OD-1 changes: show a display name resolved at read time, never stored per row. |
| OD-12 | Geometry outside the image | **Approved (reviewer recommendation, 81.1.1): refuse measurement geometry outside the image, with no silent clamping.** Every shape point must lie in [0, columns] × [0, rows] (codec `LIMITS.geometry = 'insideImage'`, now the proposal used by the model). A drawing that dwv allowed outside the image is kept on screen in the explicit **"not saved"** state (OD-14) and is never altered. Only the label position may lie up to one image size outside. | (a) The previous proposal: tolerate points up to one image size outside (`'tolerateOutside'`, still an option in the codec). (b) Clamp to the image: changes the physician's drawing silently. Not recommended by the reviewer. |
| OD-13 | #85 blind review | **No interaction under OD-1 (own-only).** Annotations are never part of votes, aggregates, statistics, exports or snapshots, and are not copied when a project is cloned or a Series is linked into another project. | If sharing is ever enabled, colleagues' annotations must stay hidden during a blind-review window, as #85 defines. Whether a reviewer's **own** annotations from project A may be shown on the same physical Series in project B is a #85 policy question; the default (OD-3) is no. |
| OD-14 | Drawing before restore, and on loads that cannot be persisted | **The Draw tool is disabled** until restore has finished. On loads that #80 did not verify (partial, multi-frame, inconsistent), drawing is allowed but marked **"not saved"**. **Approved (reviewer recommendation, 81.1.1): an explicit temporary unsaved mode.** Anything that cannot be persisted (unverified load, unknown image or content version, geometry outside the image under OD-12) gets the per-annotation status `notSaved`, is never queued or retried, keeps the page's "unsaved changes" guard active, and is shown as such until the user discards it or the page is left. | Allow drawing during loading, with a queued restore merge. This is more complex, and the spike shows boundaries before hydration are dropped. |
| OD-15 | Image identity and calibration provenance | **Approved (reviewer recommendation, 81.1.1): authoritative image identity.** Each annotation is bound immutably to the image's content version, `imageSha256` = the stored `patients_images."fileSha256"` (DESIGN §4). Create, update and restore require the client to send the hash of the bytes it displayed; the server refuses a mismatch (`409 IMAGE_VERSION_MISMATCH`) or a changed file under an unchanged SOP Instance UID (`409 IMAGE_CHANGED`), and images without a stored hash are not annotatable. The header **fingerprint** and the `calibrationBasis` column are **descriptive only**, for audit. Values are always recomputed under #80. | (a) Fingerprint only, as in the 81.1 proposal: does not detect changed pixel data with identical headers. (b) Omit `calibrationBasis`. |
| OD-16 | Label notes (free text) | **Up to 1000 characters**, with line breaks allowed and other control characters refused. A UI hint: "do not enter patient identifiers". Notes are never logged. | Shorter limit, or notes disabled for MVP (only `{length}`/`{surface}`). |
| OD-17 | Where are annotation roles read from? | **The ChildBEx client and the realm only:** `realm_access.roles` plus `resource_access[KEYCLOAK_CLIENT].roles`. A `doctor` role granted on another Keycloak client does not authorize annotation. | (a) Reuse the review rule `tokenRoles` as it is today (realm plus **every** client in the token), for consistency with voting. (b) Restrict both review and annotation to the ChildBEx client: this changes #76/#83 review authorization and needs its own issue. |
| OD-18 | Retention of the idempotency ledger | **Kept for as long as the annotation row** (it doubles as the history, OD-10). The ledger stores only owner, scope, a SHA-256 **digest** of the request, the status and the applied outcome (revision, deleted, action), never the representation or the note text. **Approved (reviewer recommendation, 81.1.1): safe replay reconciliation.** A replay returns the **originally applied** revision and outcome, plus the row's `current` view as a separate field (DESIGN §7.2). The client acknowledges only the applied revision and never treats a newer current revision as its own; if the row changed since, it reports a `CHANGED_SINCE` conflict and the user chooses. A replay outside the owner's scope is a uniform `404`. | Expire ledger rows after a window (for example 30 days): a retry after expiry is then treated as a new request and decided by OCC, which is still safe but loses the exact replay. |

## Clarifications for the architecture review

These clarifications were requested when the Phase 81.1 results were accepted
for independent review. Every policy point here refers back to a decision
above; since Phase 81.1.2 those decisions are approved.

### 1. Dependencies: #99 and #100, not #101

The dependency chain in the Epic is #98 (schema, merged) → #99 (backend
isolation) → #100 (project-aware Viewer) → #101 (import into a project).
The earlier draft of this document named "#99/#101". That was wrong: #81 depends on **#99 and #100**.

| Dependency | What #81 needs from it | Phase that waits for it |
|---|---|---|
| **#99** backend isolation | The authoritative project resolver: project ∋ Series ∋ image, project membership, access and role checks, **no fallback to an implicit or default project**, the global maintenance freeze across all projects, and the rule that legacy unscoped paths are not reachable in a clinical release. | **81.2 (backend).** 81.2 starts only after #99's project resolver is accepted, and reuses it; the check never exists twice. |
| **#100** project-aware Viewer | The project id in the private viewer route and deep links; the active project shown to the user; and the rule that switching project, re-login or a stale response never carries drafts or state into another project, and never retries automatically in the new context. | **81.3b (viewer integration).** Persistence cannot be switched on without it. 81.3a (pure modules) does not wait. |
| #101 import | Nothing. Annotations attach only to Series that are already linked to a project. Import must not change the image set of a Series that already has annotations without the fingerprint check (DESIGN §5) refusing the old records. | None. |

### 2. ChildBEx-specific role authorization

- Today `getAuthorizedReviewer` (`apps/be/src/api/v1/lib/review.helpers.ts`)
  accepts a reviewer role from the realm **or from any client** listed in the
  token's `resource_access`. A user given `doctor` on an unrelated client
  in the same realm would pass.
- The annotation API proposes to read roles only from the realm and from the
  ChildBEx client (`KEYCLOAK_CLIENT`). This is **OD-17 (approved)**. The roles that may annotate are **OD-2 (approved)**: `doctor` and `principle`.
- The identity is always the token `sub`, derived on the server. A
  client-sent author is never accepted. Reads need the same roles as writes.
- #81 does not change the review rule. If the owner wants the review rule
  restricted as well, that needs a separate issue, because it changes #76/#83 behaviour.

### 3. Cross-project isolation and compatibility with Blind Review

- **Key:** (project, Series, image). The foreign key is to `project_series` (#98). The same physical Series in two projects has two independent annotation sets (OD-3, approved).
- **Direct ids:** an annotation id from project A used in a project B route
  gives `404 NOT_FOUND`, exactly like a missing id, so nothing leaks. Since Phase 81.1.1 (review finding F6) this is **uniform**: a PUT or DELETE on a foreign id, an id owned in another scope, and a replayed mutation key from another user or scope all give the same `404 NOT_FOUND` body. (81.1 used `409 SCOPE_MISMATCH` and `409 ID_UNAVAILABLE`, which revealed that an id exists.) No write ever moves a row between projects or images (`409 IMAGE_BINDING_IMMUTABLE` only for the owner's own row in the same scope). The scope check reuses the future #99 resolver. Covered in `serverModel.test.mjs` and `regressions.test.mjs`.
- **No implicit project:** a request without a resolvable project is refused. There is no default project (#99).
- **Blind Review (#85):** under own-only (OD-1, approved), a reviewer never sees
  another person's annotations, so annotations cannot leak one reviewer's
  opinion to another. Annotations are never included in votes, completion,
  implicit Normal, Resolution, aggregates, statistics, exports or snapshots,
  and are not copied by project clone or Series linking (OD-13, approved). The #99 exposure key (reviewer + physical Series) is therefore not
  affected. Whether a reviewer's own annotations from another project may be
  shown is a #85 question; the approved default is no (OD-3/OD-13).
- **Any sharing** (OD-1 alternatives) is out of #81 and would need #85 blind windows first.

### 4. Dataset freeze semantics

Three different mechanisms exist or are proposed. They must not be confused:

| Mechanism | Exists today? | Effect on annotations (approved) | Client behaviour |
|---|---|---|---|
| Global maintenance freeze (`ReviewFreeze`) | Yes | Writes refused, `409 MAINTENANCE_FROZEN` (OD-5). Replays of already committed requests are still answered. | "Saving paused". The change stays queued and is retried. |
| Snapshot-capture advisory lock (`REVIEW_LOCKED`) | Yes | Not taken by annotation writes (OD-6). | None. |
| Project dataset freeze | **No.** #98 has only `ACTIVE`/`ARCHIVED`. | Writes allowed by default (OD-7). If the owner chooses to block, then: `409 PROJECT_FROZEN` on create, edit and delete; reads allowed; checked inside the write transaction; replays still answered; **not** retryable. | The change is marked "not saved: project frozen" and kept on screen until the user discards it. It is never retried automatically. |
| Archived project | Yes | Read-only, `409 PROJECT_ARCHIVED` (OD-4). | As for a project dataset freeze. |

Annotations are never snapshot or dataset-label input, under any of these choices. If OD-7 blocks, it needs a project freeze column that does not exist yet. That is a #98/#99 schema change and is out of #81.

### 5. Retention, deletion, tombstones and stale retries

- **Deletion is always a tombstone.** The row keeps its id, owner, scope,
  revision and timestamps; `deleted = true`. Undo of a delete restores the
  **same id**, at revision + 1, only with the correct expected revision.
- **Representation retention:** kept for N days after deletion, then a
  separately authorized purge sets it to NULL and keeps the tombstone and
  ledger. N is **90 days** (OD-9, approved). No purge job is part of #81.
  The mechanism, if later authorized separately, is specified in DESIGN §10.3
  (dedicated database role, dry run, batches, recorded approval). The model
  refuses a purge without an approval record.
- **Ledger retention:** kept as long as the annotation row (**OD-18, approved**). The ledger never stores the representation or the note text, only a digest of the request (fixed in 81.1.1; the 81.1 model stored the full request text).
- **Patient trash:** routes return 404 and rows are kept. **Hard delete:**
  `ON DELETE RESTRICT`, with no CASCADE. Removal follows a future, separately
  authorized project purge procedure (OD-8, approved).
- **Stale retries**, all proven in the model and the queue tests:
  - A retry after an **unknown outcome** resends the same attempt (same key and body). The server replays the recorded result: there is no second commit and no second history row. "Unknown" includes network errors, 5xx, 401/403/404 and malformed responses; only the codes that prove nothing was committed count as refused (DESIGN §6). The unknown attempt is kept across a re-login, an account switch or a new load and is resent before anything else for that id (finding F3).
  - A replay acknowledges the **applied** revision, never the current one; a later change by another tab is reported as `CHANGED_SINCE` (finding F2).
  - The same key with a different body gives `422 MUTATION_ID_REUSED`.
  - A **refused** or **never-sent** attempt is never resent. The queue rebuilds the next attempt from the current desired state, so a stale create can never follow a delete.
  - A create (expected revision 0) on an existing or tombstoned id gives `409`. Ids are never resurrected by a create or reused, and revisions only increase, so there is no ABA.
  - A stale edit (wrong expected revision) gives `409 REVISION_CONFLICT` with the current state, and the user chooses. Nothing is overwritten silently.
  - A replay under another user's token gives `404`.
  - A write whose image hash differs from the stored one gives `409 IMAGE_VERSION_MISMATCH`; a row whose image file changed gives `409 IMAGE_CHANGED`. Neither is retried (finding F1).
  - After a retention purge, restoring the purged tombstone gives `410 ANNOTATION_PURGED` (modelled since 81.1.1).
- **Lifetime of pending drafts:** unsaved drafts and unknown attempts survive a
  reload of the **Series** (closing and reopening it, or a new load) within the
  **same page lifetime**, because the queue registry lives above the viewer. They
  do **not** survive a **full browser reload**, a tab close or a crash: drafts
  are kept in memory only, never in browser storage (DESIGN §8.5). The page
  guard warns before such an exit. A committed but unacknowledged write is not
  lost on the server side: the next load shows it.

## Mandatory implementation acceptance gates (Phase 81.1.2)

The remaining findings of the independent review of Phase 81.1.1 are not
architecture blockers. They are **mandatory acceptance gates**: the named
phase is not complete, and cannot be accepted, until each gate is met and
proven by tests.

| Gate | Phase | Requirement | Proof required |
|---|---|---|---|
| **F7** | 81.3 | Conflict resolution through **"Use saved version"** (take server) validates the server state before applying it: the image SHA-256 against the loaded bytes, the image identity (SOP Instance UID, image id) and the geometry (codec validation, OD-12 bounds, exact dwv rebuild). A server state that fails any check is not drawn; the annotation stays in conflict, with the reason shown. | Unit tests for each failing check; a browser regression in which the saved version names another file version or out-of-image geometry. |
| **F8** | 81.3 | Unpersistable local geometry (status "not saved", OD-14) **never silently disappears when the Series is reopened** within the page lifetime: it is drawn again in the "not saved" state, or the user is told explicitly that it was not kept. | Browser regression: draw out of bounds, close and reopen the Series, the geometry or the explicit notice is present. |
| **F9** | 81.3 | An **explicitly discarded queue** (logout anyway, `registry.discard`) is disposed: it sends no further request, including retries of unknown attempts, and a **late in-flight response** cannot revive it, change its state or touch dwv. | Unit tests: discard during an in-flight request, then deliver the response; discard with an unknown attempt, then a session return; no transport call after discard. |
| **F10** | 81.2 | **Annotation `kind` is immutable** at the API level (an update whose representation names a different kind is refused, with no write, as a not-committed 409) and at the PostgreSQL level (I1 trigger on `kind`, and the `representation->>'kind' = kind` CHECK). | API test and real-database negative test. The 81.1.1 reference model does not yet refuse a kind change at the API level: this is new work for 81.2. |

**Phase 81.2 must also prove the PostgreSQL invariants (DESIGN §5.2) through
negative tests on a real, isolated database**, each attempting the forbidden
write directly in SQL and expecting the transaction to fail. At least:

- a change of `representation` (or any other mutable field) **without a revision increment**;
- a revision skip (+2), a decrease, and a revision change without its ledger row;
- **ledger consistency:** a ledger row with the wrong owner or scope, a second ledger row for the same revision, a row created without its `created` ledger row, and an update or delete of a ledger row;
- **invalid JSON representations:** non-object JSON, a `kind` or `schemaVersion` that differs from the columns, an oversized document, and NULL outside an authorized purge;
- a change of any identity field (I1), including `kind` (F10);
- a row delete (I2), a restore after purge (I9), and a purge without the authorization setting (I8).

## Sequencing and dependency gates

- **81.2** (backend) depends on the **accepted #99 project resolver**, which it reuses (§1).
- **81.3b** (viewer integration) depends on **#100**, the project-aware Viewer. This is a hard prerequisite for switching on persistence. 81.3a (pure modules) does not wait.
- **#101** is not a prerequisite.
- The **#80 physician wording acceptance** remains a **mandatory clinical release gate**.

## Owner decision on F25: loading without progressive display (81.4a GO, 2026-12-16)

With persistence on, no slice is shown before every file is downloaded and hashed (REPORT-81.3b.1 §7).

- This is **accepted for controlled functional acceptance only**.
- Annotation persistence stays **off by default**.
- **Progressive loading with exact-byte SHA-256 verification** is a separate follow-up and a **gate before clinical enablement**.
- #81 adds no Service Worker and does not redesign the loader.

Gates before clinical enablement are therefore at least: this follow-up and the #80 physician wording acceptance.
