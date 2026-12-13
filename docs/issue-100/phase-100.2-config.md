# Issue #100 Phase 100.2 — GUI API mode and project shell

The GUI build uses `VITE_CHILDBEX_API_MODE`. It accepts `LEGACY` (the default)
or `PROJECT_SCOPED`; any other value fails the build. The backend separately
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
JWT subject and trusted capability scope, and clears cached private responses
when that scope changes. This is a GUI safety measure, not a substitute for
backend authorization.

The project-management screens use the existing `/api/v1/projects` family and
shared project schemas. A 410 from these APIs is shown as a deployment
compatibility error. Archive preserves membership, review history and files.
No clinical backfill or API mode switch is part of this phase.
