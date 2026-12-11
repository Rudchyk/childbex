# Issue #98, phase 98.1: Research Project database foundation

This phase adds schema only. It inserts no project, membership, review, or
snapshot rows; it does not reinterpret or update legacy clinical data. The
archive remains one Patient → Study → Series → Image hierarchy and one set of
physical DICOM files. The first project, Pediatric Bronchiectasis, is created
only after the controlled historical attribution is validated in phase 98.2.

```mermaid
erDiagram
    Patient ||--o{ Study : has
    Study ||--o{ Series : has
    Series ||--o{ PatientImage : has
    ResearchProject ||--o{ ProjectSeries : contains
    Series ||--o{ ProjectSeries : shared_by
    ProjectSeries ||--o{ ProjectImageReviewVote : current_vote
    ProjectSeries ||--o{ ProjectImageReviewVoteEvent : vote_history
    ProjectSeries ||--o{ ProjectSeriesReviewCompletion : reviewer_pass
    ProjectSeriesReviewCompletion ||--|{ ProjectSeriesCompletionImage : references
    PatientImage ||--o{ ProjectSeriesCompletionImage : protected_by
    ProjectSeries ||--o{ ProjectImageReviewCompletion : legacy_finish
    ProjectSeries ||--o{ ProjectImageReviewResolution : resolution_history
    ProjectSeries ||--o{ ProjectImageReviewState : projection
    PatientImage ||--o{ ProjectImageReviewVote : reviewed_in
    PatientImage ||--o{ ProjectImageReviewVoteEvent : reviewed_in
    PatientImage ||--o{ ProjectImageReviewCompletion : reviewed_in
    PatientImage ||--o{ ProjectImageReviewResolution : reviewed_in
    PatientImage ||--o{ ProjectImageReviewState : projected_in
```

## Enforced by `202612030000-research-project-foundation`

- `research_projects`: UUID identity, unique normalized slug and
  case-insensitive name, nonempty name, ACTIVE/ARCHIVED status, immutable slug,
  and no deletion. Archiving is the lifecycle operation.
- `project_series`: composite primary key `(projectId, seriesId)`, project
  and physical Series FKs, actor/time/provenance, and no update or detach.
  New `initial` and `archive_add` memberships require a nonempty actor ID
  and name. An unknown actor is allowed only for `historical_backfill`;
  recorded historical actors are kept.
  A physical Series can belong to multiple projects; there is no copy of its
  Patient, Study, images, or DICOM files.
- Every project image review table has a composite FK to
  `project_series(projectId, seriesId)`. Vote, vote event, legacy completion,
  resolution, and state tables also have a composite FK from
  `(seriesId, patientImageId)` to `patients_images(seriesId, id)`. The latter
  needs one new, redundant unique key on the existing image table. These
  constraints reject cross-project and wrong-Series writes.
- Current vote uniqueness is `(projectId, patientImageId, reviewerId)`;
  `revision >= 1` supports per-project OCC. Vote events have independent IDs
  and no FK to the current vote, so history remains if a current vote changes.
  Vote events and completions are append-only at the database boundary;
  the correction also blocks `TRUNCATE`, which bypasses row-level delete triggers.
- Series completions have the latest-pass index
  `(projectId, seriesId, reviewerId, completedAt DESC, id DESC)`.
  Empty image sets are rejected. The trigger checks distinct, non-null image
  IDs belonging to the Series. Migration
  `202612040000-project-completion-references` adds one immutable
  `project_series_completion_images` reference per array entry, including
  existing rows. Its composite FK to `(seriesId, patientImageId)` prevents
  deletion or Series reassignment of an image recorded in completion history.
  The completion insert trigger writes references in the same transaction;
  FK row locks serialize that write with concurrent archive mutations.
  Invalid existing completions cause the migration to fail without rewriting
  or dropping history.
  Implicit Normal is derived from each reviewer's latest completion; no
  synthetic vote row is inserted.
  Migration `202612110000-project-completion-order` adds nullable
  `clinicalOrder` with a database sequence and a new authoritative-latest
  index. Existing completion rows stay unchanged and sort by their original
  `completedAt DESC, id DESC`. New clinical completions sort first by their
  sequence value, so a timestamp tie or clock regression cannot revive an
  older pass. The prior index remains for compatibility.
