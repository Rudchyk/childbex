# #101.3 Transactional DICOM import contract

Approved by the owner in #101.3B. This contract governs #101.3C through #101.3F. It does **not** authorize external project publication; `PROJECT_IMPORT_NOT_READY` remains the release gate until #101.3 and #101.4 guarantees are complete and the owner separately authorizes release. The #101.1 identity and target rules remain authoritative.

## Authority and compatibility

- Legacy v1 sessions retain their current ingestion behavior. Historical project v2 sessions remain readable and cancellable after current project/actor authorization. They cannot accept chunks or publish, and cannot be converted, adopted, or rebound to v3.
- New project uploads use v3 in a distinct private namespace. A database `project_imports` row is authoritative from creation for upload ID, project, actor, target kind and patient ID, archive declaration and verified hash, state, and receipt. The JSON file is a transport cache. Missing or mismatched DB binding fails closed.
- NEW reserves a UUID and keeps input name/slug/notes private. It does not create a Patient until the publication transaction. EXISTING must pass current project patient visibility at creation and publication. Project ACTIVE checks and global review freeze guards remain in force.
- Archive hash binding must be computed by the server from the assembled original bytes. Identical repeated binding is idempotent. A different digest fails. The byte-exact ZIP/TAR is stored privately and a committed receipt references it. No cross-upload deduplication is introduced before #101.4.

## State machine

| From                                    | Allowed next state                      | Meaning                                              |
| --------------------------------------- | --------------------------------------- | ---------------------------------------------------- |
| PENDING                                 | HASH_BOUND, CANCELLED, EXPIRED          | Transport started, or terminal close                 |
| HASH_BOUND                              | COMMITTED, REJECTED, CANCELLED, EXPIRED | Verified archive, then publication or terminal close |
| COMMITTED, CANCELLED, EXPIRED, REJECTED | None                                    | Terminal and immutable                               |

Retryable processing failures leave `HASH_BOUND` and the original hash intact. Cancellation, expiry, and publication serialize on the import row. A committed request returns its durable receipt after current authorization checks and never republishes.

## Publication and identity

The future publication transaction creates Patient, Study, Series, Images, project membership, and receipt together. It rejects the entire multi-Series import if any Series conflicts. Strict Series identity is Patient ID, Study Instance UID, Series Instance UID, and the complete sorted SOP Instance UID to file SHA-256 manifest. Each Series needs at least one usable image. Broken but trackable instances remain in the identity manifest. Exact existing Series already in the project is a no-op; exact existing Series outside it gains membership only if the patient target permits it. Subsets, appends, changed bytes, missing stored files, invalid or ambiguous UIDs, and ownership conflicts reject. Never mutate an existing physical Series or copy clinical review evidence between projects. The strict manifest implementation is #101.3D; it is mandatory before publication.

The lock order is: shared global review freeze guard; project `FOR SHARE` with ACTIVE check; global import advisory lock; Import Intent `FOR UPDATE`; Patient; Studies in deterministic order; Series in deterministic order; Images in deterministic order; membership and receipt. This order must be checked against #98/#99 triggers when #101.3E is implemented. The database row lock and receipt uniqueness, rather than the process mutex, must prevent duplicate publication.

**D implementation and E lock preflight:** The approved strict D.2–D.4 design and implementation record is [phase-101.3D.md](phase-101.3D.md). Its read-only plan does not open the publication gate. The lock order above is provisional: #101.3E must audit explicit and implicit locks from membership triggers and foreign keys, avoid a Patient `FOR SHARE` to stronger-lock upgrade after downstream locks, select the minimum sufficient Patient lock at the correct position, and test two-connection publication races against clinical vote creation, patch, bulk, completion and future #85 exposure. Verify rollback and absence of partial effects. Preserve the #81 annotation and #85 Blind Review suites as required PostgreSQL gate suites at authorized integration.

**D.5 publication revalidation contract:** The D.5 remediation record is [phase-101.3D.5.md](phase-101.3D.5.md). Before E commits any clinical row or membership, it must revalidate under the final lock order: the global image inventory/count used for Historical Identity Readiness, absence of global UID conflicts, current project membership, global review freeze, ACTIVE project status, durable intent state and expiry, NEW/EXISTING patient target validity, complete existing Series inventory, every existing-file and staged-file observation, and archive provenance. Concurrent legacy and project imports must be included in the conflict analysis. The existing Patient-protection migration `202612110100-project-patient-protection.ts` uses `FOR SHARE OF p` in the membership trigger. E must verify whether an initially shared Patient lock would later upgrade through that trigger, then test the chosen lock mode and order with deterministic two-connection PostgreSQL races against vote create, patch, bulk and completion, including atomic rollback. The D planner is a read-only point-in-time observation and does not discharge E's revalidation duty.

## Cross-resource recovery

Project v3 transport expiry is database-authoritative and slides only after an authorized chunk commit or restart recovery of interrupted work. An uncommitted v3 intent is valid only while server time is strictly before `expiresAt`; equality is expired. The `expiresAt` timestamp is monotonic; renewal and expiry lock the same intent row and cannot resurrect terminal or already expired intents. A filesystem timestamp is a cache and cannot shorten the database lifetime. Cleanup verifies the persisted storage marker, physical root and namespace identity, and a write/read health probe before orphan reconciliation. It closes a missing session only after a second health check. Ambiguous storage identity, root I/O failure, or an unreadable individual entry fails closed for the affected intent. Unknown files are retained. The single-process in-memory operation markers protect active work during a scan; durable row locks protect renewal and expiry across transactions.

| Interruption                                 | Required action                                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Session file created, DB transaction aborted | No successful response; orphan cannot publish. Reconcile/delete it after confirming no DB intent.                    |
| DB intent committed, session file missing    | Fail closed for transport; retain durable intent for controlled expiry or recovery. Never rebuild binding from JSON. |
| File placement before publication commit     | Keep a durable operation journal (#101.3F). Reconcile database receipt and file references before compensation.      |
| Commit result uncertain                      | Query durable receipt; never assume rollback. Preserve files while database is unavailable.                          |
| Publication committed, session expires       | Retain receipt and original archive; temporary session cleanup may remove only transport data.                       |

Database unavailability fails closed. Original archives use existing private storage. The single-process service still has in-memory transport quotas and jobs; DB locks and constraints are the cross-process publication protection. No Redis, new worker, or new storage service is part of this contract.

## Retention and phase boundaries

The receipt is immutable and is not removed by session TTL. Private NEW patient input metadata is cleared on terminal states. The existing project and Series deletion policy must not gain a surprise new blocking FK or cascade from the receipt tables; a controlled retention/deletion policy beyond this contract requires owner approval. #101.3C implements intent, receipt schema and v3 binding only. #101.3D implements strict identity, #101.3E publication, #101.3F file journal and crash reconciliation, and #101.4 archive indexing/deduplication. No phase may defer an identity check required for safe publication.
