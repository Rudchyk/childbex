# #101.3D — Strict DICOM manifest and read-only identity planning

Implementation baseline: `5e50f04944a55e637f031dc330cd79154da68b84` on `feat/101-research-project-import`. This record covers D.2–D.4 implementation QA. Independent audit and production readiness remain unverified. The external completion endpoint remains `409 PROJECT_IMPORT_NOT_READY`; the existing authorized committed-receipt replay remains intact. No publication, membership, receipt, final placement, or clinical evidence write is implemented here.

The subsequent independent audit returned FAIL with two High, seven Medium and eight Low findings. The owner-approved D.5 remediation, findings, test evidence and remaining release blockers are recorded separately in [phase-101.3D.5.md](phase-101.3D.5.md). This D.2–D.4 record remains historical evidence and does not supersede the D.5 revalidation contract.

## Approved decisions and phase boundary

1. Canonical Manifest v1 contains Study UID, Series UID, and the complete SOP UID, actual file SHA-256, byte-length set. Patient UUID is a separate mandatory binding; Project ID is absent from the physical digest.
2. Identical SOP UID, hierarchy, bytes, and length within an archive collapse to one entry with a bounded duplicate count. Conflicting hierarchy or bytes reject the whole plan. The original archive is preserved. Archive-object deduplication belongs to #101.4.
3. Images classify as `USABLE` or `TRACKABLE_BROKEN`; both enter the manifest. Unidentifiable DICOM rejects. Positive non-DICOM auxiliary and verified DICOMDIR are separately excluded. Every Series needs its own usable instance.
4. Study, Series, and SOP conflicts are checked in the shared physical archive, across projects. One durable import intent binds exactly one ChildBEx patient. Demographics never select or merge a patient.
5. Existing identity requires actual file bytes, length, UIDs, hierarchy, and digest. Missing legacy hash/size may be reconstructed read-only from verified bytes. Unavailable, unsafe, corrupt, or ambiguous files fail closed; no backfill occurs.
6. The internal plan has `NEW_SERIES`, `IDENTICAL_ALREADY_MEMBER`, or `IDENTICAL_NOT_MEMBER`; future receipts map these to `CREATED`, `REUSED_ALREADY_MEMBER`, and `REUSED_MEMBERSHIP_ADDED`. A plan is neither a receipt nor publication authorization. No persistent plan or manifest table is added.
7. D.2 builder, D.3 resolver, and D.4 internal QA are one controlled cycle; independent acceptance follows separately. Stop before E.

The six further approved decisions are: **A**, apply the exact Patient ID/Issuer/Birth Date consistency rules below; **B**, only verified DICOMDIR and positively identified non-DICOM auxiliary may be excluded; **C**, use a conservative viewer-compatible `USABLE` allowlist and keep unsupported or damaged identifiable images trackable; **D**, fail closed on unresolved historical global identity without a caller readiness override or per-import full archive scan; **E**, retain legacy semantics but require an owner-approved Legacy Immutability Gate before publication; **F**, encode byte length as a decimal string, validate raw UIDs, bound resources, use opened-file verification, add no tables, and defer cross-branch integration.

## Components and canonical encoding

- `strict-import/strict-dicom.ts`: raw UID and patient metadata validation, conservative classification, opened-file read/hash checks. It never calls legacy `parseDicomFiles`.
- `strict-import/manifest.ts`: duplicate detection, per-Series usability, sorting, canonical encoding and SHA-256.
- `strict-import/identity-plan.ts`: read-only global resolver, verified existing bytes, immutable full-Series comparison, intent/archive-bound internal plan. `withValidatedProjectImportPlan` is an internal callback; its private extracted paths are valid only within the callback and must be revalidated before E publication.
- `archive.entries.ts` and `archive.service.ts`: opt-in strict enumeration includes every regular file regardless of name, including `DICOMDIR`; the default legacy junk policy is unchanged.
- `upload-session.service.ts`: internal v3 planning accessor checks the durable intent and authorized actor/project; it does not expose a public plan.

