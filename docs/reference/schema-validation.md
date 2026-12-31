# Schema Validation

`@ec/aidf-config` provides small, provider-neutral validation primitives.
Callers currently supply the complete local schema registry to
`createFoundationValidator`; M01 does not bundle schemas into the published
package or discover them at runtime. Given that caller-supplied registry, it:

- Parses JSON and YAML text.
- Registers bundled Draft 2020-12 schemas.
- Resolves only local URN references.
- Reports stable diagnostic codes in deterministic order.
- Performs artifact schema-ID and version preflight checks.

It does not scan repositories, load environment files, resolve credentials,
select context, execute workflows, call providers, or connect to MCP servers.

Validation diagnostics contain a code, message, source, instance path, schema
path, and schema identifier when applicable. Codes are stable API values;
human-readable parser and validator messages may evolve with pinned dependency
updates.

Run the complete M01 candidate-worktree validation with:

```sh
pnpm run validate:foundation
```

The lower-level `pnpm run check` and `pnpm run validate:schemas` commands remain
available for focused development. All commands must use the pinned Node.js and
pnpm toolchain. Tests include valid and invalid fixtures, broken schema
references, deterministic ordering, and validation while `fetch` is disabled.

Schema bundling, runtime discovery, and application-repository scanning are
deferred to later approved work.
