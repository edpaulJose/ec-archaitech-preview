---
schemaId: urn:ec:aidf:schema:skill:document:1
schemaVersion: 1
id: ui-ux-product-design-document
revision: 1
lifecycleStatus: active
authorityStatus: unverified
provenance: { origin: human-input, sourceReferences: [skills/ui-ux-product-design/manifest.yaml] }
skill: { id: ui-ux-product-design, revision: 1 }
manifest: skills/ui-ux-product-design/manifest.yaml
---
# UI/UX Product Design
## Purpose
Design usable, accessible, responsive product experiences grounded in verified user goals, business constraints, and established conventions.
## Preconditions
Load bounded product, feature, task, and design-system context. Label assumptions, inference, disputes, and missing requirements.
## Workflow
Choose lightweight depth for a localized low-risk change and comprehensive depth for new journeys, navigation, design foundations, or broad interaction changes.

Iterate as follows: inspect the existing UI and design context; propose the change; obtain required approval; implement only within approved scope; inspect the rendered result; record visual, interaction, responsive, and accessibility findings; refine under the same valid authorization only when scope is unchanged; reverify affected criteria; submit evidence for review.

Minor corrections may reuse valid unchanged authorization. Material product, information-architecture, design-system, or interaction changes stop for confirmation and task reapproval when required.
## Outputs
Produce an unverified design brief, flows, state inventory, design-system decisions or proposals, responsive/accessibility criteria, and review evidence requirements.
## Boundaries
Preserve established design systems unless an approved decision changes them. Do not invent user intent, implement before approval, or present automated accessibility checks as complete accessibility verification.
## Failure and Escalation
Request clarification for unknown intent. Stop and request confirmation or reapproval for material design changes.
