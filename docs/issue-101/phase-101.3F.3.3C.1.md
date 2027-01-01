> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# #101 — F.3.3C.1 focused performance diagnostic

**Disposition: ABORTED partial diagnostic; no automatic retry.** This record is not a Screen, Tail, performance acceptance, final bound decision or production SLO. The run's measurement outcome was **FAIL** because a diagnostic fixture assertion stopped scheduling before concurrent reads. Safety and cleanup independently **PASS**. The owner-approved OD-F21–23 scope and preceding RCA are in [F.3.3C](phase-101.3F.3.3C.md).

## Baseline and changed-file inventory

- Assigned worktree: `/home/sergi/projects/childbex`; branch: `feat/101-research-project-import`; exact starting HEAD: `5164f79b4711fcddcc46a08c3cf4c58050dfcd1e`. Starting tree was clean. Locally recorded `origin/main`: `e596e3b548ef9da1c3f7ce3fbe3170bec3026035` (0 behind, 24 ahead); `git fetch origin main` failed SSH public-key authentication, so remote freshness could not be established.
- Added `scripts/issue101-f33c1-diagnostic.cjs`: dedicated authorization, fixed budgets, fresh-capacity preflight, bounded child launcher and independent completeness check.
- Added `scripts/issue101-f33c1-diagnostic.integration.spec.ts`: guarded scratch diagnostic, staged timing/memory/GC collection, exact verification, resource admission, catalog and ownership-aware cleanup.
- Added `scripts/issue101-f33c1-codec.cjs` and `scripts/issue101-f33c1-diagnostic.spec.cjs`: DB-free bytea capability probe, safety-gate and verifier regression tests.
- Added this report and `docs/issue-101/phase-101.3F.3.3C.md`. Screen/Tail code, production import code, migration, representation and thresholds were not changed.

## Configuration and safety evidence

The run targeted only the existing PostgreSQL 17.4 `childbex_test` via the guarded WSL gateway. Launcher and integration test independently required `F33C1_DIAGNOSTIC_APPROVED`, scratch authorization, operator capacity attestation, exact URL/gateway policy, 4096 MiB memory, 8192 MiB operation-owned disk and 16384 MiB cumulative server-global WAL. The measurement deadline was 15 minutes with a further five-minute cleanup reserve. Existing per-unit WAL/disk reservations, connection timeout 5 s, statement timeout 15 s and lock timeout 2 s were retained. Before/after public catalog snapshots used read-only repeatable-read transactions. The scratch helper recorded exact schema name, OID and owner, drained clients, and used ownership-aware `DROP RESTRICT` cleanup.

