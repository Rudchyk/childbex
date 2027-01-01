> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# Issue #100 Phase 100.5 — integration and isolation acceptance

Base: `0850c79f53d98c0dbcaf6fa72bf52b14dd97272b` on
`feat/100-research-project-gui`. This is a synthetic local QA run, not a
clinical cutover. The approved #99 API contract and #98 schema are unchanged.

## Environments and evidence

| Key     | Environment                                                                                                                                                                                        | Evidence and boundary                                                                                                                                                                                                                                                                                                                                         |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PG      | Windows PostgreSQL 17.4, approved `childbex_98_disposable_schema`; each Jest suite creates and verifies a fresh random scratch schema, migrates only there, and verifies removal of its own schema | `research-project-foundation.integration.spec.ts`, `research-project.integration.spec.ts` (backfill), `project-read.integration.spec.ts`, `project-archive-race.integration.spec.ts`. These use actual Express project endpoints, database transactions and physical file reads where applicable. Authentication is a synthetic Keycloak middleware stand-in. |
| GUI     | Jest/JSDOM with synthetic data, including a real RTK Query store in the clinical cache suite                                                                                                       | `ProjectsPage.spec.tsx`, `ProjectClinicalPages.spec.tsx`, `ProjectClinicalPages.cache.spec.tsx`, `ProjectReviewViewer.browserHistory.spec.tsx`, `ProjectReviewViewer.dwv.spec.tsx`, auth and route specs. Network responses or DWV are mocked in individual tests unless stated otherwise.                                                                    |
| Chrome  | Windows Chrome 159, production `appRoutes` and browser router, real DWV decoding one invented DICOM instance; a local synthetic HTTP API stub and synthetic auth context                           | Manual CDP smoke output in this report. The browser did not use the PostgreSQL-backed Express service or a live identity provider, and no clinical write was sent.                                                                                                                                                                                            |
| DB-free | Backend Jest without PostgreSQL suites                                                                                                                                                             | API-mode, authorization, archive and review regressions.                                                                                                                                                                                                                                                                                                      |

The new PG fixture creates **Synthetic Pediatric Bronchiectasis** (A) and
**Synthetic Other Direction** (B) through the actual admin API. It attaches
one existing physical Series to both and one different Series to each through
SQL because no membership-management API is approved. A has synthetic
historical-shaped vote, completion and effective state rows; B starts with no
vote, completion or effective state row. The test verifies scoped reads,
protected bytes, then a B-only vote against persisted rows. Physical Patient,
Study, Series and image counts, and the source file bytes, are identical before
and after. The separate #98 suite exercises the **actual** historical backfill
and immutable-source reconciliation; the new fixture does not claim to have
run that backfill.

## Acceptance matrix

`PASS` means the stated evidence was exercised in its named environment.
`NOT RUN` identifies an intentionally unverified boundary. No entry treats a
synthetic response as a live backend or identity-provider test.

