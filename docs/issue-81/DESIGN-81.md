# Issue #81: persistence design for DICOM annotations (proposal)

**Status:** this is a proposal for independent review and owner approval. It is
not approved. No runtime code, schema or migration exists for it.
Evidence: [REPORT-81.1.md](REPORT-81.1.md), [TEST-MATRIX-81.md](TEST-MATRIX-81.md).
Open choices: [DECISIONS-81.md](DECISIONS-81.md) (OD-1 … OD-18, all PENDING). Defaults used below are proposals, marked **(default, OD-n)**.

Baseline: `main` at `42804ce`. It contains dwv 0.35.1, #80 (measurement policy,
load accounting), #82 (keyboard isolation), #83 and #98 (Research Project schema).
#99 (project-scoped backend) and #100 (project-aware Viewer) are not merged. They are prerequisites of 81.2 and 81.3b (DECISIONS §1).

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

All are verified on the installed package. The browser checks cited are in [results/SUMMARY.md](results/SUMMARY.md).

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
- Every point, and the label position, must lie within one image size of the image (OD-12).
- Label expression: at most 1000 characters; no control characters except TAB, LF and CR.
- Colour: `#rrggbb`, lowercase.

**Never stored:**
- Any measured value, whether from dwv quantification or the #80 policy (A5, D7).
- dwv or Konva objects, group meta, plane points, and dwv's tracking UID (it is derived from `id`).

**Where the measured value comes from at restore:**
- dwv recomputes it from the stored geometry and the loaded image's spacing.
- It is shown only through the production #80 policy (`readMeasurement`, `canvasLabelText`), so the #80 rules apply unchanged.
- The spike compares dwv's value with an independent oracle, for anisotropic 0.8/0.5 mm and isotropic 0.7 mm spacing (A9, A10).

## 4. Image identity and calibration provenance

An annotation is bound to **one image** by two keys:
- the server's `patientImageId`: the id the private viewer requested the file by, as in `/api/v1/patients/:id/images/:imageId/file`;
- the DICOM `sopInstanceUid` and `sopClassUid` decoded from that file.

The binding is never taken from slice order or file order. The out-of-order and partial-load checks are C0–C4.

**Server checks on every write:**
- The image belongs to the Series.
- The Series belongs to the patient and to the project.
- The stored SOP Instance and Class UIDs equal the representation's.
- Rows and columns are present.
- NumberOfFrames is null or 1.
- `fileSha256` is present.

Any failure gives 404 or 422 (fail closed).

