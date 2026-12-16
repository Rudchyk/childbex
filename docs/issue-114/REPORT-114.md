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

## 7. Run it again

Docker and Chrome are needed. The commands are at the top of [run.mjs](verify/run.mjs); the full run takes several minutes.
