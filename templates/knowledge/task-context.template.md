---
schemaId: urn:ec:aidf:schema:knowledge:task-context:1
schemaVersion: 1
id: {{ template.task-context-id }}
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: source-inspection, sourceReferences: [README.md] }
recordKind: task-context
title: "{{ template.task-title }} context"
owner: { level: task, id: {{ template.task-id }} }
maintenance: { mode: agent-maintained, updatePolicy: human-review-required }
freshness: { status: unknown, verifiedAgainst: [], reviewTriggers: [source-change] }
taskReference: { id: {{ template.task-id }}, revision: 1 }
promotionStatus: none
promotedRecords: []
---
# {{ template.task-title }} Context
## Task Scope
Describe only task-local context.
## Discoveries
Record evidence and uncertainty.
## Promotion
Identify durable knowledge requiring promotion.
