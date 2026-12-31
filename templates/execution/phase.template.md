---
schemaId: urn:ec:aidf:schema:execution:phase:1
schemaVersion: 1
id: {{ template.phase-id }}
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [README.md] }
title: "{{ template.phase-title }}"
milestone: { id: {{ template.milestone-id }}, revision: 1 }
objective: "{{ template.phase-objective }}"
tasks: [{ id: {{ template.task-id }}, revision: 1 }]
exitCriteria: ["{{ template.phase-exit }}"]
---
# {{ template.phase-title }}
## Objective
{{ template.phase-objective }}
## Tasks
List exact task revisions.
## Exit Criteria
{{ template.phase-exit }}
