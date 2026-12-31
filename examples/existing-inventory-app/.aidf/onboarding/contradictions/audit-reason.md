---
schemaId: urn:ec:aidf:schema:onboarding:contradiction:1
schemaVersion: 1
id: adjustment-audit-contradiction
revision: 1
lifecycleStatus: active
authorityStatus: disputed
confirmation: { id: fictional-adjustment-dispute, revision: 1 }
provenance: { origin: human-input, sourceReferences: [docs/inventory-overview.md, src/inventory/adjustment.ts] }
recordKind: contradiction
title: Adjustment audit contradiction
owner: { level: feature, id: stock-adjustment-feature }
maintenance: { mode: shared-maintenance, updatePolicy: human-review-required }
freshness: { status: disputed, verifiedAgainst: [], reviewTriggers: [source-change, manual-review] }
conflictingRecords:
  - { id: imported-adjustment-audit-claim, revision: 1 }
  - { id: inferred-negative-adjustment-rule, revision: 1 }
resolutionStatus: unresolved
---
# Adjustment Audit Contradiction
## Conflict
The imported universal audit claim and the limited observed check do not agree.
## Evidence
Both exact records remain visible and separately classified.
## Resolution Status
Unresolved; the fictional confirmation covers reason retention, not role policy.
