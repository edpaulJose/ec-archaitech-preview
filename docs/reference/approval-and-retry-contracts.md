# Approval, Invalidation, and Retry Contracts

Approval is a human-only event bound to an exact task revision, task digest,
authorization snapshot, and context-manifest revision and digest. The snapshot
lists repository-relative paths, controlled operations, constraints, and
exclusions. Commit, push, publish, deploy, deletion, dependency installation,
network access, and external messaging are never implicit.

An identity reference is opaque and secret-free. Its presence does not prove
the actor's identity. Authentication and authorization belong to M03.

A material task, context, authorization, or authoritative-knowledge change
prevents further authorized execution until reapproval. The old task revision
and approval remain addressable, and an append-only invalidation event records
the change. If invalidation cannot be durably recorded, execution must fail
closed. Change detection, persistence, and enforcement are M03 responsibilities.

A verification failure is evidence about an attempted check. An environmental
or external blocker prevents progress without changing scope. Neither alone
invalidates approval. A retry may reuse a valid approval only when task,
context, authorization, authoritative knowledge, and constraints are unchanged.
The retry event records those assertions and the prior attempt. A material
change requires a new task revision and fresh approval.
