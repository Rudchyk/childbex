# Issue #100 — owner acceptance and release prerequisites

This checklist is for a separately approved, isolated release rehearsal. Phase
100.6 prepares a pull request; it does **not** authorize deployment, clinical
backfill, a production API-mode switch, or clinical use. Record the owner’s
results before any later cutover decision. Use synthetic data for rehearsal.

## Owner acceptance checklist

- [ ] As a technical `dashboard` administrator, create and edit two synthetic
      projects; list active and archived projects, archive one, and restore it.
      Confirm this account cannot submit a clinical vote.
- [ ] As a `doctor`, navigate Project → Patient → Study → Series → Viewer,
      refresh a deep link, and confirm the visible project remains explicit.
- [ ] Place one physical Series in both projects and an exclusive Series in
      each. Confirm the shared DICOM files are the same files, with no duplicate
      patient, Study, Series or image rows.
- [ ] Confirm a historical vote and comment in Project A are absent in Project
      B. Enter independent votes and comments in each project and verify each
      project’s persisted review evidence remains separate.
- [ ] Complete Review only after every current nonbroken DICOM instance
      decodes. Confirm implicit Normal and a changed image-set revision. Trigger
      an OCC conflict and resolve the retained draft deliberately.
- [ ] Switch A → B → A and use two browser tabs. Check that cached data,
      pending requests, clinical drafts and Viewer content stay within their
      project and authorization session.
- [ ] Exercise logout, normal token refresh, same-account reauthentication,
      and a role change. Confirm old requests and drafts cannot appear or retry
      in the new session.
- [ ] With an unsaved vote or comment, use project links, browser Back and
      Forward, refresh and tab close. Verify Keep editing and Discard and leave;
      security-driven logout must remain immediate.
- [ ] Copy a protected DICOM URL into a wrong project or unauthorized session;
      confirm denial. Archive a project and confirm its clinical and file access
      is denied until restoration.
- [ ] Confirm the public `/dwv` Viewer still opens and the LEGACY build retains
      its established screens before any coordinated mode switch.

## Coordinated release prerequisites

1. Complete independent final review and obtain separate owner authorization
   for a release. Complete #84 role provisioning and separately approve any
   needed #85 Blind Review and #86/#88 adjudication work before exposing those
   workflows. The GUI does not provide those workflows in Issue #100.
2. Quiesce legacy clinical writes, upload sessions and background mutation
   commands. Take a consistent database **and** physical DICOM/archive backup
   and prove restore. Apply the approved additive #98/#99 migrations in
   registry order, then perform the separately authorized historical backfill
   only after read-only preflight, manifest review and reconciliation. Reject
   ambiguous clinical records; do not repair immutable history in place.
3. Build the GUI with `VITE_CHILDBEX_API_MODE=PROJECT_SCOPED` and start the
   compatible backend with `CHILDBEX_API_MODE=PROJECT_SCOPED` together. Both
   default to `LEGACY` when unset; any explicit invalid value fails. Confirm
   the backend/GUI versions and API mode match before clinical traffic. A 410
   is a deployment mismatch or retired route, never a signal to fall back to
   a projectless clinical API. Keep `/dwv` available in both modes.
4. Run the owner checklist, synthetic role and negative-route checks, DICOM
   file checks, global freeze checks and cross-project reconciliation in the
   target environment. Review monitoring and the cutover record before
   reopening clinical work.

## Rollback boundary

Before any project clinical write commits, rollback requires a verified
consistent database/archive restore and owner-reviewed reconciliation. After
the first project clinical write commits, **do not** silently switch back to
`LEGACY`: legacy review state cannot represent independent project evidence.
Quiesce writes and use a forward fix or an explicitly owner-approved recovery
plan. An already transmitted mutation may commit after a client leaves; the
GUI’s request cancellation does not undo backend transactions.

## Validation limits carried from Phase 100.5

The [Phase 100.5 acceptance matrix](phase-100.5-qa.md) records the synthetic
PostgreSQL endpoint tests, GUI tests and Chrome/DWV smoke check. Browser
networking used a synthetic API stub and authentication context. Browser
actions against the PostgreSQL-backed Express server, live isolated Keycloak
login/expiry, two real Chrome tabs, and browser right-click or failed-DICOM
writes were **not run**. Those checks and the owner checklist above remain
manual acceptance work; synthetic tests are not live end-to-end validation.
