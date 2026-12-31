---
schemaId: urn:ec:aidf:schema:skill:document:1
schemaVersion: 1
id: context-discovery-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [skills/context-discovery/manifest.yaml] }
skill: { id: context-discovery, revision: 1 }
manifest: skills/context-discovery/manifest.yaml
---
# Context Discovery
## Purpose
Build a bounded context manifest without treating summaries or inference as authority.
## Preconditions
Use an explicit discovery scope and authorized read access.
## Workflow
Choose lightweight depth for direct, low-risk references. Use comprehensive depth for cross-domain, stale, disputed, or partial knowledge. Inspect indexes first, add every record for a stated reason, and preserve exclusions and gaps.
## Outputs
Produce an unverified context manifest and visible gaps or contradictions.
## Boundaries
Never load unrestricted context, follow undeclared dependencies recursively, modify sources, or resolve disputes silently.
## Failure and Escalation
Report missing knowledge as a gap and conflicting authority as a contradiction requiring human resolution.