The fresh Windows read-only observation was at `2026-12-30T18:13:45.1027835Z`, **20.68 s before launch**. `postgresql-x64-17` was running from `C:\Program Files\PostgreSQL\17\data`; `pg_wal` was a regular directory, `pg_tblspc` had no children, and the data/default tablespace/WAL volume identity was `\\?\Volume{7dd52dd2-81bc-40b0-a91a-08699b7ff415}\`. Observed free capacity was **214,279 MiB**, exceeding the combined 8,192 + 16,384 + 2,048 MiB admission requirement. This is an operator-command observation, not a live PostgreSQL filesystem measurement or a hard disk cap. The audit connection checked exact database/version/port/address before scratch creation; direct read clients checked the same identity. The operation schema was `issue101_e3d_f33c1_diag_1bc1ec3e520d489b`, OID `20086145`, owner `10`.

The fixture was compact v2, mixed/incompressible, seed `childbex-101-f33a-v1`, 50,000 images, **25,570,692 bytes**, SHA-256 `ebe7ef0bb03cd03b724fa1ef3bc1092888b22a5fa8209da376e756519ddb1b41`; it fit the unchanged 33,554,432-byte exploratory candidate. The representative table retained the Screen's two `bytea` columns and 128 MiB diagnostic table check. The five ordinary INSERT observations used the same exact fixture bytes, with an operation-owned `TRUNCATE` between them. One additional `EXPLAIN ANALYZE` **executed an actual sixth INSERT**, and a seventh INSERT established the text-read row; both were covered by the resource checks and cumulative WAL accounting.

Final server-global WAL was **130,230,224 bytes (124.20 MiB)**, including setup, measured writes, the executing EXPLAIN, read-fixture write and cleanup. It is not attributable solely to these statements. The public-catalog SHA-256 matched before and after: `5b9ff728d877654ac61b32335cfb347daddf2d5d2265b34ab2397b8452732c2e`. The post-snapshot found **zero** operation schemas and sessions; cleanup errors were empty. No clinical data or production schema was accessed.

## Measurements and integrity

All values below are **five observations**, with a median and observed range, not p95/p99 estimates or acceptance evidence. The timed text path used direct `pg` on the same installed driver; a separate unmeasured Sequelize text SELECT returned identical inventory bytes and full verification results.

| Operation                                |      Median |       Observed range | Interpretation                                                                                                |
| ---------------------------------------- | ----------: | -------------------: | ------------------------------------------------------------------------------------------------------------- |
| DB-free installed protocol bind encoding |    24.30 ms |       16.00–26.80 ms | Serializes the same binary parameters outside the database; not a subtractable component of INSERT wall time. |
| Ordinary INSERT client wall              | 2,401.23 ms | 1,878.48–2,736.93 ms | Includes client, transport, server work and implicit commit.                                                  |
| Text raw SELECT client wall              |   450.08 ms |     425.33–460.47 ms | Includes server retrieval, transport, protocol decoding and client scheduling.                                |
| Text `bytea` parser callbacks only       |    24.52 ms |       22.28–29.46 ms | Excludes server-side hex conversion, protocol UTF-8 decode and row-buffer copying.                            |
| Full verification after text read        | 1,761.69 ms | 1,697.49–1,986.38 ms | Recomputed digest and all canonical/identity/ownership/Phase D checks.                                        |
| Complete text read plus verification     | 2,211.88 ms | 2,147.62–2,431.58 ms | Client wall, including raw read and verifier.                                                                 |

**Text versus binary:** the DB-free installed `pg-protocol` DataRow probe sent arbitrary bytes `00 80 ff fe 5c` and observed a JavaScript **string** rather than the original `Buffer`. The protocol parser decodes fields as UTF-8 before the `pg` type parser, so an explicit binary `bytea` parser cannot recover arbitrary invalid UTF-8. The binary result request was therefore **not issued**. Binary single-read observations: **0**; binary concurrent waves: **0**. Absolute and relative text/binary latency differences are **not measurable** with these installed dependencies. The raw report's method string described the planned per-format schedule; its sample arrays and `binaryCapability` record what actually ran. No dependency upgrade or production workaround was introduced.

Every executed text SELECT returned a `Buffer` exactly equal to the original bytes and matching both stored and expected SHA-256. All five measured reads and the Sequelize reference passed canonical JSON validation, complete manifest reconstruction, exact identity/ownership/archive binding and synthetic Phase D projection. The negative DB-free verifier test rejected corrupted bytes. These checks do not replace a final production strict-plan proof.

For the five fully verified text reads, median verifier stage costs were: digest **13.41 ms**, JSON parse **42.46 ms**, canonical validation **498.04 ms**, reconstruction **365.69 ms**, identity/ownership derivation **645.55 ms**, synthetic Phase D projection **200.60 ms**. These per-stage medians are not additive into a median total. The canonical/reconstruction/identity stages dominate the observed verifier work and retain overlapping object graphs. Removing any materialization requires equivalent full checks.

The one executing `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)` reported server execution **2,745.20 ms** and planning **6.75 ms**, while its surrounding client wall timer reported **2,627.14 ms**. Since the server duration exceeds its enclosing client duration, those clocks/instrumentation cannot support a reliable server/commit/transport decomposition in this run. The separate five ordinary INSERTs remain valid end-to-end observations; server execution share, commit cost and transport residual remain **UNKNOWN**. `EXPLAIN` generated a real write and was included in global resource accounting.

## Memory, GC, event loop and aborted concurrency

The fresh fixture child peaked at sampled RSS **361.18 MiB**; sampled simultaneous parent/child increment was **360.07 MiB**. Across the five ordinary INSERT scopes, median sampled RSS increment was **0.19 MiB** (maximum **48.81 MiB**), and median external/array-buffer increment was **48.77 MiB**. Across the five text-read scopes, median sampled RSS increment was **22.97 MiB** (maximum **28.88 MiB**), and median external/array-buffer increment was **43.51 MiB** (maximum **79.91 MiB**). Stage-boundary heap/RSS values are in the raw report. Allocation, GC and retained memory cannot be inferred from these scoped increments; 10 ms sampling misses synchronous peaks.

The observer recorded **11 GC events / 23.31 ms** across the five INSERT scopes and **21 events / 144.35 ms** across the five text-read scopes. Per-read process CPU accounting had a median **2,169.74 ms** during verification versus **1,761.69 ms** wall; process CPU is not exclusive to that callback. The initial event-loop histogram reported a maximum **49.91 ms** across single reads, but its collector disabled before a pending timer could register the preceding synchronous verifier stall. That value **must not be used** to conclude low event-loop contention. The collector was corrected after the run to allow a timer tick; the correction has not been exercised against PostgreSQL.

**No concurrent read wave completed.** The first independently seeded fixture failed a diagnostic check that demanded identical serialized byte lengths. DB-free reproduction found **25,570,692 bytes** for the base seed and **25,570,771 bytes** for `childbex-101-f33a-v1-worker-0`; seed-derived BORROWED device/inode decimal lengths can differ while both remain within the candidate bound. The check was corrected to require each fixture's own digest and bounds, and a DB-free regression was added. The running diagnostic stopped immediately, drained work and cleaned up. There are no eight-import raw/complete durations, wave times, aggregate memory, GC or event-loop observations to report. No database retry was made.

## Attempts, validation and next decision

- The first Windows PowerShell `-File` observation attempt failed under local script execution policy. A process-scoped `-ExecutionPolicy Bypass` invocation produced the fresh read-only observation; PostgreSQL settings and privileges were unchanged.
- Initial Prettier check flagged four new scripts; formatting was applied and rechecked.
- The sole database diagnostic launched at `2026-12-30T18:14:03.931Z`, exited **1** at `18:14:53.230Z`, elapsed **49.299 s**. The integration test failed on the seed-length assertion, with measurement **FAIL**, safety **PASS**, cleanup **PASS**. No automatic retry or sample expansion occurred.
- DB-free guard/equivalence plus existing benchmark regressions: **23/23 PASS** before the run and **24/24 PASS** after the assertion and event-loop collector corrections. Isolated TypeScript, syntax, Prettier and `git diff --check` passed after those corrections. They have no PostgreSQL execution evidence.

Raw artifacts are outside the repository at `/tmp/childbex-f33c1-G6yoLo/`:

| Artifact                 | SHA-256                                                            |
| ------------------------ | ------------------------------------------------------------------ |
| `capacity-evidence.json` | `8b42414273a32f60d0470de210edfeac1c9b79ff08e2040fcc9a0673993c19a6` |
| `diagnostic-report.json` | `212951adb72f8ddcb64a90cec7632d14d6b9218261ac23b7b3e986ab3eddbcd0` |
| `launcher.stdout.log`    | `5d0f7524c0ad8908fa43d3ffef9c331da42c38b936d079430a6faaaa531ee522` |
| `launcher.stderr.log`    | `63e5a72a6c724b09103a93f2c42de85dbc6ecd0c5bed2557c1c5291c47d3559c` |
| `execution.json`         | `0d87a74cf55981a38d621946e4bec3fe4697eb41ac819e8e236ae7dbb682269b` |

**Ranked opportunities:** (1) reduce redundant verifier materialization and repeated per-image derivation without dropping integrity checks; the observed single-read verifier dominates end-to-end time. (2) Diagnose INSERT server/commit cost with a clock-consistent method before changing its binary input path. (3) Reduce child/parent allocation overlap and prove memory under the retained 256 MiB provisional gate. (4) Resolve binary-result transport only through a separately reviewed, byte-preserving dependency or design choice; the installed stack cannot provide the requested comparison safely. (5) Revisit controlled concurrency after an authorized complete wave diagnostic establishes contention.

**One minimal recommended implementation scope, after owner review:** a DB-free compact-verifier allocation refactor that removes demonstrably redundant large object materialization while retaining exact digest, canonical, reconstruction, identity, ownership and Phase D checks. Acceptance would require byte-for-byte and result equivalence across six 50,000-image shapes; negative corruption/ambiguity cases; bounded RSS, heap, external and array-buffer evidence; and then a separately authorized guarded Screen against the final representation/schema. The current 50,000-image envelope and every provisional threshold remain fixed. This scope alone is not claimed to fix INSERT or child generation RSS.

**Owner decisions and blockers:** decide whether to authorize a new, separately admitted diagnostic attempt for the corrected concurrent check and event-loop collector; decide how to obtain safe binary `bytea` results, if still wanted, without a production workaround in this task; and approve any later verifier implementation separately. The incomplete diagnostic and failed original Screen do not permit Tail selection, F.3.4 bound/performance acceptance or F-I journal implementation. Independent coordinator review is required before advancing.
