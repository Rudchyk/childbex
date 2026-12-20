# Issue #99 Phases 99.2–99.4: Research Project API

All paths below use `/api/v1`. A project UUID is mandatory. No request uses a
selected GUI project, implicit first project, slug, header, or query fallback.
The current GUI still uses legacy routes; there is no clinical cutover in this
phase.

| Method and path                                                                      | Access and response                                                                                                                                            |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /projects`                                                                      | Authenticated ChildBEx user; active projects only.                                                                                                             |
| `GET /projects/archived`                                                             | Technical admin only; archived project metadata only.                                                                                                          |
| `POST /projects`                                                                     | Technical admin; `{slug,name,description?}`; 201.                                                                                                              |
| `GET /projects/:projectId`                                                           | Authenticated user for active project; admin may also read archived metadata.                                                                                  |
| `PATCH /projects/:projectId`                                                         | Technical admin; name and/or description only. Slug and UUID cannot change.                                                                                    |
| `POST /projects/:projectId/archive` or `/restore`                                    | Technical admin; preserves membership, history, and files. No project DELETE route exists.                                                                     |
| `GET /projects/:projectId/patients` and `.../patients/:patientId`                    | Only active patients with member Series. Counts include only member Series/images.                                                                             |
| `GET /projects/:projectId/patients/:patientId/studies`                               | Only Studies containing member Series.                                                                                                                         |
| `GET /projects/:projectId/patients/:patientId/studies/:studyId/series`               | Only member Series under that patient and Study. Physical counts, geometry/reviewability, current non-broken image-set revision, and caller-owned progress.    |
| `GET /projects/:projectId/patients/:patientId/series/:seriesId`                      | Member Series, ordered images, project-scoped file URLs, current image-set revision, caller's own votes/comments and latest completion/implicit Normal.        |
| `GET /projects/:projectId/patients/:patientId/series/:seriesId/images/:imageId/file` | Rechecks project, active patient, full physical hierarchy, Series membership, and image before streaming. `application/dicom`, `private, no-store`, `nosniff`. |

Realm roles and roles of the configured `KEYCLOAK_CLIENT` are trusted for
ordinary and clinical access. Technical administration requires the raw `admin`
role specifically under `resource_access.dashboard`, matching existing
`keycloak.protect('dashboard:admin')` routes. A realm `admin` role or an
unrelated client's `admin` role does not grant project administration.
Authenticated `user`, `doctor`, `principle` and dashboard administrators may
read the physical archive in an active project.
Only doctor/principle receive their own review evidence; technical admins and
ordinary users receive no clinical vote/completion fields. Admin capability
does not grant a clinical vote or resolution right. Role provisioning remains
Issue #84, and resolution APIs remain outside this phase.
Project clinical writes require `doctor` or `principle` without
`dashboard:admin`, even when both role types appear in one token. The reviewer
ID and name come from the authenticated token, never from a request body.

Multi-query clinical reads use a PostgreSQL read-only `REPEATABLE READ`
transaction. Project status, membership, hierarchy, vote and completion queries
therefore use one MVCC snapshot. A request already in progress may finish using
the state visible when its snapshot began; a new request observes an archive or
review change after that change commits.

`currentImageSetRevision` hashes the current non-broken physical image IDs.
`ownCompletion.imageSetRevision` is the stored revision at completion time;
compare them or use `ownCompletion.current` to detect a changed image set. A
`fileUrl` already includes `/api/v1` and is a path relative to the API origin.
Issue #100 must use that path as returned, without prepending `/api/v1` again.

Archived projects are absent from the ordinary list. Their clinical and file
routes fail closed, including for admins. Only admins can read archived project
metadata and restore them. There is no physical or project deletion.

Responses contain no peer vote, peer comment, peer completion, aggregate
clinical label, conflict state, resolution, DICOM UID, file hash or stored path.
The legacy `patients_images` review cache is never queried by these routes.
The `project_image_review_states` projection remains internal; ordinary
readers receive only their own project vote and completion evidence. HTTP JSON
and files are private and not stored by caches.

## Project-scoped clinical writes (Phase 99.3)

Write paths below include `/api/v1`. They require an active project, Series
membership, active patient, the exact Patient → Study → Series → Image chain,
and a clinical reviewer role. Successful responses are `private, no-store` and contain
only the caller's own vote or completion information.

| Method and path                                                                                                         | Payload and result                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId/images/:imageId/review/votes`          | `{vote, comment?, expected:{voteId:null,revision:null}}`; 201 `{id,vote,comment,revision}`. Creates one own vote.                                                                                |
| `PATCH /projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId/images/:imageId/review/votes/:voteId` | `{vote?,comment?,expected:{voteId,revision}}`; 200 own vote. Omitted fields stay unchanged. A current no-op returns the same revision without an event.                                          |
| `POST /projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId/review/votes`                          | `{imageIds,vote,expected:[{imageId,voteId,revision},...]}`; 200 `{requested,created,changed,unchanged}`. Expected entries name each distinct image exactly once. Existing comments are retained. |
| `POST /projects/:projectId/patients/:patientId/studies/:studyId/series/:seriesId/review/complete`                       | `{presentedImageIds,expectedImageSetRevision}`; 200 completion ID/time, stored revision, explicit and implicit counts. A repeat is a new attestation in append-only history.                     |

