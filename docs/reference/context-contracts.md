# Context Contracts

A context manifest declares task context; it does not load it. Every required
or indexed record has a reason and one bounded representation:

- `full`
- `summary`
- `index`
- `reference-only`

`dependencyExpansion` is fixed to `declared-only`. A manifest cannot authorize
unrestricted recursive loading. Related knowledge is loaded only when listed or
when a later M02 policy explicitly selects it within approved boundaries.

Manifests preserve explicit exclusions, known unresolved references, and known
disputed records. Reports retain actual inclusions and exclusions, their
reasons, representations, and the manifest revision. Report generation,
selection, ordering, and token-budget enforcement are deferred to M02.

Indexes are navigational summaries, not authorities. A summary identifies its
source record revisions and cannot replace confirmed requirements or decisions.
