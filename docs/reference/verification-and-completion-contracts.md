# Verification and Completion Contracts

A verification plan maps stable acceptance-criterion IDs to checks and their
required evidence class. A verification run records actual outcomes, executor,
timestamps, redacted command display, evidence references, known failures,
blockers, and residual risks.

Evidence classes are agent-reported, independently executed, and
human-observed. Schema validation does not elevate agent-reported evidence.
Persisted records contain environment-variable names or credential references,
never values. Redacted text still needs runtime secret scanning later.

An agent may report completion, but only a human completion-decision event may
accept it. The decision covers every criterion and records evidence, failures,
blockers, risks, and documentation updates. Accepted completion requires no
blocking item and produces the completed lifecycle state.

Execution findings reference affected knowledge. Documentation updates use
created, revised, superseded, no-change-required, or deferred-with-reason. This
records future synchronization work without performing it.