Manifest v1 is compact UTF-8 JSON with keys in exactly this order: `schemaVersion`, `studyInstanceUid`, `seriesInstanceUid`, `instances`; entry keys are `sopInstanceUid`, `fileSha256`, `byteLength`. Instances sort by ASCII SOP UID. Byte length is a base-10 string. No whitespace, filename, Project ID, patient demographics, or volatile field enters the digest. A golden vector is:

```text
{"schemaVersion":1,"studyInstanceUid":"1.2.3","seriesInstanceUid":"1.2.3.4","instances":[{"sopInstanceUid":"1.2.3.4.5","fileSha256":"0000000000000000000000000000000000000000000000000000000000000000","byteLength":"3"}]}
SHA-256: 27518b0c37001f1ca7bed8e6650cb7e9a740911ad81f81fa6c182c7b766db0ec
```

A UID is accepted only when the raw UI bytes have even nonzero length at most 64, consist of decimal components separated by dots, have no leading zero in a multi-digit component, and have at most one final NUL pad when the significant length is odd. No trimming or replacement of malformed UI bytes occurs. File-meta SOP Class and SOP Instance must equal Dataset values for Part 10 files. Unsupported or ambiguous raw parsing rejects.

## Classification, patient evidence, and usability

Strict extraction inspects regular files under junk-looking names and directories. Verified DICOMDIR requires its media-storage class and directory-record tags. A valid image named `DICOMDIR` remains an image. Positive PNG, JPEG, PDF, GIF, AppleDouble, OLE, `.DS_Store` signature, or entirely printable ASCII evidence may classify an auxiliary as `NON_DICOM`. All other ambiguous candidates fail as `UNIDENTIFIABLE_DICOM`. Unsupported SR, SEG, presentation state, or other non-image DICOM classes reject. Diagnostics contain counts and reason codes, no raw demographic values or private paths.

Patient metadata is decoded as DICOM default ASCII, ISO_IR 100, or ISO_IR 192, with one VR padding space removed. Unsupported character sets, invalid text or invalid dates reject conservatively. No placeholder string is silently treated as missing.

| Incoming evidence                        | Result                                                      |
| ---------------------------------------- | ----------------------------------------------------------- |
| Same nonempty Patient ID and same Issuer | Consistent; never automatic patient matching                |
| Different nonempty Patient IDs           | Reject                                                      |
| Same ID, different nonempty Issuers      | Reject                                                      |
| Same ID, some missing Issuers            | Allow; count missing Issuer                                 |
| Some or all Patient IDs missing          | Allow if remaining evidence is consistent; count missing ID |
| Conflicting valid nonempty Birth Dates   | Reject                                                      |
| Different Patient Names                  | Diagnostic only                                             |
| UID owned by another ChildBEx patient    | Reject                                                      |

`USABLE` is a technical ingestion/viewer compatibility claim, not diagnostic or ML suitability. The current allowlist is **CT Image Storage** SOP Class `1.2.840.10008.5.1.4.1.1.2`, implicit or explicit VR little endian, native single frame, `MONOCHROME2`, one sample per pixel, 16 Bits Allocated, 1–16 Bits Stored, matching High Bit, signed or unsigned representation, finite six-value orientation and three-value position, positive rows and columns, and exactly `rows × columns × 2` Pixel Data bytes. This is an even byte count, so no extra pad is required. Size arithmetic must remain safe. The repository viewer calls DWV 0.35.1 `App.loadFiles` (`apps/gui/src/components/lib/DicomViewer/DicomViewer.tsx`); the locked DWV distribution source map contains its native DICOM parser and image factory, and its declarations expose `DicomParser` and `createImage`. This narrow native CT path matches the backend's pixel and geometry inputs (`apps/be/src/services/dicom.service.ts`). Synthetic native CT parser tests establish the backend boundary; browser rendering and clinical suitability are not asserted. DWV's Node build could not be executed in WSL because optional `canvas` is absent; Windows/browser validation remains an independent check before release.

Compressed, encapsulated, multiframe, other SOP classes, other pixel layouts and transfer syntaxes have no established decoder/viewer proof here. Identifiable image representations outside the allowlist are `TRACKABLE_BROKEN` with bounded `UNSUPPORTED_REPRESENTATION` or `UNSUPPORTED_FRAMES` reason. Missing or truncated Pixel Data is `TRACKABLE_BROKEN` with a damage reason. Unsupported non-image DICOM rejects. The conservative single-frame boundary avoids assuming that one-frame parsing proves a complete multiframe payload.

