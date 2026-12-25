# #101.3E — Transactional publication technical contract

Version **1.0**, owner accepted for E planning at [#101 decision](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8041762343) and [contract acceptance](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8041826867). Baseline: `7855bd530660e3f2f5088ac432c0e6ac913e6ae3`. This supplements, and does not replace, the [#101.3 contract](phase-101.3-contract.md), #101.1 and accepted D contract. Only E.3A is authorized at this point.

## Invariants

| ID       | Requirement                                                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| INV-E-01 | One caller-owned atomic PostgreSQL publication transaction; no partial multi-Series effects.                                   |
| INV-E-02 | The durable v3 database intent is authoritative.                                                                               |
| INV-E-03 | Upload, project, actor, target kind/patient and archive binding are immutable; archive SHA-256 is write-once.                  |
| INV-E-04 | Check current technical administrator authority, operation ownership, ACTIVE Project and authorized patient target.            |
| INV-E-05 | Create a NEW patient only in successful publication, with its reserved UUID.                                                   |
| INV-E-06 | Verify complete immutable physical Series identity; prohibit append, subset, replacement, silent repair and metadata mutation. |
| INV-E-07 | Do not copy project-specific clinical evidence.                                                                                |
| INV-E-08 | The global review freeze blocks publication.                                                                                   |
| INV-E-09 | Persist an immutable receipt; only authorized COMMITTED replay is idempotent.                                                  |
| INV-E-10 | Publication, cancellation, expiry and renewal serialize through the intent row.                                                |
| INV-E-11 | Verified durable file and original-archive placement precedes publication.                                                     |
| INV-E-12 | An unknown commit outcome never permits destructive compensation.                                                              |
| INV-E-13 | Service and database layers enforce legacy immutability for linked physical Series.                                            |
| INV-E-14 | Use a validated deterministic lock order without late incompatible parent lock upgrades.                                       |
| INV-E-15 | External `HTTP 409 PROJECT_IMPORT_NOT_READY` remains closed, except authorized committed-receipt replay.                       |
| INV-E-16 | Do not mutate existing clinical evaluations, history, annotations or research results.                                         |

## One transaction and lock protocol (OD-E-04)

Use one READ COMMITTED transaction, subject to E.3A evidence, for freeze guard, Project and intent checks, global import advisory lock, hierarchy/Image locks, complete revalidation, physical creation, membership, dispositions, receipt and COMMITTED transition. Helpers receive this transaction; no nested independently committed transaction. Reuse `project_imports` and `project_import_series` ([intent migration](../../apps/be/src/db/migrations/202612180000-project-import-intent.ts)). Do not call legacy hierarchy helpers unchanged: they fill null fields on reused rows ([hierarchy service](../../apps/be/src/services/dicom-hierarchy.service.ts)).

Initial order: freeze shared guard → Project `FOR SHARE` and ACTIVE check → global import advisory key → intent `FOR UPDATE` → existing Patient `FOR NO KEY UPDATE` → Studies by stable ID `FOR NO KEY UPDATE` → Series by stable ID `FOR UPDATE` → existing Images by stable ID `FOR NO KEY UPDATE` → membership/receipt writes. E.3A establishes actual modes and implicit trigger/FK locks; E.3B must follow the final [matrix](phase-101.3E.3A.md). Acquire the Patient lock before downstream locks. No `FOR SHARE` followed by an incompatible upgrade. Order multi-row locks by stable identifiers. Absent rows need unique constraints and writer serialization, because no row lock exists. A writer that cannot be made safe must fail closed; publication stays unavailable until then. Material changes to this lock architecture require owner approval.

The D plan is point-in-time evidence, not authorization. Under locks, revalidate operation binding, current authorization, Project, intent state and expiry, patient ownership/visibility, reserved NEW UUID absence, archive identity, global UID conflicts, historical readiness, complete existing manifests and membership, file observations and authoritative placement. Compare complete canonical manifests, not digest alone. Use bounded batch queries. Do expensive parse/hash/preparation before clinical locks; bound unavoidable in-lock work. Changed observations yield classified stale-plan/conflict outcomes. Fresh planning retains immutable intent binding and undergoes full revalidation. No silent disposition switch or partial publication.

## Legacy immutability (OD-E-01)

Legacy ingestion continues for unlinked Series. Protect linked Series at service and PostgreSQL layers against Image append/delete, identity/hash/file-reference replacement, Image/Series reparenting, protected Study/Series metadata changes, and shared Study changes affecting linked Series. Derive the protected fields from actual schema and writers. Preserve legitimate clinical/cache changes and existing trigger no-op MVCC bookkeeping. Initial publication inserts all Images before membership. An exact legacy repeat may be a no-op only after reliable identity verification without protected row writes. Archival cannot remove protection.

E.3C must inspect whole Patient/Study/Series deletion and cascades, last-membership removal, INSERT/UPDATE/DELETE, bulk operations, TRUNCATE privileges and schema resolution including temporary-table shadowing. Membership and legacy append must serialize; an unlocked membership query is insufficient. Do not silently alter destructive-operation policy or add an administrative bypass. Database owners able to disable guards are outside the threat model. One focused additive migration may be justified in E.3C; no migration is authorized in E.3A. No destructive schema change, clinical backfill or new receipt table.

## Expiry cut point (OD-E-02)

After intent `FOR UPDATE`, validate v3 binding, HASH_BOUND state, SHA, current authority and `expiresAt`. Obtain PostgreSQL `clock_timestamp()` **after** lock acquisition. Eligible only when that clock is strictly earlier than `expiresAt`; equality expires. An eligible operation may finish after expiry while retaining locks. Cancellation, renewal and expiry use the same row lock. Do not add incidental terminal transitions. COMMITTED replay is separately authorized, performs no physical or membership writes and remains subject to the existing archived-Project read/replay policy.

## E/F handoff (OD-E-03)

E owns database publication. F owns durable placement, ownership, journal, reconciliation and cleanup. Its internal durable evidence binds upload/project/patient target, archive SHA-256 and byte length, private original-archive reference, complete canonical manifests, exact SOP-to-file mapping, expected hashes/sizes, staged/final references, recovery identity and verified ownership/placement state. A typed object, path or boolean readiness flag alone is insufficient. Production checks authoritative F evidence against storage; reject missing, inconsistent, expired, unsafe or mismatched evidence. Synthetic proof belongs only in isolated tests, never HTTP, runtime toggles or production fallback. Publication remains unavailable until F is ready.

D cleans its scoped workspace after planning. E/F must consume or transfer ownership while that validated workspace remains alive; neither retain deleted staged paths nor disable cleanup globally. E does not implement the F journal, sweeper or recovery.

## Effects, receipt and failures

| Planned disposition        | Committed effect                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NEW_SERIES`               | `CREATED`: required hierarchy and every manifest Image, reserved UUID for NEW patient, TRACKABLE_BROKEN entries retained, at least one USABLE Image per Series, membership provenance `initial`. |
| `IDENTICAL_ALREADY_MEMBER` | `REUSED_ALREADY_MEMBER`: complete identity and membership verified; no physical or membership changes; null provenance.                                                                          |
| `IDENTICAL_NOT_MEMBER`     | `REUSED_MEMBERSHIP_ADDED`: complete identity verified; membership only with provenance `archive_add`; no clinical evidence copying.                                                              |

Trigger bookkeeping may advance MVCC versions without changing identity or clinical data. Never silently repair legacy metadata/hashes/paths, merge patients or omit accepted instances. Preserve Manifest v1 and its golden digest.

Persist actual effects, provenance, immutable binding, approved fields and COMMITTED state together. Call `commitImportReceipt` only after all publication preconditions; audit alternate callers. Known rollback has zero publication DB effects, and F may compensate only operation-owned files. On unknown commit outcome retain final files and original archive, then reconcile intent/receipt under approved locks; never blindly retry or infer rollback. If DB is unavailable, defer recovery and retain files. A lost response after commit returns the stored receipt through authorized replay without duplicate effects. E exposes outcome; F owns durable reconciliation and cleanup.

Classify authorization, invalid/expired intent, inactive Project, freeze, identity conflict, stale plan, invalid placement, immutability violation, retryable infrastructure, known rollback, unknown outcome and recovery-required conditions. Public errors contain no PHI, private paths, credentials or raw DB internals. No new public error contract while the completion gate stays closed.

## QA and delivery boundary

E.3D must cover NEW/EXISTING, all dispositions, mixed multi-Series, broken preservation, receipt and later-failure rollback; wrong actor/project/patient/hash, inactive/frozen/terminal intent, exact expiry and valid-at-lock completion, replay; stale membership/manifest/ownership/history/UID/storage evidence; same-upload and overlapping UID contention, lifecycle, archive/freeze/membership, legacy append, deletion/cascade and direct writers; clinical vote create/patch/bulk/completion and future #85 exposure transaction; legacy gate protected operations and legitimate updates; known/unknown commit, response loss and safe cleanup. Preserve C/D, golden manifest, DB-free isolation, guarded PG suites and external 409. Use selective mutations for critical new invariants, not the full D inventory.

Deferred: F durable placement/recovery, G integration QA, separately authorized Historical Identity Readiness Gate/audit, #101.4 archive index/dedup, #101.5 GUI, #101.6 QA, #81/#85 integration, Windows viewer, storage runbook and release authorization. At authorized integration, `annotation.integration.spec.ts` and `blind-review.integration.spec.ts` remain REQUIRED_SUITES; the annotation migration precedes the import-intent migration. Coordinate with #102; do not modify/rebase #85 here.

Sequence: E.3A lock preflight → E.3B internal publication → E.3C legacy gate → E.3D integration/concurrency QA → E.4 independent audit → E.5 explicit owner acceptance. Final E acceptance requires INV-E-01–16 and OD-E-01–04 verified, deterministic lock evidence, correct effects/rollback/expiry, full legacy gate, no placement bypass, conservative unknown-commit behavior, C/D preservation, required tests, closed external gate and independent audit.
