# #101.2 — Project-scoped upload preparation

Contract: [#101.1](https://github.com/Rudchyk/childbex/issues/101#issuecomment-7750726654).
This phase prepares resumable project uploads only. It does **not** import DICOM,
create or change a patient, link a series, or publish to the global archive.

## HTTP surface (`/api/v1`, PROJECT_SCOPED mode)

All routes require the dashboard client admin role and a valid token subject.
The project ID comes only from the path; the owner comes only from the token.

| Method | Path relative to `/projects/:projectId/upload-sessions` | Success                          |
| ------ | ------------------------------------------------------- | -------------------------------- |
| POST   | `/`                                                     | 201 session                      |
| GET    | `/`                                                     | 200 caller's unfinished sessions |
| GET    | `/:uploadId`                                            | 200 session                      |
| PUT    | `/:uploadId/chunks/:index`                              | 201 stored / 200 duplicate       |
| DELETE | `/:uploadId`                                            | 204 cancelled                    |
| POST   | `/:uploadId/complete`                                   | **409 PROJECT_IMPORT_NOT_READY** |

Create accepts `fileName`, `fileSize`, optional `clientFingerprint`, and exactly
one `target`: `{ "kind": "EXISTING", "patientId": "<uuid>" }` or
`{ "kind": "NEW", "name": "...", "slug": "...", "notes": "..." }`
(slug and notes optional). EXISTING must already be visible in the requested
project. Global archive selection is #102. NEW reserves a UUID without a
Patient insert; the response's `patientId` is that reserved ID, not an existing
patient. The name, slug, notes, and owner identity are not returned in the session
view. The session view adds `projectId` and `targetKind` to the legacy fields.

Create/chunk/complete require an active project; read/list/cancel remain available
to the session owner on archived projects. Unknown projects, different owners,
wrong project IDs, and legacy/scoped session mismatches do not reveal sessions.
The existing mode gate rejects the wrong API family. Responses from the project
handlers (including errors) are private, no-store. Chunk count, digest, stream
length, size restrictions,
retries, duplicate handling, storage quotas, expiration and cancellation use
existing upload-session mechanisms. The same storage root and quotas are used
by both versions; a mode switch cannot bypass quotas.

## Storage and safety boundary

Legacy v1 sessions remain under `<root>/<uploadId>`; project v2 sessions
live under `<root>/project-v2/<uploadId>`. Both namespaces share one
reservation scan, global byte limit, and per-user session limit. The path
namespace is authoritative: a record whose version does not match its
directory is unreadable. In particular, changing both `version` to 1 and
removing `projectIntent` from a v2 record cannot expose it through the
legacy API, even after restart or cleanup. Existing v1 sessions need no
migration. Unreadable directories are only expired by normal cleanup.

Project creation and chunk commit acquire a ResearchProject row SHARE lock
that conflicts with `setProjectArchived()`'s UPDATE lock, and check ACTIVE
while holding it. Chunk streaming and checksum verification finish before
the transaction starts.
The order is project row → session creation mutex for create, and session
mutex → project row for chunk commit; neither path acquires the other's
mutex, and archive only takes the project row. A rejected chunk removes its
temporary file. Read and cancel remain available to the owner after archive.

At backend startup, both LEGACY and PROJECT_SCOPED modes initialize the shared
store before the HTTP listener opens and start periodic cleanup. The privacy
check on `UPLOAD_SESSIONS_DIR` covers every static root used by the server:
the GUI, OAuth redirect files, and assets. It compares normalized, resolved
paths and symlinked ancestors in both directions, including directory names
that start with `..`. It checks the legacy root, `project-v2`, and existing
session directories; namespace and session directory symlinks are refused.
Startup also scans nested symlinks in the public trees and rejects links to
private storage or its parents before the HTTP listener opens in either API
mode. Each static request checks its actual resolved path and symlink chain,
including links created after startup; the SPA `index.html` fallback is checked
the same way. Synthetic HTTP regressions cover GUI, OAuth, assets, and SPA
exposure while retaining normal public file serving. Startup
cleanup scans both namespaces, expires old sessions, releases their quota and
disk reservation, and recovers interrupted assembly/processing as upload
state only. Recovery never starts legacy ingestion automatically.

Path checks and file opening are separate filesystem operations. An actor who
can mutate symlinks during a request may race the check; upload and public
trees therefore require trusted filesystem access. Someone with filesystem
write access can move or copy a private file into a public directory; path
checks do not track its origin. Hardlinks can alias the same inode under a
public path, and bind mounts have not been verified as an isolation boundary.
`UPLOAD_SESSIONS_DIR` must be a dedicated, accessible subdirectory, not the
root of a filesystem volume. Startup scans its tree and fails closed if a
directory cannot be read. These controls do not protect against full
filesystem or backend compromise.

Upload preparation uses `FOR SHARE` on the project row. It conflicts with
`setProjectArchived()`'s UPDATE lock while allowing compatible project
read/clinical operations to share the row. The project ACTIVE check occurs
after acquiring the lock. Three archive race cases and compatible SHARE
lock acquisition are exercised in a fresh scratch schema of
`childbex_test` by `project-upload-archive.integration.spec.ts`. The spec
does not create a database or touch `public`; the local integration gate
requires it. The spec accepts localhost on Windows and Linux without
`iproute2`. In WSL, a non-localhost test host requires
`CHILDBEX_TEST_WSL_HOST` set to the WSL default gateway from `/proc/net/route`;
the URL host must match it. The exact database, port, and scratch-schema
guards remain mandatory. A partial initialization failure drops its own
scratch schema, and a regression test checks this cleanup.

Residual L2 risks: requests waiting for a project row lock each occupy a
PostgreSQL connection, so enough concurrent waiters can exhaust the pool.
The filesystem quota and session mutex assume exactly one backend process;
multiple backend processes require a shared coordination mechanism before
this phase can be deployed that way. Filesystem changes happen inside the
transaction callback but are not rolled back by PostgreSQL: if COMMIT fails
after a session or chunk is written, the HTTP request fails while the private
file may remain. The owner can inspect the session and retry a chunk while
the project remains ACTIVE; normal expiry cleanup eventually releases disk
and quota. An ambiguous COMMIT must
not trigger automatic deletion or any clinical publication.

The namespace boundary protects against edits to session metadata alone. It
does not protect against full compromise of the filesystem (including moving
or rewriting directories) or the backend. v2 records retain their private
intent (project ID, token owner and target); no Patient is created in this
phase. Project completion remains gated even after every chunk is uploaded.
Do not enable a GUI import workflow based on this API alone.

#101.3 must implement the scoped publication transaction, final authorization and
project/target validation under the appropriate locks, exact UID/content conflict
rules, and a durable DB receipt so retries are safe. Original archive publication
and its reconciliation remain a later phase; this phase does not alter existing
clinical data or archive storage.
