# EC ArchAItect

Think. Architect. Build.

EC ArchAItect is an open-source Developer Preview for planning software changes with your coding assistant. It reads a local Git project and supplies repository context, requirements and engineering guidance over the Model Context Protocol (MCP). Return to the same project in a new conversation or open Workhub to review decisions and tasks.

**Tested environment** — macOS on Apple silicon, Node.js 26.13.0, npm and Git. Use a trusted JavaScript or TypeScript project with at least one commit. Install Codex CLI separately for the walkthrough. Other operating systems are unqualified.

This branch builds **0.1.1-preview.2**. For the published [Preview 1 release](https://github.com/edpaulJose/ec-archaitech-preview/releases/tag/v0.1.0-preview.1), use its own checksum and filename `ec-archaitech-local-0.1.0.tgz`. Do not rename an older download.

## Running EC ArchAItect locally

Already have a tarball? Go to [installation](#standalone-local-installation). To build it from a complete source tree, use macOS on Apple silicon, Git, Node.js 26.13.0 with npm, and pnpm 12.16.1. From the repository root run:

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build
output="$(mktemp -d)/preview"
node scripts/pack-local-distribution.mjs --output "$output"
npm install --global "$output/ec-archaitech-local-0.1.1-preview.2.tgz"
```

After this source install, skip the tarball installation below. Change to your own project directory and run `ec-archaitech connect`.

## Standalone local installation

Use Node **26.13.0**, Git, and the local `ec-archaitech-local-0.1.1-preview.2.tgz` artifact. This is a local npm-compatible distribution; it is not published on npm. No source clone, pnpm, monorepo build or GitHub OAuth is required on the consuming machine.

```sh
npm install --global /absolute/path/ec-archaitech-local-0.1.1-preview.2.tgz
# From a trusted JS or TS Git working tree with at least one commit
ec-archaitech connect
```

1. Choose Codex (Enter) or run `ec-archaitech connect --client codex`. Confirm the detected root before local registration. Review the exact project entry and permissions before consenting to installation. Read-only access is the default. Keep machine-specific settings out of Git.
2. Close the setup terminal. Open or reload Codex and decide whether to trust this project. Check /mcp and ask “Call project_context and guidance. Which repository is this and what should I do next?” Verify the returned identity. Setup alone cannot establish client connectivity.
3. The first MCP session hosts Workhub at http://127.0.0.1:4173. Other sessions can share it. Closing the last session releases the listener. After an abrupt host exit, retry a read or reconnect. Check saved state before retrying a draft. Use `ec-archaitech start` before opening clients for independent Workhub, configured verifier recovery or a custom port. A manually started server stays running until you stop it.

Run `ec-archaitech doctor` to check the selected local backend. An incompatible listener or data directory requires correcting the port or selecting the matching application data root. The compatibility check assumes a trusted local user.

### Configuration and recovery

Interactive Codex setup offers to install one project-local `.codex/config.toml` entry. It never sets client trust. Use `--print` for review only. Redirected output defaults to configuration only. Use `--install` to request the consent prompt explicitly. Only simple TOML tables and keys, basic strings, string lists, booleans and small nonnegative integers are handled. Complex, unsafe or conflicting files require manual review. Close concurrent editors. This checks for changed files before replacement but cannot exclude a hostile concurrent local writer.

Use `ec-archaitech connect --rollback` to review and restore the previous version if the installed file still matches. Private backups under `~/.ec-archaitech/connection-backups` can contain sensitive settings. Keep them private and outside Git. If the file changed, inspect it and remove only the intended entry manually. Automatic installation and rollback refresh repository understanding and discovery. If interrupted, check the file first, then repeat connect or refresh. Do not delete a lock unless you have verified that its installer is gone.

For manual setup run `ec-archaitech connect --client codex --print` and merge only the emitted entry. After manual edits, source changes or branch switches run `ec-archaitech projects refresh`. A refresh cannot renew approvals. Check Git history, supported sources and concurrent changes if recovery is incomplete. Workhub's Rescan repository uses the same recovery for ordinary local owner registrations.

Use `ec-archaitech connect --client codex --check` with a running server to inspect local readiness without registration or refresh. For scripting with an explicit server use `ec-archaitech init` followed by `ec-archaitech mcp config --client codex`. Other clients use reviewed JSON from `connect --client generic`, `--client claude-code` or `--client cursor`. Check that your client is installed and supports stdio MCP before configuring it. No agent launches during setup.

Without a global install, use `npm exec --yes --package=/absolute/path/artifact.tgz -- ec-archaitech help` (replace `help` with the desired command).

Native tree-sitter dependencies may require platform build tools when compatible prebuilds are unavailable. Current installation qualification targets macOS/arm64; other platforms are not qualified. Qualified repository understanding covers the existing bounded JS/TS manifest/parser scope and requires usable Git history; incomplete observations remain explicit.

Ctrl+C stops only the backend owned by `start`. Stop it before updating with `npm install --global /absolute/new/artifact.tgz`. `npm uninstall --global ec-archaitech-local` removes the package, not application data. No automatic migrations or destructive removal hooks are provided.

### Try it in Codex

With the default read-only connection, ask:

> Use EC ArchAItect project_context and guidance. Identify the project, explain its main source files, and tell me what is missing before planning a change.

For interactive work, run `ec-archaitech connect --client codex --allow-discovery --allow-planning --print` in the project. Review the proposed configuration, replace only the matching MCP entry and reload Codex. Keep a backup before manual edits. You can opt in to either permission separately.

> Start discovery for email notifications when an order ships. Ask which events should trigger a message and how retries should work. Save my answers and draft requirements for review.

> After I confirm requirements in Workhub, compare two designs using repository evidence. Propose a plan with file boundaries, dependencies and verification commands. Leave approval to me.

### Local data and privacy

Ordinary use needs no EC ArchAItect account. Local registration links your repository to its planning records. The backend listens on loopback. Your coding client may share context with its provider under its own settings. Review client trust and keep secrets out of project inputs. File exclusions cannot detect every secret.

### Daily use

Read-only clients discover ten tools. Explicit consent to `--allow-discovery` and `--allow-planning` enables up to 22. Human confirmation and plan approval take place in Workhub. To inspect the same project in a browser, run `ec-archaitech start` with the same data directory and open the printed loopback address. Use `tasks next` for approved task context and `tasks reconcile` to inspect externally performed work. A successful command grants no task acceptance or execution authority.

Codex CLI has retrieved project context and guidance. Claude Code 2.1.100 has connected and listed tools across permission changes. Cursor configuration has passed direct protocol checks. Actual Claude and Cursor tool invocation remains unqualified. The standalone build is qualified on macOS arm64 with Node 26.13.0.

### Review work and request changes

If the source changes, refresh repository understanding once. Compare earlier feedback against the current version and record a separate reassessment before preparing a follow-up. This preserves the original report. If planning is stale, inspect the affected requirements, architecture and plan before requesting task context again. A repository refresh cannot renew approvals.

Stop the server and close connected clients before an upgrade. Back up the data directory and client settings. Install over the same prefix, then reload the client. Use older versions for read-only inspection only. Preview 1 does not display newer manual reports in task review. Reinstall the matching newer package to see them again.

After an approved plan has tasks, ask your assistant to call `task_reconciliation` with the task ID, or run `ec-archaitech tasks reconcile --task TASK_ID` with the local server running. Workhub shows the same review under **Tasks → Review external work**. Check which source version the results cover. Missing results mean the check was not observed.

Use **Record a manual test** for what you personally tried. Do not paste secrets. A manual report cannot verify a criterion, approve delivery or unlock another task. To request changes, select the requirement, describe the problem and expected behavior, then choose **Prepare follow-up objective**. Review the objective, answer the questions and prepare revised requirements in Workhub. The prior confirmation stays in history. Review and confirm the replacement separately before planning again.

These local forms require current repository understanding and an eligible plan. Protected projects retain their own owner policy. Authoritative external acceptance and controlled execution remain unavailable.

### Troubleshooting and removal

- Backend unavailable or port occupied? Check `ec-archaitech doctor` and
  the printed loopback URL. On a different port use the same
  `EC_WORKSPACE_URL` in both terminals and regenerate client configuration.
- Missing tools? Check the selected project, enabled flags and client consent.
  Reopen the client after configuration changes.
- Partial or stale understanding? Check Git history, source coverage and
  reported parsing errors. Run `ec-archaitech projects refresh`, then review
  affected plan bindings. Refresh cannot renew human approval.
- Ordinary use needs no Docker or separate database. Isolated verification
  requires separately configured infrastructure. Controlled execution and
  trusted external acceptance are deferred.
- Disconnect via `ec-archaitech connect --rollback` or remove the entry manually and reload the client. Stop any explicit foreground process with Ctrl+C. Uninstall with
  `npm uninstall --global ec-archaitech-local`. Application records stay
  in `~/.ec-archaitech/data` or the selected `AIDF_DATA_DIR`.

### License

[MIT License](LICENSE) © 2027 Edpaul Fajardo. Personal, professional, commercial and internal company use are permitted. Retain the license and copyright notice as required. See [third-party notices](THIRD_PARTY_NOTICES.md) for dependency terms.

## Development reference

See the [workspace reference](apps/local-workspace/README.md), [architecture](docs/architecture/overview.md), [contribution policy](CONTRIBUTING.md), [security policy](SECURITY.md) and [dependency notices](THIRD_PARTY_NOTICES.md).
