# Reusable Skill Contracts

The framework-owned `skills/` library is the canonical provider-neutral source.
Each package contains a YAML manifest, `SKILL.md`, and a progressive reference
index. References load only when their selection conditions apply; recursive
expansion is prohibited.

## Proportional depth

Lightweight depth serves narrow, reversible, low-risk work with minimal context
and focused verification. Comprehensive depth serves cross-cutting, sensitive,
high-risk, or significant product work. Scope, risk, approved requirements,
user impact, and security impact determine depth. Both modes preserve context,
approval, authorization, audit, and verification boundaries.

## Conditional composition

Mandatory entries are actual prerequisites. Optional entries support judgment
when useful. Conditional entries apply only when their stated task
characteristics match. Composition never invokes a skill automatically and
cannot broaden task scope, context, paths, or operations. Backend-only work does
not require UI/UX or browser verification.

## Authority

Manifests describe required operations and non-authorizing capabilities. Actual
permission comes only from M01-004 authorization records. Outputs are
unverified until separately confirmed. Skills cannot approve work or accept
completion.

## Provider consumption

Future M04 adapters may translate canonical assets into Codex, Claude Code, or
other provider conventions. Derived representations must retain canonical ID,
revision, and digest, report unsupported mappings, and never weaken approval,
scope, context, security, or verification requirements.
