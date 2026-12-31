---
schemaId: urn:ec:aidf:schema:knowledge:decision:1
schemaVersion: 1
id: {{ template.decision-id }}
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [README.md] }
recordKind: knowledge-decision
title: "{{ template.decision-title }}"
owner: { level: project, id: {{ template.project-id }} }
maintenance: { mode: human-maintained, updatePolicy: propose-only }
freshness: { status: unknown, verifiedAgainst: [], reviewTriggers: [related-decision] }
decision: "{{ template.decision-statement }}"
---
# {{ template.decision-title }}
## Context
Describe constraints and evidence.
## Decision
{{ template.decision-statement }}
## Alternatives
List viable alternatives.
## Consequences
Record tradeoffs and follow-up work.
