# #101.3E.4.4 — final minor corrections

Baseline: `44b2225b1687295db6439431d91d0e22998771e2` on `feat/101-research-project-import`, from the [E.4.2G record](phase-101.3E.4.2G.md). [Issue #101](https://github.com/Rudchyk/childbex/issues/101) and the [owner's E.4.3 decision](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8153457410) authorize OD-E4-12–14. This record reports the supplied independent audit separately from E.4.4 local validation. Historical checkpoint failures and failed attempts remain in the E.4 and E.4.2G records.

## E.4.3 independent verdict

Claude High returned **CONDITIONAL PASS** on the baseline. The final-source executable fingerprint matched. Native PostgreSQL 17.4 at `127.0.0.1` passed 18/18 required suites, 360/360 tests, zero skips. Four mutations reached their exact intended markers. Affected GUI component tests passed 154/154; DB-free gate/upload regressions passed 149/149. Scratch safety passed 7/8 because of N1. The public catalog was unchanged, and there were zero remaining operation schemas or sessions. Production F1/F2 were independently confirmed; no production correction was requested.

N1: the WSL identity test used the host's `wslGateway()` default. On native Windows, Linux CI or a WSL instance with another gateway, its synthetic gateway assertion could fail. OD-E4-12 requires passing the synthetic gateway explicitly to both the positive and negative `assertLegacyServerIdentity` calls. E.4.4 changes only `legacy-scratch-schema.spec.ts`; negative assertions and authorized database targets remain intact.

N2: the E.4.2G claim that `RESTRICT` catches every external dependent created after inspection was too broad. Claude independently observed an ordinary external view block `DROP TABLE RESTRICT` with SQLSTATE `2BP01`; a cross-schema extended-statistics object with an `AUTO` dependency was implicitly removed by `DROP TABLE RESTRICT`, and transaction rollback restored it. The pre-drop classifier rejects existing external dependencies. Publication membership was not tested. OD-E4-13 accepts concurrent same-role creation of an `AUTO` dependency after inspection as a residual race outside the agreed threat model. The E.4.2G wording is corrected; no new locks or cleanup changes are authorized.

OD-E4-14 limits E.4.4 to this test and documentation delta, then requires **E.4.5 targeted independent verification by Claude Medium** on the exact new SHA. E.4.5 must reread `AGENTS.md` and the E contract and run the native scratch safety test. PostgreSQL and mutation evidence may be reused only while production and executable harness sources remain unchanged. E.5 remains a separate owner acceptance gate.

## Closure and evidence boundary

| Finding | Status after E.4.4                                                                                                                                 |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1      | Closed by the shared completion key and prompt rollback; E.4.3 independently confirmed the production protocol.                                    |
| F2      | Closed by the narrow physical-write-guard conflict mapping; E.4.3 independently confirmed it.                                                      |
| F3      | Closed by four bounded mutations detected at exact intended markers.                                                                               |
| F4      | Owner-accepted same-patient Study move may fail closed with `SERIES_NOT_FOUND`; no correction.                                                     |
| F5      | Targeted generated SQL guard and worker binding verified within their documented boundary; the guard is textual defense in depth.                  |
| F6      | Authorized host policy and actual server identity align in harness; live IPv6 and localhost were not independently exercised.                      |
| F7      | Existing external dependents are rejected by classification; ordinary post-inspection view creation blocks `RESTRICT`. N2 `AUTO` race is accepted. |
| A01     | Transactional ordered `RESTRICT` and ordinary-view rollback verified; N2 limits the post-inspection guarantee.                                     |
| A02     | Actual host identity and DB-free native address cases covered; N1 synthetic gateway test corrected.                                                |
| A03     | Exact schema ownership, worker/session identity, reset and close checks remain in the E.4.2G harness.                                              |
| A04     | Generated SQL escape cases and real Model.sync comparison passed in E.4.2G; no harness change here.                                                |
| A05     | Four exact mutation markers, attribution and cleanup inventory passed independently.                                                               |
| A06     | Exact advisory key/PID checks and permanent-delete GUI component regression passed; no real browser E2E claim.                                     |

| Invariant | Evidence status at this gate                                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| INV-E-01  | Atomic publication covered by the 18-suite PostgreSQL gate; unchanged in E.4.4.                                                    |
| INV-E-02  | Authoritative durable intent and receipt constraints covered by the gate; unchanged.                                               |
| INV-E-03  | Immutable target and write-once archive hash binding covered by prior tests; unchanged.                                            |
| INV-E-04  | Current authority, Project and target checks covered by prior tests; unchanged.                                                    |
| INV-E-05  | NEW patient timing and rollback covered by prior tests; unchanged.                                                                 |
| INV-E-06  | Complete physical identity and immutability covered by gate and physical guard tests; unchanged.                                   |
| INV-E-07  | Project clinical isolation covered by prior contention/vote tests; unchanged.                                                      |
| INV-E-08  | Global freeze and failed-completion release covered by gate and mutations; unchanged.                                              |
| INV-E-09  | Immutable receipt and committed replay covered by prior tests; unchanged.                                                          |
| INV-E-10  | Intent lifecycle serialization covered by row-lock/expiry tests; unchanged.                                                        |
| INV-E-11  | Durable placement remains a Phase F obligation; external publication remains closed.                                               |
| INV-E-12  | Unknown commit reconciliation remains covered by prior tests; no destructive compensation added.                                   |
| INV-E-13  | Legacy linked-Series immutability covered by E.3C and mixed-writer mutation; unchanged.                                            |
| INV-E-14  | Deterministic locks covered by exact-key/PID evidence and four mutations; unchanged.                                               |
| INV-E-15  | External HTTP 409 `PROJECT_IMPORT_NOT_READY` remains closed except authorized committed-receipt replay.                            |
| INV-E-16  | Existing clinical evaluations, history, annotations and research results remain protected by prior regression evidence; unchanged. |

The independent audit did not reread `AGENTS.md` or the E contract. Its Windows mutation run used an adapted scratch copy with junctions and absolute require paths; mutation logic was unchanged. It did not independently rerun the full DB-free gate, TypeScript, ESLint or Prettier. GUI evidence is component-level, not real browser E2E. Live IPv6 and localhost paths were not independently exercised. These are evidence limits, not passing results. Additional non-blocking observations retained from E.4.2G are the textual SQL guard boundary, the unavailable Nx project graph/module-boundaries lint rule and inherited full-file formatting warnings in `review.integration.spec.ts` and `SeriesPage.spec.tsx`; they do not expand E.4.4 scope.

## E.4.4 local correction and validation

The only executable delta passes the synthetic WSL gateway explicitly in the DB-free identity test; production and executable harness sources remain byte-for-byte unchanged. The targeted scratch safety suite passed **8/8**, with no skips. Changed-test ESLint exited zero; `@nx/enforce-module-boundaries` was skipped because no cached ProjectGraph was available. The repository-local Prettier 2.8.8 check passed for the changed test and three documentation files, and `git diff --check` passed after staging the final delta. The first Prettier check found formatting issues in the three touched Markdown files; formatting and recheck resolved them.

Two initial DB-free test commands failed before running tests and remain part of the attempt history: direct Jest could not load `apps/be/jest.config.ts` because `__dirname` is unavailable in its ES module context; `nx test be` could not build the project graph because it tried to open missing `apps/be/tsconfig.base.json`. The repository's existing direct-Jest CJS configuration with a CLI filter then ran the targeted spec successfully. No PostgreSQL, mutation, full DB-free or GUI suite was rerun in E.4.4.

The executable inventory is the 14 `apps/` and `scripts/` paths in `git diff --name-only cec665db3f1189e2a207268cdba923bb154b4848..44b2225b1687295db6439431d91d0e22998771e2`, excluding documentation, as in E.4.2G. Sorted path bytes, NUL, file bytes, NUL are concatenated and SHA-256 hashed. The original HEAD inventory reproduces `ed732c1a834307dabf9200f27c0556209810599bc828d0f33df68a5bfc4aee8a`; after the test-only correction it is `f547c87e1cb61c0067018dad69ca6b3305be80858ec3e95e36e9896d88b9b9f8`. The new hash change is limited to `legacy-scratch-schema.spec.ts`.

Next gate: E.4.5 exact-SHA independent verification. E.5, Phase F, #101.4–6, #102, #81/#85 integration, PR, merge and deployment remain outside this handoff.
