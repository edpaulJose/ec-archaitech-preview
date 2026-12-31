---
schemaId: urn:ec:aidf:schema:onboarding:inference-candidate:1
schemaVersion: 1
id: inferred-negative-adjustment-rule
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: generated-inference, sourceReferences: [src/inventory/adjustment.ts] }
recordKind: inference-candidate
title: Inferred negative adjustment rule
owner: { level: feature, id: stock-adjustment-feature }
maintenance: { mode: agent-maintained, updatePolicy: agent-update-allowed }
freshness:
  status: unknown
  verifiedAgainst:
    - { path: src/inventory/adjustment.ts, kind: symbol, symbol: applyAdjustment, repositoryRevision: f1c710a, role: implementation-evidence }
  reviewTriggers: [source-change, manual-review]
sourceEvidence:
  - { path: src/inventory/adjustment.ts, kind: symbol, symbol: applyAdjustment, repositoryRevision: f1c710a, role: implementation-evidence }
claim: Negative adjustments may require a reason as business policy.
confirmationQuestions: [Is the observed check approved policy or an implementation default?]
---
# Inferred Negative Adjustment Rule
## Claim
Negative adjustments may require a reason as business policy.
## Evidence
The fictional source rejects one negative path when the reason is absent.
## Confirmation Questions
Is this approved policy or only current implementation behavior?
