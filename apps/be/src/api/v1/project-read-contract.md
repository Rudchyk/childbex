# Issue #99 Phases 99.2–99.3: Research Project API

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

## Phase 99.4 cutover restrictions

Existing projectless patient detail/hierarchy/file/review, trash/restore,
upload-session, dataset-snapshot and clinical LLM routes remain live for the
current GUI in this phase. They must be replaced or disabled before any
clinical release of project navigation. A project-aware GUI cannot make a
projectless backend route safe. Patient trash or permanent deletion affects
the shared archive across projects, so technical archive actions need a
separate cross-project impact check and the existing freeze/snapshot guards.
The global maintenance freeze remains independent of future project dataset
preparation freeze. Blind exposure, privileged peer review and adjudication
remain #85/#86/#88; import and Add from archive remain separate work.