- Legacy Finish Review completion is unique per project/image. Its run ID,
  actor, time, and exactly one Series or historical cluster scope are stored.
- Resolution history has at most one active row per project/image. An old row
  can only be superseded once; it cannot be deleted. The legacy origin and
  resolver rules match the existing resolution table.
- The per-project state projection stores effective state, source, explicit
  vote counters, implicit Normal count, and update time. Counters are
  nonnegative and explicit vote totals must agree.
- Neither migration has a `down`: dropping project history or its image
  references would destroy decisions or reopen archive deletion. The ledger
  is append-only; the new correction follows the original foundation entry.

## Deferred to controlled backfill and project-scoped services

- The migration cannot infer whether every historical patient/review belongs
  to Pediatric Bronchiectasis. The read-only aggregate query
  `audit/research-project-backfill-readiness.sql` reports orphaned, ambiguous,
  trashed, and mismatched records. A zero result does not prove project scope.
- The database checks a completion's image membership and hash syntax. The
  writer and validation job must recompute SHA-256 of sorted image IDs,
  compare the current non-broken image set, and determine the latest reviewer
  pass. They must recompute implicit Normal, conflicts, and the state
  projection transactionally from project-scoped source records.
- OCC's `revision + 1` transition, state/source agreement, and vote-event
  parity require transactional service logic and reconciliation tests.
- Existing global review columns/tables and finalized dataset snapshots stay
  intact. Phase 98.2 must copy only proven first-project records with the
  same IDs, authors, timestamps, revisions, comments, run IDs, and provenance;
  no historical event may be invented. Snapshot attribution is a separate
  sidecar/cutover concern.

## Deployment and test boundary

The foundation migration adds a unique key to `patients_images`; PostgreSQL must scan
and lock that table for the index build. The five-second limit bounds the
wait to acquire the lock, not the time it is held. The migration runs in one
transaction, so a failed attempt leaves no partial schema or ledger entry.
Schedule and benchmark it against an isolated database copy before any
production cutover. The old backend cannot start until all registered
migrations are applied; #98–#100 require coordinated release planning.

`research-project-foundation.integration.spec.ts` accepts only an explicitly
marked, fresh, empty, local disposable database named
`childbex_98_disposable_<suffix>` and verifies the server-reported address and
port. It accepts loopback or, inside WSL, the exact Windows-host default
gateway; arbitrary network hosts are refused. It tests an existing completion
during the correction migration and both orders of a completion/archive
mutation race. It never drops a schema or database; its synthetic concurrency
rows remain in the disposable database. With no such database available,
PostgreSQL constraint checks remain unrun; a green DB-free test run does not
verify SQL behavior.

### Issue #98 local Windows PostgreSQL validation

In the WSL development environment, `apps/be/.env.local` supplies the existing
`DB_HOST`, `DB_USER`, and `DB_PASS`. The PostgreSQL 17.4 server runs on Windows;
the test guard resolves the WSL default gateway at runtime and checks that the
server reports that same address and port. On 2026-12-04 the gateway was
`172.24.128.1`. The Windows `pg_hba.conf` is at
`C:/Program Files/PostgreSQL/17/data/pg_hba.conf`; its single Issue #98 rule is:

```text
host    childbex_98_disposable_schema    postgres    172.24.128.0/20    scram-sha-256
```

The database `childbex_98_disposable_schema` was created from `template0` and
verified empty before the test. Set `TEST_PROJECT_SCHEMA_DISPOSABLE_URL` to a
URL for that database using the existing local credentials, and set
`CHILDBEX_98_DISPOSABLE=1`. Keep the URL out of source files, logs, and shell
history. Then run only the Issue #98 suite with `--skip-nx-cache` and
`--passWithNoTests=false`. The suite migrates and writes synthetic records,
so its database is no longer empty afterward; inspect or dispose of that
database before any later run. The general `be:test:integration` gate is a
different workflow: it requires `childbex_test` on loopback and recreates
schemas, so it must not be pointed at this Issue #98 database.

Phase 98.2 historical attribution and its separate rollback-only synthetic
rehearsal are documented in [research-project-backfill.md](research-project-backfill.md).
