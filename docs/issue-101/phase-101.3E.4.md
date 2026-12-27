# #101.3E.4 independent audit handoff

Baseline: `07e0614f3555ea93c2efaef0a19d99af8ed16869` on `feat/101-research-project-import`. This records the independent E.4 findings supplied in the E.4.2 task and the [owner's remediation decision](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8115391899). It is not a new independent verification.

The separate audit reported PostgreSQL 134/134 across five suites, scratch cleanup 1/1, migration 18/18, publication 21/21, review 81/81, E.3C immutability 13/13, and focused DB-free 155/155 after reruns. Its initial parallel DB-free run had four API-spec failures that did not recur in two reruns. Removing both the import key and hierarchy locking reproduced `KNOWN_ROLLBACK`; removing only the key hung and supplied no deterministic mutation result. The Patient `FOR KEY SHARE` mutation was not independently rerun. The full PostgreSQL gate, full DB-free suite, TypeScript and ESLint were not independently rerun. During scratch cleanup the auditor observed 18 external dependents but did not classify them before `CASCADE`; checked public objects were unchanged afterward. These results remain distinct from the implementation baseline's earlier 18/18-suite, 349/349-test gate.

| Finding | Independent-audit concern | Owner decision |
| --- | --- | --- |
| F1 | Exclusive global import key serializes unrelated legacy completions and can amplify freeze/snapshot and connection-pool contention. | OD-E4-01/02: evaluate shared completion key with bounded acquisition. |
| F2 | Physical-write guard contention during unrelated patient deletion reaches an uncontrolled error path. | OD-E4-03: narrowly map verified `55P03` to a retryable response. |
| F3 | Key-only mutation hangs instead of proving an invariant. | OD-E4-04: deterministic, bounded mutation evidence. |
| F4 | A same-patient Study move can conservatively return `SERIES_NOT_FOUND`. | OD-E4-05: accept; no production change. |
| F5 | Test SQL guard does not handle ambiguous multi-statement/procedural SQL generally. | OD-E4-06: targeted fail-closed harness correction. |
| F6 | Gate and scratch helper differ on authorized local host representations. | OD-E4-06: unify without widening host access. |
| F7 | Scratch `DROP CASCADE` must classify external dependencies first. | OD-E4-06: stop on unknown or unrelated dependents. |

OD-E4-07 requires targeted independent review after remediation. E.5 remains NO-GO. The [E.4.2 preflight](phase-101.3E.4.2.md) found a public error-contract decision is required before implementation.

The owner subsequently approved [OD-E4-08–11](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8115728491): HTTP 409 `DICOM_PERSISTENCE_BUSY` in existing `{code,message}` shape, restricted to failed shared completion try-lock and the verified physical-write-guard conflict during patient deletion; existing GUI error handling and manual retry; continuation through E.4.2B–F. This supersedes the E.4.2A decision blocker recorded above. The [E.4.2 remediation record](phase-101.3E.4.2.md) contains implementation and verification evidence. E.4.3 independent review and E.5 owner acceptance remain pending.

The later checkpoint review of `cec665db3f1189e2a207268cdba923bb154b4848` found A01–A06 safety and evidence gaps and returned **FAIL / E.4.3 NO-GO**. The owner-authorized [E.4.2G remediation](phase-101.3E.4.2G.md) supersedes checkpoint safety claims only after its final gates pass. The accepted production F1/F2 protocol was not reopened.
