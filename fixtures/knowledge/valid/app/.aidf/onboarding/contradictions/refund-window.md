---
schemaId: urn:ec:aidf:schema:onboarding:contradiction:1
schemaVersion: 1
id: refund-window-contradiction
revision: 1
lifecycleStatus: active
authorityStatus: disputed
confirmation:
  id: dispute-record
  revision: 1
provenance:
  origin: human-input
  sourceReferences: [docs/policies/refunds.md, src/refunds/policy.ts]
recordKind: contradiction
title: Refund window conflict
owner:
  level: feature
  id: refund-feature
maintenance:
  mode: shared-maintenance
  updatePolicy: human-review-required
freshness:
  status: disputed
  verifiedAgainst: []
  reviewTriggers: [source-change, manual-review]
conflictingRecords:
  - id: maximum-refund-window
    revision: 2
  - id: inferred-refund-window
    revision: 1
resolutionStatus: unresolved
---

# Refund window conflict

## Conflict

The confirmed rule and inferred implementation intent cannot be assumed equal.

## Evidence

Both records remain addressable and visible.

## Resolution Status

Unresolved pending human review.
