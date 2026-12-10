# Issue #81: decisions for the owner

**Status: every decision below (OD-1 … OD-18) is PENDING the owner's decision.**
Phase 81.1.1 recorded the independent reviewer's recommendations for OD-12,
OD-14, OD-15 and OD-18 (marked "Reviewer recommendation (81.1.1)"). They are
recommendations, not approvals: those four decisions also remain PENDING.
Nothing here is approved. The "recommended default" is a proposal only; the
design and the reference model use it so that the proposal can be reviewed and
tested, not because it has been accepted.

These decisions must be made before any implementation phase starts. Each
entry gives the recommended default (used in [DESIGN-81.md](DESIGN-81.md) and in
the reference model `spike/lib/serverModel.mjs`), the alternatives, and what
changes if the owner chooses an alternative.

The pending physician wording acceptance in #80 (D5/E6 of
`docs/issue-80/REPORT-80.3.md`) is **not** decided here. It remains a clinical
release gate for anything that shows restored measurements.

| ID | Question | Recommended default (proposal, PENDING) | Alternatives and their impact |
|---|---|---|---|
| OD-1 | Who sees and edits an annotation? | **Own only:** the author lists, reads and edits their own annotations. Others get 404. | (a) Read-only for colleagues in the same project. This needs a visibility column, list filters, author display (OD-11) and a #85 blind-review rule (OD-13). (b) Admin read access: same, plus an audit of reads. Both need product and privacy approval. |
| OD-2 | Which roles may annotate? | **`doctor`, `principle`** (#84). `admin` is excluded, consistent with #97 (admin does not vote). | Include `admin`: one constant changes. This is not recommended, because admin is an administrative role. |
| OD-3 | Are annotations scoped to a project? | **Yes:** the key is (project, Series, image). The same physical Series in two projects has independent annotations. The FK is to `project_series`, as in #98. | Global per image (no project): simpler, but it leaks one project's work into another project's context and conflicts with #97/#99 isolation. |
| OD-4 | Archived project | **Read-only:** list and show work, writes return 409 `PROJECT_ARCHIVED`. | Hidden entirely, or still writable. |
| OD-5 | Global maintenance freeze (`ReviewFreeze`) | **Writes are refused** (409 `MAINTENANCE_FROZEN`, shown as "saving paused", retryable). Idempotent replays are still answered. | Allow writes: annotations do not affect review data, but the freeze is used for migrations and backfills. |
| OD-6 | Does an annotation write take the snapshot-capture advisory lock (`REVIEW_LOCKED`)? | **No.** Annotations are not snapshot input, so there is no lock contention with snapshot capture. | Yes: annotation saves would wait or fail during snapshot capture for no data reason. |
| OD-7 | Project dataset freeze | **Writes allowed:** annotations are working notes, not dataset labels (`projectFreezeBlocksAnnotations: false`). | Block (409 `PROJECT_FROZEN`): one option in the model. Choose this if the owner wants frozen projects to be immutable as a whole. |
| OD-8 | Patient deletion | **Trash:** annotation routes return 404, and rows are kept and come back if the patient is restored. **Hard delete:** `ON DELETE RESTRICT`. #98 already blocks hard deletion of project Series, and annotations follow the future project purge procedure. **No CASCADE.** | CASCADE from `patients_images`: silent loss of clinical work, and inconsistent with #98. Not recommended. |
| OD-9 | Retention of deleted annotations | **Keep tombstones** (id, owner, revision, timestamps) and the history for as long as the patient exists. Keep the representation of a tombstone for **N days** (owner sets N; proposal 90), then a separately authorized purge sets it to NULL. | Keep the representation forever (simplest, maximal audit). Or purge immediately (this breaks undo after reload and audit). |
| OD-10 | History content | **Minimal:** actor, action, revisions, mutation key, request hash, status, time. No representation snapshots, so free text is not duplicated. | Full before/after snapshots: stronger audit, more sensitive text stored twice. |
| OD-11 | Author display | **Nothing is displayed** (own-only). The owner is stored as the token `sub`, never a name. | If OD-1 changes: show a display name resolved at read time, never stored per row. |
| OD-12 | Geometry outside the image | **Reviewer recommendation (81.1.1): refuse measurement geometry outside the image, with no silent clamping.** Every shape point must lie in [0, columns] × [0, rows] (codec `LIMITS.geometry = 'insideImage'`, now the proposal used by the model). A drawing that dwv allowed outside the image is kept on screen in the explicit **"not saved"** state (OD-14) and is never altered. Only the label position may lie up to one image size outside. | (a) The previous proposal: tolerate points up to one image size outside (`'tolerateOutside'`, still an option in the codec). (b) Clamp to the image: changes the physician's drawing silently. Not recommended by the reviewer. |
| OD-13 | #85 blind review | **No interaction under OD-1 (own-only).** Annotations are never part of votes, aggregates, statistics, exports or snapshots, and are not copied when a project is cloned or a Series is linked into another project. | If sharing is ever enabled, colleagues' annotations must stay hidden during a blind-review window, as #85 defines. Whether a reviewer's **own** annotations from project A may be shown on the same physical Series in project B is a #85 policy question; the default (OD-3) is no. |
| OD-14 | Drawing before restore, and on loads that cannot be persisted | **The Draw tool is disabled** until restore has finished. On loads that #80 did not verify (partial, multi-frame, inconsistent), drawing is allowed but marked **"not saved"**. **Reviewer recommendation (81.1.1): an explicit temporary unsaved mode.** Anything that cannot be persisted (unverified load, unknown image or content version, geometry outside the image under OD-12) gets the per-annotation status `notSaved`, is never queued or retried, keeps the page's "unsaved changes" guard active, and is shown as such until the user discards it or the page is left. | Allow drawing during loading, with a queued restore merge. This is more complex, and the spike shows boundaries before hydration are dropped. |
| OD-15 | Image identity and calibration provenance | **Reviewer recommendation (81.1.1): authoritative image identity.** Each annotation is bound immutably to the image's content version, `imageSha256` = the stored `patients_images."fileSha256"` (DESIGN §4). Create, update and restore require the client to send the hash of the bytes it displayed; the server refuses a mismatch (`409 IMAGE_VERSION_MISMATCH`) or a changed file under an unchanged SOP Instance UID (`409 IMAGE_CHANGED`), and images without a stored hash are not annotatable. The header **fingerprint** and the `calibrationBasis` column are **descriptive only**, for audit. Values are always recomputed under #80. | (a) Fingerprint only, as in the 81.1 proposal: does not detect changed pixel data with identical headers. (b) Omit `calibrationBasis`. |
| OD-16 | Label notes (free text) | **Up to 1000 characters**, with line breaks allowed and other control characters refused. A UI hint: "do not enter patient identifiers". Notes are never logged. | Shorter limit, or notes disabled for MVP (only `{length}`/`{surface}`). |
| OD-17 | Where are annotation roles read from? | **The ChildBEx client and the realm only:** `realm_access.roles` plus `resource_access[KEYCLOAK_CLIENT].roles`. A `doctor` role granted on another Keycloak client does not authorize annotation. | (a) Reuse the review rule `tokenRoles` as it is today (realm plus **every** client in the token), for consistency with voting. (b) Restrict both review and annotation to the ChildBEx client: this changes #76/#83 review authorization and needs its own issue. |
| OD-18 | Retention of the idempotency ledger | **Kept for as long as the annotation row** (it doubles as the history, OD-10). The ledger stores only owner, scope, a SHA-256 **digest** of the request, the status and the applied outcome (revision, deleted, action), never the representation or the note text. **Reviewer recommendation (81.1.1): safe replay reconciliation.** A replay returns the **originally applied** revision and outcome, plus the row's `current` view as a separate field (DESIGN §7.2). The client acknowledges only the applied revision and never treats a newer current revision as its own; if the row changed since, it reports a `CHANGED_SINCE` conflict and the user chooses. A replay outside the owner's scope is a uniform `404`. | Expire ledger rows after a window (for example 30 days): a retry after expiry is then treated as a new request and decided by OCC, which is still safe but loses the exact replay. |

## Clarifications for the architecture review

These clarifications were requested when the Phase 81.1 results were accepted
for independent review. They do not decide anything; every policy point here
refers back to a PENDING decision above.

### 1. Dependencies: #99 and #100, not #101

The dependency chain in the Epic is #98 (schema, merged) → #99 (backend
isolation) → #100 (project-aware Viewer) → #101 (import into a project).
The earlier draft of this document named "#99/#101". That was wrong: #81 depends on **#99 and #100**.

