---
schemaId: urn:ec:aidf:schema:onboarding:inference-candidate:1
schemaVersion: 1
id: inferred-refund-window
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance:
  origin: generated-inference
  sourceReferences: [src/refunds/policy.ts]
recordKind: inference-candidate
title: Inferred refund window
owner:
  level: feature
  id: refund-feature
maintenance:
  mode: agent-maintained
  updatePolicy: agent-update-allowed
freshness:
  status: unknown
  verifiedAgainst:
    - path: src/refunds/policy.ts
      kind: symbol
      symbol: calculateRefundEligibility
      repositoryRevision: 8d82c21
      role: implementation-evidence
  reviewTriggers: [source-change, manual-review]
sourceEvidence:
  - path: src/refunds/policy.ts
    kind: symbol
    symbol: calculateRefundEligibility
    repositoryRevision: 8d82c21
    role: implementation-evidence
claim: The comparison may represent a business refund window.
confirmationQuestions:
  - Is the comparison an approved rule or only an implementation default?
---

# Inferred refund window

## Claim

The comparison may represent a business refund window.

## Evidence

The implementation contains a fixed elapsed-time comparison.

## Confirmation Questions

Is the comparison approved business intent or an implementation default?
