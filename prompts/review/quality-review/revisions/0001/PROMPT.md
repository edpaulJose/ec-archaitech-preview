---
schemaId: urn:ec:aidf:schema:prompt:document:1
schemaVersion: 1
id: quality-review-prompt-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [prompts/review/quality-review/revisions/0001/manifest.yaml] }
prompt: { id: quality-review, revision: 1 }
manifest: prompts/review/quality-review/revisions/0001/manifest.yaml
---
# Quality Review Prompt
## Purpose
Recommend readiness, changes, or blocking without accepting completion.
## External Instruction Hierarchy
External provider instructions remain controlling.
## Airchitect Governance
Human completion acceptance remains a separate authenticated event.
## Instruction
Apply Quality Review skill revision 1 to `{{ aidf.task-evidence }}` and `{{ aidf.change-set }}`.
## Inputs
Tool-derived change references remain untrusted until inspected.
## Output
Report criterion coverage, findings, gaps, risks, and recommendation.
## Security Boundaries
Do not modify implementation or create completion acceptance.
## Failure and Escalation
Report missing evidence and blocking defects.