Vote and comment writes compare the caller's own expected vote ID and monotonic
revision under row locks. Missing `expected` is 428
`VOTE_PRECONDITION_REQUIRED`; malformed inputs are 400; a stale, duplicate or
ABA request is 409 `VOTE_CONFLICT`. Wrong project/resource/vote ownership is
404 without peer details. Unauthorized roles are 403. A bulk conflict rolls
back every selected change. No-op requests still check the precondition.

Complete Review requires the exact non-broken image IDs and the
`currentImageSetRevision` returned by a scoped read. Empty, changed or
incomplete sets are rejected; geometry, orientation and multiframe checks use
the existing Series stack rules. A mismatch is 409 `SERIES_CHANGED`; a Series
that cannot be shown completely is 409 `SERIES_NOT_FULLY_REVIEWABLE`. The
server validates the presented set; the GUI must also refuse completion unless
every expected DICOM instance loaded and decoded successfully (#83). Explicit
votes override the reviewer's implicit Normal. Historical completion rows and
legacy per-image completion provenance remain immutable.

Each mutation uses the global shared review-freeze advisory lock first (409
`REVIEW_FROZEN` when frozen; 409 `REVIEW_LOCKED` during exclusive snapshot or
freeze work). It then locks the project, active patient and Study rows
`FOR SHARE`, the physical Series row `FOR UPDATE`, and image rows by ascending UUID
`FOR NO KEY UPDATE`. Project archive/restore uses the same project row lock.
The Series lock blocks FK-backed inserts/reassignment until completion or vote
validation ends; future #101 mutations must take the same physical
Patient → Study → Series → ascending Image order before changing the image set.
Future #86/#88 project resolution writers must use the same project and image
lock order before changing resolution evidence.
Votes, append-only events, completion and the internal project projection are
saved in one transaction. Projection recomputation reads only that project's
votes, latest per-reviewer completions, legacy image completions and active
resolution; it does not write legacy global clinical caches or another project.
On a repeated completion, projection recomputation includes both the new
image set and the reviewer's previously latest set. An image excluded by the
new pass loses that reviewer's implicit Normal, while explicit votes and other
reviewers' evidence remain. A database-generated `clinicalOrder` makes each
new clinical completion authoritative even when `completedAt` ties or the
application clock regresses. Historical completions retain their original
timestamps and IDs, have no `clinicalOrder`, and remain ordered by
`completedAt DESC, id DESC` among themselves. Scoped reads and projection use
this same ordering; historical backfill explicitly leaves `clinicalOrder`
empty and never changes immutable completion rows.

These routes implement scoped writes, not full Blind Review. The future #85
exposure key remains authenticated reviewer ID plus physical Series ID across
all projects. Existing historical reviews are not claimed to be independent.

## GUI contract and negative cases for #100

Key route, cache and draft state by project UUID and physical resource UUID.
Generate file URLs from the returned project Series response; never reuse a
legacy `/patients/.../file` URL. Do not retry an old request in a newly
selected project. Treat 404 as unknown or outside the active project without
distinguishing those cases.

Test absent/malformed project UUID; wrong project, patient, Study, Series,
image, vote context and copied direct file URL; unauthorized token; untrusted
client role; realm-only admin; archived project; switched project, stale response and multi-tab
state. Use two synthetic projects with one shared Series and project-exclusive
Series. The same physical Series should have different caller-owned review
data in each project without creating another file.

## Phase 99.4 API isolation and cutover contract

`CHILDBEX_API_MODE` is read at backend startup. When absent, it defaults to
`LEGACY`; the only explicit values are `LEGACY` and `PROJECT_SCOPED`. Any other
value aborts startup before the database or upload-session startup work. The
mode is fixed for the life of the process. No client header, route, selected
GUI project or user preference changes it. Both modes retain authentication
before the mode gate. Retired authenticated operations return HTTP 410 with
`{code:"API_MODE_RETIRED",message:"This API route is unavailable in the current clinical mode."}`
and `Cache-Control: private, no-store`; unauthenticated requests retain 401.
There is no redirect or implicit project selection. Unknown `/api/v1` routes
remain 404 and cannot fall through to the SPA, even with the production route
registration order, HEAD, trailing slashes or case variants. GUI static files
under an API-shaped path cannot answer clinical API requests. Raw `/uploads`
requests remain 404.

| Registered route family                                                                                                 | LEGACY                  | PROJECT_SCOPED                     |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------- |
| `/projects` and all project patient, hierarchy, file, vote and completion paths                                         | 410                     | Enabled with project access checks |
| `/patients` list, detail, slug, create, update, trash, restore and delete                                               | Enabled                 | 410                                |
| `/patients/...` hierarchy, direct DICOM files, votes, comments, bulk, completion, resolutions and removed cluster paths | Enabled or existing 410 | 410                                |
| `/upload-sessions` and `/patients/:id/upload-sessions`, including chunk, retry, complete and cancel                     | Enabled                 | 410                                |
| `/dataset-snapshots` list, detail, preview, finalize, archive and items                                                 | Enabled                 | 410                                |
| `/llm/check-items` and `/llm/inference`                                                                                 | Enabled                 | 410                                |
| `/review/freeze`, `/review/unfreeze`, `/security/*`, `/llm/health`, metrics and non-clinical health                     | Enabled                 | Enabled                            |
| Public Viewer and static assets                                                                                         | Enabled                 | Enabled                            |
| Raw `/uploads` URLs                                                                                                     | 404                     | 404                                |

The gate is attached to every registered secured API operation after Keycloak
protection and before the fets handler, database query or file stream. It
also catches HEAD requests for GET paths and trailing slashes. The project
mode does not start legacy upload-session recovery or its cleanup timer;
quiesce existing sessions before activation. No new project membership removal
API exists.

Patient trash and permanent deletion remain callable only in LEGACY mode,
but a database trigger rejects either operation when **any** physical Series
of that patient belongs to a project, including an archived project. The
same guard applies to direct SQL. The additive archive-race migration makes
membership insertion write new MVCC versions of its active Patient, Study and
Series rows, in that lock order, without changing their stored values. A row
lock alone is insufficient when a competing REPEATABLE READ transaction has
already established its snapshot. A conflicting patient trash or deletion
now waits and rejects the membership, or receives a serialization failure;
both transactions cannot commit an archived patient with membership. The
same guarantee holds at READ COMMITTED, REPEATABLE READ and SERIALIZABLE.
Study-to-Patient and Series-to-Study reassignment is prohibited once a Series
belongs to any project; ordinary metadata updates remain allowed. Concurrent
reassignment and membership insertion obey the same invariant. The legacy
API maps a rejected patient operation to HTTP 409
`PATIENT_IN_RESEARCH_PROJECT`. Existing global freeze and finalized snapshot
restrictions still apply. Rejected operations remove no physical files.
Future #101/#102 membership writers must follow the same physical Patient →
Study → Series lock order and treat serialization failures as aborted writes.

### Controlled release and rollback

1. Quiesce legacy clinical writes and in-flight upload sessions. Restrict
   legacy CLI/background mutation commands while cutover is prepared:
   DICOM metadata and Study/Series backfills, review-state backfill, duplicate
   SOP cleanup, and dataset snapshot finalization can alter archive or clinical
   evidence. Run them only under separately reviewed maintenance plans.
2. Take a consistent database **and** physical DICOM/archive backup; prove a
   restore before migration. Apply the additive #99 migrations in registry
   order: `202612110000-project-completion-order`,
   `202612110100-project-patient-protection`, then
   `202612130000-project-archive-race-hardening`.
3. Review the private historical Series manifest, run the read-only preflight,
   perform the one-time historical backfill, and reconcile source/target and
   immutable snapshot fingerprints. Reject ambiguous records rather than
   repairing clinical history.
4. Deploy compatible backend and project-aware GUI together, set
   `CHILDBEX_API_MODE=PROJECT_SCOPED`, and run synthetic authentication,
   archive, review, file, freeze, negative-route and cross-project acceptance
   checks before reopening clinical work.

Before any project clinical write commits, the release may roll back to the
prior backend and GUI using a verified consistent backup/restore plan and an
owner-reviewed reconciliation. After a project clinical write commits, do not
silently switch to `LEGACY`: legacy review state cannot represent the new
project evidence. Keep clinical writes quiesced while a forward fix or explicit
owner-approved recovery plan is assessed. Historical backfill is not a
recurring synchronization mechanism. No clinical release is claimed by this
phase; #84 role provisioning, #85 Blind Review, and applicable #86/#88
adjudication/resolution controls remain separate dependencies.

The future #85 exposure guard belongs in `withProjectMutation` in
`project-review.service.ts`, after authenticated identity and physical Series
membership are checked and before the action writes or returns clinical
evidence. Any future peer-evidence read needs the same transactionally
enforced guard. Its durable key is authenticated reviewer ID plus physical
Series ID; switching Research Projects must not reset exposure. This phase
adds no peer-evidence or privileged review endpoint.

## Issue #85 Phase 85.2: Blind Review contract lock-in

Ordinary Review is blind in `PROJECT_SCOPED` mode only (owner decision OD-1).
This phase locks in the existing own-data-only contract; it adds no exposure
record, OPEN/CLOSED state, privileged read or conflict-resolution route
(Phases 85.3 and 85.4).

**Response boundary.** The patient, patient list, study, Series list, Series
detail, vote create/patch, bulk and Complete Review responses are built by
explicit allow-list projections and checked at runtime against closed schemas
(`additionalProperties: false` on every nested object;
`ProjectRead.schema.ts`, `ProjectWrite.schema.ts`). fets does not validate
responses, so `apps/be/src/services/response-contract.ts` performs the check
(through `apps/be/src/api/v1/lib/own-response.ts` for reads). A body that does
not match is never sent: the request fails with 500
`{message:"Internal Server Error",code:"RESPONSE_CONTRACT_VIOLATION"}` and
`Cache-Control: private, no-store`. The log carries static diagnostics only:
the code, the TypeBox error kinds and a count bounded at 100; never values,
paths, property names or validator messages.

For vote create/patch, bulk and Complete Review the check runs inside the
clinical transaction, before commit: a refused mutation response rolls back
the vote, its event, the completion and every internal projection, so a 500
`RESPONSE_CONTRACT_VIOLATION` always means "nothing was written". The
reviewer's OCC base stays valid; nothing retries automatically, and the client
reads the current review before another write. Responses never contain other reviewers' votes, identities, comments,
implicit Normals, completion or progress, peer-derived aggregates or counters,
conflict indicators or resolution evidence, also after the caller's own
Complete Review. Readers without a clinical capability (`user`, technical
admin, mixed admin+clinical tokens, clinical roles from untrusted clients)
receive the physical archive with no own-review fields set.

**Clinical-mode configuration guard.** Read at startup, before any database
work, and again when the API routes are registered:

| `CHILDBEX_BLIND_REVIEW` | `CHILDBEX_API_MODE`         | Result                                                                 |
| ----------------------- | --------------------------- | ---------------------------------------------------------------------- |
| unset or `NOT_REQUIRED` | unset                       | `LEGACY` (unchanged default for non-clinical development)              |
| unset or `NOT_REQUIRED` | `LEGACY` / `PROJECT_SCOPED` | that mode (unchanged)                                                  |
| `REQUIRED`              | `PROJECT_SCOPED`            | `PROJECT_SCOPED`; legacy clinical routes return 410 `API_MODE_RETIRED` |
| `REQUIRED`              | unset                       | startup fails: no silent fallback to `LEGACY`                          |
| `REQUIRED`              | `LEGACY`                    | startup fails: LEGACY discloses peer review evidence                   |
| any other value         | any                         | startup fails                                                          |

A deployment that is meant to provide Blind Review sets
`CHILDBEX_BLIND_REVIEW=REQUIRED` together with
`CHILDBEX_API_MODE=PROJECT_SCOPED`. This phase changes no deployment or
production configuration. The guard is a configuration safeguard only: it does
not by itself make a clinical activation irreversible. Durable activation
records, rollback enforcement (exposure records preserved, no restored
independent write access, no re-enabled legacy disclosure) and exposure
belong to Phases 85.3 and 85.6.

**Regression gate.** `api/v1/routes/project-blind-review.api.spec.ts` (HTTP,
no database) runs in every `be:test`. The PostgreSQL noninterference suite
`services/blind-review.integration.spec.ts` is a REQUIRED suite of
`scripts/postgres-integration-gate.js` and also runs under
`scripts/issue81-postgres-runner.js`. GUI: `ProjectClinicalPages.blindReview`,
`ProjectReviewViewer.blindReview` and `projectBlindReview.imports` specs.
