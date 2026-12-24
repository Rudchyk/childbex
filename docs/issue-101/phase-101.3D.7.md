# #101.3D.7 — Verification closure

Baseline `c21f0989574dbd94a1e58b0268d35b8fa32cbd42`. This phase changes tests, mutation expectations and documentation only. The HTTP 409 `PROJECT_IMPORT_NOT_READY` completion gate remains unchanged.

## OD-D7-01: D-M14i

The D.5/D.6 equivalence assessment was incorrect. `dicom-parser` can replace an undefined Pixel Data length with the consumed encapsulated envelope length. A synthetic explicit VR little-endian 4×4, 16-bit, single-frame CT now uses VR OW, an undefined Pixel Data length and a 32-byte envelope (the expected native pixel length). The production guard classifies it TRACKABLE_BROKEN with reason `UNSUPPORTED_REPRESENTATION`. Removing only that guard makes the fixture USABLE. The permanent assertion is in `strict-remediation.spec.ts`; `scripts/strict-import-mutations.cjs D-M14i` now requires its failure.

The historical D.6 [mutation transcript](phase-101.3D.6-mutations.txt) remains intact as evidence of the former classification; its D-M14i line is superseded by the [D.7 mutation result](phase-101.3D.7-mutations.txt). No production parser logic changed.

## OD-D7-02: independent PostgreSQL handoff

Independent execution remains **PENDING** for `identity-plan.integration.spec.ts`, `project-import-intent.integration.spec.ts`, `project-upload-archive.integration.spec.ts`, mutation `D6-N3`, and post-run cleanup. The prior Codex results in D.6 remain historical evidence and are not an independent rerun.

Use the existing PostgreSQL 17.4 `childbex_test` connection from the auditor's own `apps/be/.env.local`. Set `CHILDBEX_TEST_WSL_HOST=172.24.128.1` only after verifying it matches the current WSL default gateway. Parse `TEST_DATABASE_URL` locally, verify its database is `childbex_test`, port is 5432 and original host is local, then substitute the verified gateway in the test process environment. Verify `current_database()`, `server_version`, server address and port before the suites. Run the three named suites **sequentially** with the established direct Jest/SWC fallback and guarded scratch schemas; do not print the URL or credentials. Run `CHILDBEX_TEST_WSL_HOST=172.24.128.1 node scripts/strict-import-mutations.cjs D6-N3` in the same authorized environment. Afterward, verify no `issue101_*` scratch schemas or `public.project_imports` remain. Do not create a database or change PostgreSQL configuration.

## OD-D7-03: focused validation

The affected strict-import regression suite passed **52/52**. `D-M14i` baseline **PASS**, mutant **DETECTED**, setup **OK**; the targeted assertion failed under mutation, with no compilation or suite setup failure. Spec TypeScript, changed-file ESLint and Prettier, and `git diff --check` passed. No full backend, PostgreSQL, viewer or build rerun was performed for this test-only diff.

Independent acceptance, #101.3E, Windows viewer execution, cross-branch integration and release authorization remain deferred. No merge, rebase, PR or deployment was performed.
