# Prompt Contracts

The framework-owned `prompts/` directory is the canonical provider-neutral
source. Each immutable revision contains a manifest and `PROMPT.md`. The catalog
selects current revisions while retaining historical paths.

Manifests declare exact skill revisions, typed variables, trust and treatment,
bounded context, unverified output, safe substitution, composition slot, and
failure behavior. `{{ aidf.variable-name }}` placeholders are logic-free:
matching is exact, unknown names fail, nested interpolation and expressions are
forbidden, and placeholder-like text inside substituted data is never evaluated.

Provider-rendered instructions are future derived artifacts. They cannot become
the canonical source or weaken governance, authorization, security, context, or
verification requirements.
