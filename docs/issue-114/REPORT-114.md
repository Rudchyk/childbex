# Issue #114: sign-in, logout and session recovery

**Branch:** `fix/114-auth-lifecycle`, from `main` at `e596e3b`. **Date:** 2026-12-16.
No production sign-in setting, database, role or deployment was touched. No database was used.

## 1. Result

| Fault on `main` | Cause | Now |
|---|---|---|
| Logout sometimes leaves the user signed in (81.4a finding 1) | `logout` cleared the session first; `ProtectedRoute` then started a sign-in that overtook the logout | While signing out no sign-in can start |
| Keycloak does not answer: empty page forever (finding 3) | The failure was not handled, and most steps of keycloak-js have no time limit | Message and "Try again" after 10 to 20 s, no reload needed |
| The session ends with unsaved work: work lost, or a dead page after "Stay" (finding 2) | The page left for the sign-in by itself | Content is hidden, the tab stays, sign-in happens in a separate window (§2) |
| **New:** an idle page does not notice that its first session ended, and keeps showing protected content | keycloak-js starts its expiry timer only if the handler exists before it starts; the application set it later | The handler exists from the start |

Finding 2 is solved here only for the sign-in code. The annotation queues must still be connected on the #81 branch (§5). Until then **#81 still loses unsaved annotations**.

## 2. How recovery works

1. A module that keeps unsaved work in memory tells `auth/unsavedWork.ts` **whose** it is (token `sub`), never what it is.
2. The session ends and there is unsaved work: the protected page is removed from the screen, cached API data is dropped, and the tab does not navigate. Without unsaved work the page goes to the sign-in, as before.
3. "Sign in again" opens `/sign-in` in a window. After the sign-in that window tells the tab only *that* somebody signed in, and closes.
4. The tab asks Keycloak itself who it is, using a new adapter that cannot navigate.
   - **The owner:** the same page opens again under a new authorization. Nothing is sent by itself.
   - **Another account:** it sees that unsaved work of another account exists, but not whose or what. The tab keeps no token. The choices are: sign in with the owner's account, or discard after a confirmation.
5. Discarding loads a new page, so nothing of the earlier account stays in memory.

No draft, token or identity is written to localStorage, sessionStorage, IndexedDB or cookies. (keycloak-js keeps its short-lived sign-in state in localStorage, as before.)

## 3. Browser checks with a real Keycloak

Real: Keycloak 26.4 in a throwaway container, its sign-in page, tokens, sessions and administration API; Chrome; the production GUI build. **Simulated: the backend**, which accepts only valid tokens of that Keycloak.

| | Unmodified `main` | This branch |
|---|---|---|
| A1 Logout, 10 attempts; checked in the application and in Keycloak | **FAIL**, 2 of 10 wrong | PASS |
| A2 Logout on a slow connection | **FAIL** | PASS |
| A3 Keycloak does not answer at page load | **FAIL** | PASS |
| A4 Keycloak stops just after the password; the code expires | not run | PASS |
| A5 Session revoked, then another account | PASS | PASS |
| A6 Logout in another tab | PASS | PASS |
| A7 Session revoked, idle page | **FAIL** | PASS |
| H1 Revoked session, unsaved work, same user | not possible | PASS |
| H2 Expired session, Keycloak down at first, same user | not possible | PASS |
| H3 Another account, then the owner | not possible | PASS |
| H4 Another account discards after a confirmation | not possible | PASS |
| **Checks** | **4 of 11** | **32 of 32** |

H1 to H4 use a **test page with a synthetic draft** ([harness](verify/harness/main.tsx)) around the real sign-in code, because nothing on `main` registers unsaved work. They confirm that the retried request has the original idempotency key and the original bytes.

Evidence: [main.json](results/main.json), [fixed.json](results/fixed.json), [session ended](results/01-H1-session-ended.png), [other account](results/01-H3-other-account.png), [no answer](results/01-A3-no-answer.png).

## 4. Other checks

- GUI unit tests: 1475 of 1476 passed. The failure is in `ProjectClinicalPages.cache.spec.tsx` ("creates and updates caller votes"). **It also fails on unmodified `main`:** run alone, 2 of 10 times there. On this branch it passed 10 of 10 in that comparison, and failed 1 of 2 in an earlier run. Not fixed here.
- The first full run, with more workers, also had five tests over the 5 s limit. They passed with fewer workers. No limit was changed.
- Typecheck and build pass. ESLint: no errors, two warnings that were there before.
- #80 Viewer check on the new build, scenarios `patient` (DPR 1 and 2) and `privatePatient` (DPR 1), simulated sign-in: 730 of 730 checks passed. The script as it is on `main` fails 2 vote checks in `privatePatient`, on the unmodified build too: its synthetic token has no doctor role. For this run the corrected token of the #81 branch was used; the file is not part of this change. The other #80 and #82 scenarios were not repeated.
- `keycloakAdapter.lifecycle.spec.ts` could not run on Windows. `jest.config.ts` now has the same one-line correction as the #81 branch.

