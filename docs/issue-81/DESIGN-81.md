# Issue #81: persistence design for DICOM annotations (approved architecture)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Status:** architecture **approved** by the owner on 2026-12-11 (Phase 81.1.2),
after the independent review of Phase 81.1.1 was accepted. Every decision
OD-1 … OD-18 is approved as its recommended default (DECISIONS-81.md),
including N = 90 days (OD-9). No runtime code, schema or migration exists yet;
implementation follows the dependency gates (#99 for 81.2, #100 for 81.3b) and
the mandatory acceptance gates F7–F10 (§14).
**Phase 81.1.1 (architecture hardening)** revised §3, §4–§7, §8.1–§8.3, §8.5, §9 and §10
for the independent review's findings F1–F6 on `ebb6c9d`. Each finding is
demonstrated against the Phase 81.1 models and fixed in the corrected ones
(REPORT-81.1.md §8; `results/SUMMARY.md`).
Evidence: [REPORT-81.1.md](REPORT-81.1.md), [TEST-MATRIX-81.md](TEST-MATRIX-81.md).
Decisions: [DECISIONS-81.md](DECISIONS-81.md) (OD-1 … OD-18, all approved). Approved defaults are marked **(default, OD-n)** below.

Baseline: `main` at `42804ce`. It contains dwv 0.35.1, #80 (measurement policy,
load accounting), #82 (keyboard isolation), #83 and #98 (Research Project schema).
#99 (project-scoped backend) and #100 (project-aware Viewer) are not merged. They are prerequisites of 81.2 and 81.3b (DECISIONS §1).

## As implemented in Phase 81.2 (backend), after the #99 merge

