---
schemaId: urn:ec:aidf:schema:execution:task:1
schemaVersion: 1
id: {{ template.task-id }}
revision: 1
lifecycleStatus: draft
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [README.md] }
title: "{{ template.task-title }}"
milestone: { id: {{ template.milestone-id }}, revision: 1 }
phase: { id: {{ template.phase-id }}, revision: 1 }
dependencies: []
objective: "{{ template.task-objective }}"
scope: { description: "{{ template.task-scope }}", paths: ["{{ template.authorized-path }}"] }
constraints: [Remain within approved scope.]
exclusions: [No commit, push, publish, or deploy.]
acceptanceCriteria: [{ id: template-criterion, statement: "{{ template.acceptance-criterion }}" }]
verification: ["{{ template.verification-requirement }}"]
contextManifest: { id: {{ template.context-id }}, revision: 1, digest: { algorithm: sha256, value: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa } }
allowedOperations: [read-files, modify-files, run-local-checks, git-status, git-diff]
materialChangeFields: [objective, scope, constraints, exclusions, acceptanceCriteria, verification, contextManifest, allowedOperations]
initialState: proposed
---
# {{ template.task-title }}
## Objective
{{ template.task-objective }}
## Scope
{{ template.task-scope }}
## Acceptance Criteria
{{ template.acceptance-criterion }}
## Verification
{{ template.verification-requirement }}
## Exclusions
No unapproved operations.
