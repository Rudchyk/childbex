# Issue #100 Phase 100.2 — GUI API mode and project shell

The GUI build uses `VITE_CHILDBEX_API_MODE`. It accepts `LEGACY` (the default)
or `PROJECT_SCOPED`; any explicit other value, including an empty string,
fails the build. The backend separately
uses `CHILDBEX_API_MODE` with the same values. Build and deploy the GUI and
backend with matching modes as part of a separately approved coordinated
cutover. A browser request, failed API call, or selected project never changes
mode. HTTP 410 means the deployments are incompatible or the operation is
retired; the GUI presents an unavailable state and does not retry a legacy
clinical route.

Phase 100.2 registered UUID project routes and management screens in scoped
mode. Phase 100.3 fills the Patient → Study → Series routes with scoped reads
and a read-only private Viewer. Clinical mutations remain unavailable. Legacy
`/patients` and `/llm` GUI screens are unavailable in scoped mode. The public
`/dwv` Viewer remains available in both modes. Project selection comes from
the URL of each tab; no default project or clinical data is seeded.

Keycloak uses the existing `dashboard` client. The GUI shows technical project
management only for `resource_access.dashboard.roles` containing `admin`.
Normal archive access uses realm roles and roles of the configured client;
clinical controls require `doctor` or `principle` without technical admin.
The backend rechecks every permission. The project API binds requests to the
JWT subject, trusted capability signature and a distinct runtime authorization
generation. Logout, authentication failure, a new login, subject changes and
trusted capability changes invalidate the prior generation synchronously.
Normal refresh of an unchanged session preserves its generation. Scoped requests
check the generation before send, before retry and after responses; a stale
mutation is never replayed under a successor session. RTK Query cache keys,
invalidation tags and mounted project forms use that generation. Cache state is
reset on transitions. Keycloak 26.2.1 replaces all adapter tokens before its
refresh-success callback and can clear tokens from refresh failure or its
session-check iframe. Refresh operations carry their Keycloak adapter identity
and the generation that started them. If a new authentication on the same
adapter overlaps an earlier refresh, the GUI invalidates
the ambiguous session and clears the adapter token bundle. Only callbacks
owned by the current generation may publish refreshed credentials. Logout and
session invalidation retain Keycloak's normal `clearToken` behavior. A request
already accepted by the backend can still
commit after client cancellation, so the GUI does not treat cancellation as
rollback. These are GUI safety measures; the backend independently authorizes
every request.

The project list was checked in Chrome with device emulation at 320, 375 and
500 CSS pixel widths. The page and footer have no horizontal scroll at these
widths. A small responsive logo adjustment in the existing shared header
avoids its pre-existing 339px minimum width at a 320px viewport.

The project-management screens use the existing `/api/v1/projects` family and
shared project schemas. A 410 from these APIs is shown as a deployment
compatibility error. Archive preserves membership, review history and files.
No clinical backfill or API mode switch is part of this phase.

## Phase 100.3 read-only hierarchy

The GUI calls `GET /projects/:projectId/patients`,
`GET /projects/:projectId/patients/:patientId`,
`GET /projects/:projectId/patients/:patientId/studies`,
`GET /projects/:projectId/patients/:patientId/studies/:studyId/series`, and
`GET /projects/:projectId/patients/:patientId/series/:seriesId` through the
configured `/api/v1` base URL. Every query key and tag carries the
authorization generation and project UUID. No route chooses a project for the
user. The Series route verifies the returned project, patient, Study and
Series identifiers before displaying detail or mounting the Viewer.

Each clinical route entry adds a fresh local entry key to the RTK Query
identity for project metadata and every hierarchy read. This includes browser
back/forward and a return to a previously visited project or resource. An
earlier cached ACTIVE project, patient, Study or Series cannot authorize the
new entry: the page waits for fresh project access and then fresh resource
responses before displaying clinical metadata, own review evidence or the
Viewer. The project selector also revalidates its list and current project.
Archived projects and 401, 403, 404 or 410 responses leave the clinical view
unavailable without a legacy request. The entry key does not go to the API;
the authorization generation and project UUID remain in query identity.
Within the same route entry, ordinary metadata refetches retain the Viewer
when the protected load identity and image-set revision are unchanged. There
is no polling or promise of instantaneous revocation in another tab. Data
already loaded before an external access change remains visible until that
tab navigates or otherwise receives a fresh access result; the backend
continues to authorize each new request.

The private Viewer loads only the nonbroken `fileUrl` values supplied by the
scoped Series response. Each must exactly match the expected protected
`/api/v1/projects/.../images/:imageId/file` path; the URL is resolved against
the configured API origin without adding another `/api/v1`. The Viewer is
remounted when generation, subject, project, patient, Series or current image
set revision changes. Header preparation checks the live session again after
token refresh, and DWV checks it immediately before issuing its URL load.
Delayed load callbacks from an obsolete context are ignored. A failed or
partial DICOM load never authorizes a clinical review action; those controls
are absent in this phase. A file request already accepted by the backend may
still finish after client cancellation.

