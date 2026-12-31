---
id: ADR-0002
status: accepted
date: 2026-11-02
supersedes: null
---

# Package boundaries and naming

## Decision

Use scoped package names matching `@ec/aidf-*` and the boundaries documented in
`docs/architecture/package-boundaries.md`. Preserve the documented dependency
direction. Do not scaffold a package until an approved task requires it.

## Consequences

The root package is `@ec/aidf-root`. M01-001 creates no application or library
package. Future boundary changes require a superseding decision record.
