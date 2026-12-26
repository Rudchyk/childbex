# #101.3E.3D.1 — Safe test environment

Accepted baseline: `4c08213d86b1bc2fed97bd053355147fa1f7307d`. **Verdict: PASS for E.3D.1; E.3D.2–D.4 remain separate checkpoints.** All execution used PostgreSQL 17.4, the existing `childbex_test` database at the discovered Windows gateway, operation-owned scratch schemas and synthetic fixtures. No database, server, privilege, configuration or `public` cleanup was created or changed by the remediation.

## Inventory and isolation

The [required-suite gate](../../scripts/postgres-integration-gate.js) now inventories 18 suites, including the new PostgreSQL cleanup regression. Six accepted C/D/E suites already use isolated scratch schemas. Eleven legacy required suites were adapted to [owned-schema setup](../../apps/be/src/db/test/legacy-scratch-schema.ts): `backfill/dicom-metadata`, `backfill/review-state`, `backfill/study-series`, `cleanup/duplicate-sop`, `cluster-removal`, `migrations`, `sop-unique`, `dataset-snapshot`, `hierarchy`, `instance-dedup` and `review`. No required suite moved to OPTIONAL. Four optional suites remain outside this required gate.

The legacy helper requires explicit scratch authorization, exact database, current WSL gateway, PostgreSQL version and port before `CREATE SCHEMA`. It uses a random `issue101_e3d_*` name, verifies ownership, sets the worker search path without a `public` fallback, verifies every worker connection, and resets or drops only its captured owned schema. The setup and cleanup negative tests are DB-free. The PostgreSQL cleanup regression deliberately fails a synthetic operation and proves cleanup of only its owned schema. The tests exercise actual migrations, ORM models, constraints and transactions.

The historical Nx command cannot build the project graph because `apps/be/tsconfig.base.json` is absent. The guarded gate uses [direct Jest configuration](../../scripts/postgres-integration-jest.config.cjs) that reads the backend's `.spec.swcrc`, compiles for Jest's CommonJS runtime and transforms the installed ESM-only `slug` package. No production module or dependency changed. The gate loads the local test URL without printing credentials, verifies the effective server connection and suite inventory, then sets scratch authorization. Its self-test passed. Its complete run belongs to E.3D.3.

## OD-D-01–05: public catalog and Model.sync correction

Before corrected execution, a read-only catalog snapshot captured `public` tables, columns, types and labels, functions, constraints, triggers, sequences, indexes and dependencies. SHA-256: `5b6acffdd5bdb461cb455229dd5b140f1b01c7850ef256d66ac2fdf5dfe20a43`. It contained zero relations, columns, functions, constraints, triggers, sequences or indexes. It contained two enum types and their automatic array types:

| Existing public enum                          |      OID | Owner      | Labels                                                                                      |
| --------------------------------------------- | -------: | ---------- | ------------------------------------------------------------------------------------------- |
| `public.enum_patients_images_status`          | 17209375 | `postgres` | `not_reviewed`, `normal`, `abnormal`, `conflicted`, `admin_resolved`, `broken`, `uncertain` |
| `public.enum_patient_image_review_votes_vote` | 17209416 | `postgres` | `normal`, `abnormal`, `uncertain`                                                           |

The only dependencies are each automatic array type on its enum and each enum on the `public` namespace. No public table column, default or other object references either enum. Their pre-test provenance is **unknown**; this record does not attribute them to the earlier failed run. They were not altered or removed. Corresponding source definitions are `202609280000-baseline-schema.ts` and `202609302000-review-status-uncertain.ts`, and the `PatientImage`/`PatientImageReviewVote` Sequelize models.

The previous migration comparison called bare `Model.sync()`, whose installed Sequelize PostgreSQL generator defaults unbound enum DDL to `public` even when `search_path` is scratch only. [The comparison](../../apps/be/src/db/migrations.integration.spec.ts) now calls `model.schema(ownedSchema).sync()` and verifies each model table binding. A query wrapper rejects generated DDL referencing `public` or lacking the owned schema **before transmission**. DB-free tests inspect actual generator output for Patient, Study, Series, Image, Vote, enum and association SQL and prove rejection of public DDL. The original migrated-versus-model schema comparison and its legacy columns, enums, indexes and FK assertions remain. The comparison's project-owned-object exclusion now includes the later `legacy_dataset_snapshot_attributions` migration table.

## Focused results and cleanup

| Check                                             | Result                                                 |
| ------------------------------------------------- | ------------------------------------------------------ |
| DB-free scratch safety, including generated SQL   | 6/6 PASS                                               |
| PostgreSQL failed-operation cleanup               | 1/1 PASS                                               |
| Corrected Model.sync comparison                   | 1/1 PASS                                               |
| Complete migration integration                    | 18/18 PASS                                             |
| Complete clinical review integration              | 67/67 PASS                                             |
| Other seven adapted legacy suites                 | 114/114 PASS                                           |
| Previously completed hierarchy and instance-dedup | 34/34 and 14/14 PASS; not repeated for this correction |
| Gate self-test                                    | PASS                                                   |

The read-only public catalog comparison retained the exact baseline hash after each affected batch. The last cleanup check found zero `issue101_e3d_*` schemas, zero matching connections and no `public.project_imports`. No automatic public-schema cleanup was attempted. An older `childbex-hierarchy-*` directory predates this operation and was left untouched because ownership was not established. The full required gate and cross-service QA remain E.3D.2–D.4 work.

The earlier E.3D.1 blocked preflight reported the unbound sync and unknown enum provenance. OD-D-01–05 authorized the test-only correction and read-only catalog inspection; the evidence above supersedes that blocked verdict without claiming historical enum provenance.

## OD-D-06–10 continuation

The owner accepted this E.3D.1 safety evidence and authorized focused E.3D lock-order remediation. At the OD-D-06–10 checkpoint, the candidate changed only legacy completion's Series lock, and E.3D.2 stopped on the KEY SHARE ownership race. The resumed scratch tests found zero owned schemas or connections and unchanged public enums. No combined-gate verdict was claimed at that checkpoint.

## OD-D-11–15 continuation

The later ownership-safe correction adds ordered Patient, Study and Series locks plus the existing import advisory key to legacy completion. It does not change the accepted E.3D.1 harness or Model.sync isolation. The [E.3D report](phase-101.3E.3D.md) supersedes the stopped E.3D.2 verdict and records the final-source gate, lock evidence, mutations and cleanup.
