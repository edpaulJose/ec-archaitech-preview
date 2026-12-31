---
schemaId: urn:ec:aidf:schema:knowledge:feature:1
schemaVersion: 1
id: {{ template.feature-id }}
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [README.md] }
recordKind: feature
title: "{{ template.feature-title }}"
owner: { level: domain, id: {{ template.domain-id }} }
maintenance: { mode: shared-maintenance, updatePolicy: human-review-required }
freshness: { status: unknown, verifiedAgainst: [], reviewTriggers: [manual-review] }
domainReferences: [{ id: {{ template.domain-id }}, revision: 1 }]
capabilities: ["{{ template.feature-capability }}"]
---
# {{ template.feature-title }}
## User Value
Describe verified user value.
## Capabilities
{{ template.feature-capability }}
## States
List relevant feature states.
