# Issue #81: test matrix (Phase 81.1)

## Legend and sources

**Results:**
- **PASS:** run and passed. For browser checks, at both DPR 1 and DPR 2.
- **FAIL:** run and failed (none at the time of the report).
- **NOT RUN:** belongs to a later phase, or needs authorization not given for 81.1.
- **N/A:** does not apply.

**Where the results are:**
- Browser checks (`spike/spike81.mjs`, real dwv 0.35.1 in headless Chrome 159, synthetic DICOM): [results/SUMMARY.md](results/SUMMARY.md), with raw evidence in `results/results-dpr1.json` and `results/results-dpr2.json`.
- Node tests (`spike/test/*.test.mjs`): `results/node-tests.txt`, 44/44.

**Stability:** the browser suite ran four times in full (DPR 1 ×2, DPR 2 ×2): 77/77 each time. The retained results are from one DPR 1 run and one DPR 2 run.

## 1. #81 acceptance criteria → evidence

| # | #81 criterion (abridged) | 81.1 evidence | Result | Remaining for later phases |
|---|---|---|---|---|
| AC1 | Create Ruler/Rectangle on different images; edit labels and anchors; delete; undo/redo; completed changes saved automatically | A1–A4, F1–F10, B2; `syncQueue.test` | PASS (spike) | Production GUI (81.3), real API (81.2) |
| AC2 | Restored after full reload, Series reopen, re-login, another device | A6–A12 (new page, new dwv App, state via JSON); E4 (another user gets nothing) | PASS (simulated) | Real re-login, another workstation, Keycloak: owner manual acceptance (81.4), **NOT RUN** |
| AC3 | Exact geometry and image binding regardless of DPR, zoom, load order or partial load; no duplicates, no undo entries, no autosave echo | A7, A8, A11, A12, B1–B3, C0–C4, E1–E3, H1–H4 at DPR 1 and 2 | PASS | — |
| AC4 | Restored values follow #80; ambiguous cases show no unverified values | A9, A10 (production `readMeasurement` and `canvasLabelText`), C4, D12 | PASS | #80 physician wording: **clinical gate, open** |
| AC5 | Loading, saving, saved, error and conflict are distinguishable; unsaved is never shown as saved | Q1–Q4; `syncQueue.test` (states, `hasUnsaved`) | PASS (state model) | UI rendering (81.3), **NOT RUN** |
| AC6 | No silent overwrite on network errors or concurrent tabs; explicit retry and conflict resolution with the draft kept; undo/redo uses the same checks | Q1–Q3, F6–F8; `serverModel.test` (OCC, ABA, replay); `syncQueue.test` | PASS | — |
| AC7 | Access model: two radiologists, unauthorized requests, patient/Series/image substitution, user switch | E4, Q4; `serverModel.test` (own-only, 401/403, scope 404, SCOPE_MISMATCH, image identity) | PASS (reference model) | Real Koa/Keycloak routes (81.2), **NOT RUN** |
| AC8 | Fast navigation, partial load, image change, logout, user switch and stale callbacks: no loss, duplication or wrong binding | C2–C4, E3, Q4, D1–D11 | PASS (partial) | Logout and route guard (81.3), **NOT RUN** |
| AC9 | Public `/dwv` stays local: no clinical API, no browser storage, temporary notice | Design §11 only | **NOT RUN** | 81.3 |
| AC10 | Real isolated PostgreSQL: migration, constraints, authorization, concurrency, history; backup and rollback documented | Schema proposal (DESIGN §5); semantics in `serverModel.test` | **NOT RUN** (no DB in 81.1, by scope) | 81.2, with owner authorization |
| AC11 | GUI unit/integration and real DWV browser regressions, including #82 keys | G1, G2 (spike) | PASS (spike) | Production regressions (81.3/81.4) |
| AC12 | Source DICOM unchanged; no regressions in votes, completion, snapshots or labels | Design §12; no production code changed (`git status`: only `docs/issue-81/`) | N/A in 81.1 | Regression check (81.2/81.3) |
| AC13 | Independent audit; access, deletion, retention and freeze decided; owner manual acceptance | [DECISIONS-81.md](DECISIONS-81.md) OD-1 … OD-18 | **Pending owner** | — |

## 2. Phase 81.1 requirements → evidence

| Requirement (Phase 81.1 brief) | Checks / tests | Result |
|---|---|---|
| Exact geometry, identity and notes roundtrip (bit-identical doubles) | A4, A7, A8, A11; codec exact-match guard | PASS |
| Measurements recomputed via #80, never stored | A5, A9, A10, D7; `serverModel.test` (measured value refused) | PASS |
| Anisotropic (0.8 \ 0.5 mm) and isotropic (0.7 mm) spacing | A9-aniso, A9-iso (independent oracle) | PASS |
| DPR 1 and 2 | Whole browser suite at both | PASS |
| Zoom and pan | B1, B3 | PASS |
| Fullscreen | B1 (container resize + `fitToContainer`, the same dwv path as fullscreen) | PASS (emulated). The real Fullscreen API was already covered headed in #80, not re-run here |
| Out-of-order and partial loads | C0–C4 | PASS |
| No duplicates on repeated restore | E1, E2 | PASS |
| Hydration: no undo history, no autosave | H1–H4 | PASS |
| Create / edit / delete / undo / redo boundaries; previews never saved | F1–F10, A4 (label move, note via `openRoiDialog`) | PASS |
| Drag-to-trash delete | Source-verified only (`drawShapeHandler.js`: `addToUndoStack`) | **NOT RUN** in browser |
| Ambiguous metadata fails closed | C4, D1–D12, E2 | PASS |
| #82 compatibility | G1, G2 | PASS |
| Negative: image identity, fingerprint, unsupported frames | D1–D5, D11, D12 | PASS |
| Stale callbacks | E3 | PASS |
| Unknown commit reconciliation | Q1; `syncQueue.test`, `serverModel.test` (replay) | PASS |
| User switch | Q4; `syncQueue.test` | PASS |
| Project / own-only isolation, freezes, archived, trashed patient | `serverModel.test` | PASS (model) |

## 3. Node tests (`node --test "docs/issue-81/spike/test/*.test.mjs"`)

| File | Tests | Covers |
|---|---|---|
| `codec.test.mjs` | 7 | Strict v1 schema, bounds, notes, 2.25 tracking UID (PS3.5 §B.2 example), fingerprint, encode fails closed |
| `serverModel.test.mjs` | 25 | Auth and roles, idempotency and replay, mutation-key reuse, OCC, tombstone and restore, no resurrection, ABA, own-only, project isolation, scope, image identity, not-annotatable images, server-side validation, archived, maintenance freeze (+ replay), project freeze option, `imageChanged`, append-only history |
| `syncQueue.test.mjs` | 12 | Serialization and coalescing, never-sent create plus delete, network retry with the same attempt, unknown commit, change while in error, conflict (keep mine / take server), refusals (retryable vs not), user switch, adopt, deep-frozen states |

## 4. Limits of this evidence

- The "server" is an in-memory reference model, called in-page through a JSON roundtrip. There was no HTTP, Koa, Keycloak or PostgreSQL.
- Multi-tab conflicts are simulated by a direct model write (Q2).
- The label-note dialog is driven through `dwv.custom.openRoiDialog`, the hook ChildBEx's #82 dialog owns, but with a stub instead of the production dialog. #82 shortcut suspension is driven through `enableShortcuts(false)`, not through the real context menu.
- Synthetic images only (CR-like, 256×256). The tests are not clinical validation.