Archive extraction retains existing limits: configured maximum upload bounded by `ARCHIVE_MAX_UPLOAD_BYTES`, default 4 GiB total extraction, 1 GiB per entry, 50,000 entries, path depth 32, path length 1024, and 15-minute extraction timeout. The strict reader holds one bounded file buffer at a time; archive hashing streams. The plan retains metadata and private paths, not file buffers. Planning does not parallelize per-file reads or create new service concurrency.

## Read-only identity resolver and trust boundary

The internal entry point requires current project-admin authorization, the v3 durable intent, actor and project binding, `HASH_BOUND` state, strict `now < expiresAt`, ACTIVE project, valid NEW reserved UUID or EXISTING patient visibility, archive size/format and write-once SHA-256. It hashes the assembled original before and after extraction and checks the storage identity and durable binding again. A substituted archive or manifest cannot be supplied through this entry point. The plan records Upload ID, Project ID, actor, target kind, patient UUID, archive hash/size/extension, all Series manifests and staged file observations, disposition, existing file observations, bounded diagnostics, and `revalidateAtPublication: true`.

The resolver uses a PostgreSQL `REPEATABLE READ` transaction set `READ ONLY`. It queries matching Study/Series/SOP UIDs globally, verifies the selected project membership only for disposition, and compares the global image count with all queried candidate image rows. If any unrelated historical image exists, the result is `HISTORICAL_IDENTITY_READINESS_REQUIRED`; an indexed miss is never proof of absence. This deliberately restrictive gate is safe for synthetic empty or fully covered inventories and may block ordinary production imports. It uses no caller readiness flag and performs no full unrelated file scan. A separate owner-approved aggregate-only Historical Readiness Audit is mandatory before production activation; aggregate counts alone cannot prove actual-file UIDs.

Each candidate existing Series must have a complete non-duplicated row inventory. For each row, storage containment and opened-file device/inode, size, mtime/ctime and path stability are checked; actual bytes are parsed and hashed, and stored UID/hash/size fields are compared where present. Missing or changed files, metadata conflict, subset, append or changed SOP bytes reject the entire plan. The returned file ID/hash/length observations support E revalidation. Filesystem checks are point-in-time observations: a privileged actor or storage process may mutate a file afterward. E must hold the publication locks, re-read the intent and project/patient state, revalidate archive provenance and each actual file/manifest under those locks, and make a fresh all-or-nothing decision. F must provide durable placement journaling and crash reconciliation. No persistent snapshot of the filesystem is claimed.

Errors use code and `REJECTED`, `RETRYABLE`, or `READINESS_REQUIRED` kind. Infrastructure failure never becomes identity absence. This module has no public route or response mapper; a future mapper must keep demographics, filenames, private paths, actor metadata and parser internals out of public errors. No review evidence is copied between projects.

## D.1 findings and disposition

| Finding                                                                                      | D result and evidence                                                          | Remaining boundary                                                                   |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| F1 legacy per-instance append (`instance-dedup.service.ts`)                                  | Separate full-Series comparator in `identity-plan.ts`; equality unit tests     | Legacy Immutability Gate before release                                              |
| F2 archive-level usable check (`patients.service.ts`)                                        | `buildSeriesManifests` requires usable per Series                              | Legacy unchanged                                                                     |
| F3 silent parser omission and name-based DICOMDIR (`dicom.service.ts`, `archive.entries.ts`) | Strict enumeration/classification; explicit verified DICOMDIR; synthetic tests | Legacy unchanged                                                                     |
| F4 one-frame/encapsulated inference (`dicom.service.ts`)                                     | Narrow native single-frame allowlist; unsupported trackable                    | Browser proof remains limited to synthetic/native path                               |
| F5 missing patient and file-meta checks (`dicom.metadata.ts`)                                | Strict patient evidence and file-meta comparison                               | No demographic matching                                                              |
| F6 permissive UID normalization (`dicom.metadata.ts`)                                        | Raw UI byte validator; malformed UID tests                                     | Legacy unchanged                                                                     |
| F7 nullable historical UID/hash/size (`PatientImage.model.ts`, SOP migration)                | Global count readiness gate and actual-byte verification                       | Separate historical audit before activation                                          |
| F8 stat/open race (`stored-file.ts`)                                                         | Opened-file stability checks and actual-byte comparison                        | Post-read mutation requires E revalidation                                           |
| F9 legacy physical append                                                                    | No D change                                                                    | Owner-approved Legacy Immutability Gate required                                     |
| F10 migration index conflict                                                                 | No D change                                                                    | On authorized integration order annotations migration before import-intent migration |

