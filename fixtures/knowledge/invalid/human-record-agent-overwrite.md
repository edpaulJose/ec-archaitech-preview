---
schemaId: urn:ec:aidf:schema:knowledge:business-rule:1
schemaVersion: 1
id: unsafe-maintenance
revision: 1
lifecycleStatus: active
authorityStatus: human-confirmed
confirmation:
  id: confirmation-unsafe-maintenance
  revision: 1
provenance:
  origin: human-input
  sourceReferences: [README.md]
recordKind: business-rule
title: Unsafe maintenance
owner:
  level: project
  id: example-project
maintenance:
  mode: agent-maintained
  updatePolicy: agent-update-allowed
freshness:
  status: current
  verifiedAgainst: []
  reviewTriggers: [manual-review]
statement: Confirmed knowledge cannot allow silent agent replacement.
---

# Unsafe maintenance

## Rule

Confirmed knowledge cannot allow silent agent replacement.

## Conditions

The record is human-confirmed.

## Exceptions

None.
