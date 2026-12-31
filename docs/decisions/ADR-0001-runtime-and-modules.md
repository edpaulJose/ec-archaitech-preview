---
id: ADR-0001
status: accepted
date: 2026-11-02
supersedes: null
---

# Runtime and module baseline

## Context

AIDF needs a supported, reproducible TypeScript toolchain. The local machine
currently has Node.js 23.11.0, which is end-of-life, and no pnpm executable.

## Decision

- Use Node.js 26.13.0 as the selected development baseline, while allowing
  compatible updates within Node.js 26 through the root engine range.
- Use pnpm 12.16.1 and pin it through the `packageManager` field.
- Use ESM-first module conventions.
- Enable strict TypeScript centrally.
- Do not install project dependencies in M01-001.

## Evidence

Verified on 2026-11-02:

- Node.js lists 26.13.0 as an LTS release supported through April 2029:
  <https://nodejs.org/en/blog/release/v26.13.0>
- pnpm lists 12.16.1 as the stable release:
  <https://www.npmjs.com/package/pnpm?activeTab=versions>
- pnpm's compatibility table supports pnpm 12 on Node.js 26:
  <https://pnpm.io/installation#compatibility>

## Consequences

Developers need a Node.js 26 runtime and pnpm 12.16.1. Verification requiring
those executables must report an environment mismatch rather than claim success
when run with an unsupported local toolchain.
