---
schemaId: urn:ec:aidf:schema:onboarding:evidence-record:1
schemaVersion: 1
id: observed-refund-behavior
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance:
  origin: source-inspection
  sourceReferences: [src/refunds/policy.ts]
recordKind: onboarding-evidence
title: Observed refund comparison
owner:
  level: feature
  id: refund-feature
maintenance:
  mode: agent-maintained
  updatePolicy: agent-update-allowed
freshness:
  status: current
  verifiedAgainst:
    - path: src/refunds/policy.ts
      kind: symbol
      symbol: calculateRefundEligibility
      repositoryRevision: 8d82c21
      role: implementation-evidence
  reviewTriggers: [source-change]
sourceEvidence:
  - path: src/refunds/policy.ts
    kind: symbol
    symbol: calculateRefundEligibility
    repositoryRevision: 8d82c21
    role: implementation-evidence
evidenceKind: observed-implementation
observationStatus: verified-against-source
---

# Observed refund comparison

## Evidence

The cited symbol compares elapsed time with a constant.

## Interpretation

This proves current implementation behavior only.

## Limitations

Source inspection does not establish approved business intent.
