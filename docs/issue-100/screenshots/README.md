# Phase 100.2 project-management screenshots

These images show the implemented GUI in `PROJECT_SCOPED` mode with a temporary
local Vite page that supplied synthetic Keycloak claims and synthetic responses
for `GET /api/v1/projects`, `GET /api/v1/projects/archived`, and one project
metadata read. Captured with the existing Windows Chrome 159 headless browser
from WSL on 2026-12-13. No clinical API, database, production service, patient
record, or DICOM file was accessed. The temporary page was removed after capture.

- `project-list.png`: active project list on desktop.
- `project-create.png`: admin create dialog.
- `project-archived.png`: admin archived list and restore action.
- `project-list-mobile.png`: narrow desktop-browser viewport exercising the mobile navigation breakpoint.
- `project-context.png`: explicit selected project and the Phase 100.2 clinical unavailable state.

The screenshots are UI evidence, not clinical acceptance evidence. Browser
screenshot automation with a real authenticated backend remains for a later
phase.
