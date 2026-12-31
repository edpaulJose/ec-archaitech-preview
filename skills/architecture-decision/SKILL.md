---
schemaId: urn:ec:aidf:schema:skill:document:1
schemaVersion: 1
id: architecture-decision-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [skills/architecture-decision/manifest.yaml] }
skill: { id: architecture-decision, revision: 1 }
manifest: skills/architecture-decision/manifest.yaml
---
# Architecture Decision
## Purpose
Propose a traceable technical decision with alternatives, rationale, and consequences.
## Preconditions
The decision question, evidence, constraints, and existing decisions must be available.
## Workflow
Use lightweight depth for local reversible choices and comprehensive depth for cross-system or difficult-to-reverse choices. Compare viable alternatives and document consequences and affected knowledge.
## Outputs
Produce an unverified knowledge-decision record for human confirmation.
## Boundaries
Do not implement the recommendation, overwrite history, or claim approval.
## Failure and Escalation
Report conflicting approved decisions and request human resolution when evidence is insufficient.
