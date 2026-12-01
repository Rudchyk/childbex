# Database

PostgreSQL via Sequelize. The schema is managed **only by migrations**
(`migrations/`, applied with [Umzug](https://github.com/sequelize/umzug)).
The backend never changes the schema: on startup it connects and checks that
all migrations are applied, and **refuses to start** when the database is
unavailable, the `migrations_meta` table is missing, or migrations are
pending. (`DB_SYNC` / `sequelize.sync({ alter: true })` no longer exist; a
`DB_SYNC` variable is ignored with a warning.)

Applied migrations are recorded in the `migrations_meta` table (one `name`
column). It is only for migration tracking, never for application data.

```sql
SELECT * FROM migrations_meta
SELECT * FROM patients
SELECT * FROM patients_images
SELECT * FROM studies
SELECT * FROM series
SELECT * FROM patient_image_review_votes
```

## DICOM metadata on `patients_images`

Since migration `202609281200-patient-image-dicom-metadata`, the import
stores per image (see `services/dicom.metadata.ts`): the Study / Series /
SOP Instance / SOP Class UIDs, Modality, ImageType, Series and Instance
Number, FrameOfReferenceUID, SeriesDescription, ConvolutionKernel, IPP, IOP,
Rows, Columns, PixelSpacing, SliceThickness, RescaleSlope / Intercept,
PhotometricInterpretation, BitsStored, PixelRepresentation, NumberOfFrames,
the TransferSyntaxUID of the file meta header, the lowercase hex SHA-256 and
size of the stored file, and `slicePosition` (a cached position along a
slice normal; `null` for broken images). `slicePosition` is a legacy cache:
rows imported before `202610010000-drop-patient-image-clusters` used the old
cluster's normal, newer ones the image's own normal. Nothing relies on it:
ordering and reviewability are computed from IPP / IOP
(`services/series-stack.ts`).

- The metadata is backend-internal: it is not returned by the API, and
  free-text values (SeriesDescription) are never logged.
- A missing or malformed value is stored as `NULL`; nothing is replaced by a
  default (e.g. no RescaleSlope 1 / Intercept 0).
- Images imported before this migration have `NULL` metadata until the
  backfill below reads it from the stored files.
- No indexes or unique constraints yet; they come with Study/Series.
- Not stored per image: ContrastBolusAgent (free text; for the future Series
  model), BitsAllocated, HighBit, SamplesPerPixel, window values.

Current import behavior (unchanged):

- Files without SOPInstanceUID, a complete ImagePositionPatient /
  ImageOrientationPatient, Rows or Columns are skipped as `not_an_image`.
- Part 10 files whose meta header lacks the TransferSyntaxUID are skipped as
  `dicom_parse_failed` (not parsed with a guessed transfer syntax). Files
  without a meta header are parsed as raw data sets; their
  `transferSyntaxUid` is `NULL`.
- Pixel data validity (`pixelDataProblem` in `services/dicom.service.ts`):
  native pixel data must hold at least the uncompressed size
  (`pixeldata_size(...)`). Encapsulated (compressed) pixel data is recognized
  from its structure (undefined length, fragments) and is not compared with
  the uncompressed size; it is broken without any non-empty fragment
  (`pixeldata_empty_fragments`) or without its sequence delimiter
  (`pixeldata_unterminated`). A file cut inside a fragment cannot be parsed
  and is skipped (`dicom_parse_failed`). Compressed images are not decoded;
  being importable does not make them usable for ML (see
  `transferSyntaxUid`).
- A multi-frame image is one `PatientImage` (frames are not expanded).

## Backfilling DICOM metadata of existing images

`node migrate.js backfill dicom-metadata` fills the metadata columns of
images imported before migration `202609281200-patient-image-dicom-metadata`
by reading their stored files with the same parser as the import. It is a
maintenance command: never run on startup, **dry-run unless `--apply`**.

| Option | Meaning |
| --- | --- |
| `--dry-run` | default: read and report, write nothing |
| `--apply` | write the changes |
| `--batch-size <1-1000>` | rows per batch (default 200) |
| `--report <file.json>` | also write a JSON report (not inside the upload/archive storage; never overwrites a file) |
| `--include-trashed` | also fill images of patients in the trash (they are not restored) |
| `--rescan` | re-read rows that already have a `fileSha256` (full audit) |

Environment: the backend's `DB_*` and `UPLOAD_ROOT`, plus
`REPORT_HMAC_KEY` (at least 32 characters, secret): the key for the group
identifiers in the report. Keep it stable to compare reports of different
runs. Set it in the existing ChildBEx secret environment configuration,
like the other secrets: in production `/var/www/childbex/app/.env` is a
symlink to the protected secrets location, so never create or store a
separate secret file inside a release directory.

Behavior:

- Rows needing a backfill: `fileSha256 IS NULL` (all rows with `--rescan`).
  Rows are read in batches by id (keyset), so none is skipped or repeated.
- The stored path comes only from `source`; it must resolve (also through
  symlinks) to a regular file inside `UPLOAD_ROOT`.
- Files are read one at a time, before a batch's transaction is opened.
- Only NULL columns are filled; `updatedAt`, status, review data, cluster and
  `details` are not changed. `slicePosition` = IPP · `details.normal`, as in
  the import (`NULL` for broken images).
- **A row with any conflict** (a stored value that differs from its file)
  **gets no update at all** (`metadata_conflict`, field names only): the row
  and the file may no longer describe the same DICOM instance.
- A row whose metadata changed while the run was reading files is not
  updated either (`changed_during_run`).
- Per-row results: `would_update` / `updated`, `already_complete`,
  `metadata_conflict`, `changed_during_run`, `missing_file`, `unsafe_path`,
  `read_failed`, `parse_failed`, `skipped_trashed_patient`; flags
  `missing_study_uid`, `missing_series_uid`, `missing_sop_uid`,
  `invalid_uid:<field>`, `no_slice_position`.
- Groups over all images (nothing is merged): duplicate SOP Instance UIDs
  (with or without different files), the same SOP Instance UID / Study UID /
  file under different patients, a Series UID under different studies,
  duplicate file hashes, rows sharing one stored file (hard links).
- Output contains image / patient ids, codes and counters only: no paths,
  file names, free text, UIDs or hashes (groups use `k-<HMAC>` keys).

Production run:

1. Back up the database (`pg_dump -Fc ...`).
2. `node migrate.js backfill dicom-metadata --report ~/backfill-dry-run.json`
   and review the summary, conflicts and groups.
3. `node migrate.js backfill dicom-metadata --apply --report ~/backfill-apply.json`
4. Run the dry-run again: nothing should be left to update except rows with
   problems listed in the report.

## DICOM Study and Series

`Patient -> Study -> Series -> PatientImage` (`patients_images.seriesId`)
is the only hierarchy. It was added by `202609291200-study-series` next to
the old heuristic clusters, which `202610010000-drop-patient-image-clusters`
removed (see "Legacy clusters removed" below).

- `studies`: `patientId`, `studyInstanceUid` (UNIQUE), `studyDate`
  (DICOM DA as a date, no time zone), `studyTime` (DICOM TM as recorded).
- `series`: `studyId`, `seriesInstanceUid` (UNIQUE), `seriesNumber`,
  `seriesDescription` (free text, never logged), `modality`, `imageType`,
  `frameOfReferenceUid`, `convolutionKernel`, `sliceThickness`. A field is
  only set to a value all its images agree on; stored values are never
  overwritten (differences are logged with ids and field names only).
- Rows are created with `INSERT ... ON CONFLICT DO NOTHING` and read back
  (`services/dicom-hierarchy.service.ts`), in UID order: concurrent imports
  of one study create it once. A Study UID stored for another patient or a
  Series UID of another study rejects the whole archive
  (`STUDY_BELONGS_TO_ANOTHER_PATIENT` / `SERIES_BELONGS_TO_ANOTHER_STUDY`);
  nothing is re-parented.
- Every image has its Series (`seriesId` NOT NULL). Files without a Study /
  Series Instance UID are skipped by the import (`missing_hierarchy_uid`),
  broken ones included.
- Deleting: Patient -> Studies -> Series -> images -> review records all
  cascade (ON DELETE CASCADE); the patient's upload folder is removed after
  the commit. There is no Study / Series / image deletion endpoint.

### DICOM instance identity (import deduplication)

An image is identified by its **SOP Instance UID**; the file SHA-256 tells
whether a known UID comes with the same content. File names and storage
paths (`source`) are not identity (new files are stored by image id). See
`services/instance-dedup.service.ts`.

| Archive image vs. stored images | Result |
| --- | --- |
| New SOP UID | imported |
| Same SOP UID, same hash, same patient / study / series | `alreadyImported`: no row, no file; the stored row (id, path, review state, votes, metadata) is unchanged |
| Same SOP UID, other hash, or a stored row without hash | archive rejected: `SOP_INSTANCE_CONTENT_CONFLICT` |
| Same SOP UID stored for another patient (also in the trash) | archive rejected: `SOP_INSTANCE_BELONGS_TO_ANOTHER_PATIENT` |
| Same SOP UID in another study or series | archive rejected: `SOP_INSTANCE_BELONGS_TO_ANOTHER_SERIES` |
| Same SOP UID twice in one archive | same hash: one row (`alreadyImported`); other hash: `SOP_INSTANCE_CONTENT_CONFLICT` |
| Other SOP UID, hash stored under another UID (legacy inconsistency) | imported; `possible_duplicate_content` warning (image ids only) |
| No SOP UID | unchanged: skipped as `not_an_image` |

Broken images follow the same rules. A rejected archive rolls back its
transaction (studies, series, images) and removes every file it
placed. The decision is taken before any file is placed.

The persistence phase of every import (one transaction: hierarchy,
deduplication, file placement, inserts) runs under one global
transaction-level advisory lock (`IMPORT_PERSISTENCE_LOCK_KEY`), so
concurrent imports cannot both insert an instance; extraction and parsing
run in parallel. `patients_images.sopInstanceUid` and `fileSha256` have
non-unique indexes (migration `202609301200-patient-image-instance-indexes`);
a UNIQUE constraint needs a cleanup of legacy duplicates first (see the
`backfill dicom-metadata` report).

Images imported before migration `202609281200-patient-image-dicom-metadata`
have no SOP UID until `backfill dicom-metadata` fills it: run it right after
deploying, otherwise a re-upload of such an instance is not recognized.

### Legacy duplicate SOP instances: `cleanup duplicate-sop`

`node migrate.js cleanup duplicate-sop` audits rows sharing one non-null SOP
Instance UID (groups of 2+, all patients including trashed ones) and cleans
only unambiguous ones. Dry-run unless `--apply`; never run on startup.
Options: `--apply`, `--dry-run`, `--report <file.json>` (same rules as above),
`--group k-<16 hex>` (a group key from a report: a selector only, the group
is still fully revalidated). Needs `REPORT_HMAC_KEY` and `UPLOAD_ROOT`. Group
keys equal the SOP keys of the `backfill dicom-metadata` report.

Classification, first match wins:

| # | Class | When | Cleaned |
| - | --- | --- | --- |
| 1 | `OWNER_CONFLICT` | rows of different patients | never |
| 2 | `STUDY_SERIES_CONFLICT` | different Study / Series UID, or different set `seriesId` | never |
| 3 | `UNVERIFIED` | a row without `fileSha256` | never |
| 4 | `CONTENT_CONFLICT` | different `fileSha256` | never |
| 5 | `METADATA_CONFLICT` | same hash, different stored DICOM metadata (`slicePosition` excepted) | never |
| 6 | `FILE_PROBLEM` | a file missing, outside the storage, not a regular file, unreadable, or its SHA-256 differs from `fileSha256` | never |
| 7 | `REVIEW_CONFLICT` | review data on two or more rows | never |
| 8 | `SAFE_IDENTICAL` | otherwise (different clusters are fine) | yes |

Review data on a row: votes, vote counters, an admin resolution (id, name,
comment, date), a status other than `not_reviewed` / `broken`, or notes (not
the technical notes of a broken image). Nothing is merged.

For `SAFE_IDENTICAL`: the canonical row is the reviewed row if any, else the
oldest (`createdAt`), else the smallest id. It is kept exactly as it is
(cluster, review data, votes, metadata); the other rows (all without review
data) are deleted with raw SQL (no model hooks). Emptied clusters are only
reported (`emptyClusters`).

Apply, per group: one transaction under the import advisory lock (imports
wait, and the cleanup waits for a running import), rows locked `FOR UPDATE`
(also blocks new votes on them), then rows, review data, classification and
file hashes are read again. Any difference from the scan
(`changed_during_run`) or an error (`failed`) rolls the group back
unchanged. Files are deleted after the commit, only if their stored path has
no symlink/junction and is not the canonical file: a hard link to the
canonical file only loses this name (`hardlink_name_removed`), otherwise
`file_removed` / `file_kept`. A failed file deletion leaves an extra file,
reported as `file_delete_failed` for manual removal; never a row without its
image.

### Unique SOP Instance UID

Migration `202609301800-patient-image-sop-unique` replaces the non-unique
`patients_images_sop_instance_uid` with the UNIQUE index
`patients_images_sop_instance_uid_unique` (NULLs remain allowed: images
without a SOP UID stay supported). It locks `patients_images` against writes
(`SHARE`), counts duplicate non-null SOP UIDs and, if there are any, fails
without changes, naming only their number, e.g.:

```
Cannot enforce a unique SOP Instance UID: 2 duplicate group(s) exist. Run
`node migrate.js cleanup duplicate-sop` (dry-run, resolve conflict groups
manually, then --apply) until it reports duplicateGroups: 0, then run the
migrations again.
```

Conflict groups are never deleted automatically; they must be resolved by
hand. Rolling the migration back restores the non-unique index (no data is
touched).

The import keeps its own deduplication (under the import lock), so users get
`alreadyImported` or the explicit `SOP_INSTANCE_*` conflicts, never a database
error; the index is the last line of defense. With the index in place,
`backfill dicom-metadata` does not fill a SOP UID already stored on another
image (`sop_instance_already_stored`, no update of that row); before it, it
fills legacy duplicates so that `cleanup duplicate-sop` can find them.

Maintenance commands only need the migrations they depend on (`backfill
dicom-metadata`: 202609281200, `backfill study-series`: 202609291200,
`cleanup duplicate-sop`: 202609301200); later ones may be pending. The backend
itself starts only when all migrations are applied.

### Production order for the unique SOP index

`node migrate.js up` applies every pending migration, so stop before the
unique index with `--to` until the data is clean (otherwise legacy rows
without a SOP UID yet would pass the check unseen):

1. Back up the database (`pg_dump -Fc ...`).
2. Deploy the code (PR3, PR4, PR4.1, PR4.2, PR4.3) without restarting, then
   `node migrate.js up --to 202609301200-patient-image-instance-indexes`.
3. `node migrate.js backfill dicom-metadata --report ~/backfill-dry-run.json`,
   review, then `--apply --report ~/backfill-apply.json`.
4. `node migrate.js backfill study-series --report ~/study-series-dry-run.json`,
   review, then `--apply --report ~/study-series-apply.json`.
5. `node migrate.js cleanup duplicate-sop --report ~/dup-sop-dry-run.json`.
6. Resolve every group that is not `SAFE_IDENTICAL` manually (there is no
   force option).
7. `node migrate.js cleanup duplicate-sop --apply --report ~/dup-sop-apply.json`
   (all safe groups, or one at a time with `--group k-...`).
8. Repeat the dry-run of step 5.
9. Verify it reports `duplicateGroups: 0`.
10. `node migrate.js up` (applies the unique index).
11. `node migrate.js status` (exit code 0, nothing pending).
12. Restart the backend and resume normal operation.

### Linking existing images: `backfill study-series`

`node migrate.js backfill study-series` links images imported before the
migration, from the UIDs already stored on them. Dry-run unless `--apply`;
never run on startup. Options: `--apply`, `--dry-run`, `--report <file.json>`
(same rules as above), `--include-trashed`. Needs `REPORT_HMAC_KEY` and
`UPLOAD_ROOT` like `backfill dicom-metadata`.

- Only rows with `fileSha256 IS NOT NULL` are used. The hash value itself is
  not used: it marks that the row's metadata was read completely and without
  conflict (by the import or `backfill dicom-metadata`). Rows with UIDs but no
  hash (e.g. `metadata_conflict` rows of that backfill) are reported as
  `metadata_not_verified` and are not linked. Run `backfill dicom-metadata`
  first.
- A Study UID under several patients or a Series UID under several studies
  (among these rows and the existing studies/series) is reported as a
  conflict; none of its images is linked.
- StudyDate / StudyTime are read from one file per study (the lowest image
  id; same safe path resolution). When unavailable they stay NULL with a
  warning, and the images are linked anyway.
- One transaction per study; only `seriesId` changes (`updatedAt`, status and
  review data are unchanged). Rerunning is idempotent.
- Per-row results: `would_link` / `linked`, `metadata_not_verified`,
  `missing_study_uid`, `missing_series_uid`, `study_ownership_conflict`,
  `series_ownership_conflict`, `changed_during_run`,
  `skipped_trashed_patient`.

Production order: back up, apply the migration, run
`backfill dicom-metadata` (dry-run, then `--apply`), then
`backfill study-series --report ~/study-series-dry-run.json`, review, then
`--apply --report ~/study-series-apply.json`.

## Review semantics

Review data is written only by `services/review.service.ts` (no model hooks).
Authoritative records:

| Table                              | What it holds                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `patient_image_review_votes`       | the current vote of each reviewer per image (unique `patientImageId, reviewerId`)                 |
| `patient_image_review_vote_events` | append-only vote history (`cast` / `changed`, previous and new vote/comment, reviewer, time)      |
| `patient_image_review_resolutions` | admin resolutions (`label` NORMAL/ABNORMAL/UNCERTAIN), append-only: a new one or a removal supersedes the active one (at most one active, `supersededAt IS NULL`); `origin` `admin`, `legacy_confirmed`, `legacy_unlabeled` |
| `series_review_completions`        | per-reviewer "Complete review" of a Series, append-only: `reviewerId/Name`, `completedAt`, the presented non-broken `imageIds`, `imageCount`, `imageSetHash` (SHA-256 of the sorted ids: the image-set revision). The latest row of a reviewer counts |
| `patient_image_review_completions` | legacy per-image "Finish review" provenance (`runId`, `scopeSeriesId` / `legacyScopeClusterId`, `completedById/Name`); kept, no longer written |
| `review_freezes`                   | review freezes (at most one active; kept as history)                                             |

**Effective state** (`patients_images.reviewState` / `reviewStateSource`,
derived in `services/review-state.ts`):

Each reviewer has at most one **opinion** per image: their explicit vote,
else an **implicit NORMAL** when their latest Series completion covers the
image (doctors mark Abnormal / Not sure; everything else they reviewed is
Normal; no vote rows are created).

1. an active resolution with a label → that label (`RESOLUTION`);
2. otherwise opinions: exactly one distinct label → that label (`VOTES`, or
   `FINISH_REVIEW` when all are implicit NORMAL); more than one distinct
   label → `CONFLICTED` (no majority; an implicit NORMAL disagrees with an
   explicit ABNORMAL / UNCERTAIN like an explicit NORMAL does) (`VOTES`);
3. otherwise a legacy per-image completion → `NORMAL` (`FINISH_REVIEW`);
4. otherwise `NOT_REVIEWED` (`NONE`) — zero votes never mean normal.

A completion is not a lock: the reviewer's later explicit vote replaces
their implicit NORMAL (no reopen step); images added after a completion are
not covered until the reviewer completes again.
`status`, `isAbnormal`, the vote counters and `adminResolutionId/Name`,
`resolutionComment`, `resolvedAt` are **compatibility caches** recomputed in
the same transaction as every change (`status`: `broken` for broken images,
`admin_resolved` for a resolution, else the state in lower case; `isAbnormal`
only for `ABNORMAL`). Ground truth (e.g. ML labels) must use `reviewState` /
`reviewStateSource` and the records above, never `isAbnormal`.

Every mutation (vote, bulk vote, resolution, complete review) runs in one
transaction: review-freeze advisory lock (key 4352002) in **shared** mode
**without waiting** (`pg_try_advisory_xact_lock_shared`: refused at once with
retryable 409 `REVIEW_LOCKED` while the lock is held or awaited exclusively,
i.e. at a dataset snapshot's capture point or a freeze change), refuse with
409 `REVIEW_FROZEN` while frozen, lock the image row(s) `FOR NO KEY UPDATE`
in id order (never waits for a snapshot writing items that reference the
image), change the records, append history, recompute the caches. Freezing
and the snapshot capture take the same lock in **exclusive** mode: they wait
for mutations in flight, and no mutation commits inside them.

The same protocol (`withReviewFreezeGuard`) also guards the operations that
remove reviewed images or change which patients are active, so a frozen
review cannot lose data: trashing a patient (`DELETE /patients/:id`),
permanently deleting or restoring one (`POST /patients/:id/trash?type=delete
| restore`). Trashing counts because trashed patients are excluded like
deleted ones (patient list, file access, maintenance commands by default).
All of them return 409 `REVIEW_FROZEN` while frozen (and 409
`REVIEW_LOCKED` at a capture point); their authorization is unchanged. Files of a deleted patient are removed only after the deletion
is committed (never after a rollback). Not guarded: reads, patient metadata
(`PATCH`) and imports (they only add `NOT_REVIEWED` images; no general
dataset locking). There is no endpoint deleting a Study, Series or image.
`cleanup duplicate-sop` deletes rows only before
`202609301800-patient-image-sop-unique`; once the review tables exist that
unique index already rules out duplicates, so it has nothing to delete.

API (opinion changes require a reviewer role, else 403: `doctor` or
`admin` in the token's realm or client roles — the GUI's `isDoctor ||
isAdmin` rule): `POST /patients/images/:id/review-votes` casts or changes
the caller's own vote; `PATCH .../review-votes/:voteId` changes only the
caller's own vote of that image (anything else: 404);
`POST /patients/:patientId/series/:seriesId/review/votes`
`{imageIds, vote}` sets the caller's vote on up to 5000 non-broken images
of that Series in one transaction (all or nothing; duplicates count once;
other reviewers' votes and existing comments untouched; 400
`IMAGES_NOT_IN_SERIES` / `IMAGES_NOT_REVIEWABLE` / `INVALID_IMAGE_IDS`);
`POST /patients/:patientId/series/:seriesId/review/complete`
`{presentedImageIds}` records the caller's completion (see below);
`PUT` / `DELETE /patients/images/:id/review/resolution` (`dashboard:admin`);
`GET /review/freeze`, `POST /review/freeze` `{reason}` and
`POST /review/unfreeze` (`dashboard:admin`).

### Vote revisions: optimistic concurrency (issue #76)

A stale request never overwrites a newer vote or comment of the same
reviewer (another tab, device or session).
`patient_image_review_votes.revision` (migration
`202611300000-review-vote-revision`): 1 when a vote is cast, +1 on every
change of its value or comment, by every writer (single, update, bulk); a
no-op (same value and comment) changes nothing. Never reused: a vote changed
and changed back has a newer revision (no ABA). Timestamps are not used.
The Series endpoint returns it with every vote (`votes[].revision`).

Every vote write names the reviewer's own vote **as seen** (`expected`):

- `POST /patients/images/:id/review-votes`
  `{vote, comment, expected: {voteId: null, revision: null}}` casts a vote
  (no own vote may exist), or with `expected: {voteId, revision}` changes
  that own vote at that revision;
- `PATCH .../review-votes/:voteId` `{vote, comment, expected: {voteId,
  revision}}` (`voteId` must be the URL's);
- bulk `{imageIds, vote, expected: [{imageId, voteId, revision}, ...]}`:
  exactly one entry per selected image.

The comparison runs in the write's transaction, after the freeze guard and
under the image row locks (bulk: all selected rows, in id order), before any
write, history event or cache recomputation. Any other state (a newer
revision, an own vote where none was expected or none where one was, another
vote id) is **409 `VOTE_CONFLICT`**, distinct from `REVIEW_LOCKED` /
`REVIEW_FROZEN`; nothing changes, and a bulk vote changes no image at all. The
response carries only `{message, code}` (no stored vote, nothing of other
reviewers). Missing `expected` (or `null`): **428
`VOTE_PRECONDITION_REQUIRED`**; malformed (`voteId` without a revision, a
revision < 1, not a UUID, a PATCH naming another vote, a bulk list not naming
each selected image exactly once): **400 `INVALID_VOTE_PRECONDITION`** or 400
invalid request. There is no write path without a precondition (no fallback
for old clients). A frozen review answers `REVIEW_FROZEN` first. Other
reviewers' votes never conflict. Complete review writes no vote and changes
no revision. Dataset snapshots do not store revisions; finalized snapshots
are unchanged.

The GUI sends the version the reviewer actually saw: the form, the version
its unsaved input is based on (kept when a refetch brings another one); the
context menu, the version at opening (its fresh read only detects a change,
never replaces it); a bulk vote, the versions the list showed at the click.
On `VOTE_CONFLICT` it keeps the draft, reads the Series again and shows the
current vote; the reviewer applies their changes to it or discards them
explicitly. Nothing is retried automatically.

**Compatibility.** An old GUI (no `expected`) gets 428 on every vote write
from the new backend (fails closed: nothing is written). The new GUI against
an old backend would be **unsafe**: the old single-vote body schema accepts
and ignores `expected` (unguarded write), and the old bulk schema rejects it
(400). So the old backend must never serve the new GUI.

The revision is a **concurrency token**: once a client may have read a value,
that value must never become valid again for different content. Two rules
follow: no backend without optimistic concurrency ("non-OCC", any version
before this change) may write votes while a revision-aware GUI or client can
act on the revisions it read; and no revision ever moves backwards (no
`DROP COLUMN` / re-create, no restore that brings older revisions back while
review is open).

The freeze (`POST /review/freeze` / `unfreeze`, `dashboard:admin`) is stored
in the database and honoured by every backend version (also non-OCC ones):
while frozen, every vote write is refused (409 `REVIEW_FROZEN`); reads
continue. All steps below are owner-controlled; agents run no migration or
operation on development or production.

**Deployment** (non-OCC → OCC):

1. Freeze review.
2. Run the migration (`nx run be:migrate`; additive), deploy the OCC backend
   (it refuses to start while a migration is pending), then the new GUI.
3. Before unfreezing, confirm that **no non-OCC backend instance** is still
   running (every replica/process restarted on the new build; no old
   instance behind the load balancer or in a draining state).
4. Unfreeze. GUIs loaded before the deployment cannot vote (428) until
   reloaded.

**Rollback** (OCC → earlier version):

- Preferred: **forward fix**, or redeploy the last OCC-compatible backend and
  GUI; the column and its revisions stay as they are.
- If a non-OCC backend must run: freeze first, and keep review **frozen for
  as long as any non-OCC backend serves**. It never writes a vote then, so no
  revision is skipped or reused. Do not unfreeze on a non-OCC backend. Leave
  the `revision` column in place (it is additive; the non-OCC backend
  ignores it, and new rows get the default only while it could write, which
  the freeze prevents).
- Return to an OCC-compatible version (still frozen), check that no non-OCC
  instance is left, then unfreeze.
- Never run `nx run be:migrate-down` for this migration in production: it
  drops the column, and re-applying it starts every vote at revision 1
  again, so a revision issued before (e.g. 2) could become valid again for
  different content; a later one-off increment does not repair that. The
  `down` exists for local and test databases (covered by the PostgreSQL
  integration tests) only.
- If votes were ever written by a non-OCC backend after OCC had been live
  (a procedure failure), their revisions were not incremented: treat every
  revision issued since as unsafe — keep review frozen, raise all revisions
  (see below) and have every client reload before unfreezing.

**Backup and restore.** Restoring a backup brings back older revisions, which
clients may have read before (with the content they had then) and which
later changes can reach again. So, before unfreezing a restored database:
keep review frozen; raise every revision beyond any value issued since the
backup was taken, e.g.
`UPDATE patient_image_review_votes SET revision = revision + 1000000` (any
offset larger than the number of changes a single vote can have received
since the backup; revisions stay positive integers and only grow); deploy an
OCC backend only; have every client reload; then unfreeze. Never restore a
dump of `patient_image_review_votes` into a live, unfrozen review.

### Rollout: `audit review-state` / `backfill review-state`

Three migrations: `202609302000-review-status-uncertain` (enum value, no data
change), `202609302010-review-semantics-schema` (tables and nullable
`reviewState` / `reviewStateSource`; existing rows stay NULL = not derived
yet) and `202609302020-review-state-required` (NOT NULL; **refuses without
changes** while any image has no derived state). The backend requires all
three, so it cannot run on half-migrated data.

- `node migrate.js audit review-state [--report <file.json>]` (read-only):
  images without a derived state, ambiguous legacy resolutions (image id,
  series id, which legacy fields are set, vote counts), derived images whose
  caches differ from a recomputation, votes without history. Exit code 1
  while anything is not derived or a cache mismatches.
- `node migrate.js backfill review-state [--apply] [--report <file.json>]`:
  derives the state of every image whose `reviewState` is NULL from its votes
  and stores all caches (`updatedAt` unchanged). Dry-run unless `--apply`;
  idempotent (derived images are skipped); never creates completions.
- Legacy admin resolutions never recorded a label, so an image with any
  legacy resolution field (`status = admin_resolved`, `adminResolutionId`,
  `adminResolutionName`, `resolutionComment`, `resolvedAt`) is **left
  untouched and reported** until an operator decides per image:
  `--legacy-resolution <imageId>=NORMAL|ABNORMAL|UNCERTAIN|IGNORE` (repeatable)
  with the mandatory `--operator "<name>"`:
  - a label: an active resolution with origin `legacy_confirmed`; the
    historical resolver id/name, comment and time (`legacyResolvedAt`) are
    kept as recorded (NULL when unknown — never invented);
    `confirmedByName` = the operator;
  - `IGNORE`: the same historical data as inactive history (origin
    `legacy_unlabeled`, `supersededByName` = the operator); the state comes
    from the votes and the legacy cache fields are cleared.
  Every decision is validated before anything is written and listed in the
  report (image id, decision, operator, outcome).
- Output and reports contain internal ids, field names, codes and counters
  only (no resolver names, comments or DICOM data).

Production order:

1. Back up the database (`pg_dump -Fc ...`).
2. Deploy without restarting, then
   `node migrate.js up --to 202609302010-review-semantics-schema`.
3. `node migrate.js audit review-state --report ~/review-audit.json`.
4. `node migrate.js backfill review-state --report ~/review-dry-run.json`;
   review the planned states and `statusTransitions` (e.g.
   `normal->not_reviewed` for images without votes).
5. Decide every ambiguous legacy resolution with a physician/admin.
6. `node migrate.js backfill review-state --apply --legacy-resolution <id>=<...> ... --operator "<name>" --report ~/review-apply.json`
   (decisions can also be applied in several runs).
7. `node migrate.js audit review-state` — must exit 0 (`notDerived: 0`,
   `cacheMismatches: 0`).
8. `node migrate.js up` (applies `202609302020-review-state-required`), then
   `node migrate.js status` (exit 0).
9. Restart the backend.

## Study/Series navigation (API)

The GUI browses Patient → Study → Series (`hierarchy.api.routes.ts`,
`services/hierarchy.service.ts`). All routes need
authentication; every lookup checks Series → Study → Patient (not trashed):
a foreign, unknown or trashed one is the same 404.

| Route | Returns |
| --- | --- |
| `GET /patients/:patientId/studies` | studies (date, time, series/image counts, review summary) |
| `GET /patients/:patientId/studies/:studyId/series` | the study and its series (number, description, modality, image type, kernel, slice thickness, counts, review summary, `orientationCount`, `multiFrameImageCount`, `geometryCount`, `geometryIncompleteCount`, `reviewable`) |
| `GET /patients/:patientId/series/:seriesId` | the series and its images in display order: `fileUrl` (the authenticated file route), `instanceNumber`, `orientationGroup`, `isBroken`, `brokenReason`, `reviewState`, `reviewStateSource`, the compatibility caches, votes, `implicitNormals`; `review`: the current `imageSetRevision` and every reviewer's latest completion (`current`, `uncoveredImageCount`) |
| `POST /patients/:patientId/series/:seriesId/review/complete` `{presentedImageIds}` | the caller's Complete review of the series |
| `POST /patients/:patientId/series/:seriesId/review/votes` `{imageIds, vote}` | the caller's vote on many images of the series |

- No DICOM UIDs, hashes, stored paths (`source`) or file names are returned.
- Review summaries (`total`, `broken`, `notReviewed`, `normal`, `abnormal`,
  `uncertain`, `conflicted`) are counted in SQL from `reviewState`; the state
  counts are of non-broken images, so `total = broken + states`.
- Image order (`services/series-stack.ts`): non-broken images by orientation
  group (parallel slice normals, |dot| ≥ 1 − 1e-3; groups in the order of
  their first image by instance number), within a group by
  ImagePositionPatient · normal, then instance number, then id; broken
  images last.
- A series is viewable and can be finished as a whole only when it is one
  complete simple stack (non-broken images): `orientationCount == 1 &&
  multiFrameImageCount == 0 && geometryCount == 1 && geometryIncompleteCount
  == 0` (geometry = rows, columns, pixel spacing to 1e-6 mm; incomplete = one
  of them or IOP / IPP missing). The server derives `reviewable` with the
  same rule (`isSimpleStack`) for the API, and the GUI only displays it;
  otherwise the GUI shows a warning and no viewer, and the server refuses
  Complete review with 409 `SERIES_NOT_FULLY_REVIEWABLE`. It also
  refuses with 409 `SERIES_CHANGED` unless `presentedImageIds` are exactly
  the series' non-broken images (images added since the viewer loaded are
  never completed unseen); the GUI enables the button only once the viewer
  loaded every image without errors.
- Series completions record `scopeSeriesId`; completions made per cluster
  (before `202609302100-review-completion-series-scope`, or by the removed
  cluster endpoint) keep their value in `legacyScopeClusterId`. Exactly one
  is set; no code writes the legacy column.
- `POST /llm/check-items` `{patientId, seriesId, imageIds}`: every image must
  belong to that Series of that (active) patient, else 404 (the same for
  unknown and foreign ids); only then are the files sent to the LLM service.
- Read-only readiness check (counts only: series with several orientations
  or multi-frame images, images without a series, broken images):
  `db/queries/series-readiness.sql` (e.g. `psql "<connection>" -f
  series-readiness.sql`). Run it only where you are allowed to query.

## Legacy clusters removed

Migration `202610010000-drop-patient-image-clusters` (**irreversible**)
removed the heuristic image clusters:

- dropped `patient_images_clusters`, `patients_images."clusterId"` and
  `patients_images.details` (the cluster heuristic's geometry and outliers,
  including temporary extraction paths);
- `patients_images."seriesId"` NOT NULL, ON DELETE CASCADE;
- `patient_image_review_completions."scopeClusterId"` renamed to
  `legacyScopeClusterId` (values kept; not mapped to Series: a cluster could
  hold several Series).

**Preflight** (inside the migration, table locked; it refuses without
changes): every image must have a Series (`seriesId`) and verified metadata
(`fileSha256`), broken images included. It lists the counts and up to 50
image UUIDs. Nothing deletes such images automatically: they need a
decision. `node migrate.js audit cluster-removal [--report <file.json>]`
(read-only; counts and image UUIDs only) reports the same checks (exit 0
when ready).

**Removed**: the cluster API (`GET /patients/slug/:slug/clusters/cluster/:n`,
`PATCH` / `DELETE /patients/clusters/:id`, `POST /patients/clusters/:id/review/finish`)
answers **410 Gone** `{code: 'CLUSTERS_REMOVED'}` with guidance (no redirect:
a cluster could hold several Series); `GET /patients` returns
`studyCount` / `imageCount` instead of clusters; the GUI cluster page,
`inReview` switch and cluster deletion are gone (old bookmarks
`/patients/:slug/:cluster` show a notice linking to the patient).

**Import**: no grouping, no cluster; every image with valid pixel data and
Study / Series UIDs is stored under its Series, whatever its geometry (the
old heuristic silently dropped "geometry outliers"). New files go to
`/uploads/<patientId>/<seriesId>/<imageId>.dcm` (database UUIDs only: no
file name, no DICOM UID). Existing files are **not moved**: their `source`
keeps the old `/uploads/<patientId>/<clusterId>/<name>` location. `source` is
only a storage locator; ownership is always image -> Series -> Study ->
Patient.

**Maintenance commands**: `backfill dicom-metadata`, `backfill study-series`
and `cleanup duplicate-sop` read the clusters; they work until the removal
and refuse after it (`This command is obsolete since migration
202610010000-...`): the preflight guarantees they have nothing left to do.
`audit` / `backfill review-state` keep working.

**Legacy artifacts that remain (historical, no active use)**: stored file
paths naming an old cluster folder, `legacyScopeClusterId` of old
completions, and `slicePosition` values computed along an old cluster normal.

**Rollback**: `down` refuses (clusters cannot be reconstructed). Restore the
pre-migration backup; files were not moved, so the previous build works on
the restored database.

Production order (the database must be at `202609302100`, i.e. PR6):

1. Back up the database (`pg_dump -Fc ...`).
2. Deploy without restarting, then
   `node migrate.js up --to 202609302100-review-completion-series-scope`.
3. If needed: `backfill dicom-metadata` and `backfill study-series`
   (dry-run, review, `--apply`), see above.
4. Read-only checks, reviewed before going on:
   `psql ... -f db/queries/series-readiness.sql` and
   `node migrate.js audit cluster-removal --report ~/cluster-removal.json`
   (must say ready; otherwise stop and decide about the listed images).
5. `node migrate.js up` (the irreversible removal), then
   `node migrate.js status` (exit 0).
6. Restart the backend.

## ML dataset snapshots

Migration `202610020000-dataset-snapshots`; code in
`services/dataset-snapshot/`. A snapshot is an immutable, versioned dataset
for one ML experiment ("model X was trained from snapshot Y").

- **Lifecycle**: `DRAFT` (configuration and seed only, no membership; can be
  edited, previewed, deleted) -> `FINALIZED` (membership stored once;
  immutable) -> `ARCHIVED`. A finalized snapshot is never rebuilt or
  deleted. Database triggers refuse any change of finalized rows (SQLSTATE
  55000); only `FINALIZED -> ARCHIVED` is allowed.
- **Tables**: `dataset_snapshots` (configuration, seed, creator, finalizer,
  review freeze id, counts, exclusion counts), `dataset_snapshot_patients`
  (the split unit: one split per patient), `dataset_snapshot_items` (the
  included images: label, frozen review state / source, active resolution /
  completion id, vote counts, order in the series, verified SHA-256 and size;
  a composite FK makes an image carry its patient's split),
  `dataset_snapshot_exclusions` (every other image with its reason). Never
  stored: `source` paths, file names, DICOM UIDs, PHI.
- **Configuration v1** (stored fully resolved; an unknown version is
  rejected): task `CT_SLICE_BINARY_CLASSIFICATION`, labels NORMAL /
  ABNORMAL, `includeReviewSources` (default VOTES, RESOLUTION,
  FINISH_REVIEW), `requireFullyReviewableSeries`, `excludeBroken`, split
  ratios (default 0.70 / 0.15 / 0.15, summing to 1), `seed`,
  `minPatientsPerSplit`.
- **Eligibility**: `reviewState` NORMAL / ABNORMAL (the authoritative
  result; votes are never re-counted) from an included source, patient not
  in the trash, image not broken, Series fully reviewable (the shared
  `isSimpleStack` rule), file verified. Otherwise the first matching reason:
  `PATIENT_TRASHED`, `BROKEN`, `SERIES_NOT_FULLY_REVIEWABLE`,
  `NOT_REVIEWED`, `UNCERTAIN`, `CONFLICTED`, `REVIEW_SOURCE_NOT_INCLUDED`,
  `MISSING_FILE_HASH`, `MISSING_FILE`, `FILE_SIZE_MISMATCH`,
  `FILE_HASH_MISMATCH`.
- **Split** (`GLOBAL_QUOTAS_STRATIFIED_SHA256_RANK_V1`, by patient; no
  randomness): global patient quotas from the ratios (largest remainder;
  `minPatientsPerSplit` enforced on them); strata NORMAL_ONLY /
  ABNORMAL_ONLY / MIXED share every split's capacity in proportion (exact
  totals); within a stratum patients are ordered by
  `SHA-256("dataset-split:v1:" + seed + ":" + patientGroupKey)` and fill TEST,
  VALIDATION, then TRAIN. The grouping key is the internal Patient id (a
  future de-identified key can take its place).
- **Preview** (DRAFT, no writes, no freeze needed): eligible patients /
  images, labels, sources, exclusions by reason, strata, quotas, per-split
  counts. Only cheap file checks (hash recorded, file exists, size).
- **Finalization** (no manual freeze needed; live review → short freeze →
  immutable snapshot → review open again):
  1. *verify* (no transaction, review open): every candidate file is
     resolved safely and **re-hashed (SHA-256, streamed)** against
     `fileSha256` (`fileVerification = SHA256_REHASHED`); catch-up passes
     cover images that became candidates meanwhile;
  2. *capture point* (milliseconds): the review-freeze lock in **exclusive**
     mode (waits at most 15 s for label mutations in flight, else 409
     `REVIEW_FREEZE_CHANGING`), `pg_export_snapshot()` imported into a new
     REPEATABLE READ transaction, lock released. Meanwhile every label
     mutation is refused at once with 409 `REVIEW_LOCKED` (archive-wide:
     a snapshot covers every patient); reads, imports and patient metadata
     are never blocked. A rollback or a lost connection releases the lock;
  3. *build* (review open, on the imported view): the snapshot row
     `FOR UPDATE` (still a DRAFT), membership and split, patients, items
     (label, review state/source, explicit vote counts, `implicitNormals`)
     and exclusions (reason, review state/source and the same opinion
     counts, e.g. why an image is `CONFLICTED`) stored; the capture window
     recorded as `reviewFreezeId` (the manual freeze active at the capture
     point, else a closed `review_freezes` row); FINALIZED. Votes committed
     after the capture point are not in it; a failure publishes nothing
     (the snapshot stays a DRAFT).
- **Source deletion**: items reference `patients_images` with ON DELETE
  RESTRICT. Permanent patient deletion is refused with 409
  `PATIENT_IN_DATASET_SNAPSHOT` (the snapshot ids and names) when any of its
  images is in a finalized / archived snapshot; drafts never block it.
  There is no erasure / retirement procedure yet.
- **Consumers** must verify each file against the item's `fileSha256`
  before use; the bytes are reproducible only while they match.

API (`dashboard:admin`): `POST /dataset-snapshots`, `GET /dataset-snapshots`,
`GET | PATCH | DELETE /dataset-snapshots/:id`, `POST /dataset-snapshots/:id/preview`,
`POST /dataset-snapshots/:id/finalize`, `POST /dataset-snapshots/:id/archive`,
`GET /dataset-snapshots/:id/items?split=&after=&limit=` (the manifest; the
only response with file hashes).

CLI (the same service; **preferred for finalizing large datasets**, as
every file is re-hashed):

```sh
node migrate.js dataset-snapshot preview <snapshotId> [--report ~/preview.json]
# no manual freeze needed: labels are captured at a short internal lock
node migrate.js dataset-snapshot finalize <snapshotId> --operator "<name>"
```

## Commands

The CLI is bundled as `migrate.js` next to `main.js` and uses the same
environment (`DB_USER`, `DB_PASS`, `DB_NAME`, `DB_HOST`; `.env` in the working
directory, and `apps/be/.env.local` when run through Nx).

| Development (repo root)             | Deployed build (`dist/apps/be`)   | What it does                                              |
| ----------------------------------- | --------------------------------- | --------------------------------------------------------- |
| `npm run be:migrate`                | `node migrate.js up`              | apply all pending migrations                              |
| —                                   | `node migrate.js up --to <name>`  | apply pending migrations up to and including `<name>`     |
| `npm run be:migrate:status`         | `node migrate.js status`          | applied / pending migrations (exit 1 if not up to date)   |
| `npm run be:migrate:down`           | `node migrate.js down`            | revert **only the latest** migration                      |
| `npm run be:migrate:baseline:check` | `node migrate.js baseline --check` | compare an existing schema with the baseline (read-only) |
| `npm run be:migrate:baseline:apply` | `node migrate.js baseline --apply` | record the baseline for an existing schema               |
| `npm run be:backfill:dicom-metadata` | `node migrate.js backfill dicom-metadata` | metadata backfill, dry-run (see above)         |
| `npm run be:backfill:dicom-metadata:apply` | `node migrate.js backfill dicom-metadata --apply` | metadata backfill, write              |
| `npm run be:backfill:study-series` | `node migrate.js backfill study-series` | Study/Series linking, dry-run                       |
| `npm run be:backfill:study-series:apply` | `node migrate.js backfill study-series --apply` | Study/Series linking, write             |
| `npm run be:cleanup:duplicate-sop` | `node migrate.js cleanup duplicate-sop` | duplicate SOP audit, dry-run                        |
| `npm run be:cleanup:duplicate-sop:apply` | `node migrate.js cleanup duplicate-sop --apply` | clean SAFE_IDENTICAL duplicate groups   |
| `npm run be:audit:cluster-removal` | `node migrate.js audit cluster-removal` | cluster removal readiness (read-only)                 |
| `npm run be:audit:review-state` | `node migrate.js audit review-state` | review state verification (read-only)                      |
| `npm run be:backfill:review-state` | `node migrate.js backfill review-state` | review state derivation, dry-run                    |
| `npm run be:backfill:review-state:apply` | `node migrate.js backfill review-state --apply` | derive review states (legacy decisions: use `node migrate.js` directly) |

The `npm run` commands build the backend first. To target another database
than the one in `apps/be/.env.local`, set the variable in the shell (it takes
precedence), e.g. `DB_NAME=other_db npm run be:migrate:status`.

## New environment

1. Create the database: `createdb childbex` (or `CREATE DATABASE childbex;`).
2. Set `DB_*` for it.
3. Apply the migrations: `npm run be:migrate` (deployed: `node migrate.js up`).
4. Check: `npm run be:migrate:status` — everything `applied`, nothing `pending`.
5. Start the backend.

## Existing environment (created before migrations)

Databases created by the old startup `sync({ alter: true })` already have the
schema but no `migrations_meta`. Do **not** run `up` there (it refuses: the
baseline would try to recreate existing tables). Instead record the baseline
once, after checking that the live schema really is the expected one:

1. **Back up** the database: `pg_dump -Fc -f childbex-before-baseline.dump <db>`.
2. **Inspect** the live schema, e.g. `psql <db> -c '\d+ patients'` (and the
   other three tables), and run the read-only check:
   `npm run be:migrate:baseline:check` (deployed: `node migrate.js baseline --check`).
   - `ERROR` lines (missing tables/columns, other types or nullability,
     missing enum values, unique indexes, foreign keys): the application
     would not work correctly on this schema. **Stop** and resolve it
     manually; nothing is changed or recorded.
   - `WARNING` lines are left for review and later cleanup by a dedicated
     migration, e.g. `N duplicate unique indexes on patients_images(source)`
     (every old startup's `alter` added another copy), unexpected extra
     columns or enum values.
3. **Record** the baseline: `npm run be:migrate:baseline:apply`
   (deployed: `node migrate.js baseline --apply`). It repeats the check,
   refuses on errors, and only inserts the baseline name into
   `migrations_meta`. The schema and data are not changed.
4. **Verify**: `npm run be:migrate:status` — the baseline is `applied`.
5. From now on apply future migrations with `npm run be:migrate`.

The baseline migration (`202609280000-baseline-schema`) is **not reversible**:
`down` refuses instead of dropping all tables and data.

## Development

- **Create a migration**: add `migrations/YYYYMMDDHHmm-<description>.ts`
  exporting a `Migration` (`name` equal to the file name, `up`, and `down`
  when reverting is safe), and append it to the list in `migrations/index.ts`
  (migrations are bundled, not discovered from the file system; the list
  order is the order of application).
  - Run the changes in a transaction (`sequelize.transaction(...)`); DDL is
    transactional in PostgreSQL. Exceptions that cannot run in a
    transaction (e.g. `CREATE INDEX CONCURRENTLY`) need their own migration.
  - Never import application models: a migration must keep doing exactly the
    same even when the models change later. Use SQL or `queryInterface`.
  - Update the model definitions in the same change.
- **Apply**: `npm run be:migrate`
- **Status**: `npm run be:migrate:status`
- **Roll back the latest**: `npm run be:migrate:down`

### Tests

Unit tests need no database. The PostgreSQL migration tests
(`migrations.integration.spec.ts`) run only when `TEST_DATABASE_URL` points to
a **dedicated test database** whose name contains `test` — every test drops
and recreates its `public` schema:

```sh
createdb childbex_migrations_test
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/childbex_migrations_test npm run be:test
```

Without `TEST_DATABASE_URL` they are reported as skipped.

The same applies to every `*.integration.spec.ts` suite (review, dataset
snapshots, hierarchy, deduplication, backfills, cleanup, cluster removal,
unique SOP). Each derives its own database `<name>_<suffix>` from
`TEST_DATABASE_URL` (created when missing) and recreates its `public` schema
in every test, so suites never share data; the base database is used by the
migration suite.

#### Local PostgreSQL integration gate

The PostgreSQL integration tests are run **locally**, not in CI (the CI
`Node / Nx` job reports them as skipped). Run all of them with one command:

```sh
# bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/childbex_test npm run be:test:integration
```

```powershell
# PowerShell
$env:TEST_DATABASE_URL = 'postgres://user:pass@localhost:5432/childbex_test'
npm run be:test:integration
```

Test database: use the dedicated **`childbex_test`** on the local server.
The suites use `childbex_test` itself (migrations) and
`childbex_test_backfill`, `_cleanup`, `_cluster_removal`, `_datasets`,
`_dedup`, `_hierarchy`, `_navigation`, `_review`, `_review_backfill` and
`_unique` (created on first run when missing). Between runs their `public`
schema is empty. Never use the development database (`childbex`, or the
`DB_NAME` of `.env.local`), a production or shared database, or real
patient data: every test drops and recreates `public`, and all fixtures
are synthetic.

`scripts/postgres-integration-gate.js` (behind the npm command):

- refuses a missing `TEST_DATABASE_URL`, any database other than exactly
  `childbex_test`, a non-local host, a port other than 5432 and any query
  parameters (such as `?host=` or `?options=`, which would change the
  connection) or fragment;
- fails when the server is unreachable, or when the connection the server
  reports is not `current_database() = childbex_test` on a loopback address
  and port 5432;
- fails when the integration suites on disk differ from its
  `REQUIRED_SUITES` inventory (add a new suite there);
- runs them through `be:test` with `--skip-nx-cache`, one suite at a time,
  and judges only Jest's JSON report: it fails on any failed or skipped
  test, a suite with zero passing tests, or zero tests in total;
- prints the PostgreSQL version, the database, the commit and the passed /
  failed / skipped counts per suite.

`npm run be:test:integration -- --self-test` checks the gate's own failure
detection without a database.

## Production

1. **Back up** the database (`pg_dump -Fc ...`) before every migration.
2. Deploy the new build **without restarting** the backend yet.
3. Run the migrations explicitly in the deployment directory, with the same
   environment as the backend: `node migrate.js up`.
4. Verify: `node migrate.js status` (exit code 0, nothing pending).
5. Restart the backend (e.g. `pm2 restart app.childbex`).

Migrations never run automatically on startup; a backend started before step
3 refuses to start and names the pending migrations.