## QA, integration, and release

D.2 checkpoint: canonical vector, strict raw UID, classification, patient consistency, duplicate policy, per-Series usability, strict enumeration, and resource checks have permanent synthetic tests. D.3 checkpoint: durable binding, archive provenance, global conflicts, historical ambiguity, actual-byte comparison, all three dispositions and all-or-nothing planning have unit and guarded PostgreSQL tests. The guarded suite uses only unique scratch schemas in the authorized `childbex_test` database; the planner's transaction is read-only. The test seeds only synthetic rows/files and checks no membership or receipt write. No clinical records or production systems are accessed.

Permanent suites: `manifest.spec.ts`, `identity-plan.spec.ts`, and `identity-plan.integration.spec.ts`, alongside existing archive, DICOM, dedup, upload-session, project authorization and lifecycle suites. D-M1–D-M20 were executed in temporary source copies; all baseline targeted assertions passed and each non-equivalent mutant was detected by a permanent test. The exact test names and isolated source substitutions are retained in the temporary QA runner, while the protected invariants are recorded here:

| Mutation | Source substitution and permanent assertion                                                          |
| -------- | ---------------------------------------------------------------------------------------------------- |
| D-M1     | Replace incoming actual-byte SHA with a constant; supported native CT hash assertion detects it.     |
| D-M2     | Compare only incoming entries; full equality assertion detects an existing subset.                   |
| D-M3     | Compare only existing entries; full equality assertion detects an existing append.                   |
| D-M4     | Suppress Study patient-owner check; cross-patient Study assertion detects it.                        |
| D-M5     | Suppress cross-Series SOP owner check; cross-Series SOP assertion detects it.                        |
| D-M6     | Filter broken instances before grouping; broken-only and duplicate assertion detects loss.           |
| D-M7     | Substitute stored SHA for parsed actual SHA; changed-byte assertion detects it.                      |
| D-M8     | Continue after immutable mismatch; multi-Series all-or-nothing assertion detects it.                 |
| D-M9     | Suppress per-Series usable check; broken-only assertion detects it.                                  |
| D-M10    | Suppress durable actor comparisons; actor-binding assertion detects it.                              |
| D-M11    | Suppress file-meta/Dataset SOP comparison; conflicting file-meta assertion detects it.               |
| D-M12    | Suppress raw UID grammar validation; malformed UID assertion detects it.                             |
| D-M13    | Turn ambiguous parse into confirmed auxiliary; ambiguous-input assertion detects it.                 |
| D-M14    | Treat encapsulated pixel structure as native completeness; unsupported-image assertion detects it.   |
| D-M15    | Suppress single-frame check; multiframe trackability assertion detects it.                           |
| D-M16    | Trust stored identity on missing file; missing-file assertion detects it.                            |
| D-M17    | Suppress global inventory readiness comparison; NEW readiness assertion detects it.                  |
| D-M18    | Suppress archive digest comparison; provenance assertion detects it.                                 |
| D-M19    | Suppress Patient ID/Issuer conflict checks; patient policy assertion detects it.                     |
| D-M20    | Restore filename-only junk omission in strict extraction; image-named-DICOMDIR assertion detects it. |

No mutation-only production path exists. Previous #101.3C mutation campaigns are not claimed as rerun because shared lifecycle behavior was not changed.

Current gate registration adds only the D-specific `identity-plan.integration.spec.ts` to `REQUIRED_SUITES`. During the separately authorized #101 integration, include #81 `annotations/annotation.integration.spec.ts` and preserve #85 `blind-review.integration.spec.ts` in `REQUIRED_SUITES`, never OPTIONAL. Verify full inventory and gate self-test, resolve `apps/be/src/db/migrations/index.ts` with `202612140000-project-image-annotations` before `202612180000-project-import-intent`, and rerun clinical regressions. Do not modify the #85 branch or Claude worktree during D.