| Dependency | What #81 needs from it | Phase that waits for it |
|---|---|---|
| **#99** backend isolation | The authoritative project resolver: project ∋ Series ∋ image, project membership, access and role checks, **no fallback to an implicit or default project**, the global maintenance freeze across all projects, and the rule that legacy unscoped paths are not reachable in a clinical release. | **81.2 (backend).** Reuse #99's resolver. If 81.2 has to start first, implement the check behind one function that #99 then owns, so it never exists twice. |
| **#100** project-aware Viewer | The project id in the private viewer route and deep links; the active project shown to the user; and the rule that switching project, re-login or a stale response never carries drafts or state into another project, and never retries automatically in the new context. | **81.3b (viewer integration).** Persistence cannot be switched on without it. 81.3a (pure modules) does not wait. |
| #101 import | Nothing. Annotations attach only to Series that are already linked to a project. Import must not change the image set of a Series that already has annotations without the fingerprint check (DESIGN §5) refusing the old records. | None. |

### 2. ChildBEx-specific role authorization

- Today `getAuthorizedReviewer` (`apps/be/src/api/v1/lib/review.helpers.ts`)
  accepts a reviewer role from the realm **or from any client** listed in the
  token's `resource_access`. A user given `doctor` on an unrelated client
  in the same realm would pass.
