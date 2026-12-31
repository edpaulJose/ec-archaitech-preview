---
id: ADR-0003
status: accepted
date: 2026-11-02
supersedes: null
---

# Repository instruction authority

## Decision

Root `AGENTS.md` governs all repository development. Nested instructions may
specialize local behavior but cannot weaken human approval, safety, scope,
quality, history, or verification requirements.

## Consequences

Agents must load the root instructions before acting. Conflicting nested rules
are invalid to the extent of the conflict.