Only doctor and principle users without technical administrator capability
see their own votes, comments and completion status returned by the scoped
API. The current image-set revision is shown separately from a historical
stored completion revision when they differ. Technical administrators and
ordinary archive users see physical hierarchy only. Peer review, membership
management and dataset actions are deferred.

## Phase 100.4 project clinical review

The project Series route uses the backend's four write paths with all five
physical and project UUIDs: `POST .../images/:imageId/review/votes`,
`PATCH .../images/:imageId/review/votes/:voteId`,
`POST .../series/:seriesId/review/votes` for one atomic bulk vote, and
`POST .../series/:seriesId/review/complete`. They use the authenticated
subject and authorization generation. Each mutation also carries the mounted
clinical entry key inside the client request guard; the key is removed before
the HTTP request. A route change, A → B → A return, or session change makes an
old mutation ineligible to send, retry after refresh, or update the active UI.
An HTTP request already accepted by the backend may still commit after the
client leaves; navigation is not represented as rollback.

The private review workspace reuses the existing DICOM Viewer, review side
panel, slice selection and modified-key context-menu guard. Only the caller's
own vote, comment, implicit Normal and completion are rendered. Viewer source
URLs are validated protected project paths and map directly to image UUIDs;
slice index and file name are never vote identifiers. The slice list shows
loaded position and DICOM Instance Number. Right-click voting checks the
viewer's source and SOP Instance UID again after a fresh canonical read and
immediately before dispatch.

Create sends `{voteId:null,revision:null}`; update sends the canonical own
vote ID and revision. A comment-only edit omits `vote`, preserving its value.
Implicit Normal is not an explicit vote. Bulk sends distinct selected image
IDs and one expected own vote ID/revision per image in a single request;
existing comments remain on the server. A changed precondition or 409
`VOTE_CONFLICT` refreshes canonical evidence and retains the draft until the
reviewer explicitly applies it to the current vote or discards it. Network
ambiguity blocks another write until the reviewer reads current state.
There are no optimistic clinical labels or automatic mutation retries.

Complete Review is offered only for an active, reviewable Series with a
current image-set revision, no unresolved draft or mutation, and a DWV load
result containing every expected non-broken protected source exactly once,
with no missing, duplicate, unexpected or failed decode. The request includes
those image UUIDs and `expectedImageSetRevision`; the server rechecks both.
The GUI gives explicit messages for `SERIES_CHANGED`,
`SERIES_NOT_FULLY_REVIEWABLE`, `REVIEW_FROZEN` and `REVIEW_LOCKED`.
Within a route entry, metadata refetches do not reset the Viewer. A new route
entry or image-set revision remounts the workspace and resets unsaved drafts.
Already loaded data in another browser tab is not revoked instantly; every
new backend request remains independently authorized.

## Phase 100.4.1 clinical workspace lifetime

Every mounted review workspace has a new, non-reusable lifetime ID in addition
to its route entry key. Clinical mutations carry that ID, the authorization
generation and subject, the project and physical resource UUIDs, and the
image-set revision as client-only guards. The request layer checks the active
workspace before send, after token preparation, before a 401 retry and after
response. Its cleanup removes only its own registration. These guard fields
are never sent over HTTP. The backend may still commit a request that was
already transmitted before navigation.

DWV load callbacks remain stable across review-panel renders. Equivalent load
reports do not update React state; incremental image arrivals and errors do.
Each meaningful load change advances a workspace readiness version. Complete
Review requires that the current version still describes every expected
decoded source without errors after the canonical read. The request layer
checks the same version again around token refresh, retry and response. A
changed image set gets a new workspace and requires a new deliberate Complete
Review action.

Unsaved vote and comment drafts block project and resource links and browser
history navigation with explicit Keep editing and Discard and leave choices.
Refresh and tab close use the browser's native unsaved-changes prompt; browsers
control its wording. Security-driven logout and permission loss are not held
back by a draft. If a same-route image-set change replaces the workspace, an
unsaved draft is discarded with a visible warning rather than applied to the
new clinical context.

For browser Back and Forward, the address bar can change before React Router
calls its navigation blocker. Draft protection therefore checks the active
workspace, authorization generation, subject and trusted clinical capability
without comparing the browser pathname. DICOM loads and clinical writes still
require the original route pathname. A blocked POP restores the review URL;
Keep editing retains the draft, while Discard and leave follows the requested
history entry.

A synthetic Windows Chrome 159 smoke check on 2026-12-15 loaded two invented
DICOM instances in the real DWV Viewer. After settling, the review subtree had
7 React commits at both the 5-second and 10-second observations, no console
errors, and about 1.6 ms of additional browser task time across that interval.
Complete Review became enabled for the exact decoded set. This check does not
exercise a live identity provider or backend write authorization.
