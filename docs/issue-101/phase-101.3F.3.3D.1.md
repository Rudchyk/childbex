> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# #101 — F.3.3D.1 compact verifier optimization

**Disposition:** DB-free verifier optimization and F-C01 report-validation hardening complete for independent review. This is not a Screen, Tail, database read latency acceptance, final inventory bound, or production SLO decision. The earlier F.3.3C.1 diagnostic remains an accepted partial result: measurement FAIL, safety PASS, cleanup PASS, with no retry. OD-F24–26 defer binary SELECT and driver changes.

## Baseline, scope and changes

The assigned worktree is `/home/sergi/projects/childbex`, branch `feat/101-research-project-import`. The exact clean starting HEAD and source baseline was `e57767802ece493b88d34343ea08155f41148e9f`. The local `origin/main` comparison was 0 behind and 25 ahead; `git fetch origin main` failed SSH public-key authentication, so remote freshness was not established. No branch change was made. The existing single-row journal architecture, compact-v2 byte format, 50,000-image ceiling, 33,554,432-byte candidate, Phase E/F invariants and all provisional thresholds are unchanged.

Changed files:

| File                                                    | Purpose                                                                                                                                                                             |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/issue101-inventory-compact.cjs`                | One validated reconstruction pass after canonical comparison; optional validated summary without v1 image-array materialization; streaming Series projection and digest generation. |
| `scripts/issue101-inventory-verify.cjs`                 | Consume the compact summary, retain exact per-image identity and ownership derivation, and avoid retaining the full projected Series array. Legacy path unchanged.                  |
| `scripts/issue101-f33d1-measure.cjs`                    | Isolated, DB-free five-observation harness with wall, process CPU, phase, memory and GC measurements.                                                                               |
| `scripts/issue101-f33d1-verifier.spec.cjs`              | Exact baseline SHA-bound six-shape differential and semantic rejection tests.                                                                                                       |
| `scripts/issue101-f33c1-diagnostic.cjs`                 | F-C01 structural completeness validation for a diagnostic report.                                                                                                                   |
| `scripts/issue101-f33c1-diagnostic.integration.spec.ts` | Add per-read verification evidence and fixture identities to the report schema; **not executed against PostgreSQL**.                                                                |
| `scripts/issue101-f33c1-diagnostic.spec.cjs`            | Realistic completed text-only report and negative completeness tests.                                                                                                               |
| This report                                             | Evidence and limitations.                                                                                                                                                           |

## Verification call graph and optimization

The original compact path computed the retrieved SHA-256, parsed JSON, ran `reconstruct(value, false)` during canonical validation, compared the original UTF-8 text to `JSON.stringify(value)`, ran `reconstruct(value, true)` again to build v1 `newImages`, `borrowedImages` and `canonicalManifest`, checked envelope/archive binding, derived expected Study/Series/SOP/file/ownership identities for every image, then grouped every image into a full Series projection and hashed each Series manifest. It retained the parsed v2 graph, reconstructed v1 arrays and full projection simultaneously. The prior partial diagnostic measured median canonical validation 498.04 ms, reconstruction 365.69 ms, identity/derivation 645.55 ms and projection 200.60 ms for mixed/incompressible, making these reasonable targets. Stage medians are not additive.

The candidate compares canonical JSON before one full `reconstruct` pass. This changes only the order of two rejecting checks: malformed canonical bytes and malformed schema both still reject. `reconstruct` still checks exact keys, versions, headers, decimal bounds, image order, duplicate SOP/object/borrowed identities, Series hierarchy and classification, extracted-byte envelope, manifest and plan digests. Its summary returns validated header, archive, marker and ownership counts without constructing three v1 arrays; the public default still returns the original v1 object. The verifier then performs the unchanged exact derived identity and ownership loop. For compact input, Phase D processes one contiguous sorted Series group at a time, computes every Series digest and returns only counts. The public default projection remains the same array of manifests and hashes. Hoisted constants avoid repeated allocation inside 50,000-item loops. No persistent cache, trusted-input shortcut, dependency or format change was introduced.

## Equivalence and negative coverage

The differential test loads fixture, compact and verifier source directly from the exact baseline commit, checks their pinned SHA-256 values, and compares the baseline and candidate on all six 50,000-image shapes using seed `childbex-101-f33a-v1`. Every shape had identical serialized bytes and SHA-256, deeply equal reconstructed v1 inventory (including NEW/BORROWED fields), deeply equal full synthetic Phase D manifests/digests, and identical complete verifier identity/count/manifest/plan/projection results. This is synthetic Phase D evidence, not final production strict-plan equivalence. The benchmark harness also compared result identity on the exact same bound input bytes.

Re-signed malformed inputs test unsupported version, removed/duplicate SOP, conflicting Series hierarchy, duplicate and incorrectly derived NEW tokens, duplicate BORROWED image identity and wrong source hash, wrong archive and generation binding, zero/incorrect/oversized lengths, invalid and incorrect image hashes, inconsistent manifest and plan digests, broken-only Series, and extra fields. Corrupted bytes with a stale digest, noncanonical JSON with a matching digest, and a count beyond the 50,000 boundary are separate checks. A valid multi-image Series case also compares full reconstruction, projection ordering/digests and the summary-only count. Both baseline and candidate reject every malformed case; the existing negative suites remain active. The initial version of the new negative test accidentally recomputed a deliberately wrong manifest/plan digest, causing one failed test attempt. The test was corrected to preserve those wrong fields and then passed.

## Measurement method and evidence

All fixtures were generated once outside the repository from the exact baseline implementation. Each baseline/candidate pair consumed identical fixture bytes and SHA-256. Fixture generation, module/process startup (`loadMs`), warm-up and five measured verifications were separate. Each version/scenario ran in its own Node v24.5.0 process with `--expose-gc`, one untimed warm-up, forced GC immediately before each observation, ten-millisecond memory sampling, verifier phase-boundary snapshots and a GC observer. Process CPU time covers the verification interval but is not exclusive to verifier code. The final paired run alternated baseline/candidate execution order by scenario. Earlier exploratory batches and a reverse-order mixed/compressible repeat are retained in the artifact directory.

The numbers below are exploratory five-observation medians and observed ranges, never p95/p99. Memory is MiB. “Peak” is the maximum of sampled values and phase-boundary snapshots in the process; the synchronous verifier can allocate between samples. A process lifetime RSS high-water and fresh-process baselines are in each raw JSON. RSS increment is relative to each observation's immediate pre-verification baseline and is affected by GC and allocator retention; neither the increment nor peak proves a hard ceiling or retained-memory bound. Some candidate observations have larger sampled incremental RSS despite lower median and absolute RSS. External and ArrayBuffer results are not uniformly improved.

**Final paired wall and CPU comparison** (baseline → candidate; final source hashes in raw JSON):

| Shape / entropy           | Bytes      | Wall ms median (range)                              | Δ wall            | Process CPU ms median (range); Δ CPU                                    |
| ------------------------- | ---------- | --------------------------------------------------- | ----------------- | ----------------------------------------------------------------------- |
| NEW / compressible        | 22,650,706 | 1,064.7 (935.7–1,711.6) → 658.0 (619.6–994.9)       | −406.6 ms; −38.2% | 1,368.5 (1,188.7–2,235.5) → 792.0 (751.7–1,232.5); −576.5 ms / −42.1%   |
| NEW / incompressible      | 22,650,706 | 1,004.8 (985.9–2,111.6) → 758.6 (745.1–887.8)       | −246.3 ms; −24.5% | 1,270.3 (1,257.2–2,706.4) → 872.0 (850.9–1,001.6); −398.3 ms / −31.4%   |
| BORROWED / compressible   | 28,490,348 | 1,133.7 (1,055.0–1,676.9) → 824.5 (762.5–880.9)     | −309.2 ms; −27.3% | 1,431.2 (1,332.2–2,052.2) → 996.5 (954.0–1,031.4); −434.8 ms / −30.4%   |
| BORROWED / incompressible | 28,490,348 | 1,499.3 (1,319.2–1,857.3) → 1,090.4 (893.5–1,171.7) | −408.9 ms; −27.3% | 1,896.0 (1,653.4–2,332.5) → 1,302.6 (962.6–1,423.8); −593.4 ms / −31.3% |
| Mixed / compressible      | 25,570,692 | 998.8 (923.6–1,076.7) → 810.5 (750.9–826.7)         | −188.3 ms; −18.9% | 1,303.5 (1,168.0–1,380.0) → 886.1 (840.1–911.6); −417.4 ms / −32.0%     |
| Mixed / incompressible    | 25,570,692 | 943.4 (918.5–1,039.1) → 771.5 (719.9–805.0)         | −171.9 ms; −18.2% | 1,194.8 (1,167.8–1,303.3) → 945.2 (878.6–994.1); −249.6 ms / −20.9%     |

**Final paired memory and GC comparison** (baseline → candidate; medians with observed ranges in `final-comparison-summary.json`):

| Shape / entropy           | RSS increment MiB; Δ median                          | Absolute RSS peak MiB                     | Heap peak MiB                             | External peak MiB                   | ArrayBuffer peak MiB                | GC count; duration ms                                            |
| ------------------------- | ---------------------------------------------------- | ----------------------------------------- | ----------------------------------------- | ----------------------------------- | ----------------------------------- | ---------------------------------------------------------------- |
| NEW / compressible        | 52.4 (50.7–77.0) → 43.9 (43.6–124.4); −8.6 / −16.3%  | 382.6 (377.7–385.3) → 352.9 (323.4–355.6) | 119.5 (118.1–120.0) → 115.2 (111.0–119.1) | 36.3 (36.1–38.7) → 40.2 (33.6–41.5) | 34.6 (34.5–37.2) → 38.8 (32.1–40.0) | 10 (10–10) → 8 (7–8); 120.9 (117.3–173.4) → 111.2 (81.3–205.1)   |
| NEW / incompressible      | 52.2 (50.4–77.9) → 44.2 (43.6–124.5); −8.0 / −15.3%  | 405.4 (385.9–405.7) → 360.3 (327.9–361.1) | 119.6 (118.0–119.9) → 74.9 (72.5–119.0)   | 41.9 (40.5–43.3) → 27.5 (27.3–41.5) | 40.4 (39.0–41.8) → 26.0 (25.8–40.0) | 11 (10–11) → 8 (8–9); 142.6 (129.6–341.1) → 94.5 (93.7–152.2)    |
| BORROWED / compressible   | 65.7 (62.6–111.5) → 56.1 (54.7–129.6); −9.6 / −14.6% | 402.3 (393.1–402.8) → 380.1 (343.3–383.1) | 133.3 (132.7–164.0) → 115.7 (115.1–130.5) | 44.0 (43.8–45.6) → 35.5 (30.3–46.1) | 42.5 (42.2–44.1) → 33.3 (28.8–44.6) | 11 (11–11) → 9 (9–10); 115.1 (101.0–254.8) → 111.0 (98.9–120.3)  |
| BORROWED / incompressible | 63.5 (62.6–126.6) → 58.4 (54.7–135.6); −5.2 / −8.1%  | 424.9 (394.7–424.9) → 385.0 (346.7–386.8) | 163.6 (136.4–163.7) → 128.9 (110.4–136.6) | 29.2 (29.1–46.8) → 39.7 (30.1–48.0) | 27.4 (27.3–27.8) → 28.9 (27.6–46.5) | 12 (12–12) → 9 (9–10); 204.2 (158.2–228.6) → 129.4 (110.5–170.3) |
| Mixed / compressible      | 57.4 (57.0–82.7) → 49.2 (49.2–129.7); −8.2 / −14.4%  | 407.6 (403.5–408.2) → 371.2 (337.3–371.2) | 142.9 (142.4–143.2) → 105.4 (81.1–105.7)  | 36.3 (35.0–48.9) → 37.7 (30.0–37.8) | 33.5 (33.3–35.7) → 36.2 (27.5–36.3) | 11 (11–11) → 8 (8–9); 109.0 (100.8–122.1) → 95.7 (90.7–112.0)    |
| Mixed / incompressible    | 60.1 (57.0–84.5) → 51.5 (49.2–130.2); −8.6 / −14.3%  | 402.2 (393.4–402.4) → 374.1 (339.5–376.0) | 142.7 (142.1–143.0) → 129.9 (116.3–131.7) | 42.2 (41.7–42.9) → 28.7 (28.2–41.0) | 40.5 (40.2–41.4) → 26.9 (26.0–39.5) | 11 (11–11) → 9 (9–9); 103.6 (101.5–131.8) → 93.4 (92.5–106.5)    |

Raw `phaseMs` records each stage for every observation. Canonical-validation and reconstruction stage timings cannot be interpreted separately across versions because the removed validation pass formerly ran inside canonical validation; their combined work and full verifier wall/CPU are the meaningful comparisons. The following stage values are final-run medians of each per-observation stage (ms), baseline → candidate; combined canonical + reconstruction is a median of sums, and stage medians are not additive into total wall time.

| Shape / entropy           | Retrieved hash | JSON parse  | Canonical + reconstruction | Identity / derivation | Synthetic Phase D |
| ------------------------- | -------------- | ----------- | -------------------------- | --------------------- | ----------------- |
| NEW / compressible        | 12.0 → 11.0    | 31.2 → 27.5 | 559.9 → 225.9              | 357.2 → 288.9         | 125.1 → 101.9     |
| NEW / incompressible      | 12.1 → 12.5    | 33.1 → 29.8 | 477.4 → 284.7              | 357.2 → 341.7         | 123.6 → 105.1     |
| BORROWED / compressible   | 15.4 → 15.8    | 41.4 → 38.8 | 579.9 → 311.7              | 413.9 → 351.2         | 136.6 → 106.4     |
| BORROWED / incompressible | 17.0 → 18.9    | 40.7 → 45.9 | 704.9 → 358.1              | 549.0 → 512.0         | 193.5 → 129.6     |
| Mixed / compressible      | 14.0 → 14.5    | 39.4 → 37.0 | 501.7 → 292.1              | 326.4 → 340.1         | 116.3 → 102.5     |
| Mixed / incompressible    | 11.7 → 11.9    | 33.2 → 33.7 | 458.0 → 259.7              | 342.1 → 329.6         | 101.2 → 111.3     |

Identity/derivation for mixed/compressible and Phase D for mixed/incompressible show small stage-level regressions, despite improved full verifier time. The first exploratory mixed/compressible batch showed a candidate median 4,458.84 ms versus baseline 2,161.56 ms (**106.3% slower**); a reverse-order repeat and two later paired runs improved instead. GC-heavy observations varied by seconds. This variability limits the performance conclusion.

## F-C01 completeness guard

The original `completeReport()` accepted sparse arrays based on their lengths and lacked explicit negative-WAL rejection. It now requires dense five-item INSERT, protocol and single-text arrays, three complete eight-read waves, actual timing/resource/phase/GC objects with finite nonnegative required values, exact scenario and compact-v2 identity, supported fixture bounds, exact single-read hash and derived result identity, per-worker SHA/seed/bounds with consistent verification results across waves, valid catalog digests and operation schema evidence, clean measurement/safety/cleanup outcomes, and finite cumulative WAL within the authorized 16,384 MiB. The installed driver's binary capability must remain explicitly unsupported; zero binary reads and waves are required. The integration report schema now emits the per-read identities needed by this guard. The realistic positive fixture follows that schema, including its actual `5164f79…` diagnostic baseline and `measurementsCompleted` field. Negative tests cover holes, null/missing fields, NaN, Infinity, negative values/WAL, incomplete waves, mismatched hashes/counts, bad catalog/schema evidence, binary-status mismatch and aborted execution. Passing this guard means only that a text-only diagnostic record is complete; Screen/Tail acceptance is separate. No PostgreSQL execution was performed for this change.

## Thresholds, verdicts and next step

The provisional incremental RSS ≤256 MiB, INSERT p95 ≤500 ms, complete database read/verify p95 ≤500 ms, state UPDATE p95 ≤100 ms, lock-hold p99 ≤250 ms and concurrent ratio ≤2× remain fixed. All database-dependent thresholds are **NOT_EVALUATED** in this DB-free task. The original Screen performance FAIL remains. The partial diagnostic's 2,401.23 ms INSERT and 2,211.88 ms complete text read medians remain historical diagnostic evidence, not an acceptance sample. The DB-free verifier work does not resolve INSERT, child-generation RSS, binary result transport, concurrency or production strict-plan proof.

| Verdict                 | Result                                                                                                                                                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Correctness             | PASS for DB-free compact verifier tests.                                                                                                                                                                              |
| Equivalence             | PASS for all six exact 50,000-image synthetic shapes and focused negative baseline/candidate cases.                                                                                                                   |
| Performance improvement | QUALIFIED: final matched medians improved 18.2–38.2% in all six shapes, with lower CPU medians. Earlier mixed/compressible regression and GC variability prevent an unconditional performance PASS.                   |
| Memory improvement      | QUALIFIED: sampled median RSS increment and absolute peak fell in all six final pairs; some candidate observations had larger increments, and external/ArrayBuffer peaks were mixed. No hard memory bound was proved. |
| F-C01 closure           | PASS for DB-free report-shape validation and negative tests; PostgreSQL behavior untested.                                                                                                                            |
| Regression validation   | PASS: 27/27 DB-free full-suite tests, 6/6 affected diagnostic tests after the final resource checks, plus isolated TypeScript, syntax, formatting and diff checks. PostgreSQL integration untested.                   |

Independent coordinator review should inspect the compact refactor, equivalence tests and F-C01 schema contract. Any later guarded Screen or database diagnostic needs separate authorization and fresh safety admission. Do not select a Tail or advance F.3.4/F-I from these DB-free results.

## Validation, artifacts and Git handoff

Validation commands and results:

- `node --test scripts/issue101-inventory-benchmark.spec.cjs scripts/issue101-f33c1-diagnostic.spec.cjs scripts/issue101-f33d1-verifier.spec.cjs`: **27/27 PASS**. An earlier run of the new differential test failed because its test helper re-signed a deliberately wrong manifest hash; the helper was corrected and the full suite passed.
- `npx tsc --noEmit --skipLibCheck --esModuleInterop --target es2022 --module commonjs --types node,jest scripts/issue101-f33c1-diagnostic.integration.spec.ts`: PASS, isolated TypeScript check only.
- `node --check` on all six changed/new `.cjs` files: PASS.
- `npx prettier --check` initially flagged this report; formatting was applied and the final check passed for every changed/new file.
- `git diff --check`: PASS.

No database integration tests or PostgreSQL connections were run. Raw artifacts are at `/tmp/childbex-f33d1-Y4lWrc/`; fixture bytes and observation JSON remain outside Git. `artifact-index.json` lists the SHA-256 of every one of its 51 raw files, including both exploratory batches, the final matched run, the six bound fixtures and exact baseline source copies. The index itself has SHA-256 `a3ad9d9d844fa52ecacb10088cf7f1b808374192032e0f04b4d69a39763113ae`. `final-comparison-summary.json` has SHA-256 `dcb029dcb4bd46694fac76a37d8ef8fedb1256ffdd97c574c132aaf872697626`. The measured final candidate verifier source SHA-256 was `fb86cc4bc3347f267c39989c892d4cd03b5112a66e443bd5f264c1c417b5a274`; the compact source SHA-256 was `126801700a4ff6034b7e886548a1527e68815af08c15cb962513359ce2499578`. The pinned baseline verifier SHA-256 was `68cc095589b2e24d906e43ce29b0c1cd5480bd9ed14c36a4c43f8ebda685c341`.

| Fixture (50,000 images)   | Exact input SHA-256                                                |
| ------------------------- | ------------------------------------------------------------------ |
| NEW / compressible        | `6ab0b5116e816fef9eeaa05ed58bf55762bdace4ee75fc5689e3ee2b46eae282` |
| NEW / incompressible      | `61772353e73e517ca45b62614c2bdc5d0199c2304b72fe6d3d69060da0dd9e28` |
| BORROWED / compressible   | `1592269525bd5da249ed6017bc286fefde5bd48cc357124478a9ffcd4a7055fd` |
| BORROWED / incompressible | `35e4f2bac7695f6f2c2c391821f608c139470ead47a41288d9fa6b62fed29dcc` |
| Mixed / compressible      | `327cd1efad22291b69a2ac171cf9610e8304b7de14937f89ebdf625a923db81c` |
| Mixed / incompressible    | `ebe7ef0bb03cd03b724fa1ef3bc1092888b22a5fa8209da376e756519ddb1b41` |

Final working-tree status after the scoped commit: `git status --short` empty, subject to verification in the handoff. Branch: `feat/101-research-project-import`; exact candidate commit SHA and remote publication status are recorded in the handoff because the commit cannot contain its own SHA. Push to the same branch is required by the user; if SSH authentication fails, the local commit is preserved for independent review.

## F.3.3D.2.1 independent-audit clarifications

The initial exploratory and first paired batches used an earlier candidate verifier source, SHA-256 `ab508c4916e0c5cc10898d4cb9bc89992a6316db6f8f8688b73b08e821ea1858`, as recorded in the preceding measurement metadata. The 106.3% mixed/compressible regression belongs to that earlier source. The final paired campaign used verifier SHA-256 `fb86cc4bc3347f267c39989c892d4cd03b5112a66e443bd5f264c1c417b5a274`. These version labels do not alter any historical measurement. The earlier full hash is retained from the prior session's metadata; its raw JSON is unavailable in this worktree for fresh re-verification.

The independent audit found that candidate **maximum incremental RSS** was higher in all 19 recorded comparisons. In the final six, candidate maxima were approximately 124–136 MiB versus baseline maxima of approximately 77–127 MiB, with the maximum in the first observation of each scenario. Candidate initial RSS was lower; candidate **median absolute RSS peak** and median incremental RSS were also lower. The two RSS measures have different baselines. These observations neither establish a hard memory ceiling nor prove a production memory regression. The original 51 historical artifacts are no longer present at `/tmp/childbex-f33d1-Y4lWrc/` in this session, so the audit's all-19 finding and hashes cannot be independently recalculated here. See the F.3.3D.2.1 closure report for artifact disposition.
