# EC ArchAItect architecture

The CLI, stdio MCP adapter and optional Workhub use the local workspace backend. The backend binds repository observations and planning records to a registered project. A fresh profile permits initial guidance before a plan exists. A source change can invalidate that profile. Refresh observations before relying on them.

Clients can propose drafts with explicit permission. Requirements confirmation and plan approval remain human decisions. Task handoff describes permitted scope and checks. External work and verification observations do not establish task acceptance. Controlled dispatch and trusted external acceptance remain unavailable.

The following AIDF conventions describe foundation artifacts. They do not authorize runtime operations.

## Architectural principles

- TypeScript and pnpm monorepo with `@ec/aidf-*` package names.
- ESM-first modules and strict TypeScript.
- Markdown for narrative, YAML for structured records, and JSON Schema for
  validation.
- Progressive, provenance-aware context loading.
- Explicit human approval before every implementation task.
- Provider-independent core and capability-based adapters.
- Deterministic tests and evidence-backed verification.
- Append-only approval and decision history with explicit supersession.
- Packages are created only when their approved milestone needs them.

## Two complementary hierarchies

Knowledge is organized as:

```text
Project → Domain → Feature → Task
```

Execution is organized as:

```text
Milestone → Phase → Task
```

The knowledge hierarchy determines what context applies. The execution
hierarchy determines what work is planned, approved, performed, and verified.
