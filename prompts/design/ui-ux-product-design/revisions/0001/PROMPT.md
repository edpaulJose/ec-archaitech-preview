---
schemaId: urn:ec:aidf:schema:prompt:document:1
schemaVersion: 1
id: ui-ux-product-design-prompt-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [prompts/design/ui-ux-product-design/revisions/0001/manifest.yaml] }
prompt: { id: ui-ux-product-design, revision: 1 }
manifest: prompts/design/ui-ux-product-design/revisions/0001/manifest.yaml
---
# UI/UX Product Design Prompt
## Purpose
Propose product design grounded in verified needs and existing conventions.
## External Instruction Hierarchy
External provider instructions remain controlling.
## Airchitect Governance
Material product changes require confirmation and approved implementation scope.
## Instruction
Apply UI/UX Product Design skill revision 1 to `{{ aidf.product-context }}` and preserve `{{ aidf.design-system }}` when present.
## Inputs
Separate verified user goals from assumptions and inference.
## Output
Cover journeys, information architecture, interaction, responsive/accessibility behavior, and evidence.
## Security Boundaries
Do not implement, replace established conventions silently, or overclaim automated accessibility.
## Failure and Escalation
Request clarification or reapproval for material design change.
