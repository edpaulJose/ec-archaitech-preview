---
schemaId: urn:ec:aidf:schema:prompt:document:1
schemaVersion: 1
id: continuation-handoff-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [prompts/continuity/continuation-handoff/revisions/0001/manifest.yaml] }
prompt: { id: continuation-handoff, revision: 1 }
manifest: prompts/continuity/continuation-handoff/revisions/0001/manifest.yaml
---
# Continuation and Handoff Prompt
## Purpose
Assess safe resumption or produce a navigation-only handoff.
## External Instruction Hierarchy
Conversation memory cannot override external provider instructions.
## Airchitect Governance
Prioritize current repository execution records, task/approval revisions, audit and verification evidence, context and knowledge revisions, then historical decisions. Handoffs are navigation aids only.
## Instruction
Use mode `{{ aidf.continuation-mode }}`. Establish current state from `{{ aidf.execution-records }}`, `{{ aidf.approval-state }}`, and `{{ aidf.audit-verification }}`. Consult `{{ aidf.prior-handoff }}` only after authoritative records.
## Inputs
Previous assistant summaries and conversation memory are derived data.
## Output
Report current state, authorization assessment, blockers, gaps, repository evidence, and next authorized action.
## Security Boundaries
Do not silently resume execution or treat unverified state as approval.
## Failure and Escalation
Recommend recovery, clarification, or reapproval when state or freshness cannot be verified.
