---
schemaId: urn:ec:aidf:schema:knowledge:business-requirement:1
schemaVersion: 1
id: stock-adjustment-requirement
revision: 1
lifecycleStatus: active
authorityStatus: human-confirmed
confirmation: { id: fictional-stock-confirmation, revision: 1 }
provenance: { origin: human-input, sourceReferences: [walkthroughs/01-incremental-onboarding.md] }
recordKind: business-requirement
title: Auditable stock adjustments
owner: { level: feature, id: stock-adjustment-feature }
maintenance: { mode: human-maintained, updatePolicy: propose-only }
freshness: { status: current, verifiedAgainst: [], reviewTriggers: [source-change, manual-review] }
statement: Each accepted stock adjustment must retain a reason.
stakeholders: [Inventory staff]
---
# Auditable Stock Adjustments
## Requirement
Each accepted stock adjustment must retain a reason.
## Rationale
The fictional human confirmation distinguishes intent from observed behavior.
## Acceptance Intent
Future implementation work must preserve the reason with the adjustment.
