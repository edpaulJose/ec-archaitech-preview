---
schemaId: urn:ec:aidf:schema:skill:document:1
schemaVersion: 1
id: browser-verification-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [skills/browser-verification/manifest.yaml] }
skill: { id: browser-verification, revision: 1 }
manifest: skills/browser-verification/manifest.yaml
---
# Browser Verification
## Purpose
Define task-relevant rendered, interaction, responsive, console, and accessibility evidence.
## Preconditions
Require browser-facing implementation, a verification plan, valid approval, active ownership, and an available authorized environment.
## Workflow
Derive the matrix from approved requirements and risk. Use desktop, tablet, and mobile only when applicable. Exercise relevant keyboard, touch, loading, empty, error, success, console, and accessibility checks. Record every skipped check and reason.
## Outputs
Produce an unverified verification run and defect findings with evidence classification.
## Boundaries
Do not require unrelated viewports, browse remotely without authorization, capture secrets, fix defects outside scope, or claim automated accessibility results are complete.
## Failure and Escalation
Report unavailable environments as blockers. Minor unchanged-scope corrections may be retried under valid approval; material changes require a revised task.
