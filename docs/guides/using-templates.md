# Using Templates

Templates under `templates/` are scaffolds, not project records. Copy the
smallest relevant template into an application's `.aidf/` tree, replace every
`{{ template.variable-name }}` placeholder exactly once, and validate the
result against its declared schema.

Templates default to draft or unverified where applicable. Approval and
completion templates require a real authenticated human action; filling fields
does not authenticate an event. Never place secrets in a template.

UI/UX, task-outline, browser-matrix, and review-report scaffolds already live
with their canonical [skills](../../skills/) and are reused rather than copied.
