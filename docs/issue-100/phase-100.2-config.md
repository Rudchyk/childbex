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

Phase 100.2 registers UUID project routes and management screens in scoped
mode. Patient, Study, Series, file and clinical review screens on those routes
show an explicit unavailable state until later Issue #100 phases. Legacy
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
