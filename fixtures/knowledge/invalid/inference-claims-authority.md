---
schemaId: urn:ec:aidf:schema:onboarding:inference-candidate:1
schemaVersion: 1
id: authoritative-inference
revision: 1
lifecycleStatus: active
authorityStatus: approved
confirmation:
  id: unverified-confirmation-reference
  revision: 1
provenance:
  origin: generated-inference
  sourceReferences: [src/example.ts]
recordKind: inference-candidate
title: Invalid authoritative inference
owner:
  level: feature
  id: example-feature
maintenance:
  mode: agent-maintained
  updatePolicy: agent-update-allowed
freshness:
  status: unknown
  verifiedAgainst: []
  reviewTriggers: [manual-review]
sourceEvidence:
  - path: src/example.ts
    kind: file
    repositoryRevision: abc123
    role: implementation-evidence
claim: Source behavior is automatically approved business intent.
confirmationQuestions:
  - Is this actually approved?
---

# Invalid authoritative inference

## Claim

This invalid fixture claims authority.

## Evidence

Source inspection only.

## Confirmation Questions

Is this actually approved?
