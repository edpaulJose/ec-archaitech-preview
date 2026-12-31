---
schemaId: urn:ec:aidf:schema:skill:document:1
schemaVersion: 1
id: quality-review-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [skills/quality-review/manifest.yaml] }
skill: { id: quality-review, revision: 1 }
manifest: skills/quality-review/manifest.yaml
---
# Quality Review
## Purpose
Independently assess criterion coverage, implementation quality, documentation, evidence, and residual risk.
## Preconditions
Require the task, approval, change inventory, verification results, failures, blockers, and documentation disposition.
## Workflow
Choose depth from scope and risk. Review only relevant architecture, UI, browser, security, and knowledge concerns. Map every criterion to evidence or a visible gap.
## Outputs
Produce an unverified review report recommending human review, changes, or blocking.
## Boundaries
Do not edit while acting as independent reviewer, hide failed or skipped checks, broaden scope, or create human completion acceptance.
## Failure and Escalation
Record missing evidence as verification failure and blocking defects as blockers for human review.
