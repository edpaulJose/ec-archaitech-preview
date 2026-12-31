# Existing-Project Onboarding and Continuity

Onboarding is incremental. A manifest may cover a repository, domain, feature,
or approved repository area. It records included roots, exclusions, unexplored
scope, coverage, repository revision, and unanswered questions.

Coverage is either `partial` or `declared-scope-complete`. The latter applies
only to the declared scope and never implies that an entire repository is
understood.

Onboarding records distinguish:

- Source observations verified against a cited revision.
- Claims imported from existing documentation.
- Generated inference candidates and confirmation questions.
- Knowledge gaps.
- Contradictions retaining all conflicting records.

Long-term continuation uses current-revision indexes, source evidence,
freshness metadata, unresolved questions, and explicit supersession. The original foundation deferred stale detection, source scanning, automatic
documentation updates, and resume orchestration. Current scanning and persisted
guidance capabilities are described in the local workspace documentation; that
implementation does not imply automatic documentation updates or execution.

## Local onboarding

Use the existing CLI to start the backend, explicitly register a repository, list
its canonical identity, and generate read-only MCP connection configuration.
`mcp config --repo DIR` resolves an existing registration without asking the user
to discover a UUID manually. Workhub is optional. Profile publication remains a
separate capability and unavailable evidence remains explicit.
From a privately installed artifact, `ec-archaitech init` resolves the current Git repository and establishes understanding. `projects refresh` revalidates it after changes. No source checkout, Workhub or manual UUID discovery is required. Partial and unsupported evidence stays explicit.
See the [developer quickstart](../../README.md#standalone-local-installation)
and [command reference](../../apps/local-workspace/README.md#command-line-onboarding).
