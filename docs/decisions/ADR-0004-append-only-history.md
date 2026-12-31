---
id: ADR-0004
status: accepted
date: 2026-11-02
supersedes: null
---

# Append-only approved history

## Decision

Approval, decision, and lifecycle history uses immutable event records. Changes
or corrections create a new event that explicitly names the superseded event
and provides a rationale. Important project knowledge is archived or superseded
rather than automatically deleted.

## Consequences

Current-state views may be derived from the event stream, but must retain links
to the complete history. Git history supports auditability but does not replace
semantic event records.
