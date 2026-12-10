# Issue #81 Phase 81.1 — DWV roundtrip spike

Isolated, reproducible evidence for [REPORT-81.1.md](../REPORT-81.1.md). Nothing
here is imported by the application, and nothing here touches a database, the
API, Keycloak or real data. The "server" is an in-memory reference model.

## What runs where

| File | Role |
|---|---|
| `harness.mjs` | Static HTTP server for the spike page. It serves the installed `dwv`/`konva` packages unmodified, and the production #80 modules (`DicomViewer.measurementPolicy.ts`, `DicomViewer.loadAccount.ts`) with only their types stripped by Node's `stripTypeScriptTypes`. It also serves the synthetic DICOM, with per-file delay or failure. |
| `page/index.html` | One real dwv 0.35.1 App, wired like `DicomViewer.tsx`. It uses the production load accounting and `verifyVolume`, and ignores data events of other data ids, as `isStaleLoadEvent` does. |
| `page/spikeApi.mjs` | Page-side API driven over CDP: it starts a session, hydrates, takes snapshots, and exports and imports the model server. |
| `lib/codec.mjs` | The v1 representation: validate, encode from dwv, decode through dwv's public SR factory, tracking UID and image fingerprint. |
| `lib/dwvBridge.mjs` | Persistence boundaries (undo stack events), undo-free hydration, and the stale-load guard. |
| `lib/syncQueue.mjs` | Per-annotation save queue: OCC, idempotent attempts, unknown-commit retry, conflict, and user switch. |
| `lib/serverModel.mjs` | Reference model of the proposed API rules. It is executable, but it is not a server. |
| `spike81.mjs` | Browser driver: headless Chrome over CDP, with real mouse and keyboard input. |
| `test/*.test.mjs` | `node:test` tests for the codec, the queue and the model. |
| `probe81.mjs` | Earlier exploration probe: what dwv 0.35.1 exports and emits. |
| `summarize.mjs` | Copies the results into `../results/` (path and identifier guard) and writes `SUMMARY.md`. |

## Reproduce

The commands below run from the repository root. They need Node 24 and Chrome
at its default Windows path (see `docs/issue-80/verify/cdp.mjs`). The repository's
installed `node_modules` is used: nothing is installed or upgraded. Use any
empty output folder outside the repository, such as a temp directory.

```sh
node --test "docs/issue-81/spike/test/*.test.mjs" > <out>/node-tests.txt
node docs/issue-81/spike/spike81.mjs <out>/run1 1 4392 9492   # DPR 1
node docs/issue-81/spike/spike81.mjs <out>/run2 2 4393 9493   # DPR 2
node docs/issue-81/spike/summarize.mjs <out>/run1/results-dpr1.json <out>/run2/results-dpr2.json <out>/node-tests.txt
```

`spike81.mjs` writes synthetic DICOM (`docs/issue-80/verify/make-dicom.mjs`:
`SYNTHETIC^PHANTOM`, test UID root `1.2.826.0.1.3680043.10.9999`) and a Chrome
profile under the output folder. It exits non-zero if any check fails.

## Not production code

These modules are design prototypes. Production code will be written in the
approved implementation phases, in TypeScript, in the existing GUI and
backend structure, with its own unit and integration tests.
