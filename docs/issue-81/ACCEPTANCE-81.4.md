# Issue #81: manual acceptance of saved annotations (Phase 81.4)

For the owner, guided by ChatGPT. Everything runs on this computer with synthetic images and accounts. Do not use real patient data.

**What you are accepting:** that saved annotations work, for controlled functional use. This is not clinical approval: annotation saving stays off by default, and the #80 wording review by a physician is still required before clinical use.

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
New-Item -ItemType Directory -Force dist/81.4a | Out-Null
Copy-Item -Recurse dist/apps/gui dist/81.4a/gui-enabled

# GUI with annotation saving off (the default)
$env:VITE_CHILDBEX_ANNOTATION_PERSISTENCE = $null
npx nx build gui --skip-nx-cache
Copy-Item -Recurse dist/apps/gui dist/81.4a/gui-disabled
$env:VITE_CHILDBEX_API_MODE = $null

# Backend
npx nx build be --skip-nx-cache
Copy-Item -Recurse dist/apps/be dist/81.4a/be
```

If `dist/81.4a` already has these three folders from this commit, skip the builds. To build again, remove the old folder first.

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
| 18 | Log out from a Series page, several times. | **Known fault** (REPORT-81.4a, finding 1): sometimes you stay signed in. Note how often. | |

Then type `quit` and start with saving off:

```powershell
node scripts/issue81-e2e-stack.js --gui disabled
```

| # | Do this | Expected | OK? |
|---|---|---|---|
| 19 | Open Synthetic main, draw a ruler, press F5. | The notice says annotations are temporary. The ruler is gone. `rows` is empty. | |
| 20 | Open **Synthetic, 361 slices**. | The first image appears while the rest is loading. | |

**Two more known faults** (REPORT-81.4a, findings 2 and 3):

- If only a loading bar shows for more than 15 seconds, press F5.
- If the session ends while a change is unsaved, that change is lost.

For a failed step, note the number, what you saw, and a screenshot. Do not copy passwords into it.

## 4. If something is left over

If the terminal was closed without `quit`:

```powershell
$env:CHILDBEX_81_DISPOSABLE = '1'
node scripts/issue81-postgres-runner.js --cleanup
docker ps --filter label=childbex=81-e2e     # then: docker stop <name>
```

If port 4810 is in use, add `--port 4811`.