#99 was merged into `main` (`345d101`) and the backend was implemented in
Phases 81.2a/81.2b (REPORT-81.2a.md, REPORT-81.2b.md). The owner approved
these adjustments on 2026-12-13 (DECISIONS-81.md, "Owner adjustments after
the #99 merge"). **Where they differ from the sections below, they apply**; the
sections keep the 2026-12-11 design as the historical record, with inline notes.

- **Tables:** `project_image_annotations`, `project_image_annotation_mutations` (the `project_` convention; §5.1's `patient_image_*` names are historical). Migration `202612140000-project-image-annotations`.
- **Routes:** `GET …/projects/:projectId/patients/:patientId/series/:seriesId/annotations`; `PUT`/`DELETE …/projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId/annotations/:annotationId` (writes carry `studyId`, as #99's).
- **Authorization and scope:** `requireProjectClinicalReviewer` (OD-2, OD-17), `withProjectRead` + `projectSeriesChain` for reads, `withProjectMutation` (exported from `project-review.service.ts`, otherwise unchanged) for writes: freeze guard → project SHARE (ACTIVE) → patient SHARE → Study SHARE → Series FOR UPDATE → membership, then the annotation row FOR UPDATE and the image FOR SHARE.
- **Archived project (OD-4 adjusted):** uniform `404` for reads, writes and replays; rows and history kept; restoring the project makes them accessible again.
- **Freeze and snapshot lock (OD-5/OD-6 adjusted):** the shared #99 guard: `409 REVIEW_FROZEN` during a maintenance freeze, `409 REVIEW_LOCKED` while a snapshot capture holds the exclusive lock. Both are not-committed and retryable. A committed request is replayed **before** the guard by a read-only lookup that runs after the current role and scope checks, so a replay never writes and is answered during a freeze or lock.
- **Image hash:** returned only in the caller's own annotation views; images without a stored `fileSha256` are not annotatable (`422 IMAGE_NOT_ANNOTATABLE`).
- **I10 in PostgreSQL (new in 81.2b):** a trigger also enforces I10 for direct SQL. A create, and every revision step that leaves the row live (update, restore), requires the image row in the same Series to have `fileSha256 = imageSha256` (image row FOR SHARE, constraint name `pia_image_version`). Tombstones and purges are exempt.
- **81.2c (review corrections F11–F14, REPORT-81.2c.md):**
  - **Ledger history (I11, F11):** a row is created only at revision 1 and live; `updated`/`deleted` follow a live revision, `restored` a tombstone; steps are recorded in revision order; an `unchanged` or `purged` row names the revision and deleted state current when it was recorded; nothing follows a purge; one purge per annotation (`piam_purge_once`). Checked at commit by the deferred consistency trigger (`piam_consistent`) and at insert (`pia_initial`).
  - **Purge authorization (I8, F12):** the session setting `childbex.annotation_purge` no longer authorizes anything. A purge needs membership of the dedicated role `childbex_annotation_purger`, a tombstone at least 90 days old (OD-9), and an append-only record in `project_image_annotation_purge_authorizations` (reference, approver, recorded by that role), referenced by the `purged` ledger row. The refusal (`pia_purge_authorized`) names every missing condition. **The role does not exist yet, so every purge fails closed** (§10.3).
  - **Live writes (I10, F13):** a create or any revision step that leaves the row live also requires an annotatable image (not broken, single-frame, SOP UIDs and dimensions present: `pia_image_annotatable`), the representation's SOP Instance/Class UIDs equal to the image's (`pia_image_identity`), every point inside `[0, columns] × [0, rows]` and the label position inside OD-12's bounds (`pia_geometry_bounds`). A tombstone transition cannot change the representation, fingerprint or calibration (`pia_tombstone_content`), and stays allowed after the image changed.
  - **Freeze/lock refusal after a concurrent commit (F14):** when the #99 guard refuses a write (`REVIEW_FROZEN`/`REVIEW_LOCKED`), the service reconciles before answering, with the same authorization and scope checks and no write. If the key has committed, it answers the replay. If a guarded write may still commit (another transaction holds the shared review lock), it answers `409 MUTATION_OUTCOME_UNKNOWN`. Otherwise the refusal stands. The #99 lock order is unchanged.
- **Rollback (§13 adjusted):** `down` is allowed only while both tables are empty; it locks both tables ACCESS EXCLUSIVE, checks, and drops only its own objects by name (no CASCADE), in one transaction; otherwise it refuses and nothing changes.

## 1. Scope

**In scope:**
- The private viewer only (`SeriesImages.tsx` → `DicomViewer`).
- The current user's own Ruler and Rectangle annotations, with their label expression (`{length}` / `{surface}` plus note lines), label position and colour.
- Single-frame images whose volume #80 verified.

**Not in scope:**
- The public `/dwv` page. It stays local and temporary (§11).
- Other dwv shapes and multi-frame images (they fail closed).
- Sharing annotations with other users.
- Any change to votes, review completion, dataset snapshots or ML labels (§12).
- Clinical sign-off. The #80 physician wording acceptance remains a release gate.

## 2. DWV 0.35.1 facts the design depends on

All are verified on the installed package. The browser checks cited are in [results/SUMMARY.md](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/SUMMARY.md).

| # | Fact | Consequence |
|---|---|---|
| W1 | Every completed user change goes through `App#addToUndoStack`. This covers create, the Delete key, drag-to-trash, anchor drag end, shape move end, label move end and the label-text dialog. Undo and redo emit `undo`/`redo`. `undoadd` and `undo` fire **before** the command runs. The command name is `AddAnnotation-<uid>`, `RemoveAnnotation-<uid>` or `UpdateAnnotation-<uid>` (`event.target.getCurrentCommand().getName()`). Previews and in-progress drags never reach the stack. | The persistence boundary is one completed command, read in a microtask after the command ran (F1–F8). |
| W2 | `DrawLayer.setAnnotationGroup` pushes one `AddAnnotationCommand` per existing annotation onto the undo stack. `app.createAnnotationData(dataId)` + `addAndRenderAnnotationData(...)` (an empty group) followed by `DrawController#addAnnotation` adds no undo entry and fires no undo event. | Hydration uses the second path only (H1–H4). |
| W3 | `app.createAnnotationData` copies PatientName, PatientID, BirthDate and Sex into the group's meta. `toDicom` writes them into the SR. | Never store a group, an SR or meta. Store only the minimal representation (§3). |
| W4 | dwv's `Line` class is not exported. `AnnotationGroupFactory`, `getElementsFromJSONTags`, `Rectangle`, `Point2D` and `Annotation` are exported. | Restore builds a transient, in-memory TID 1500 SR (no patient attributes, no measured values) and reads it back through the public factory. Every result is then compared field by field with the record (`Object.is` on the numbers). Any difference refuses the record. |
| W5 | `trackingUid` = prefix + date to the second + a per-page counter. It collides across sessions. | Identity is a client UUIDv4 `id`. A restored annotation gets `trackingUid = 2.25.<uuid as integer>` (PS3.5 §B.2) (A8). |
| W6 | Shape points, Konva points and `labelPosition` are image-pixel (plane) coordinates. Zoom, pan, DPR and container size change only the stage transform. | Stored geometry is independent of view and device (A1, B1–B3 at DPR 1 and 2). |
| W7 | The `Rectangle` constructor normalises corners to (min, max). | v1 stores a rectangle normalised, and the validator refuses any other form (A2). |
| W8 | dwv 0.35.1 quirks. `checkElements` dereferences `ImplementationClassUID` without a guard, so it must be present; the codec uses a synthetic test-root value. The SR label position comes back as strings, while shape points come back as numbers; the codec assigns the public `labelPosition` field as numbers. | Covered by the codec's exact-match check. **Re-run the spike on any dwv upgrade** (R2). |
| W9 | `Annotation#setViewController` refuses UIDs that are not in the volume, and incompatible planes. dwv fires `dataadd` for annotation data under a separate data id. | Production `isStaleLoadEvent` already ignores the second. The implementation must keep this, with a regression test (R3). |

## 3. Representation (schema v1)

```json
{
  "schemaVersion": 1,
  "kind": "ruler",
  "image": { "sopInstanceUid": "1.2.826.0.1.3680043.10.9999.81.10.3.2", "sopClassUid": "1.2.840.10008.5.1.4.1.1.7", "frame": null },
  "geometry": { "points": [[40.25, 60.5], [150.75, 120.25]] },
  "label": { "expression": "{length}\nLesion A (synthetic)", "position": [177.834, 130.987] },
  "style": { "colour": "#ffff80" }
}
```

**Validation rules** (`codec.mjs` `validateRecord`; the same rules run on the server):
- Exact keys only.
- `kind` is `ruler` or `rectangle`.
- DICOM UID syntax, at most 64 characters.
- `frame` must be `null` (v1 is single-frame only).
- Two finite points. A rectangle must be in (min, max) form.
- Every measurement point must lie on the image, `[0, columns] × [0, rows]`: refused otherwise, never clamped (OD-12, approved; the reviewer's recommendation). The label position, which is not a measurement, may lie up to one image size outside.
- Label expression: at most 1000 characters; no control characters except TAB, LF and CR.
- Colour: `#rrggbb`, lowercase.

**Never stored:**
- Any measured value, whether from dwv quantification or the #80 policy (A5, D7).
- dwv or Konva objects, group meta, plane points, and dwv's tracking UID (it is derived from `id`).

**Where the measured value comes from at restore:**
- dwv recomputes it from the stored geometry and the loaded image's spacing.
- It is shown only through the production #80 policy (`readMeasurement`, `canvasLabelText`), so the #80 rules apply unchanged.
- The spike compares dwv's value with an independent oracle, for anisotropic 0.8/0.5 mm and isotropic 0.7 mm spacing (A9, A10).

## 4. Image identity and content version (F1)

An annotation is bound, **immutably**, to one image and to one **content version** of that image's file:
- `patientImageId`: the server's id that the private viewer requested the file by (`/api/v1/patients/:id/images/:imageId/file`);
- the DICOM `sopInstanceUid` and `sopClassUid` decoded from that file;
- `imageSha256`: the SHA-256 of the exact DICOM file bytes the annotation was drawn on. This is the catalog's existing `patients_images."fileSha256"` (`char(64)`, nullable, already used by #83 and the dataset snapshots).

A SOP Instance UID is **not** a content version. A re-import or a cleanup can replace a file and keep the UID (R1 and the regression tests use exactly that case). Nothing in this design treats an equal UID as "the same image".

The binding is never taken from slice order or file order (C0–C4).

**Content version rules:**
- **Create:** the request names `imageSha256`, computed by the client from the bytes it actually decoded. It must equal the image's current `fileSha256`. Otherwise the response is `409 IMAGE_VERSION_MISMATCH`, which is not retryable. An image without a `fileSha256` is not annotatable (`422 IMAGE_NOT_ANNOTATABLE`).
- **Update and restore** of a tombstone: the request's `imageSha256` must equal the image's current `fileSha256` (`409 IMAGE_VERSION_MISMATCH`, a stale client). The row's bound `imageSha256` must also equal it (`409 IMAGE_CHANGED`: the annotation belongs to a file that has since been replaced). An annotation is never re-bound to a new file version.
- **Delete** needs no version: a tombstone changes no geometry. An annotation of a replaced file can be deleted, but not edited or restored.
- **Atomicity with re-import:** the write transaction reads the image row `FOR SHARE`. A re-import that replaces `fileSha256` takes it `FOR UPDATE`. A write and a file replacement therefore never interleave.
- **List:** each item carries its bound `imageSha256` and `imageChanged = (bound ≠ current fileSha256)`.
- **Restore (client):** a record is refused when its `imageSha256` differs from the SHA-256 of the bytes loaded now (`imageVersionMismatch`), or when the server reports `imageChanged`. It checks both directions: a client with old cached bytes, and a server with a new file.

**Other server checks on every write** (unchanged from 81.1):
- The image belongs to the Series, and the Series to the patient and the project.
- The stored SOP Instance and Class UIDs equal the representation's.
- Rows and columns are present.
- NumberOfFrames is null or 1.

**Header fingerprint (descriptive):**
- What it is: `v1:<sha256>` over the geometry-defining header values (the #80 policy snapshot).
- It is kept as a cheap explanation of *why* a version differs: geometry changed (D1, `fingerprintMismatch`) versus only pixels changed (R1, `imageVersionMismatch` with an equal fingerprint).
- It is not the authority; `imageSha256` is (OD-15, approved).
- `calibrationBasis` is a descriptive audit column only. Values are always recomputed under #80.

**Restore refuses per record, and never guesses** (§8.2, F4). The codes are:
- `badRecord`, `badId`, `duplicate`, `unreadable`;
- the validator codes (`unsupportedFrame`, `outOfBounds`, …);
- `imageNotLoaded`, `imageIdMismatch`, `imageIdentityMismatch`, `fingerprintMismatch`, `imageVersionMismatch`, `imageChanged`;
- `dwvRefusedImage`, `dwvMismatch`.

A refused record stays on the server untouched, and the user sees a count of annotations that could not be shown (§8.4).

## 5. PostgreSQL schema (approved design; implemented in 81.2 as `project_image_annotations` / `project_image_annotation_mutations`, see "As implemented")

This is additive only. It follows the #98 conventions: composite FKs, `ON DELETE RESTRICT`, append-only triggers, `SET LOCAL lock_timeout = '5s'` and no down-migration of data. Section 5.2 lists the invariants that 81.2 must enforce **in the database**, not only in the API (F5).

### 5.1 Tables

```sql
CREATE TABLE patient_image_annotations (
  id                 uuid         NOT NULL,           -- client UUIDv4, never reused
  "projectId"        uuid         NOT NULL,           -- immutable
  "seriesId"         uuid         NOT NULL,           -- immutable
  "patientImageId"   uuid         NOT NULL,           -- immutable
  "ownerId"          varchar(255) NOT NULL,           -- token `sub` (server-derived), immutable
  "imageSha256"      char(64)     NOT NULL CHECK ("imageSha256" ~ '^[0-9a-f]{64}$'),  -- content version, immutable (F1)
  revision           integer      NOT NULL CHECK (revision >= 1),
  deleted            boolean      NOT NULL DEFAULT false,
  purged             boolean      NOT NULL DEFAULT false,
  "schemaVersion"    smallint     NOT NULL CHECK ("schemaVersion" = 1),
  kind               varchar(16)  NOT NULL CHECK (kind IN ('ruler', 'rectangle')),  -- immutable
  representation     jsonb,                           -- NULL only after the retention purge
  "imageFingerprint" varchar(67)  NOT NULL CHECK ("imageFingerprint" ~ '^v1:[0-9a-f]{64}$'),
  "calibrationBasis" varchar(32),
  "createdAt"        timestamptz  NOT NULL,           -- immutable
  "updatedAt"        timestamptz  NOT NULL,
  "deletedAt"        timestamptz,
  "purgedAt"         timestamptz,
  CONSTRAINT patient_image_annotations_pkey PRIMARY KEY (id),
  CONSTRAINT pia_project_series_fk FOREIGN KEY ("projectId", "seriesId")
    REFERENCES project_series ("projectId", "seriesId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT pia_series_image_fk FOREIGN KEY ("seriesId", "patientImageId")
    REFERENCES patients_images ("seriesId", id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT pia_representation_object CHECK (
    representation IS NULL OR (jsonb_typeof(representation) = 'object'
      AND octet_length(representation::text) <= 8192
      AND representation->>'kind' = kind
      AND (representation->>'schemaVersion')::int = "schemaVersion")),
  CONSTRAINT pia_deleted_at CHECK (deleted = ("deletedAt" IS NOT NULL)),
  CONSTRAINT pia_purge CHECK (
    (NOT purged AND "purgedAt" IS NULL AND representation IS NOT NULL)
    OR (purged AND deleted AND "purgedAt" IS NOT NULL AND representation IS NULL))
);
CREATE INDEX pia_owner_series_live ON patient_image_annotations ("projectId", "seriesId", "ownerId") WHERE NOT deleted;
CREATE INDEX pia_image ON patient_image_annotations ("patientImageId");
CREATE INDEX pia_purge_due ON patient_image_annotations ("deletedAt") WHERE deleted AND NOT purged;

CREATE TABLE patient_image_annotation_mutations (    -- idempotency ledger = minimal history (OD-10, OD-18)
  "annotationId"    uuid         NOT NULL REFERENCES patient_image_annotations (id) ON DELETE RESTRICT,
  "mutationId"      uuid,                             -- NULL only for action = 'purged'
  "ownerId"         varchar(255) NOT NULL,            -- = the row's owner (the replay key is scoped)
  "projectId"       uuid         NOT NULL,
  "seriesId"        uuid         NOT NULL,
  "actorId"         varchar(255) NOT NULL,            -- token `sub`, or 'system:purge:<authorization ref>'
  action            varchar(16)  NOT NULL CHECK (action IN ('created', 'updated', 'deleted', 'restored', 'unchanged', 'purged')),
  "revisionBefore"  integer      NOT NULL,
  "revisionAfter"   integer      NOT NULL,            -- the APPLIED revision (F2)
  "resultDeleted"   boolean      NOT NULL,
  "requestHash"     char(64),                         -- sha256 of the canonical request; NULL for 'purged'
  "responseStatus"  smallint     NOT NULL,
  "createdAt"       timestamptz  NOT NULL,
  CONSTRAINT piam_key UNIQUE ("annotationId", "mutationId"),
  CONSTRAINT piam_step CHECK (
    (action IN ('created','updated','deleted','restored') AND "revisionAfter" = "revisionBefore" + 1)
    OR (action IN ('unchanged','purged') AND "revisionAfter" = "revisionBefore")),
  CONSTRAINT piam_mutation CHECK ((action = 'purged') = ("mutationId" IS NULL) AND (action = 'purged') = ("requestHash" IS NULL))
);
CREATE UNIQUE INDEX piam_revision ON patient_image_annotation_mutations ("annotationId", "revisionAfter")
  WHERE action IN ('created','updated','deleted','restored');
```

The ledger stores **no representation, note text or geometry**: only the digest of the request (regression F5). Its `UNIQUE ("annotationId", "mutationId")` lets two `NULL` purge rows coexist; every API mutation has a key.

### 5.2 Invariants enforced in PostgreSQL (F5)

| # | Invariant | Mechanism |
|---|---|---|
| I1 | `id`, `projectId`, `seriesId`, `patientImageId`, `ownerId`, `imageSha256`, `kind` (F10), `createdAt` never change | `BEFORE UPDATE` trigger: `RAISE` if any differs from `OLD` |
| I2 | Rows are never deleted (tombstones only) | `BEFORE DELETE` trigger `RAISE`; `REVOKE DELETE` from the application role |
| I3 | `revision` changes only by +1, and only with a matching ledger row in the same transaction | trigger: `NEW.revision IN (OLD.revision, OLD.revision + 1)`; `DEFERRABLE INITIALLY DEFERRED` constraint trigger: for every committed revision there is exactly one ledger row with `revisionAfter = revision` (`piam_revision`) |
| I4 | A row is created only together with its `created` ledger row | the same deferred constraint trigger, on INSERT |
| I5 | The ledger is append-only | `BEFORE UPDATE OR DELETE` trigger `RAISE`, as #98's event tables |
| I6 | A ledger row's owner and scope are its row's | `BEFORE INSERT` trigger compares with the row |
| I7 | `deleted` ⇔ `deletedAt`; `purged` ⇒ deleted, `purgedAt` set, representation NULL; not purged ⇒ representation present | `pia_deleted_at`, `pia_purge` CHECKs |
| I8 | Only the purge can clear a representation, and only on a tombstone | `BEFORE UPDATE` trigger: `representation` set to NULL only when `NEW.purged AND OLD.deleted` and the transaction-local setting `childbex.annotation_purge = 'authorized'` (§10.3). **81.2c (F12): the setting is no longer accepted; the purge role, 90-day retention and an authorization record are required (see "As implemented").** |
| I9 | A restore (`deleted` true → false) is impossible after a purge | trigger: `OLD.purged ⇒ NEW.purged AND NEW.deleted` |
| I10 | The bound file is the image's file at write time | **81.2b: also a `BEFORE INSERT OR UPDATE` trigger (`pia_image_version`) for live writes; see "As implemented".** Originally: API transaction: `SELECT … FROM patients_images … FOR SHARE`, then compare `fileSha256` (§4). This is not a trigger, because the file legitimately changes later and the row then reads `imageChanged`. |

The reference model mirrors I1 (non-writable fields), I3–I7 and I9 in `checkInvariants()`, which is asserted after the lifecycle and purge regressions.

**Notes:**
- `representation` is the whole v1 object; the jsonb CHECKs are a backstop. The full validator runs in the API, with the same rules as `validateRecord` and bounds from `patients_images.rows/columns`.
- Patient hard deletion is already impossible for a Series attached to a project (`project_series` RESTRICT and the no-detach trigger, #98). These FKs add no new blocking (OD-8).

## 6. API (approved design)

The API is project-scoped, consistent with #97/#99. It uses the existing Koa and Keycloak middleware. All request ids are UUIDv4.

```
GET    /api/v1/projects/:projectId/patients/:patientId/series/:seriesId/annotations
PUT    /api/v1/projects/:projectId/patients/:patientId/series/:seriesId/annotations/:annotationId
DELETE /api/v1/projects/:projectId/patients/:patientId/series/:seriesId/annotations/:annotationId
```

> **Adjusted 2026-12-13 (Phase 81.2b, owner decision):** the mutation routes include `studyId`, like the #99 review mutations. The read route is unchanged. As implemented:
>
> ```
> GET    /api/v1/projects/:projectId/patients/:patientId/series/:seriesId/annotations
> PUT    /api/v1/projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId/annotations/:annotationId
> DELETE /api/v1/projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId/annotations/:annotationId
> ```
>
> A wrong `studyId` for the Series is the uniform `404 NOT_FOUND` (step 3). A path id that is not a UUID at all is refused with `400` by the shared request-schema validator before step 2, which uses the same body as every other route. A UUID with upper-case letters passes that validator and is refused at step 2 with `400 INVALID_REQUEST`.

**Order of checks** (each step answers before the next runs):
1. **Authentication and role.** The caller has `doctor` or `principle` (OD-2), read from the realm and the ChildBEx client (OD-17). Otherwise `401`/`403`. The owner is the token `sub`; a client-sent author is never accepted.
2. **Syntax.** UUIDs, revision, fingerprint and `imageSha256` syntax. Otherwise `400 INVALID_REQUEST`.
3. **Scope, through #99's project resolver** (not a copy, F6): the project exists, the Series is in `project_series`, the Series belongs to the patient, and the patient is not trashed. Otherwise `404 NOT_FOUND`.
4. **Idempotency lookup** of (`annotationId`, `Idempotency-Key`). A ledger row counts only if it belongs to the caller **and** this scope; otherwise `404 NOT_FOUND` (F6). Same request hash: the replay (§7.2). Different hash: `422 MUTATION_ID_REUSED`.
5. **Ownership.** An id that exists but is not the caller's row in this scope gives `404 NOT_FOUND`, byte-identical to an unknown id (F6). This covers another user's id, the caller's own id in another project or Series, a create on a taken id, and an update of an id that does not exist.
6. **Write gate:** archived project, maintenance freeze, optional project dataset freeze (§9).
7. **Purged:** `410 ANNOTATION_PURGED`.
8. **Image:** in the Series (`404`); binding unchanged (`409 IMAGE_BINDING_IMMUTABLE`); annotatable (`422`); content version (`409 IMAGE_VERSION_MISMATCH`, then `409 IMAGE_CHANGED`, §4).
9. **Representation validator** (`422 INVALID_ANNOTATION:<code>`) and SOP identity (`422 IMAGE_IDENTITY_MISMATCH`).
10. **OCC** (`409 REVISION_CONFLICT` with `current`), then commit (§7).

**Synthetic examples:**

```http
PUT …/annotations/0b7c5d2e-3f4a-4b6c-9d8e-1a2b3c4d5e6f
Idempotency-Key: 7f9e2c1a-5b3d-4e8f-a6c7-0d1e2f3a4b5c
If-Match: "0"                         ← expected revision; "0" = create
Content-Type: application/json

{ "patientImageId": "5e2a…", "imageSha256": "3b1f…(64 hex)", "imageFingerprint": "v1:9c4f…", "representation": { …v1… } }

201 { "id": "0b7c…", "revision": 1, "deleted": false, "action": "created", "replayed": false,
      "current": { "id": "0b7c…", "revision": 1, "deleted": false, "purged": false, "patientImageId": "5e2a…",
                   "imageSha256": "3b1f…", "imageFingerprint": "v1:9c4f…", "representation": { … }, "createdAt": "…", "updatedAt": "…" } }
```

```http
DELETE …/annotations/0b7c…     Idempotency-Key: <uuid>   If-Match: "3"
200 { "id": "0b7c…", "revision": 4, "deleted": true, "action": "deleted", "replayed": false, "current": { …, "revision": 4, "representation": null } }
```

**2xx body (F2):**
- The top level states what **this** request applied: `revision`, `deleted`, `action` (`created`, `updated`, `deleted`, `restored` or `unchanged`) and `replayed`.
- `current` is the row now.
- On a first answer the two revisions are equal. On a replay they may differ (§7.2).

`GET` returns `{ items: [current + imageChanged] }`: the caller's own live annotations in this project and Series. The reference model takes `Idempotency-Key` and `If-Match` as the request fields `mutationId` and `expectedRevision`.

**Responses:**

| Status | Code | Proves "not committed"? | Meaning / client action |
|---|---|---|---|
| 200/201 | — | (committed) | Applied, or replayed for the same (id, key, request). Ack = top-level `revision`. |
| 400 | `INVALID_REQUEST` | yes | Bad ids, revision, fingerprint or hash syntax. |
| 401 / 403 | `UNAUTHENTICATED` / `FORBIDDEN` | **no** | Re-authenticate. A possibly committed attempt stays unknown. |
| 404 | `NOT_FOUND` | **no** | Unknown or foreign scope, image, annotation or key; always the same body. |
| 409 | `REVISION_CONFLICT` | yes | Body includes `current`; the client shows the conflict. |
| 409 | `IMAGE_VERSION_MISMATCH` | yes | The client's bytes are not the stored file: reload the Series. |
| 409 | `IMAGE_CHANGED` | yes | The annotation belongs to a replaced file: it can be deleted, not edited or restored. |
| 409 | `IMAGE_BINDING_IMMUTABLE` | yes | An annotation never moves to another image. |
| 409 | `PROJECT_FROZEN` | yes | Only if the optional project dataset freeze is ever enabled (OD-7). `PROJECT_ARCHIVED` is not used: an archived project is the uniform 404 (OD-4 adjusted). |
| 409 | `REVIEW_FROZEN`, `REVIEW_LOCKED` | **no (81.2d)** | Retryable (OD-5/OD-6 adjusted; #99 codes; formerly `MAINTENANCE_FROZEN`). Since 81.2c produced only after a reconciliation found no committed request for the key and no guarded write in flight. **81.2d: the client keeps the original key and identical body and retries that attempt** (DECISIONS, Phase 81.2d). |
| 409 | `MUTATION_OUTCOME_UNKNOWN` | **no** | 81.2c (F14): refused by a freeze or lock while a guarded write (possibly this key's original) may still commit. Outcome unknown (§7.3): keep the same key and body and retry later. |
| 410 | `ANNOTATION_PURGED` | yes | The tombstone's content was purged; it cannot be restored. |
| 422 | `IMAGE_NOT_ANNOTATABLE`, `IMAGE_IDENTITY_MISMATCH`, `INVALID_ANNOTATION:<code>`, `MUTATION_ID_REUSED` | yes | Refused. |
| 5xx, timeout, network, unparseable | — | **no** | Outcome unknown (§7.3). |

The codes that prove "not committed" are produced only **after** step 4 found no committed request for this key. This is the client's classification contract: `spike/lib/apiContract.mjs` `NOT_COMMITTED_CODES` and `syncQueue.mjs` `classifyOutcome`.

All of these semantics are executable in `spike/lib/serverModel.mjs`, covered by `serverModel.test.mjs`, `hardening.test.mjs` and `regressions.test.mjs`.

## 7. Concurrency, idempotency, undo

### 7.1 Revision OCC

- Every write names the revision it is based on.
- Create = 0.
- Delete makes a tombstone, at revision + 1.
- A put on a tombstone restores it, at revision + 1. This is how undo of a delete keeps the **same id**.
- A create (expected 0) on an existing own id conflicts. Ids are never resurrected or reused.
- Revisions only increase, which removes ABA.

### 7.2 Replay semantics (F2)

- The ledger row records the **applied** outcome: `revisionAfter`, `resultDeleted`, `action` and `responseStatus`. It records no content.
- A replay answers the original status with that applied outcome at the top level, plus the row's `current` state. It **never** answers the current revision as if this request had produced it.
- `revisionAfter` is the committed revision that this request created. For `unchanged`, it is the revision the request was a no-op on.
- **Client reconciliation**, on any 2xx, first or replayed:
  - Ack at `body.revision`, the applied revision, with this attempt's payload.
  - If `current.revision = body.revision`, the server is exactly this request's result: continue (send the next desired state, if any).
  - If `current.revision > body.revision`, the row changed after this request (another tab, session or device). If `current` equals the desired state exactly, ack at `current.revision`. Otherwise the id goes to `conflict` with code `CHANGED_SINCE`, `current` is shown, and the local state is kept as a draft. Nothing is overwritten and nothing is reported as saved (R5, regression F2).
- A replay is answered even during a maintenance freeze or after a purge (with `current.representation = null`), so a committed request can always be reconciled.

### 7.3 Outcome classes and unknown commits (F3)

| Class | When | Client |
|---|---|---|
| Committed | 2xx with the contract body | Reconcile (§7.2). |
| Not committed | A code from the "yes" rows in §6 | Drop that attempt. The next attempt is rebuilt from the current desired state. |
| Unknown | `409 REVIEW_FROZEN`, `409 REVIEW_LOCKED`, `409 MUTATION_OUTCOME_UNKNOWN` (81.2d), network error, timeout, any 5xx, 401/403/404, a 2xx or 4xx without the contract body | Keep **this attempt** (same key and body) as the id's `unknown` attempt. |

- An `unknown` attempt is the only request ever sent for that id until a definite answer to that same key arrives. Later local changes, including a delete, wait behind it.
- It survives a session change (`blocked`: only its own subject may send it), a project switch, and a new load of the same Series **within the page lifetime**. It does not survive a full browser reload (§8.5).
- While it exists, the id is never `saved`, and the guards treat it as the strongest warning.
- Every attempt carries its scope from the moment it is built. A retry or a late response can only ever apply to the original project, patient and Series (regression F3).
- A late response for a load that was replaced updates that queue entry, because the queue outlives the load (§8.1). It never touches dwv, because the bridge of the old load is disposed.

### 7.4 Concurrent edits

Two tabs or sessions of the same author:
- each holds its own queue, and both write with OCC;
- the second writer gets `REVISION_CONFLICT` with `current`, and chooses;
- a lost-response replay that is followed by another edit becomes `CHANGED_SINCE` (§7.2);
- history stays linear, one row per revision (`piam_revision`). There is never a lost update or a silent overwrite (regression F2 guard; Q2, Q3, R5).

### 7.5 Undo/redo

- Each undo or redo is just another completed command.
- The bridge reads the annotation's state after it and submits it as the desired state. That state is "deleted" if the annotation is gone, which covers undo of a create or redo of a delete.
- Each undo or redo is a normal revisioned write, with the same checks (F5–F8).
- **After a conflict resolved with "Use saved version"** (F4):
  - The bridge re-applies the server's state to dwv through `DrawController.removeAnnotation` / `addAnnotation`, which create no undo entry, and keeps the same tracking UID.
  - It records an undo barrier at the current stack position for that annotation.
  - The dwv commands recorded before the barrier describe a state the user discarded. Undo or redo of such a command is refused **before dwv runs it**: the viewer's key handler and toolbar ask `bridge.canUndo()` / `canRedo()` before calling dwv. It is the same place as production's `app.defaultOnKeydown` wrapper in `DicomViewer.tsx`.
  - Refusing means no dwv change and no write; the UI explains it.
  - Commands made after the resolution undo normally (R8, R9).
  - If dwv's undo were called bypassing the gate, the bridge does not persist the result. It marks the annotation `notSaved` (`undoAcrossResolution`).
  - dwv 0.35.1 has no public way to remove individual undo entries (only `App.reset()`), so the gate is the mechanism.
- **"Keep mine"** sets no barrier. The earlier commands are the user's own lineage, and every undo is an OCC write based on the server revision that the user overwrote knowingly.

### 7.6 SQL sketch

```
BEGIN; SET LOCAL lock_timeout = '5s';
-- 3: scope via #99's resolver
SELECT … FROM patient_image_annotation_mutations
  WHERE "annotationId" = $id AND "mutationId" = $key;           -- 4: replay? (owner + scope compared in code → else 404)
SELECT … FROM patient_image_annotations WHERE id = $id FOR UPDATE;  -- 5: own row in scope? else 404
SELECT "fileSha256", … FROM patients_images WHERE id = $image FOR SHARE;   -- 8: content version
create : INSERT … ON CONFLICT (id) DO NOTHING RETURNING …       -- 0 rows → re-read: own → 409, else 404
update : UPDATE … SET revision = revision + 1, … WHERE id = $id AND "ownerId" = $sub AND revision = $expected RETURNING …
INSERT INTO patient_image_annotation_mutations (…, "revisionAfter", "resultDeleted", "requestHash", …)
  -- unique violation from a concurrent identical retry → ROLLBACK, re-read the ledger row and replay it
COMMIT;                                                          -- deferred trigger I3/I4 checks revision ↔ ledger here
```

## 8. Client design

### 8.1 Components

These follow the spike prototypes, rewritten in TypeScript.

**Codec** (`codec.mjs`): pure. `apiContract.mjs` is shared with the server (not-committed codes).

**Bridge** (`dwvBridge.mjs`), one per dwv load:
- It listens to `undoadd`/`undo`/`redo`, parses the command name and captures the state in a microtask.
- It maps `trackingUid` → `id`.
- It hydrates once per load, gated by `load.isCurrent()`. Every record is planned (`hydration.mjs` `planHydration`) and built **on its own** (F4).
- It keeps a mirror of the undo-stack command names, for the conflict-resolution undo gate (§7.5).
- It reports an unstorable completed state to the queue (`markUnpersistable`, OD-14).
- It is disposed with the load. Its `staleIgnored` counter covers late callbacks.

**Save queues** (`syncQueue.mjs`), in one **registry for the page's lifetime**:
- One queue per (subject, project, patient, Series). The registry lives above the viewer.
- A new load of the same Series reuses the same queue, so its drafts and unknown attempts survive a **Series reload within the page lifetime**. They do not survive a full browser reload, tab close or crash (in-memory only, §8.5). A Series, project or user switch never discards another queue; only an explicit discard does, and a discarded queue is disposed (gate F9, §14).
- Each queue holds a deep-frozen desired state per id, at most one request in flight per id, coalesces to the latest state, and keeps the `unknown` attempt (§7.3).
- The guards ask the registry (§8.5).

**Transport:** the API client with the current Keycloak token. Every request is sent to the scope carried by its attempt, never to the route's current scope or the dwv load's.

### 8.2 Hydration (restore before persistent drawing)

1. The load starts. The private viewer is in **temporary mode** (OD-14, approved): the Draw tool is disabled until restore finishes. On loads that cannot be persisted, drawing is allowed under a visible *Not saved: temporary* banner.
2. Wait for #80 `verifyVolume(...) === 'verified'`. This means every requested file is stored, slice UIDs match, and the calibration is consistent. Any other status means no hydration; the Series shows "annotations unavailable for this load" (C2, C4, D12).
3. Compute the SHA-256 of the bytes of each decoded file (`sha256BySop`).
4. `GET` the annotations. If the response arrives after the load was replaced, it is dropped (E3).
5. **Merge local drafts** (`mergeForHydration`, F3). For every id that this (subject, scope) queue has as not cleanly saved (pending, unknown, conflict or not saved):
   - the local desired state is drawn instead of the server's copy;
   - a local delete hides the server's row;
   - a local create the server does not list yet is drawn.
   The server's copy never overwrites a draft (R6).
6. `planHydration` validates each record against the loaded image (§4). Each accepted record is built through the SR factory on its own, on an **empty** draw layer, then `setViewController`, `updateQuantification` and `addAnnotation`. This adds no undo entry and no event, so no save (H1–H4). A record that throws or differs is refused alone (R7).
7. Restored server records are adopted by the queue as `saved` at their revision. `adopt` refuses any id with local state. Then drawing is enabled.

### 8.3 Per-annotation state machine

```
          submit                       2xx, current = applied
 saved ─────────► pending ─► saving ─────────────────────────► saved
   ▲                 ▲          │ 2xx, current > applied ≠ desired ─► conflict(CHANGED_SINCE)
   │                 │          │ 409 REVISION_CONFLICT ──────────► conflict ─ keepMine ─► pending
   │                 │          │                                          └ takeServer ─► saved (+ dwv re-apply, undo barrier)
   │                 │          ├ unknown (network/5xx/401/403/404) ─► error(UNKNOWN_*, attempt KEPT) ─ retry ─► saving (same key)
   │                 │          └ not committed (codes, §6) ─► error(code, retryable?) ─ retry ─► pending (new attempt)
   │                 └─ session subject changed ─► blocked(SESSION_CHANGED, unknown attempt KEPT) ─ (same user back) retry
   └─ completed state not storable (bounds, frame, image version unknown, undo across a resolution) ─► notSaved
```

- `hasUnsaved()` is true for any state other than `saved`, and for any id with an unknown attempt.
- `notSaved` clears when the next completed state is storable, or when the user deletes the annotation.

### 8.4 UI (private viewer)

**Series-level status:**
- *Loading annotations…*, *All changes saved*, *Saving…*, *Not saved: retry*, *Conflict: choose*, *Read-only (archived project)*, *Saving paused (maintenance)*.
- *N annotations could not be shown*, with an expandable list of reason codes only (no clinical text).
- 81.1.1 additions:
  - *Save status unknown: retry*: an unknown attempt (§7.3), never shown as saved.
  - *Not saved: temporary*: OD-14, for a load that cannot be persisted or an annotation outside the image.
  - *The image file has changed: reload*: `IMAGE_VERSION_MISMATCH` / `IMAGE_CHANGED`.
  - *Changed elsewhere: choose*: `CHANGED_SINCE`.

**Per-annotation conflict:** the user chooses *Keep mine* or *Use saved version*. A local draft is never discarded silently. After *Use saved version*, undo stops at that annotation's resolution (§7.5) with a short explanation.

**Wording:** the wording must not imply diagnosis. Measurement text comes only from the #80 policy.

### 8.5 Navigation, logout, user switch

- **Leaving the page:** a `react-router` `useBlocker` (data router: `createBrowserRouter` is in use) and `beforeunload` guard any route or tab exit while `registry.unsaved()` is not empty. Unknown attempts are listed first, as "may or may not be saved".
- **Logout:** it first waits, with a bound (for example 5 s), for in-flight requests to settle, and retries unknown attempts once.
  - If anything is still unsaved, a confirm dialog lists the counts.
  - Logging out anyway is an explicit discard (`registry.discard(subject)`), which reports what was given up. Then `keycloak.logout`.
  - Discarded unknown attempts are not lost on the server side: if they were committed, the next load shows them.
- **User switch:** if the token `sub` changes (re-login as another user in the same tab), the old subject's queues are frozen (`blocked`), with their unknown attempts kept. They never send with the new token (Q4, R4). The viewer remounts with the new subject's queues. If the original user signs back in within the page's lifetime, retry reconciles them.
- **Project / Series switch:** the queues stay in the registry, each bound to its own scope (§8.1). A retry or late response goes to the original scope (regression F3).
- **Storage:** drafts are kept in memory only. Medical annotations are never written to `localStorage`/`IndexedDB`. Pending drafts therefore survive Series reloads within the page lifetime, but **not a full browser reload**: they are lost on a reload, tab close or crash, after the warning where the browser allows one. Committed writes are on the server and reappear on the next load.

### 8.6 #82 compatibility

When the context menu suspends dwv shortcuts (`enableShortcuts(false)`), Delete, Backspace, Ctrl+Z and Ctrl+Y change nothing and save nothing. Restored, they work and save once (G1, G2). The label dialog stays the #82-owned `custom.openRoiDialog`; its `onSave` is an undo-stack command, so it is a boundary (A4).

## 9. Authorization and lifecycle

| Situation | Behaviour |
|---|---|
| Visibility | **Own only** (default, OD-1): list, read and write only rows where `ownerId = sub`. Any id or mutation key that is not the caller's row in this scope (another user's, the caller's own in another project or Series, or unknown) answers the identical `404 NOT_FOUND`, replay paths included (F6). |
| Roles | `doctor`, `principle` (#84) (default, OD-2), read from the realm and the ChildBEx client only, not from other clients in the token (default, OD-17). `admin` cannot annotate by default (#97: admin does not vote). Reads need the same roles; the current file and series reads, which accept any authenticated token, are not widened. |
| Project scope | Annotations belong to (project, Series, image) (default, OD-3). The same physical Series in two projects has two independent sets. The scope check is #99's project resolver, reused, not copied (F6). |
| Archived project | **Adjusted 2026-12-13: uniform 404 for reads, writes and replays; data kept; accessible again after restore (#99).** Originally: read-only: list works, writes are refused (OD-4). |
| Global maintenance freeze (`ReviewFreeze`) | **Adjusted 2026-12-13: `REVIEW_FROZEN` (freeze) and `REVIEW_LOCKED` (snapshot capture), the shared #99 guard; replays still answer.** Originally: writes are refused with `MAINTENANCE_FROZEN` (retryable). Replays still answer (default, OD-5). Annotation writes do **not** take the snapshot advisory lock, because annotations are not snapshot input (OD-6). |
| Project dataset freeze | Writes allowed: annotations are not dataset labels (default, OD-7). Optionally blocked with `PROJECT_FROZEN`. |
| Patient trashed | Every annotation route returns 404, and the rows are kept. Restoring the patient makes them visible again. |
| Patient hard delete | Already blocked for project Series by #98 RESTRICT. Annotation rows follow the future project purge procedure; there is no CASCADE (OD-8). |
| #85 blind review | No interaction under own-only. Any future sharing must respect blind-review windows (OD-13). |

## 10. Audit, deletion, retention

### 10.1 History and logging

- **History:** every committed change, and every no-op, writes one append-only ledger row (§5.1): actor, action, applied revisions, key, request digest, status and time. No content is stored.
- **Logging:** no representation, label text or identifier beyond ids is logged. Error logs carry ids and codes only.

### 10.2 Deletion and tombstones

- API deletion is always a tombstone (I2): the row keeps its identity, scope, binding, revision and timestamps, and `deleted = true`.
- The representation is kept, so that undo of a delete (a restore of the same id) works and the audit stays complete, until the retention purge (OD-9, approved: 90 days).
- Once purged, a restore answers `410 ANNOTATION_PURGED` (I9). Replays of earlier keys still answer their applied outcome.
- **Stale retries against tombstones:** a create (expected 0) on a tombstoned id conflicts. A restore needs the tombstone's exact revision. An unknown attempt from before a delete is answered by replay (its own applied outcome), and the client then sees `current.deleted` and reconciles (§7.2).

### 10.3 Retention purge (mechanism only; separately authorized; not part of #81)

- **What it does:** for tombstones whose `deletedAt` is older than the owner-set window N (OD-9, approved: 90 days), it sets `representation = NULL`, `purged = true` and `purgedAt`, and appends one ledger row (`action = 'purged'`, no key, no request digest, `actorId = 'system:purge:<authorization ref>'`).
- **What it keeps:** the tombstone's identity, binding, revision, timestamps and every ledger row (OD-18, approved: ledger kept as long as the row).
- **Who runs it:** a maintenance job, never an API route, run under a dedicated database role. Its transaction must `SET LOCAL childbex.annotation_purge = 'authorized'`, the only way through trigger I8, and record the authorization reference (a ticket or approval id, and the approver) in the ledger.
- **81.2c (F12), supersedes the previous point:** the setting authorizes nothing. The procedure runs as a member of the role `childbex_annotation_purger`; it first inserts one row in `project_image_annotation_purge_authorizations` (reference, approver; `recordedBy` = that role), then purges only tombstones at least 90 days old, appending a `purged` ledger row that references the record. **Prerequisites, not part of #81 and not authorized yet:** creating that role (cluster-level), and running the application as a role that neither owns the annotation tables nor belongs to the purge role (a table owner can disable triggers, so role separation is what makes the purge protection binding). Until then, every purge fails closed.
- **How:**
  - a dry-run mode reports the count first;
  - it runs in batches with `lock_timeout`;
  - it does not run during a maintenance freeze;
  - each run is approved separately, with an isolated backup first, as for #98 data operations.
- **Model:** `serverModel.purge({ before, authorization })` refuses without `{ approvedBy, reference }`. The F5 regression asserts the result: tombstone kept, history and ledger kept, restore `410`, replay still answered, invariants hold.
- **81.2d: purge stays disabled. Gates before it may be enabled** (none is met yet):
  1. **Revision-bound authorization.** The record must name the tombstone revision (and its `deletedAt`) it authorizes. Today it binds only the annotation id, so a record for one tombstone would still match after a restore and a new delete.
  2. **Retention timestamp integrity.** The 90-day check reads `deletedAt`, which a direct-SQL writer can set (the F12 test backdates it through a correct ledger step). `deletedAt` must be server-set on the tombstone transition and immutable afterwards, or retention must be measured from the ledger's `createdAt` of the `deleted` step.
  3. **DELETE after purge.** PUT answers `410 ANNOTATION_PURGED`. DELETE has no purge check: on a purged tombstone it would append an `unchanged` step, which I11 refuses at commit (an unhandled 5xx). Its answer must be defined (410, or a ledger-free idempotent answer) and tested.
  4. **A real authorized purge test** by a member of `childbex_annotation_purger` (role creation is cluster-level and needs owner approval), including the dry run, batches, `lock_timeout` and the freeze interaction.
  5. **Non-owner application role.** The application must run as a role that neither owns the annotation tables nor belongs to the purge role. A table owner can disable triggers, so only role separation makes the protection binding.
- **Not covered:** hard deletion of annotation rows. It happens only through the future project purge procedure (OD-8), and is never a CASCADE.

## 11. Public `/dwv`

`DWVPage` mounts `DicomViewer isClean`. The persistence bridge and queue are mounted only by the private `SeriesImages` route. They must never be constructed for `isClean`.

The implementation must add three things:
- a visible "annotations are temporary and are not saved" notice on `/dwv`;
- a test that no annotation API request is made from `/dwv`;
- a test that `localStorage`/`IndexedDB` stay free of annotation data.

## 12. Non-interference

The tables are new and referenced by nothing. No vote, completion, resolution, snapshot or label code reads them. Dataset snapshots and ML exports must not include them unless a later issue decides so.

The implementation phases must add a regression check that snapshot and label outputs are byte-identical with and without annotation rows present.

## 13. Migration, rollout, rollback

- **Migration:** one additive migration, two tables plus triggers, with no backfill. It must be run first on an isolated local PostgreSQL, with owner authorization. A backup must be taken before it is applied to any shared database.
- **Rollback:** disable the GUI persistence behind a configuration flag (private viewer only), so the viewer falls back to session-only behaviour. The tables stay. **81.3b.1 (F24):** the flag is the GUI build variable `VITE_CHILDBEX_ANNOTATION_PERSISTENCE` (`ENABLED` or `DISABLED`; not set means `DISABLED`; any other value fails the build). It is independent of `VITE_CHILDBEX_API_MODE`. Disabled: the private viewer makes no annotation request, loads files as before #81, and says that annotations are temporary and not saved; projects, voting and DICOM viewing are unaffected. It is a build-time value, so a rollback is a rebuild and redeployment of the GUI. **81.2b (owner-approved):** the migration has a conditional `down` that succeeds only while both tables are empty (atomic, ACCESS EXCLUSIVE, own objects only, no CASCADE); with any data it refuses and changes nothing.
- **Deployment:** not in #81's scope.

## 14. Implementation acceptance gates (approved, Phase 81.1.2)

The owner approved this architecture. The remaining review findings are
mandatory acceptance gates for the implementation phases, as specified in
DECISIONS-81.md ("Mandatory implementation acceptance gates"):

- **F7 (81.3):** "Use saved version" validates the server state (image SHA-256, image identity, geometry and exact rebuild) before applying it; otherwise the annotation stays in conflict (§7.4, §7.5).
- **F8 (81.3):** unpersistable local geometry ("not saved", §8.3) never silently disappears when the Series is reopened within the page lifetime.
- **F9 (81.3):** an explicitly discarded queue (§8.5) is disposed and sends nothing more, including after late in-flight responses.
- **F10 (81.2):** `kind` is immutable at the API level (refused, not committed) and in PostgreSQL (I1, §5.2).
- **81.2 PostgreSQL negative tests:** every invariant in §5.2 is proven by a forbidden direct SQL write that fails, including a representation change without a revision increment, ledger inconsistencies and invalid JSON representations.

Dependency gates are unchanged: 81.2 needs the accepted #99 project resolver;
81.3b needs #100; #101 is not a prerequisite; the #80 physician wording
acceptance remains a mandatory clinical release gate.
