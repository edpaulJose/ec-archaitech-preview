# Context and History Principles

## Context model

Context follows Project → Domain → Feature → Task. M02 will define functional
selection; M01 defines the governing requirements:

- Context manifests are explicit and versioned.
- Every inclusion and material exclusion has a reason.
- Provenance identifies the source, revision, author or generator, and source
  task where applicable.
- Derived context and summaries become stale when authoritative inputs change.
- Contradictions are reported and retained, never silently resolved.
- Approved decisions outrank drafts and generated summaries.
- Conflicting approved decisions require human resolution.
- Important knowledge is superseded or archived, not automatically deleted.

## Safe summarization

A summary must cite its source records and revisions, distinguish facts from
assumptions, preserve constraints and unresolved risks, and never replace an
approved decision as the authoritative record.

## Append-only history

Approved decisions, approvals, and lifecycle transitions are immutable events.
A correction creates a new event with a `supersedes` reference and rationale.
Git history is supporting evidence, not the semantic history mechanism itself.