- The annotation API proposes to read roles only from the realm and from the
  ChildBEx client (`KEYCLOAK_CLIENT`). This is **OD-17, PENDING**. The roles that may annotate are **OD-2, PENDING**.
- The identity is always the token `sub`, derived on the server. A
  client-sent author is never accepted. Reads need the same roles as writes.
- #81 does not change the review rule. If the owner wants the review rule
  restricted as well, that needs a separate issue, because it changes #76/#83 behaviour.

### 3. Cross-project isolation and compatibility with Blind Review

- **Key:** (project, Series, image). The foreign key is to `project_series` (#98). The same physical Series in two projects has two independent annotation sets (OD-3, PENDING).
- **Direct ids:** an annotation id from project A used in a project B route
  gives `404 NOT_FOUND`, exactly like a missing id, so nothing leaks. Since Phase 81.1.1 (review finding F6) this is **uniform**: a PUT or DELETE on a foreign id, an id owned in another scope, and a replayed mutation key from another user or scope all give the same `404 NOT_FOUND` body. (81.1 used `409 SCOPE_MISMATCH` and `409 ID_UNAVAILABLE`, which revealed that an id exists.) No write ever moves a row between projects or images (`409 IMAGE_BINDING_IMMUTABLE` only for the owner's own row in the same scope). The scope check reuses the future #99 resolver. Covered in `serverModel.test.mjs` and `regressions.test.mjs`.
- **No implicit project:** a request without a resolvable project is refused. There is no default project (#99).
- **Blind Review (#85):** under own-only (OD-1, PENDING), a reviewer never sees
  another person's annotations, so annotations cannot leak one reviewer's
  opinion to another. Annotations are never included in votes, completion,
  implicit Normal, Resolution, aggregates, statistics, exports or snapshots,
  and are not copied by project clone or Series linking (OD-13, PENDING). The #99 exposure key (reviewer + physical Series) is therefore not
  affected. Whether a reviewer's own annotations from another project may be
  shown is a #85 question; the default is no (OD-3/OD-13, PENDING).
- **Any sharing** (OD-1 alternatives) is out of #81 and would need #85 blind windows first.

### 4. Dataset freeze semantics

Three different mechanisms exist or are proposed. They must not be confused:

| Mechanism | Exists today? | Effect on annotations (proposal, PENDING) | Client behaviour |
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
  ledger. N is **OD-9, PENDING** (proposal 90). No purge job is part of #81.
  The mechanism, if later authorized separately, is specified in DESIGN §10.3
  (dedicated database role, dry run, batches, recorded approval). The model
  refuses a purge without an approval record.
- **Ledger retention:** **OD-18, PENDING**. The ledger never stores the representation or the note text, only a digest of the request (fixed in 81.1.1; the 81.1 model stored the full request text).
- **Patient trash:** routes return 404 and rows are kept. **Hard delete:**
  `ON DELETE RESTRICT`, with no CASCADE. Removal follows a future, separately
  authorized project purge procedure (OD-8, PENDING).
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

## Sequencing (corrected)

- **81.2** waits for #99's project resolver, or implements it behind one shared function that #99 then owns (§1).
- **81.3b** waits for #100's project-aware Viewer. This is a hard prerequisite for switching on persistence.
- #101 is not a prerequisite.
