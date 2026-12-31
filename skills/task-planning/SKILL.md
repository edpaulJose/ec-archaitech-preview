---
schemaId: urn:ec:aidf:schema:skill:document:1
schemaVersion: 1
id: task-planning-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [skills/task-planning/manifest.yaml] }
skill: { id: task-planning, revision: 1 }
manifest: skills/task-planning/manifest.yaml
---
# Task Planning
## Purpose
Convert confirmed intent into a bounded proposed task and verification plan.
## Preconditions
Use a current context manifest and distinguish confirmed requirements from unresolved questions.
## Workflow
Select depth from scope and risk. Define objective, dependencies, paths, operations, exclusions, stable criteria, and evidence. Select design or architecture support only when task characteristics require it.
## Outputs
Produce an unverified task revision and verification plan for human approval.
## Boundaries
Do not implement, self-approve, invent business rules, or make every task follow the same skill pipeline.
## Failure and Escalation
Request clarification for ambiguous intent and stop if the proposed work exceeds the objective.