| Scenario                                                                                    | Status  | Environment and evidence                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin create, edit, list active/archived, archive and restore                               | PASS    | PG project management endpoint test; GUI management tests.                                                                                                                                                      |
| Unauthorized, realm-only admin and unrelated-client admin denied management                 | PASS    | PG management test; GUI trusted-role tests.                                                                                                                                                                     |
| Technical admin and mixed admin/clinical token denied clinical writes                       | PASS    | PG project write tests; GUI capability tests.                                                                                                                                                                   |
| Two projects, shared physical Patient/Series, exclusive Series and initially empty B review | PASS    | New PG acceptance fixture in `project-read.integration.spec.ts`; SQL row and file-byte reconciliation.                                                                                                          |
| Actual historical backfill preserves identifiers, provenance, snapshots and idempotency     | PASS    | PG #98 backfill suite; distinct from the new historical-shaped fixture.                                                                                                                                         |
| A historical vote/completion and effective state remain A-only after a B write              | PASS    | New PG acceptance fixture, scoped HTTP reads and persisted vote/state checks.                                                                                                                                   |
| Project-specific Patient → Study → Series navigation and direct UUID links                  | PASS    | PG hierarchy endpoints; GUI hierarchy tests; Chrome direct Series route.                                                                                                                                        |
| Protected DICOM URLs, wrong membership and copied URLs                                      | PASS    | PG protected file and negative hierarchy tests; GUI URL tests.                                                                                                                                                  |
| Same physical DICOM bytes served under two valid project memberships                        | PASS    | PG file response comparison and unchanged physical-file assertion.                                                                                                                                              |
| Caller-owned single vote, comment-only edit and append-only event history                   | PASS    | PG project write/OCC test; GUI RTK Query clinical tests.                                                                                                                                                        |
| Right-click vote bound to the displayed source and SOP UID                                  | PASS    | GUI synthetic Viewer/RTK test; backend single-vote route tested in PG. Browser right-click against PG was not performed.                                                                                        |
| Atomic bulk vote, per-image OCC and preserved comments                                      | PASS    | PG bulk and concurrency tests; GUI RTK Query bulk test.                                                                                                                                                         |
| Exact decoded set, Complete Review and implicit Normal                                      | PASS    | PG completion/projection tests; GUI partial-load and canonical-read tests; Chrome real DWV made completion eligible. Chrome did not submit it.                                                                  |
| OCC conflict, explicit draft reconciliation and no automatic stale retry                    | PASS    | PG vote conflict tests; GUI RTK Query and reauthentication tests.                                                                                                                                               |
| Repeated completion, smaller/changed image set and immutable history                        | PASS    | PG completion ordering/projection test; #98 immutability suite; GUI readiness tests.                                                                                                                            |
| Project A write cannot change B evidence, or vice versa                                     | PASS    | PG independent vote/projection and new acceptance tests; GUI independent-store tests.                                                                                                                           |
| Wrong project, Patient, Study, Series, image and vote IDs fail closed                       | PASS    | PG hierarchy, file and write negative tests; GUI hierarchy tests.                                                                                                                                               |
| Archived project clinical and file access denied, retained on restore                       | PASS    | PG management/read tests; GUI unavailable-state tests.                                                                                                                                                          |
| Doctor, principle, admin and archive-user capability boundaries                             | PASS    | PG role tests and GUI capability tests using synthetic token claims.                                                                                                                                            |
| Missing/expired auth, logout, role changes and same-account reauthentication                | PASS    | PG 401/403 cases and GUI auth/session tests with deferred refresh. This does not verify a live Keycloak session.                                                                                                |
| Stale responses, deferred refresh, A → B → A and same-route workspace remount               | PASS    | GUI RTK Query/auth regressions; Chrome A → B → A read isolation.                                                                                                                                                |
| Independent tab store/cache identities                                                      | PASS    | GUI two-store synthetic regression. Two real Chrome tabs were not exercised.                                                                                                                                    |
| Drafts, browser Back/Forward, Keep editing and Discard and leave                            | PASS    | GUI browser-history regression; Chrome Back with URL restoration and draft retention/discard.                                                                                                                   |
| Partial/failed DICOM loads and changed image sets during pending actions                    | PASS    | GUI Viewer/readiness tests; PG physical-image/completion concurrency. Actual malformed DICOM in Chrome was not exercised.                                                                                       |
| No scoped-to-legacy fallback; global freeze still functions                                 | PASS    | PG project/legacy route and freeze tests; DB-free API-mode tests; GUI mode tests.                                                                                                                               |
| Desktop and mobile navigation, decoded slice and settled render                             | PASS    | Chrome 1440px and 375px: one slice decoded, review controls shown, 375px document width/scroll width both 375; React Profiler commits 135 at 2s and 7s, about 2ms browser task time between, no console errors. |
| Public Viewer and LEGACY route/build compatibility                                          | PASS    | Chrome `/dwv` displayed the public import screen; GUI public Viewer and route tests; LEGACY build.                                                                                                              |
| Browser actions against the PostgreSQL-backed Express server                                | NOT RUN | The guarded PG server lives only inside Jest and closes with its scratch schema. Chrome used a synthetic HTTP stub; backend endpoints were exercised separately in PG.                                          |
| Live isolated Keycloak login, token expiry and multi-tab browser session                    | NOT RUN | No separately authorized isolated identity-provider configuration was available. Synthetic adapter and token tests passed.                                                                                      |
| Two independent real Chrome tabs and actual browser right-click/failed-DICOM writes         | NOT RUN | Synthetic GUI regressions cover these control paths; browser smoke was limited to one tab and a valid invented instance.                                                                                        |
| Production API-mode switch, clinical backfill/deployment and owner manual acceptance        | NOT RUN | Outside Phase 100.5 authorization.                                                                                                                                                                              |

## Validation and cleanup

- Full GUI Jest: 62 suites, 1,450 tests passed.
- Backend DB-free Jest: 32 suites, 461 tests passed.
- Guarded #98/#99 PostgreSQL: four suites, 42 tests passed before the new
  fixture; amended project API suite: 22 tests passed (43 distinct PG tests
  across the four suites).
- Backend and GUI typechecks passed. Backend lint: 0 errors, 17 warnings; GUI
  lint: 0 errors, 98 warnings. Backend production build and fresh LEGACY and
  PROJECT_SCOPED GUI production builds passed. Both GUI builds reported the
  existing large-chunk warning. Changed-file Prettier and Git diff checks
  passed.
- A backend typecheck rerun after the production builds initially failed with
  TS6305 because the build removed generated declaration files while
  TypeScript's build cache still marked them current. A forced declaration
  rebuild followed by the standard backend typecheck passed. No source fix
  was required.
- Jest scratch harnesses confirm that only schemas created by their own run
  are dropped, and assert their absence afterward. The synthetic HTTP server,
  Vite server and Chrome CDP browser were stopped; ports 4201, 4300 and 9228
  were checked closed. Temporary browser harness, API stub and CDP scripts
  were removed from the worktree.

An older synthetic Chrome tab from the previous phase reloaded when Vite was
started and reached the real Keycloak authorization URL. It was closed
immediately. No credentials were submitted and no patient data was loaded.
The Phase 100.5 tab used only the synthetic local service and context. The
local disposable Chrome profile remains outside the repository because
automatic command review rejected `rm -rf` cleanup of that profile in the
previous phase. It contains only synthetic browser test state.
