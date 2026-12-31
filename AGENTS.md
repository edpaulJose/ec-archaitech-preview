# AIDF Agent Instructions

## Authority and scope

These instructions govern the entire repository. Nested `AGENTS.md` files may
specialize behavior for their directory, but they must not weaken approval,
safety, scope, quality, or verification requirements defined here.

## Context loading

1. Read the active task, its approval record, and directly referenced context.
2. Load context progressively in this order: Project → Domain → Feature → Task.
3. Follow explicit references before searching broadly.
4. Include only context relevant to the approved task and report material
   inclusions and exclusions.
5. Preserve provenance, revision information, contradictions, and staleness
   warnings. Never present a generated summary as an approved decision.
6. Do not delete important project knowledge automatically. Supersede or
   archive it while retaining its history.

## Required workflow

1. Inspect the repository and active task before proposing changes.
2. Confirm that the task has explicit, current human approval.
3. Restate its scope, exclusions, dependencies, and acceptance criteria.
4. Plan the smallest change that satisfies the approved task.
5. Modify only files within approved scope.
6. Run the task's required verification commands.
7. Report changed files, every executed check and its actual result, skipped
   checks, remaining risks, and blockers.
8. Stop after the approved task. Do not begin the next task without its own
   explicit human approval.

## Approval gate

- Never implement a task whose state is draft, proposed, rejected, blocked, or
  stale.
- Only a human may grant or renew approval.
- Approval must identify the exact task revision it covers.
- A material change to scope, exclusions, dependencies, acceptance criteria,
  or required verification invalidates prior approval.
- Approval, decision, and transition history is append-only. Corrections use
  explicit superseding records; approved history is not rewritten.
- Completing one task does not authorize a dependent or subsequent task.

## Engineering boundaries

- Preserve provider independence outside provider-specific adapters.
- Keep domain rules out of CLI, dashboard, editor, and provider integrations.
- Follow the documented package dependency direction.
- Use ESM-first module conventions and strict TypeScript.
- Prefer focused modules, explicit interfaces, and deterministic behavior.
- Do not invent requirements, business logic, or architectural decisions.
- Do not add dependencies unless the approved task requires and justifies them.
- Do not modify unrelated files or overwrite user changes.
- Do not commit, push, publish, deploy, or send external messages without
  explicit authorization.

## Quality and verification

- Never claim a check passed unless it was executed successfully.
- Distinguish automated verification, manual inspection, and unverified work.
- Add or update tests when approved behavior changes and the task requires it.
- Record failures, skipped checks, environment mismatches, and residual risks.
- Browser-facing work requires browser-based functional, responsive, visual,
  console, and accessibility evidence appropriate to its approved scope.

## Documentation

- Markdown and validated YAML/JSON configuration are sources of truth.
- Significant architectural decisions require append-only decision records.
- Durable knowledge belongs at the narrowest applicable Project, Domain,
  Feature, or Task level.
- Keep task status, approval evidence, verification evidence, documentation,
  and implementation consistent.
