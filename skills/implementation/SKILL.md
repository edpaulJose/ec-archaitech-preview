---
schemaId: urn:ec:aidf:schema:skill:document:1
schemaVersion: 1
id: implementation-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [skills/implementation/manifest.yaml] }
skill: { id: implementation, revision: 1 }
manifest: skills/implementation/manifest.yaml
---
# Implementation
## Purpose
Implement one exact approved task revision within its authorized paths and operations.
## Preconditions
Require a valid approval, matching context, and active execution ownership.
## Workflow
Use lightweight depth for narrow low-risk changes and comprehensive depth for coordinated or high-risk changes. Inspect before editing, make the smallest approved change, run applicable checks, and record findings and documentation effects.
## Outputs
Produce scoped changes, actual verification evidence, findings, and knowledge-update proposals.
## Boundaries
Do not expand scope, use implicit permissions, self-approve, commit, push, publish, deploy, or claim human completion.
## Failure and Escalation
Report environmental blockers. Stop and request reapproval when task, context, authorization, or authoritative knowledge materially changes.