Failed runs on the way: the first browser run had 16 of 19. H1 failed because of the new fault in §1. H3 and H4 failed because the script typed into the wrong window. The first version of A7 also passed on `main`, because its page sent a request; it now uses a page that sends none.

## 5. Next, on the #81 branch

1. Integrate this change.
2. Register the annotation queues: the owners of `registry.unsaved()`, and `discardAll()`.
3. Extend the end-to-end run: E14 with "Sign in again", E15 and E17 unchanged, account switching, and the read-only project Viewer. The 81.4a evidence and its failed checks stay as they are.

## 6. Limits and open points

- **Check before release:** "Sign in with that account" returns from Keycloak's logout to `/sign-in`. Production must allow that address as a post-logout redirect. This was not checked. If it is refused, the work stays in the tab.
- **Blocked third-party cookies:** if the browser refuses Keycloak's cookies inside the page, the tab cannot confirm the new sign-in. It says so and keeps the work. Production uses one parent domain, so this should be rare; not tested.
- A revoked session is noticed when the access token expires, not at once. That is how Keycloak tokens work.
- Hidden work is still in the tab's memory; someone with developer tools could read it there.
- **Unsaved vote and comment drafts (#100) are still lost when the session ends.** They live inside the page that is removed. Outside this issue.
- Not tested: production Keycloak, HTTPS, Cloudflare Access, browsers other than Chrome, the real backend.

## 7. Phase 114.1: corrections after the independent review

Sections 1 to 6 describe the reviewed version, `12f5a65`, and are unchanged, as is its evidence.

### F114-1: the token expires while Keycloak does not answer

**Cause.** The refresh starts when the access token expires, and keycloak-js waits for its answer without a limit. Until the browser itself gave up, the page stayed open: 37 s after the expiry in our runs.

**Now.**
- If the token has not been replaced **10 s after its expiry**, the session is closed: content hidden, cached API data dropped, authorization ended, token cleared. Unsaved work stays in memory and recovery works as in §2.
- During those 10 s the content is still visible, but the application's API requests wait for the refresh. Images the Viewer has already queued keep the header they were queued with; with an expired token the backend refuses them.
- When a session ends in any way, requests that wait for a refresh end at once, **unsent**. Before, they could wait for good, or go out later.
- A late answer restores nothing: the old adapter has its new tokens cleared at once, also when a new session is already running.

### F114-2: the sign-out stalls in the account-switch window

`/sign-in?switch=1` now shows the same "Signing out…" as the protected pages, and after 5 s "You may still be signed in" with "Sign out again". After a click the button disappears for another 5 s, so there is one attempt at a time. No sign-in starts during a sign-out.

### Checks

| Real Keycloak, simulated backend | Reviewed build | Corrected |
|---|---|---|
| A8 Stalled refresh, nothing unsaved; normal refresh before it | **FAIL** | PASS |
| H5 Stalled refresh, unsaved work, late answer, same user | **FAIL** (37 s) | PASS |
| H6 As H5, then another account, then the owner | **FAIL** (37 s) | PASS |
| H7 Switching accounts: sign-out aborted, then stalled | **FAIL** (empty window) | PASS |
| A1 to A7, H1 to H4, assertions unchanged | 32 of 32 (§3) | 32 of 32 |
| **Checks** | A8, H5 to H7: 4 of 10 | all scenarios: **56 of 56** |

On the reviewed build H5 to H7 stop at the failure, so their later checks did not run there.

- GUI unit tests: 1488 of 1488 in one full run. The unstable vote test of §4 passed this time; it was not changed.
- New unit tests use a refresh that never settles: the limit, waiting requests, late success and late failure, recovery, another account, a refresh in time, a logout meanwhile. They failed before the correction, except the last two and the request bound to a user, which already behaved correctly.
- One earlier unit test now handles the rejection of the refresh it starts, because a waiting refresh can now be rejected. Its assertions are unchanged.
- Typecheck passes; ESLint has no errors.

Changes to the test kit: the test page waits for a refresh before it sends, as the application does; the script warms up the new container. Failed runs on the way came from the script: a cold Keycloak start, and Chrome not running the tools' scripts in a window whose navigation is waiting.

Evidence: [corrected](results/114.1-fixed.json), [reviewed build](results/114.1-reviewed-build.json), [page closed](results/01-H5-closed.png), [stalled sign-out](results/H7-sign-out-stalled.png).

### Limits

- The 10 s count from the browser's expiry timer. If the computer sleeps, that timer may fire late, so the page can stay visible for a while after waking. Requests still check the clock and refresh first. Not tested.
- If the **sign-in** (not the sign-out) stalls in the window, it still shows only a progress bar. The waiting tab keeps the work, and the window can be closed and opened again.

## 8. Run it again

Docker and Chrome are needed. The commands are at the top of [run.mjs](verify/run.mjs); the full run takes several minutes.
