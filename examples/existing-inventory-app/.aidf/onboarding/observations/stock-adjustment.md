---
schemaId: urn:ec:aidf:schema:onboarding:evidence-record:1
schemaVersion: 1
id: observed-stock-adjustment
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: source-inspection, sourceReferences: [src/inventory/adjustment.ts] }
recordKind: onboarding-evidence
title: Observed adjustment behavior
owner: { level: feature, id: stock-adjustment-feature }
maintenance: { mode: agent-maintained, updatePolicy: agent-update-allowed }
freshness:
  status: current
  verifiedAgainst:
    - { path: src/inventory/adjustment.ts, kind: symbol, symbol: applyAdjustment, repositoryRevision: f1c710a, role: implementation-evidence }
  reviewTriggers: [source-change]
sourceEvidence:
  - { path: src/inventory/adjustment.ts, kind: symbol, symbol: applyAdjustment, repositoryRevision: f1c710a, role: implementation-evidence }
evidenceKind: observed-implementation
observationStatus: verified-against-source
---
# Observed Adjustment Behavior
## Evidence
The fictional cited symbol accepts a quantity delta and optional reason.
## Interpretation
This is an implementation observation, not approved business intent.
## Limitations
The inspected code cannot authorize an inferred rule.
