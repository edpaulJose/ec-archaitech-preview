# Package Boundaries

## Target packages

Packages are scaffolded only when an approved task requires them.

| Package | Responsibility | Introduced no earlier than |
| --- | --- | --- |
| `@ec/aidf-core` | Shared identifiers, results, errors, and domain contracts | M02 |
| `@ec/aidf-config` | Structured configuration loading and validation | M01/M02 |
| `@ec/aidf-knowledge` | Context hierarchy, selection, provenance, and staleness | M02 |
| `@ec/aidf-workflow` | Lifecycle, approval, dependency, and audit rules | M03 |
| `@ec/aidf-provider-sdk` | Provider-independent capability and request contracts | M04 |
| `@ec/aidf-provider-mock` | Deterministic provider test double | M04 |
| `@ec/aidf-orchestrator` | Application-level coordination | M04 |
| `@ec/aidf-prompt-runtime` | Prompt discovery, validation, and rendering | M04 |
| `@ec/aidf-skill-runtime` | Skill discovery and progressive reference loading | M04 |
| `@ec/aidf-verification` | Automated, browser, and evidence coordination | M05 |
| `@ec/aidf-test-support` | Shared deterministic fixtures and test utilities | M02+ |

`apps/cli`, `apps/dashboard`, and `apps/vscode-extension` are interfaces, not
homes for domain rules. Only the CLI is currently planned within M01–M06.

## Dependency direction

```text
interfaces
    ↓
orchestrator
    ↓
workflow  knowledge  prompt-runtime  skill-runtime  provider-sdk
    ↓          ↓            ↓              ↓             ↑
                    core / config                 provider adapters
```

## Enforced design rules

- `core` does not depend on interfaces, filesystem presentation, browsers, or
  provider implementations.
- `knowledge` selects and reports context but does not call AI providers.
- `workflow` owns lifecycle rules but does not render user interfaces.
- `orchestrator` coordinates ports and contains no vendor-specific behavior.
- Provider implementations depend on `provider-sdk`; the SDK never depends on
  an implementation.
- Prompt and skill assets remain readable without executing TypeScript.
- Interfaces call application services instead of reproducing business rules.
