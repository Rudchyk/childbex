> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# Issue #81: manual acceptance of saved annotations (Phase 81.4)

**Status: PASS (owner, Phase 81.4c).** All 26 steps passed. Result in §6 and [REPORT-81.4c](REPORT-81.4c.md).

For the owner, guided by ChatGPT. Everything runs on this computer with synthetic images and accounts. Do not use real patient data.

**What you are accepting:** that saved annotations work, for controlled functional use. This is not clinical approval. Annotation saving stays off by default until every gate in §5 is met.

## 1. Prepare (once)

Needed: Windows, Node 22 or later, Docker Desktop running, Google Chrome, local PostgreSQL 17 with the database `childbex_81_disposable`, and `apps/be/.env.local` as before. The branch is `feat/81-dicom-annotation-persistence`.

In PowerShell, in the project folder:

```powershell
npm ci
docker pull quay.io/keycloak/keycloak:26.4

# GUI with annotation saving on
$env:VITE_CHILDBEX_API_MODE = 'PROJECT_SCOPED'
$env:VITE_CHILDBEX_ANNOTATION_PERSISTENCE = 'ENABLED'
npx nx build gui --skip-nx-cache
New-Item -ItemType Directory -Force dist/81.4b | Out-Null
Copy-Item -Recurse dist/apps/gui dist/81.4b/gui-enabled

# GUI with annotation saving off (the default)
$env:VITE_CHILDBEX_ANNOTATION_PERSISTENCE = $null
npx nx build gui --skip-nx-cache
Copy-Item -Recurse dist/apps/gui dist/81.4b/gui-disabled
$env:VITE_CHILDBEX_API_MODE = $null

# Backend
npx nx build be --skip-nx-cache
Copy-Item -Recurse dist/apps/be dist/81.4b/be
```

If `dist/81.4b` already has these three folders from this commit, skip the builds. To build again, remove the old folder first.

## 2. Start

```powershell
$env:CHILDBEX_81_DISPOSABLE = '1'
node scripts/issue81-e2e-stack.js
```

After about a minute the terminal shows four accounts with passwords for this run, and a Chrome window opens.

- Use **only** the Chrome window it opens. It signs in at a Keycloak on this computer. Your normal browser would go to the real sign-in server.
- Keep the terminal open. You type the commands below there.
- `rows` lists what the database holds: project, Series, slice, kind, version (`revision`) and `deleted`.
- Type `quit` to end. Everything is removed, including the annotations.

## 3. Checklist

Sign in as `reviewer1`. Open **Projects → Synthetic project A → Synthetic Phantom → the study → Synthetic main**, unless a step says otherwise.

