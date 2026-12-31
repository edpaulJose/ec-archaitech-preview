---
schemaId: urn:ec:aidf:schema:execution:milestone:1
schemaVersion: 1
id: {{ template.milestone-id }}
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [README.md] }
title: "{{ template.milestone-title }}"
objective: "{{ template.milestone-objective }}"
phases: [{ id: {{ template.phase-id }}, revision: 1 }]
exitCriteria: ["{{ template.milestone-exit }}"]
---
# {{ template.milestone-title }}
## Objective
{{ template.milestone-objective }}
## Scope
Describe milestone boundaries.
## Exit Criteria
{{ template.milestone-exit }}
