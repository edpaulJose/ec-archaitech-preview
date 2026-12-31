---
schemaId: urn:ec:aidf:schema:knowledge:business-rule:1
schemaVersion: 1
id: missing-relationship-target
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance:
  origin: human-input
  sourceReferences: [README.md]
recordKind: business-rule
title: Missing relationship target
owner: { level: project, id: example-project }
maintenance: { mode: shared-maintenance, updatePolicy: human-review-required }
freshness: { status: unknown, verifiedAgainst: [], reviewTriggers: [manual-review] }
relationships:
  - type: depends-on
    target: { id: absent-record, revision: 1 }
    contextRequired: true
    rationale: Used to test fixture integrity.
statement: The target does not exist in the fixture corpus.
---

# Missing relationship target

## Rule

The target does not exist.

## Conditions

None.

## Exceptions

None.
