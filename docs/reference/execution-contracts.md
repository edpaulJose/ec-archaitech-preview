# Execution Contracts

Each managed application owns execution records under `.aidf/execution`.
Milestone, phase, and task definitions are Markdown with validated YAML
frontmatter. Machine-oriented state, approval, verification, completion, and
audit records are YAML.

Task definitions are immutable revisions. Runtime status is represented by
append-only events and immutable task-state snapshots, so status changes do not
rewrite approved scope. Milestones contain phases, phases contain tasks, and a
task identifies its exact dependencies, criteria, context, paths, operations,
constraints, and exclusions.

Three dimensions remain independent:

- lifecycle state: proposed through completed, rejected, or cancelled;
- approval validity: not granted, valid, invalid, expired, or closed after a
  terminal decision;
- active execution ownership: absent or assigned to one actor and approval.

An approved task need not be active. A blocked task may retain valid approval.
Every active execution references a valid approval. The execution index can
represent at most one active execution, but M03 must enforce atomic ownership.

Completed, rejected, and cancelled task revisions are terminal. Further work
requires a new immutable revision.
