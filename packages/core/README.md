# `@ec/aidf-core`

Provider-neutral M02 shared contracts introduced by M02-001 Revision 4.

## Boundary

Core owns immutable project and source-snapshot identities, repository-reader
ports, repository security-capability contracts, runtime diagnostics, distinct
governance identities and digests, and disjoint structured results. It does not
implement project-context creation, filesystem access, schema discovery,
knowledge policy, context assembly, providers, workflows, or interfaces.

Capability negotiation in this package checks an adapter declaration, its
evidence status, supported operation, mandatory identity metadata, and internal
consistency against a caller's minimum requirement. It performs no platform or
filesystem probing and cannot authenticate who produced the declaration. A
later adapter boundary must establish evidence provenance; a successful pure
comparison is not proof of portable or hardened filesystem behavior.

## Public API

The package exposes one deliberate export, `@ec/aidf-core`. Public interfaces
are readonly and use versioned names where the contract requires versioning.
Runtime diagnostics are separate from the M01 config-validation diagnostic.

## M02-001 criterion traceability

| Criterion | Implementation | Evidence |
| --- | --- | --- |
| 1 | `ProjectOperationContext`; explicit reader parameters | Compiler-enforced readonly and missing-context fixtures |
| 2 | Readonly `RepositoryReader`; `ResultV1` | Type fixtures and production-import boundary test |
| 3 | `RuntimeDiagnosticV1`; total diagnostic comparator | Primary-key, tie-break, reversal, and safe-fixture tests |
| 4 | Relative core imports only | Package boundary test |
| 5 | Contract modules and pure helpers only | Changed-path and dependency inspection |
| 6 | Adapter declaration in core, adapter ownership retained by config | Forbidden-import and package-manifest tests |
| 7 | Separate runtime diagnostics; no M01 report or envelope redefinition | Negative structural-assignability fixture and unchanged M01 checks |
| 8 | Nominal identity, revision, and digest types | Cross-assignment negative fixtures |
| 9 | `ResultV1` with optional-`never` opposite branch | Narrowing and hybrid-result negative fixtures |
| 10 | Ordered capabilities and fail-closed negotiation | Full matrix plus unverified, unsupported, contradictory, metadata, operation, and reason tests |

Type-level evidence constrains consumers of these contracts. It does not verify
filesystem containment, symlink behavior, race resistance, platform support,
or adapter capability; those remain later task responsibilities.
