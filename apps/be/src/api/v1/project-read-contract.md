# Issue #99 Phase 99.2: Research Project read API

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
does not grant a clinical vote or resolution right. Role provisioning and
clinical write checks remain Issue #84 and Phase 99.3.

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
