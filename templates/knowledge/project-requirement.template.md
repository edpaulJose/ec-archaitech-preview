---
schemaId: urn:ec:aidf:schema:knowledge:business-requirement:1
schemaVersion: 1
id: {{ template.requirement-id }}
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [README.md] }
recordKind: business-requirement
title: "{{ template.requirement-title }}"
owner: { level: project, id: {{ template.project-id }} }
maintenance: { mode: shared-maintenance, updatePolicy: human-review-required }
freshness: { status: unknown, verifiedAgainst: [], reviewTriggers: [manual-review] }
statement: "{{ template.requirement-statement }}"
stakeholders: ["{{ template.stakeholder }}"]
---
# {{ template.requirement-title }}
## Requirement
{{ template.requirement-statement }}
## Rationale
Document the confirmed rationale or mark it unknown.
## Acceptance Intent
Describe evidence without authorizing implementation.