For #101.3E and the #85 post-integration preflight, audit explicit and implicit PostgreSQL locks, including membership triggers and foreign keys. Check whether a Patient `FOR SHARE` lock would upgrade after downstream locks; choose the minimum sufficient mode at the correct point in the global order. Preserve compatibility with project vote creation, patch, bulk, completion, and future #85 exposure transactions. Add deterministic two-connection PostgreSQL tests for these pairings, atomic rollback and absence of partial publication effects. The previously proposed lock order in `phase-101.3-contract.md` is provisional until this audit.

Deferred #101.3C items: I-3 receipt-commit expiry semantics in E; I-5 storage identity operator recovery runbook before rollout; I-6 theoretical nested pool use without unrelated refactor; I-7 unknown-file/expired-directory disposal needs separate approval; I-8 migration-index conflict at integration; I-9 environment-specific Nx/Jest limits. Mandatory release blockers are the Historical Identity Readiness Gate, Legacy Immutability Gate, E transaction and revalidation, F file journal/recovery, #101.4 archive identity/deduplication, complete #81/#85 integration gate, independent QA and explicit owner approval. Production readiness remains unverified.

### D.4 validation record

| Command or controlled execution                                                                                                                                                                            | Result                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx tsc -b apps/be/tsconfig.app.json apps/be/tsconfig.spec.json --pretty false`                                                                                                                           | PASS, app and spec checks.                                                                                                                                                |
| `npx eslint` on all changed TypeScript files                                                                                                                                                               | PASS; module-boundary rule emitted the existing unavailable ProjectGraph warning.                                                                                         |
| `npx prettier --check` on changed TypeScript and documentation files                                                                                                                                       | PASS. The single-line gate inventory change preserves its baseline style; both baseline and changed `postgres-integration-gate.js` fail whole-file Prettier style checks. |
| `npx esbuild apps/be/src/main.ts apps/be/src/migrate.ts --bundle --platform=node --target=node20 --format=cjs --outdir=/tmp/childbex-101-D-build --tsconfig=apps/be/tsconfig.app.json --packages=external` | PASS, direct production-style bundle in temporary output.                                                                                                                 |
| Controlled Jest with `TEST_DATABASE_URL` unset, synthetic DB variables, and `pg.Client`/`pg.Pool` connection interception plus positive control                                                            | PASS: 36 suites, 592 tests; 18 PostgreSQL suites and 319 tests skipped by their existing guards; zero allowed real database connections.                                  |
| Guarded `identity-plan.integration.spec.ts`, `project-import-intent.integration.spec.ts`, `project-upload-archive.integration.spec.ts` on PostgreSQL 17.4 `childbex_test`                                  | PASS: 3 suites, 28 synthetic tests, unique scratch schemas. Final identity-only rerun after parser hardening: 4/4 PASS.                                                   |
| `npm run be:test:integration -- --self-test`                                                                                                                                                               | PASS. Current gate inventory: 14 REQUIRED, 4 OPTIONAL; #81/#85 cross-branch suites await authorized integration.                                                          |
| Isolated temporary-copy D-M1–D-M20 mutation runner                                                                                                                                                         | PASS: all 20 unmodified targeted baselines passed, all 20 non-equivalent mutants were detected by the intended permanent tests; setup succeeded.                          |
| `npx nx run be:test --runInBand` and `npx nx run be:build:production`                                                                                                                                      | BLOCKED before execution: Nx project graph requests missing `apps/be/tsconfig.base.json`. No Nx configuration was changed.                                                |
| `git diff --check`                                                                                                                                                                                         | PASS.                                                                                                                                                                     |

WSL used the authorized Windows-host PostgreSQL instance and existing `childbex_test`; the effective host was verified as the WSL gateway rather than loopback. A read-only post-test check found zero audit-owned scratch schemas, zero audit connections, and no `public.project_imports` table. No credentials, clinical records, production access, or persistent public-schema changes were used. Windows execution was NOT RUN from this worktree; independent Windows validation remains separate. No release gate is opened by D.
