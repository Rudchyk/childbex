# Issue #98 Phase 98.2: historical Research Project attribution

This phase adds an explicit maintenance command for the first Research Project,
`Pediatric Bronchiectasis` (`pediatric-bronchiectasis`). It does not run at
application startup or alter the shared DICOM archive, legacy clinical rows, or
finalized snapshot artifacts. The project has a fixed UUID so an operator can
reconcile the outcome across retries and restored backups.

## Scope evidence and preflight

An owner-reviewed private manifest identifies each historical physical Series
by its database UUID, Study Instance UID, and Series Instance UID. It must
contain at least one Series. No diagnosis, patient name, or broad archive query
is used to infer membership. Keep the manifest outside the repository and
backups of source code. Its shape is:

```json
{
  "projectSlug": "pediatric-bronchiectasis",
  "series": [
    {
      "seriesId": "<series-uuid>",
      "studyInstanceUid": "<study-uid>",
      "seriesInstanceUid": "<series-uid>"
    }
  ]
}
```

After the additive schema migration is applied in a controlled environment,
run the read-only preflight against an explicitly named database:

```sh
node dist/apps/be/migrate.js audit research-project \
  --manifest /private/path/approved-series.json \
  --expected-database database_name \
  --report /private/path/preflight-report.json
```

`backfill research-project` without `--apply` is also read-only. The command
checks `current_database()` before it reads the manifest. The report contains
only counts, SHA-256 fingerprints, exception categories, and snapshot
disposition counts. A report path must be new; it is created with mode `0600`.
Review and resolve every reported exception before an authorized apply.
If report output fails after a committed backfill, the command returns status
`3` and explicitly says the backfill committed. Reconcile the database before
retrying; a report-file error is not a transaction rollback.

The preflight uses a PostgreSQL read-only, repeatable-read transaction. It
rejects missing, moved, UID-mismatched, or trashed Series; orphan or out-of-scope
clinical rows; invalid completion image sets or digests; mismatched legacy
review caches; and conflicting project identity or target rows. A vote with no
event is preserved as such: the backfill never invents a vote event. Historical
memberships carry `historical_backfill` provenance and deliberately have no
fabricated actor. Other new memberships still require an actor.

## Transactional apply and reconciliation

Only a later authorized operation should use:

```sh
node dist/apps/be/migrate.js backfill research-project \
  --manifest /private/path/approved-series.json \
  --expected-database database_name --apply \
  --report /private/path/apply-report.json
```

The apply path owns one serializable transaction and takes `SHARE` locks on the
legacy archive, clinical, and snapshot tables before validating. It creates
the project and proven memberships, copies current votes and actual vote
events, both completion forms, and resolutions with their original IDs,
authors, timestamps, revisions, comments, and provenance fields. Effective
project review state is derived from those source records, including implicit
Normal votes. It rejects inconsistent legacy caches rather than silently
changing clinical decisions. Source and target fingerprints and unchanged
archive/snapshot fingerprints are checked before commit. A second apply with
the same manifest is a no-op; a conflicting target rejects the whole attempt.

Finalized and archived snapshots receive an append-only attribution sidecar.
Attribution requires every included or excluded image to have a consistent,
proven physical image → Series → Study → Patient path. Included items must
match their stored patient, study, Series, patient group, and split; snapshot
patient rows must identify that physical patient and match included-item
counts. Exclusions must match the physical patient group. The v1 snapshot
writer uses the patient UUID as the group key. Empty, inconsistent, and
unproven snapshots are explicitly `UNATTRIBUTED_LEGACY`. The existing sidecar
reason `INCONSISTENT_SERIES` also covers patient, study, and group mismatches
because those relationships determine a Series' physical provenance. The
sidecar records an evidence hash; snapshot rows,
items, exclusions, and files stay unchanged. Migration
`202612040100-project-snapshot-attribution` adds this sidecar after the Phase
98.1 foundation and completion-reference migrations. It has no down migration
because it records historical provenance.
Migration `202612110000-project-completion-order` is required before this
backfill command runs. Historical Series completions are copied with
`clinicalOrder = NULL`, retaining their original `completedAt` and ID
ordering. Preflight and apply reconciliation include `clinicalOrder` in the
completion fingerprint and reject a non-null historical target value,
including on a repeated apply. No source or immutable project completion is
rewritten.

## Local synthetic rehearsal

The PostgreSQL test is opt-in. Use only the previously approved Windows
PostgreSQL 17.4 `childbex_98_disposable_schema` database. Set
`CHILDBEX_98_BACKFILL_DISPOSABLE=1`; the harness uses the existing local
`.env.local` connection settings without printing credentials. Its guard
verifies the exact database name, current WSL gateway, server address and
port. Every test run creates a random scratch schema in the approved database
and verifies its search path before applying migrations. It never migrates or
resets `public` or any pre-existing schema. Historical fixture tests use
transactions that roll back. The committed path uses a second new scratch
schema, checks idempotency through an independent connection, and drops only
the schemas created by this run. Run:

```sh
CHILDBEX_98_BACKFILL_DISPOSABLE=1 npx nx test be --runInBand \
  --testPathPatterns=research-project.integration.spec.ts --skip-nx-cache
```

Phase 98.2 rehearsal on 2026-12-04: seven PostgreSQL integration tests passed,
covering deterministic preflight, rejected ambiguity and inconsistent source,
all historical clinical forms, included-item hierarchy and patient-group
attribution, zero UUID fingerprints, before/after reconciliation, committed
idempotency across connections, and rollback after a forced failure following
the project insert. Three DB-free CLI tests cover report-file conflicts and
output failures after commit. A PostgreSQL 17.4 custom-format backup of the synthetic
disposable database was restored into a newly created temporary database on
the same Windows instance. Aggregate per-table row counts and row-content
hashes matched before, after, and in the restore (25 tables, 35 synthetic
rows; 104,490-byte backup). The temporary restore database and backup file
were removed; the approved disposable database was
not reset. Neither the tests nor rehearsal used real patient data.

This phase prepares the backfill and rehearses it on synthetic records. It
does not authorize running the apply command against any clinical database,
changing API/GUI behavior, or clinical cutover. The private manifest and a
separately reviewed backup/restore plan remain prerequisites for a controlled
historical migration.
