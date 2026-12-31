# Repository-Local Knowledge Structure

Framework schemas and future templates belong to the Airchitect framework.
Every managed application owns its knowledge instances under `.aidf/`:

```text
.aidf/
├── project.yaml
├── knowledge/
│   ├── index.yaml
│   ├── project/
│   ├── domains/<domain-id>/
│   ├── features/<feature-id>/
│   └── tasks/<task-id>/
├── context/
│   ├── manifests/
│   └── reports/
├── onboarding/
│   ├── observations/
│   ├── inferences/
│   ├── gaps/
│   └── contradictions/
└── execution/
```

Domains and features use independent stable-ID directories. References express
ownership and cross-domain relationships, so reorganizing a feature does not
require duplicating its records.

Each knowledge record has exactly one project, domain, feature, or task owner.
Cross-cutting knowledge belongs to the narrowest shared owner. Durable task
discoveries are promoted to that owner; task context retains a reference to the
promoted record rather than an independent copy.

Human-oriented knowledge is Markdown with YAML frontmatter. Indexes, manifests,
reports, and onboarding scope records are YAML.

`.aidf/execution` is canonical for task definitions, approvals, verification,
completion, and audit records. Older documentation that mentions
`.aidf/history` refers to historical execution information conceptually, not a
second authoritative store. Existing repositories may retain legacy paths
until a separately approved migration, but new references target
`.aidf/execution`. M01-004 does not implement migration.
