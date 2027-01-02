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

## Review and correction

A manual test is a USER_REPORTED observation bound to a project, plan revision, task, review digest and repository profile. It is neither an independent check nor an acceptance. Request IDs replay identical observations, conflicting reuse fails. An unavailable or changed profile prevents a new report. A later candidate retains prior observations as history. A correction refers to a specific feedback digest and reviewed requirement. It returns to discovery, proposal and separate human review.

Protected verification requires a sealed input and output inventory, approved command and independent oracle, authenticated observation, current policy and independent immutable custody. Validate the original bytes after publication and recovery. An ambiguous write, retention failure, corrupt or stale binding cannot satisfy acceptance. Retention duration, keys, custody administrator and authorized restoration must be qualified before deployment. No automatic deletion.

Task acceptance and delivery acceptance are distinct owner decisions. A task decision cannot accept a sibling or issue a grant. Final acceptance requires the integrated build, current accepted task set, actual user-test evidence and fresh independent verification. Legacy delivery states carry no such authority.
