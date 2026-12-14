# Phase 100.2 project-management screenshots

These images show the implemented GUI in `PROJECT_SCOPED` mode with a temporary
local Vite page that supplied synthetic Keycloak claims and synthetic responses
for `GET /api/v1/projects`, `GET /api/v1/projects/archived`, and one project
metadata read. Captured with the existing Windows Chrome 159 headless browser
from WSL on 2026-12-13, with the mobile image recaptured on 2026-12-14.
No clinical API, database, production service, patient
record, or DICOM file was accessed. The temporary page was removed after capture.

- `project-list.png`: active project list on desktop.
- `project-create.png`: admin create dialog.
- `project-archived.png`: admin archived list and restore action.
- `project-list-mobile.png`: 320 CSS pixel device-emulated viewport exercising mobile navigation and wrapping. Browser measurements also showed no horizontal scroll at 375 and 500 CSS pixels.
- `project-context.png`: explicit selected project and the Phase 100.2 clinical unavailable state.

The screenshots are UI evidence, not clinical acceptance evidence. Browser
screenshot automation with a real authenticated backend remains for a later
phase.
