---
schemaId: urn:ec:aidf:schema:knowledge:domain:1
schemaVersion: 1
id: {{ template.domain-id }}
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [README.md] }
recordKind: domain
title: "{{ template.domain-title }}"
owner: { level: project, id: {{ template.project-id }} }
maintenance: { mode: shared-maintenance, updatePolicy: human-review-required }
freshness: { status: unknown, verifiedAgainst: [], reviewTriggers: [manual-review] }
featureReferences: [{ id: {{ template.feature-id }}, revision: 1 }]
---
# {{ template.domain-title }}
## Purpose
Describe the domain purpose.
## Boundaries
State what the domain does not own.
## Vocabulary
Define terms used by this domain.