**Image fingerprint:**
- What it is: `v1:<sha256>` over the geometry-defining header values (the #80 policy snapshot): SOP UIDs, rows, columns, frames, every pixel spacing attribute, aspect ratio, calibration type and description, orientation and position.
- How it is used: the client computes it at drawing time, and the server stores it as given. At restore, the client recomputes it from the loaded file and refuses a mismatch (D1: same UIDs, different spacing).
- File hash: the server also snapshots `patients_images.fileSha256` and lists `imageChanged` if the file changed since (D11).
- Calibration provenance: the fingerprint is the precise provenance (it hashes the spacing attributes). Add a descriptive `calibrationBasis` column for audit (OD-15), filled from the #80 `describeVolume` at save time. It is never used to display a value.

Restore refuses per record, and never guesses:
- `duplicate`, the validator codes (`unsupportedFrame`, `outOfBounds`, …);
- `imageNotLoaded`, `imageIdMismatch`, `imageIdentityMismatch`, `fingerprintMismatch`, `imageChanged`, `dwvRefusedImage`.

A refused record stays on the server untouched, and the user sees a count of annotations that could not be shown (§8.4).

## 5. PostgreSQL schema (proposal; no migration written)

This is additive only. It follows the #98 conventions: composite FKs, `ON DELETE RESTRICT`, append-only triggers, `SET LOCAL lock_timeout = '5s'` and no down-migration of data.

```sql
CREATE TABLE patient_image_annotations (
  id                 uuid         NOT NULL,           -- client UUIDv4, never reused
  "projectId"        uuid         NOT NULL,
  "seriesId"         uuid         NOT NULL,
  "patientImageId"   uuid         NOT NULL,
  "ownerId"          varchar(255) NOT NULL,           -- token `sub` (server-derived)
  revision           integer      NOT NULL CHECK (revision >= 1),
  deleted            boolean      NOT NULL DEFAULT false,
  "schemaVersion"    smallint     NOT NULL CHECK ("schemaVersion" = 1),
  kind               varchar(16)  NOT NULL CHECK (kind IN ('ruler', 'rectangle')),
  representation     jsonb,                           -- NULL only after retention purge (OD-9)
  "imageFingerprint" varchar(67)  NOT NULL CHECK ("imageFingerprint" ~ '^v1:[0-9a-f]{64}$'),
  "imageFileSha256"  char(64)     NOT NULL,
  "calibrationBasis" varchar(32),
  "createdAt"        timestamptz  NOT NULL,
  "updatedAt"        timestamptz  NOT NULL,
  "deletedAt"        timestamptz,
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
  CONSTRAINT pia_deleted_at CHECK ((deleted AND "deletedAt" IS NOT NULL) OR (NOT deleted AND "deletedAt" IS NULL))
);
CREATE INDEX pia_owner_series_live ON patient_image_annotations ("projectId", "seriesId", "ownerId") WHERE NOT deleted;
CREATE INDEX pia_image ON patient_image_annotations ("patientImageId");
-- Trigger: projectId, seriesId, patientImageId, ownerId, createdAt are immutable;
-- revision may only increase by exactly 1; DELETE is refused (rows are tombstoned).

CREATE TABLE patient_image_annotation_mutations (
  "annotationId"   uuid         NOT NULL REFERENCES patient_image_annotations (id) ON DELETE RESTRICT,
  "mutationId"     uuid         NOT NULL,
  "actorId"        varchar(255) NOT NULL,
  action           varchar(16)  NOT NULL CHECK (action IN ('created', 'updated', 'deleted', 'restored', 'unchanged')),
  "revisionBefore" integer      NOT NULL,
  "revisionAfter"  integer      NOT NULL,
  "requestHash"    char(64)     NOT NULL,  -- sha256 of the canonical request
  "responseStatus" smallint     NOT NULL,
  "createdAt"      timestamptz  NOT NULL,
  CONSTRAINT piam_pkey PRIMARY KEY ("annotationId", "mutationId")
);
-- Trigger: append-only (no UPDATE / DELETE), as #98's event tables.
```

**Notes on the schema:**
- `representation` is the whole v1 object; the jsonb CHECKs are a backstop. The full validator runs in the API, the same rules as `validateRecord`, with bounds from `patients_images.rows/columns`.
- The mutation table is both the idempotency ledger and the minimal history (OD-10). It stores no representation snapshots, so free-text notes are not duplicated.
- Patient hard deletion is already impossible for a Series attached to a project (`project_series` RESTRICT and no-detach trigger, #98). These FKs add no new blocking (OD-8).

## 6. API (proposal)

The API is project-scoped, consistent with #97/#99. It uses the existing Koa and Keycloak middleware. All request ids are UUIDv4.

```
GET    /api/v1/projects/:projectId/patients/:patientId/series/:seriesId/annotations
PUT    /api/v1/projects/:projectId/patients/:patientId/series/:seriesId/annotations/:annotationId
DELETE /api/v1/projects/:projectId/patients/:patientId/series/:seriesId/annotations/:annotationId
```

**Rules on every request:**
- **Authentication and role:** the caller has role `doctor` or `principle` (OD-2; `admin` is excluded by default). The owner is `ctx` token `sub`; a client-sent author is never accepted.
- **Scope:** the project exists and the Series is in `project_series`. The Series belongs to the patient, and the patient is not trashed. Any failure returns the same `404 NOT_FOUND`, so existence is not leaked.
- **Writes:** the write gate applies (§9). The whole write runs in one transaction with `lock_timeout`.

**Synthetic examples:**

```http
PUT …/annotations/0b7c5d2e-3f4a-4b6c-9d8e-1a2b3c4d5e6f
Idempotency-Key: 7f9e2c1a-5b3d-4e8f-a6c7-0d1e2f3a4b5c
If-Match: "0"                         ← expected revision; "0" = create
Content-Type: application/json

{ "patientImageId": "5e2a…", "imageFingerprint": "v1:9c4f…", "representation": { …v1… } }

201 { "id": "0b7c…", "revision": 1, "deleted": false, "patientImageId": "5e2a…",
      "representation": { … }, "imageFingerprint": "v1:9c4f…", "createdAt": "…", "updatedAt": "…" }
```

```http
DELETE …/annotations/0b7c…     Idempotency-Key: <uuid>   If-Match: "3"
200 { "id": "0b7c…", "revision": 4, "deleted": true, "representation": null, … }
```

`GET` returns `{ items: [view + imageChanged] }`: the caller's own live annotations in this project and Series. The reference model takes `Idempotency-Key` and `If-Match` as the request fields `mutationId` and `expectedRevision`.

**Responses:**

| Status | Code | Meaning / client action |
|---|---|---|
| 200/201 | — | Committed, or replayed for the same (id, Idempotency-Key, request). |
| 400 | `INVALID_REQUEST` | Bad ids, revision or fingerprint syntax. |
| 401 / 403 | `UNAUTHENTICATED` / `FORBIDDEN` | |
| 404 | `NOT_FOUND` | Unknown or foreign scope, image or annotation. |
| 409 | `REVISION_CONFLICT` | Body includes `current`; the client shows the conflict. |
| 409 | `ID_UNAVAILABLE` / `SCOPE_MISMATCH` | The id belongs to someone else, or the annotation would move. |
| 409 | `PROJECT_ARCHIVED` | Read-only (OD-4). |
| 409 | `MAINTENANCE_FROZEN` | Retryable (OD-5). |
| 422 | `IMAGE_NOT_ANNOTATABLE` | Identity incomplete, broken, multi-frame or no file hash. |
| 422 | `IMAGE_IDENTITY_MISMATCH` | SOP UIDs differ from the stored image. |
| 422 | `INVALID_ANNOTATION:<code>` | Validator code. |
| 422 | `MUTATION_ID_REUSED` | Same key, different request. |

All of these semantics are executable in `spike/lib/serverModel.mjs` and covered by `spike/test/serverModel.test.mjs` (25 tests).

## 7. Concurrency, idempotency, undo

**Revision OCC:**
- Every write names the revision it is based on.
- Create = 0.
- Delete makes a tombstone, at revision + 1.
- A put on a tombstone restores it, at revision + 1. This is how undo of a delete keeps the **same id**.
- A create (expected 0) on an existing id conflicts. Ids are never resurrected or reused.
- Revisions only increase, which removes ABA.

**Idempotency:**
- `(annotationId, Idempotency-Key)` is the primary key of the mutation ledger.
- A retry of the same request replays the recorded response, so there is no second commit and no second history row.
- A retry with a different body gives 422.
- A replay is answered even during a maintenance freeze, so a committed request can always be reconciled.

**Unknown commit (response lost):**
- The client keeps the **same attempt** (same key and body) and retries only that.
- It never sends a new key for a possibly committed change.
- An attempt that was refused (not committed) or never sent is dropped. The retry is rebuilt from the current desired state.

**Undo/redo:**
- Each undo or redo is just another completed command.
- The bridge reads the annotation's state after it and submits it as the desired state. That state is "deleted" if the annotation is gone, which covers undo of a create, or redo of a delete.
- Each undo or redo is a normal revisioned write, with the same checks (F5–F8).

**SQL sketch:**
```
BEGIN; SET LOCAL lock_timeout = '5s';
SELECT … FROM patient_image_annotation_mutations WHERE ("annotationId","mutationId") = ($id,$key);   -- replay?
check scope, gate, image, representation
create : INSERT … ON CONFLICT (id) DO NOTHING RETURNING …            -- 0 rows → 409
update : UPDATE … SET revision = revision + 1, … WHERE id = $id AND "ownerId" = $sub AND revision = $expected RETURNING …
INSERT INTO patient_image_annotation_mutations …   -- PK violation from a concurrent identical retry → re-read and replay
COMMIT;
```

## 8. Client design

### 8.1 Components

These follow the spike prototypes, rewritten in TypeScript.

**Codec** (`codec.mjs`): pure.

**Bridge** (`dwvBridge.mjs`), one per dwv load:
- It listens to `undoadd`/`undo`/`redo`, parses the command name and captures the state in a microtask.
- It maps `trackingUid` → `id`.
- It hydrates once per load, gated by `load.isCurrent()`.
- It is disposed with the load. Its `staleIgnored` counter covers late callbacks.

**Save queue** (`syncQueue.mjs`), one per signed-in session and scope:
- It lives above the viewer, so a Series switch does not cancel pending saves.
- It holds a deep-frozen desired state per id, at most one request in flight per id, and coalesces to the latest state.

**Transport:** the API client with the Keycloak token. Every request carries the scope from the route, never from the dwv load.

### 8.2 Hydration (restore before persistent drawing)

1. The load starts. The private viewer disables persistent drawing: the Draw tool is unavailable, or drawing is visibly marked as not saved (OD-14).
2. Wait for #80 `verifyVolume(...) === 'verified'`. This means every requested file is stored, slice UIDs match, and the calibration is consistent. Any other status means no hydration; the Series shows "annotations unavailable for this load" (C2, C4, D12).
3. `GET` the annotations. If the response arrives after the load was replaced, it is dropped (E3).
4. The bridge validates each record against the loaded image (§4). It builds annotations through the SR factory, creates an **empty** draw layer, calls `setViewController` and `updateQuantification`, then `addAnnotation`. This adds no undo entry and no event, and so no save (H1–H4).
5. Restored ids are adopted by the queue as `saved` at their revision. Then drawing is enabled.

### 8.3 Per-annotation state machine

```
          submit                    200/201 & synced
 saved ─────────► pending ─► saving ──────────────────► saved
   ▲                 ▲          │ 409 REVISION_CONFLICT ─► conflict ─ keepMine ─► pending
   │                 │          │                                  └ takeServer ─► saved (re-apply server state to dwv, no undo entry)
   │                 │          ├ network / no response ─► error(NETWORK, same attempt kept) ─ retry ─► saving
   │                 │          └ refused (4xx/409 gate) ─► error(code, retryable?) ─ retry ─► pending
   │                 └─ session subject changed ─► blocked(SESSION_CHANGED) ─ (same user back) retry
   └─ annotation not encodable (frame, bounds, image unknown) ─► unpersistable  (proposed; spike only counts these)
```

`hasUnsaved()` is true for any state other than `saved`.

### 8.4 UI (private viewer)

**Series-level status:**
- *Loading annotations…*, *All changes saved*, *Saving…*, *Not saved: retry*, *Conflict: choose*, *Read-only (archived project)*, *Saving paused (maintenance)*.
- *N annotations could not be shown*, with an expandable list of reason codes only (no clinical text).

**Per-annotation conflict:** the user chooses *Keep mine* or *Use saved version*. A local draft is never discarded silently.

**Wording:** the wording must not imply diagnosis. Measurement text comes only from the #80 policy.

### 8.5 Navigation, logout, user switch

- **Leaving the page:** a `react-router` `useBlocker` (data router: `createBrowserRouter` is in use) and `beforeunload` guard any route or tab exit while `hasUnsaved()`.
- **Logout:** it first waits, with a bound (for example 5 s), for in-flight requests to settle. If changes are still unsaved, a confirm dialog lists the count. Then `keycloak.logout`.
- **User switch:** if the token `sub` changes (re-login as another user in the same tab), the queue of the old subject is frozen (`blocked`). It never sends with the new token (Q4). The viewer remounts.
- **Storage:** drafts are kept in memory only. Medical annotations are never written to `localStorage`/`IndexedDB`. Unsaved drafts are lost on a forced tab close, after the warning.

### 8.6 #82 compatibility

When the context menu suspends dwv shortcuts (`enableShortcuts(false)`), Delete, Backspace, Ctrl+Z and Ctrl+Y change nothing and save nothing. Restored, they work and save once (G1, G2). The label dialog stays the #82-owned `custom.openRoiDialog`; its `onSave` is an undo-stack command, so it is a boundary (A4).

## 9. Authorization and lifecycle

| Situation | Behaviour |
|---|---|
| Visibility | **Own only** (default, OD-1): list, read and write only rows where `ownerId = sub`. Other users' rows are invisible (404). The same id held by another user gives `409 ID_UNAVAILABLE`, which is practically never seen with UUIDv4. |
| Roles | `doctor`, `principle` (#84) (default, OD-2), read from the realm and the ChildBEx client only, not from other clients in the token (default, OD-17). `admin` cannot annotate by default (#97: admin does not vote). Reads need the same roles; the current file and series reads, which accept any authenticated token, are not widened. |
| Project scope | Annotations belong to (project, Series, image) (default, OD-3). The same physical Series in two projects has two independent sets. |
| Archived project | Read-only: list works, writes are refused (default, OD-4). |
| Global maintenance freeze (`ReviewFreeze`) | Writes are refused with `MAINTENANCE_FROZEN` (retryable). Replays still answer (default, OD-5). Annotation writes do **not** take the snapshot advisory lock, because annotations are not snapshot input (OD-6). |
| Project dataset freeze | Writes allowed: annotations are not dataset labels (default, OD-7). Optionally blocked with `PROJECT_FROZEN`. |
| Patient trashed | Every annotation route returns 404, and the rows are kept. Restoring the patient makes them visible again. |
| Patient hard delete | Already blocked for project Series by #98 RESTRICT. Annotation rows follow the future project purge procedure; there is no CASCADE (OD-8). |
| #85 blind review | No interaction under own-only. Any future sharing must respect blind-review windows (OD-13). |

## 10. Audit, deletion, retention

- **History:** every committed change writes one append-only ledger row: actor, action, revisions, key, request hash, status and time. A no-op put returns 200 and records `unchanged`, for replay only.
- **Deletion:** API deletion is always a tombstone. The representation is kept for undo and audit until the retention window (OD-9) expires. After that, a scheduled purge (separately authorized) sets `representation = NULL` and keeps the tombstone and ledger (ledger retention: OD-18). Stale-retry rules: §7 and DECISIONS §5.
- **Logging:** no representation, label text or identifier beyond ids is logged. Error logs carry ids and codes only.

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
- **Rollback:** disable the GUI persistence behind a configuration flag (private viewer only), so the viewer falls back to session-only behaviour. The tables stay; there is no destructive down-migration.
- **Deployment:** not in #81's scope.
