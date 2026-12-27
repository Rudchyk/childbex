# #101.3E.4.2 — targeted remediation and verification

Historical E.4.2A preflight stopped for an error-contract decision. The owner then approved OD-E4-08–11 in [Issue #101](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8115728491), superseding that blocker and authorizing B–F. The E.4.2A observations below remain the baseline inventory; final remediation evidence follows them.

## Baseline and source inventory

The assigned worktree was clean on `feat/101-research-project-import` at approved `07e0614f3555ea93c2efaef0a19d99af8ed16869`; the local remote-tracking branch and read-only GitHub remote branch resolved to the same SHA. `origin/main...HEAD` was `0 20`. `git fetch origin main` was attempted but SSH authentication failed (`Permission denied (publickey)`); no branch was changed. The #101.3 and E contracts, E.3A–E.3D documents, AGENTS.md, CLAUDE.md, and relevant backend/frontend sources were read. The decision boundary comes from E.4.2 section 6: stop if no compatible existing public retryable error contract exists.

| Writer/path | Existing lock sequence or guard | Evidence |
| --- | --- | --- |
| Legacy completion | Shared freeze key 4352002, active-freeze check, **blocking exclusive** import key 4352001, Patient/Study/Series `FOR SHARE`, ordered Images `FOR NO KEY UPDATE`, completion insert and review cache updates. | `review.service.ts:233-253,270-275,728-806`; `hierarchy.service.ts:61-117`; `instance-dedup.service.ts:17-28` |
| Legacy archive import | Exclusive import key before hierarchy/image writes. | `patients.service.ts:91-115` |
| Transactional publication | Shared freeze key, active-freeze check, Project `FOR SHARE`, exclusive import key, intent `FOR UPDATE`, Patient `FOR NO KEY UPDATE`, then publication hierarchy. | `project-import-publication.service.ts:445-501` |
| Membership/physical SQL | Project-Series insert has exclusive try-lock on import key; membership trigger updates Patient, Study, Series in that order. Protected Image/Series/Study/Patient-ID writes and TRUNCATE have exclusive try-lock; contention raises SQLSTATE `55P03`, constraint `project_physical_write_serial`. Image physical guard can take Series `FOR SHARE NOWAIT`. | `202612190000-project-linked-physical-immutability.ts:65-80,95-105,136-175,196-205`; `202612130000-project-archive-race-hardening.ts:23-59` |
| Backfill and duplicate-SOP cleanup | Exclusive import key in caller-owned transaction. | `dicom-metadata.backfill.ts:612`; `duplicate-sop.cleanup.ts:404` |
| Project clinical review | Shared freeze key, Project `FOR SHARE`, Patient/Study `FOR SHARE`, Series `FOR UPDATE`, ordered Images `FOR NO KEY UPDATE`; no import key. | `project-review.service.ts:80-119,122-142` |
| Patient trash/permanent deletion | Shared freeze key and active-freeze check, then patient destroy; permanent cascade reaches protected physical-write triggers. | `patients.api.routes.ts:117-170`; `review.service.ts:263-275`; E.3C migration above |
| Freeze/snapshot | Freeze/unfreeze take exclusive freeze key; snapshot capture takes exclusive freeze key with a bounded lock timeout. | `review.service.ts:256-260,820-858`; `snapshot.service.ts:666-719` |

The proposed shared completion key could allow unrelated completions to coexist and remains incompatible with exclusive physical writers. The completion path's cache UPDATE changes review fields rather than the protected physical Image columns (`review.service.ts:190-213`; E.3C protected columns at migration lines 3-37), so no *source-visible* later exclusive import-key request was found. The existing E.3D lock-order and ownership tests are evidence for the exclusive-key baseline only. Shared-key sufficiency, implicit FK/trigger effects, absence of a late upgrade, and service-level concurrency remain **unproven until authorized E.4.2 tests**. The member-Series insert trigger does no-op Patient/Study/Series updates; publication already locks Patient before membership (`project-import-publication.service.ts:494-501`).

## Existing public behavior and incompatibility

`REVIEW_LOCKED` is HTTP 409 and specifically describes freeze/snapshot capture (`review.service.ts:225-253`; `hierarchy.api.routes.ts:115-143`). Reusing it for import-key contention would provide a false cause. `REVIEW_FROZEN` means an active freeze; `SERIES_CHANGED` means stale presented images. Upload `SESSION_BUSY` is scoped to upload sessions (`upload-session.errors.ts:1-34`). `RETRYABLE_INFRASTRUCTURE` is an internal publication failure classification (`project-import-publication.service.ts:40-53,110-119`), not a public clinical response. None is a compatible import-key contention contract.

Today a completion waits on the exclusive import key while retaining its shared freeze key (`review.service.ts:233-275,734-737`). If its transaction fails with an unclassified database error, `runReviewAction` only maps `ReviewError` and otherwise rethrows (`review.helpers.ts:79-86`). Patient deletion maps the permanent membership guard's `23514` to `409 PATIENT_IN_RESEARCH_PROJECT`; the physical guard's exact `55P03` falls through to generic HTTP 500 (`patients.api.routes.ts:131-170`). The physical guard emits stable PostgreSQL attributes, including constraint `project_physical_write_serial` (E.3C migration lines 72-77). The existing GUI displays the server message in a generic error snackbar for both actions and has no automatic retry (`CompleteSeriesReview.tsx:82-100`; `DeletePatient.tsx:14-35`; `useNotifications.ts:4-10`; `RTKQueryHelpers.ts:26-41`). Sequelize's production connection setup has no explicit pool override (`db/sequelize.ts:20-29`).

## Proposed owner decision

The preflight proposed public **HTTP 409 `DICOM_PERSISTENCE_BUSY`** for temporary import/physical-write lock contention on legacy review completion and patient deletion, with the existing `{ code, message }` response shape and manual retry. OD-E4-08 accepted that code and status and chose the final message “DICOM storage is temporarily busy. Please try again.”

The accepted scope is a shared try-lock for legacy completion in its existing transaction, a controlled `ReviewError`/HTTP mapping for failed acquisition, and a patient-delete mapping only for `parent.code === '55P03'` **and** `parent.constraint === 'project_physical_write_serial'`. F4 remains the owner-accepted false negative. The preceding paragraph describes the historical preflight state.

## OD-E4-08–11 and implemented protocol

OD-E4-08 approves HTTP 409 `DICOM_PERSISTENCE_BUSY` with existing `{code,message}` and the client-safe message “DICOM storage is temporarily busy. Please try again.” OD-E4-09 limits it to failed shared import try-lock in legacy completion and the exact E.3C guard's `55P03` plus `project_physical_write_serial` constraint during patient deletion. OD-E4-10 retains the existing GUI snackbar, failed-state handling and manual retry. OD-E4-11 authorizes B–F without another intermediate approval; no general retry policy is added.

`completeSeriesReview` uses the caller-owned transaction and acquires shared freeze key 4352002, checks active freeze, then calls `pg_try_advisory_xact_lock_shared(4352001)` before hierarchy lookup. A failed try-lock raises `ReviewError`, rolls back and releases the freeze key. Successful execution continues Patient `FOR SHARE`, Study `FOR SHARE`, Series `FOR SHARE`, ordered Images `FOR NO KEY UPDATE`, completion insert and review-cache recomputation. Cache updates change review columns, outside the E.3C protected physical column set. Neither completion source nor its tested SQL path requests an exclusive import key after the shared acquisition. Publication, membership and physical mutation retain the exclusive key and E.3C guards. Their lock mode conflicts with the completion shared key. Distinct completions can coexist unless they need the same hierarchy/Image rows; same-Series completions serialize on Image rows. This preserves the accepted E.3A–E.3D order and F4 fail-closed ownership behavior.

The patient DELETE route examines Sequelize's `databaseError.parent.code` and `.constraint` together. Only the verified E.3C physical guard receives 409 `DICOM_PERSISTENCE_BUSY`; another `55P03` remains generic. Linked-patient deletion, authorization, cascade and rollback behavior are unchanged. Both completion and deletion routes describe the 409. The GUI's existing `notifyError` passes the API error to `getErrorMessage`, which extracts `data.message` and displays it through the snackbar. Focused page and notification regressions prove the message path, unchanged failed-state UI, and manual retry without automatic retry.

## F1–F7 closure

| Finding | Remediation and evidence |
| --- | --- |
| F1 | Shared, fail-fast completion import key; two actual completions held `ShareLock` concurrently, for different patients and for independent Series of one patient. Same-Series Image lock still serialized. Exclusive writer-first completion returned prompt 409 with zero completion/cache effects; freeze subsequently succeeded. Publication-first clinical completion returned 409 while publication committed; completion-first publication retained its prior wait/commit behavior. |
| F2 | Exact physical guard `55P03`/constraint mapping; actual unrelated permanent patient deletion returned HTTP 409, snapshot stayed unchanged, and manual deletion after completion succeeded. An unrelated `55P03` remained HTTP 500. |
| F3 | Mixed Image-first regression now pauses after Series `FOR SHARE`, so it never waits for the advisory statement removed by the mutant. A bounded writer lock timeout protects teardown; intended assertion checks the E.3C guard's exact constraint. Four disposable-copy mutations were detected by test assertions (details below). |
| F4 | The accepted same-patient Study move false negative remains unchanged. |
| F5 | Test-only Model.sync SQL guard accepts observed generated single statements and exact Sequelize enum `DO`; rejects unsupported procedural, multi-statement, schema-escaping and explicit public writes. The read-only Sequelize OID-refresh CTE is narrowly recognized. This textual check is defense in depth, not a SQL parser or standalone security boundary. Every pooled connection is verified before use and after reconnect, with a rejecting `afterConnect` hook. |
| F6 | Gate and legacy helper share `scripts/postgres-test-target.cjs`: authorized native loopback IPv4/IPv6 or verified WSL gateway, strict `childbex_test`/5432 and no URL overrides. Current effective host and reported server were verified as `172.24.128.1:5432`, PostgreSQL 17.4. |
| F7 | Exact-pattern, owner and server checks precede scratch `DROP CASCADE`; recursive catalog dependency inspection admits owned schema objects, catalog-proven owned TOAST relations/indexes and attached internal defaults/triggers/rules. Unknown or unrelated dependents stop cleanup. A two-scratch-schema dependent view proved rejection before deletion; supported owned cleanup passed. Legacy reset, close and setup failure paths use the classifier, and other applicable #101 required suites use the shared guarded cleanup helper. |

## Mutation and failure history

`scripts/project-import-lock-mutations.cjs` copies backend source to a disposable temporary workspace, applies one mutant at a time, runs one baseline and one mutated integration assertion, then restores source and removes the workspace. It checks the server identity and scratch inventory before and after each case. Results: (1) removal of hierarchy locking **and** completion import key detected by the publication/review-complete `KNOWN_ROLLBACK` assertion; (2) Patient `FOR SHARE` weakened to `FOR KEY SHARE` detected by the completion-before-trash blocking assertion; (3) removal of the import key alone detected by the mixed Image-first exact guard-constraint assertion; (4) shared changed to exclusive try-lock detected by the parallel-completion shared-holder assertion. All four baseline assertions passed; all mutants reached their intended tests and failed assertions; scratch inventory stayed unchanged. No mutant source was committed.

Focused development attempts before the passing runs exposed test-only defects: the initial publication helper count whitelist omitted `series_review_completions`; an earlier physical-writer ownership expectation still assumed blocking completion after the new fail-fast protocol; the first GUI deletion test reset mock mutation state and closed its dialog; the first notification hook test used a Jest-hoist-incompatible mock name. Each was corrected in its test/harness. The first generated-SQL comparison was also rejected by the new guard until Sequelize's read-only OID-refresh CTE was recognized. The first dependency inspection rejected owned `pg_attrdef`/`pg_trigger`; catalog examination established their owning relation before the classifier admitted them. A single operation-owned schema left by that failed attempt was removed only after owner, zero-connection and all-dependent classification checks. These failed attempts are not counted as final PASS evidence.

## INV-E-01–16 contract review

| Invariant | Status at E.4.2 |
| --- | --- |
| E-01 atomic database publication | Previously accepted E.3B rollback and E.3D contention evidence; E.4.2 publication-first case checks zero clinical completion and all-or-nothing publication. |
| E-02 authoritative intent | Previously accepted C/E.3B intent/receipt enforcement; required gate exercises it again. |
| E-03 immutable binding and hash | Previously accepted C/E.3B write-once and immutable-target tests; no E.4.2 production changes. |
| E-04 current authority and target | Previously accepted E.3B wrong-actor, inactive-Project and target tests; no authorization change. |
| E-05 NEW patient timing | Previously accepted E.3B NEW publication/rollback tests; no creation change. |
| E-06 immutable physical identity | Previously accepted D/E.3B strict identity and E.3C physical guard tests; mixed writer retested. |
| E-07 clinical isolation | Previously accepted E.3D service contention; E.4.2 verifies clinical completion and vote effects in both publication orders. |
| E-08 global review freeze | Newly verified failed completion releases its shared freeze lock and freeze/unfreeze remain usable; existing active-freeze tests rerun. |
| E-09 durable receipt and replay | Previously accepted E.3B concurrent/unknown-acknowledgement receipt tests; no receipt change. |
| E-10 lifecycle serialization | Previously accepted C intent row-lock and E.3B expiry tests; no lifecycle change. |
| E-11 durable placement | Deferred to F by accepted E contract. E.4.2 uses synthetic placement and does not activate external publication. |
| E-12 unknown COMMIT outcome | Previously accepted E.3B reconciliation; this remediation does not add destructive compensation or change `40P01` `KNOWN_ROLLBACK`. |
| E-13 legacy immutability | Newly rerun E.3C physical guards plus mixed-writer, membership and linked-hierarchy cases. |
| E-14 deterministic lock order | Newly verified shared key before Patient/Study/Series/Image, two shared holders, same-Series row serialization, both publication orders and four lock mutations. |
| E-15 closed external gate | Existing 409 `PROJECT_IMPORT_NOT_READY` remains; DB-free route/service regressions provide the external check. Authorized committed-receipt replay stays as previously approved. |
| E-16 clinical evidence preservation | Newly checked completion failure, deletion rollback, ownership and publication contention; previously accepted E.3B/E.3D evidence remains. |

E.4.3 should independently inspect the two production changes, driver error attributes, shared/exclusive compatibility including implicit trigger/FK locks, observed concurrency and mutation failures, SQL guard limitations, dependency classifier, public-catalog comparison, and final required-suite inventory. E.5 owner acceptance remains separate. #81 annotation and #85 Blind Review suites must enter REQUIRED_SUITES during separately authorized branch integration, with the migration-index conflict resolved then. No F placement/recovery, #101.4, #101.5 or #102 work is included.

## Checkpoint supersession

The owner checkpoint `cec665db3f1189e2a207268cdba923bb154b4848` preserved the E.4.2 implementation and historical test evidence. A subsequent read-only review found A01–A06 cleanup, isolation, mutation-attribution and GUI-evidence gaps; its verdict was **FAIL / E.4.3 NO-GO**. The [E.4.2G record](phase-101.3E.4.2G.md) contains the targeted safety correction and final-source validation. This section does not retroactively describe the checkpoint as passing those findings.