| # | Do this | Expected | OK? |
|---|---|---|---|
| 1 | Go to slice 5 and draw a ruler. | "All changes saved". `rows` shows one ruler, slice 5, revision 1. | |
| 2 | Double-click its label, choose **Edit label**, add a note, save. Move the ruler. Draw a rectangle on slice 9. | "All changes saved" each time. The ruler's revision goes up. | |
| 3 | Press F5. | Both drawings return, with the same place, measurement and note. | |
| 4 | Select the ruler, press Delete, then Ctrl+Z. | It disappears, then returns. `rows` shows the same annotation, not a second one. | |
| 5 | Type `browser`. Sign in there as `reviewer2` and open the same Series. | None of `reviewer1`'s drawings. | |
| 6 | As `reviewer1`, open the same Series in **Synthetic project B**. | No drawings from project A. | |
| 7 | Type `browser` again and sign in as `reviewer1`. Open Synthetic main in project A in both `reviewer1` windows. Move the ruler in one, then in the other. | The second window says **Conflict**. **Use saved version** shows the other change. Repeat it: **Keep mine** stores yours. | |
| 8 | Type `offline`, move the ruler. Then `online` and press **Retry**. | Not called saved while offline. Saved after Retry. | |
| 9 | Type `offline`, move the ruler, press F5. | Chrome asks before leaving. Cancel: the drawing is still there. | |
| 10 | Still offline, click a breadcrumb link, then the logout button. | Both ask first. **Stay** and **Stay signed in** keep the drawing. Then `online` and **Retry**. | |
| 11 | Type `freeze`, move the ruler. Then `unfreeze` and **Retry**. | "Saving paused (maintenance)", then saved. | |
| 12 | Type `archive`, move the ruler. Then `restore` and **Retry**. | Not saved while the project is archived, then saved. | |
| 13 | Open **Synthetic, image replaced**, draw a ruler on slice 3. Type `replace`, then press F5. | The ruler is not drawn on the changed image. A message says that one annotation could not be shown. | |
| 14 | Open **Synthetic, stored hash differs** and draw a ruler. | It says the drawing is not saved. `rows` does not list it. | |
| 15 | Open **Synthetic, 361 slices**. | No image until all files are downloaded (accepted limitation). Then all 361 slices. | |
| 16 | Vote on a slice and complete the review in Synthetic main. | Both work. The annotations do not change. | |
| 17 | Open **DWV** in the menu. | A notice says that annotations are temporary and not saved. | |
| 18 | With everything saved, log out from a Series page. Repeat it 5 times. | You are signed out every time. | |
| 19 | Sign in as `reviewer1`, open Synthetic main. Type `freeze`, draw a ruler on slice 12, type `unfreeze`. Do **not** press Retry. Open a second tab in the same window, go to the same address, and log out there. Return to the first tab and wait up to 5 minutes. | The first tab shows **Your session has ended**. No image, name or drawing is visible. | |
| 20 | Press **Sign in again**, sign in as `reviewer1`, return to the first tab. | The same Series opens. The ruler is on slice 12 and is not called saved. `rows` does not list it. | |
| 21 | Press **Retry**. | "All changes saved". `rows` lists it once. | |
| 22 | Repeat step 19 with a new ruler, but sign in as `reviewer2`. | **Signed in with a different account**. Nothing says whose work it is or what it is. | |
| 23 | Press **Sign in with that account** and sign in as `reviewer1`. | The ruler is back, still not saved. | |
| 24 | Repeat step 22. Press **Discard unsaved work**, then **Keep it**; then again and **Discard and leave**. | **Keep it** changes nothing. After **Discard and leave** the start page opens, and `rows` does not list the ruler. | |

Then type `quit` and start with saving off:

```powershell
node scripts/issue81-e2e-stack.js --gui disabled
```

| # | Do this | Expected | OK? |
|---|---|---|---|
| 25 | Open Synthetic main, draw a ruler, press F5. | The notice says annotations are temporary. The ruler is gone. `rows` is empty. | |
| 26 | Open **Synthetic, 361 slices**. | The first image appears while the rest is loading. | |

**Known limits** (REPORT-81.4b §6):

- Unsaved work exists only in its tab. Closing or reloading that tab loses it.
- Unsaved votes and comments are not kept when a session ends (#117).
- If the sign-in server does not answer, the page can stay visible for up to 10 seconds after the session expires.

For a failed step, note the number, what you saw, and a screenshot. Do not copy passwords into it.

## 4. If something is left over

If the terminal was closed without `quit`:

```powershell
$env:CHILDBEX_81_DISPOSABLE = '1'
node scripts/issue81-postgres-runner.js --cleanup
docker ps --filter label=childbex=81-e2e     # then: docker stop <name>
```

If port 4810 is in use, add `--port 4811`.

## 5. Still required before clinical use

Passing this checklist does not enable clinical use. These stay open:

- **#116:** production sign-in redirects, and sleep and resume.
- **#117:** recovery of unsaved votes and comments.
- **#80:** a physician accepts the wording of the measurements.
- **F25:** progressive loading with exact-byte SHA-256 verification.

Deleting annotations permanently (purge) stays disabled.

## 6. Result (Phase 81.4c)

- **Verdict: PASS**, by the owner. 26 of 26 steps passed on 2026-12-18, with the §1 builds in `dist/81.4b`; branch HEAD `49d9573`.
- **Scope:** functional acceptance of #81 for controlled use, not clinical approval. Every gate in §5 stays open.
- **Follow-up, not blocking:** some saving and recovery messages are hard to notice and do not always say what to do next. This is a UX improvement, not a defect of #81. It moved to #119 and is not part of this branch.
