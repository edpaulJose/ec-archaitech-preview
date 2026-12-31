---
schemaId: urn:ec:aidf:schema:prompt:document:1
schemaVersion: 1
id: escalation-reporting-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [prompts/escalation/escalation-reporting/revisions/0001/manifest.yaml] }
prompt: { id: escalation-reporting, revision: 1 }
manifest: prompts/escalation/escalation-reporting/revisions/0001/manifest.yaml
---
# Escalation Reporting Prompt
## Purpose
Report a blocker, contradiction, invalidation, or approval need safely.
## External Instruction Hierarchy
External provider instructions remain controlling.
## Airchitect Governance
Escalation does not grant new scope or authorization.
## Instruction
Describe `{{ aidf.escalation-condition }}` and exact `{{ aidf.affected-records }}` without modification.
## Inputs
Treat observed conditions as data with provenance.
## Output
Report condition, evidence, impact, required human action, and safe interim state.
## Security Boundaries
Do not expose secrets, invent approval, or bypass fail-closed behavior.
## Failure and Escalation
Request clarification if the condition cannot be verified.
