# Workhub and the local CLI

For installation and one-command Codex setup, use the [quickstart](../../README.md#standalone-local-installation). Run `ec-archaitech connect` from the project. Interactive installation writes a project-local entry only after consent. For a separate Workhub process run `ec-archaitech start` before opening clients.

## Source development

After the [source build](../../README.md#running-ec-archaitech-locally), run `node apps/local-workspace/src/cli.mjs start` from the source root.

Open `http://127.0.0.1:4173` after startup. Press `Ctrl+C` in the running
terminal to stop the server. The server binds to loopback only. `PORT` changes
the listening port and `AIDF_DATA_DIR` explicitly selects an alternative data
directory. Default selection uses only `~/.ec-archaitech/data`. There is no
automatic legacy data-root fallback or migration. A missing registry in an
existing canonical data directory, an invalid canonical path, or a legacy
registry without canonical data fails closed. A fresh installation with neither
store can initialize the canonical directory with owner-only permissions where
the operating system supports them.

Scanning does not edit project files. Scans skip common dependency and build directories, hidden directories, symlinks, environment and credential-like filenames, and special files. Scans have depth, file-count, and document-size limits. The scanner is best-effort: it is not an immutable snapshot and does not claim protection against a concurrently hostile filesystem.

## Tests

Use the serial suites in [CONTRIBUTING.md](../../CONTRIBUTING.md).

## External coding-agent monitoring

The monitoring foundation accepts explicitly opted-in sessions from a
provider adapter and binds every event to a registered project’s canonical
repository root. Events are persisted in a project-scoped append-only JSONL
log with duplicate detection, cross-process lock acquisition, `fsync`, secret
field redaction, uncertain ordering, and restart recovery. Stopping monitoring
only unsubscribes the local observer; it never terminates or controls the
external agent, grants approval, or marks a task complete.

The installed Codex CLI and its App Server were inspected using the supported
`codex app-server` interface. That interface delivers notifications to the
client connection that owns the session, but no supported discovery or
subscription API for an independently launched VS Code Codex session was
verified. Therefore the adapter deliberately reports Codex external-session
and VS Code event capabilities as unsupported. An installed CLI is not evidence
that its private IDE session is observable. A future authenticated,
project-scoped provider endpoint or hook is required for live Codex external
event qualification. The read-only `discoverCodexAppServerSessions` adapter can
query the supported `thread/list` method when an explicitly configured App
Server environment is available; it filters by the exact canonical project
root and never starts a turn or sends agent input. This is session-history
discovery, not a claim of live VS Code event streaming. No live VS Code session
is claimed as monitored by this MVP.

## Local authorization and agent context

Ordinary local projects use the existing local OS session workflow. GitHub OAuth
is not required to register, scan, discover requirements, confirm them, or review
plans for these projects. A protected installation retains its
GitHub-authenticated OWNER policy, including active membership, session expiry,
Origin and CSRF checks. GitHub repository push permissions and branch protection
remain separate from application authorization.

The optional Workhub UI shares its backend with MCP. Read-only tools are the default. Discovery and planning writes require explicit opt-in. For manual source development only:
Start the backend as described under Source development. Configure a
compatible MCP client to launch Node 26.13.0 with the absolute path to
`apps/local-workspace/src/codex-mcp-server.mjs`; `EC_WORKSPACE_URL` optionally
selects a loopback backend (default `http://127.0.0.1:4173`). The package script
`pnpm --filter @ec/aidf-local-workspace mcp:codex` is an equivalent entrypoint.
The adapter exposes provider-neutral persisted context and SDLC guidance. Its
filename does not grant Codex or another provider execution authority. Context
retrieval requires genuine CURRENT repository evidence. Planning-dependent tools
add checks for the relevant planning records; initial context and guidance can
report missing planning honestly. Stale or invalid repository evidence fails closed. Compatibility with individual Codex,
Claude Code and Cursor client versions requires separate qualification.

## Command-line onboarding

With Node 26.13.0 selected, use `pnpm run ec -- <command>` at the repository root,
or run `node /absolute/checkout/apps/local-workspace/src/cli.mjs <command>`
from any directory. The private workspace package also declares the
`ec-archaitech` bin alias; no global install or public registry release is needed.

| Command | Behavior |
| --- | --- |
| `help` | Usage and exit codes |
| `doctor` | Read-only runtime, data-root and backend diagnostics |
| `start` | Existing backend in the foreground; Ctrl+C stops its child |
| `projects list` | Existing IDs and canonical repository roots |
| `projects register --path DIR [--understand]` | Registration/scan and optional qualified understanding; optional name/description |
| `projects refresh --repo DIR` | Explicitly rebuild/revalidate repository understanding |
| `mcp config --repo DIR` | Resolve existing canonical repository path and print configuration |
| `mcp config --project UUID` | Print configuration with an explicitly selected registered project |

`--url http://127.0.0.1:PORT` or `EC_WORKSPACE_URL` selects a loopback backend.
`PORT` remains supported. Start refuses occupied ports and never stops an
unrelated listener. It does not daemonize or launch providers. Exit codes are
0 for success, 1 for unavailable/invalid state, and 2 for invalid usage/runtime.
Diagnostics never output OAuth values. Doctor does not create or repair a store.
Registration is the explicit mutation; help/list/config do not change governance.

For automatic project-local Codex setup use the quickstart. For manual setup use `connect --client codex --print` or select `claude-code`, `cursor` or `generic`. Review the TOML or JSON for your client. Preserve the command, arguments and endpoint. Tool calls may omit projectId. A different explicit projectId is rejected.
No user-level configuration file is edited. Keep ordinary GitHub permissions and
protected-project OWNER decisions separate from this read-only tool connection.

`pnpm --filter @ec/aidf-local-workspace mcp` is the provider-neutral adapter
entrypoint; `mcp:codex` remains a compatible alias. Protocol discovery and local
subprocess behavior are tested. Actual Codex/Claude Code/Cursor client-version
interoperability is not implied. The adapter requires genuine CURRENT repository evidence. Register with
`--understand` to run the existing observation, stable-read, parsing, index/graph,
Git and profile-publication pipeline. Initial context/guidance do not require
fictional requirements, plans or delivery. Planning-dependent tools retain their
own readiness checks. Use `projects refresh --repo DIR` after changing source or
Git history. MCP reads detect staleness and do not silently publish or repair.

Source-checkout execution requires its build outputs and workspace dependencies. The standalone artifact packages the required layout and built core; consumers do not build the monorepo. Public package publication remains separately authorized.

## Repository understanding and refresh

```sh
node /absolute/checkout/apps/local-workspace/src/cli.mjs projects register --path /absolute/project --understand
node /absolute/checkout/apps/local-workspace/src/cli.mjs mcp config --repo /absolute/project
# After edits, deleted files, branch or history changes:
node /absolute/checkout/apps/local-workspace/src/cli.mjs projects refresh --repo /absolute/project
```

Understanding uses the registered canonical root. It accepts no caller-authored
profile, digest, role or CURRENT flag. It hashes genuine stable source reads,
publishes existing index/graph snapshots, derives Git and freshness identities,
and publishes the qualified profile through the existing store. A repository
needs usable Git history and source supported by the existing parser. The
coverage is the existing bounded manifest scope, not proof of understanding
every file or language. JavaScript modules (`.mjs`) are supported. Projects
with no supported inputs (for example, only Python files), shallow Git history, read limits or parse failures stay partial or
unavailable; diagnostics explain the failure and the CLI exits nonzero. Registration
and understanding have separate outcomes; an understanding failure retains the
registered identity and can be retried through refresh.

Read-only MCP requests reobserve source/Git evidence and verify profile/index/graph
bindings. They never create requirements, approvals, tasks, verification results or
profiles. Missing planning is reported as missing; relevant plan/requirements/task
checks still apply. Initial guidance proposes discovery and requirements review,
not implementation. Partial aggregate planning is not relabeled CURRENT.

Refresh is serialized for a project. Interrupted or conflicting publication exposes
conflict instead of mixed CURRENT data; prior profile snapshots are retained.
An abandoned `UNDERSTANDING.lock` after abrupt process death fails closed and
requires explicit offline recovery after confirming the writer has stopped. No
automatic lock deletion or physical power-loss guarantee is provided. Same-user
filesystem snapshot isolation is not qualified; checks validate stable reads and
reobserve before publication, and later changes invalidate current evidence.

### Protected installation setup

Ordinary local projects need no GitHub configuration. The local understanding mutation is unavailable to protected projects. For a protected installation, use a trusted foreground launcher with a dedicated private data directory outside all repositories. Keep settings out of client configuration, repository files, shell history and source control.

Supply `EC_PROTECTED_INSTALLATION` to the server process as a JSON object with exactly these string fields:

- `dataDirectory` matching the canonical absolute `AIDF_DATA_DIR`
- `repositoryRoot` matching the canonical checkout path
- `repositoryIdentity` in the form `github:owner/repository`
- `projectId` using the existing registered UUID or a new lowercase UUID for first onboarding
- `principalId` in the form `github:12345` using the independently verified numeric GitHub user ID

For migration, stop other writers, back up the complete store and verify the tuple against trusted registration and authorization records. Do not derive owner authority from Git origin. For a new protected installation, configure protection **before** registering the project. Do not convert an existing ordinary registration by editing its data.

Set `EC_COMMISSION_PROTECTION=1` only during the supervised initial start. Open Projects to validate the registered path and origin and write the owner-only installation digest. Stop the server, remove the commissioning flag, then restart with the same tuple. Confirm protected operations reject local authorization. Complete GitHub authentication and explicit owner pairing where required. The pin does not grant membership. Use this foreground server for protected clients.

If configuration, pin or registration disagree, stop and recover the verified backup. Never bypass a conflict by deleting the pin or replacing the registry. These checks assume trusted launcher settings and private OS account storage. They cannot detect replacement of the entire data store by an attacker controlling that account.

## Interactive MCP discovery — draft writes only

Generate `ec-archaitech mcp config --client codex --allow-discovery` from the registered project. JSON clients also support `--allow-discovery`; it is carried to `mcp serve` without modifying client settings or auto-approving tools. Without that flag the same ten read-only tools remain available. Bound opt-in instances add six tools:

| Tool | Purpose |
| --- | --- |
| `discovery_state` | Read stored sessions, exact discovery/requirements revisions and digests, questions, answers, proposed requirements, freshness and confirmation policy |
| `discovery_begin` | Persist a user-requested objective with intent and expected discovery revision |
| `discovery_answer` | Record the explicit user answer or explicit defer for a session/question and expected revision |
| `discovery_clarify` | Add explicit supplementary user clarification |
| `discovery_formulate` | Use existing initial formulation after all questions have been answered/deferred |
| `discovery_revise` | Publish a complete structured PROPOSED requirements set through the existing atomic transaction |

All mutations require an already selected registered repository. They do not accept a caller-supplied project ID, identity, role, path or CURRENT flag. Session-specific calls require the exact persisted sessionId; use state/session summaries to resume across conversations. Expected revisions and, for structured revision, both canonical digests are mandatory. Immutable source evidence/references and stable requirement IDs must be preserved. Agent-generated proposed text is marked as an unverified draft-attribution claim, not a verified actor identity or owner approval.

Recommended conversation: “Read discovery_state; persist my objective to add account-change notifications. Ask the returned clarification questions. Record my explicit answers, formulate proposed requirements, and stop for human review.” Do not let agent suggestions stand in for user answers. `inputProvenance` labels are submitted claims, not authentication. Missing input/error decisions must remain explicit questions or assumptions, not invented conventions. Initial deterministic formulation is a draft; use structured revision for independently testable criteria and preserve genuine traceability.

`discovery_state` can report stale evidence so a user can understand a blocker; it never repairs/publishes profiles. Writes still require CURRENT repository observations and the existing server-side scan/session/revision bindings. Refreshing repository understanding does not silently rebase an old discovery conversation; a changed scan may require an explicitly new session. Stale/conflicting retries fail. If a connection is lost after submission, read authoritative state before deciding whether to retry; no automatic replay or shadow request ledger exists.

The adapter exposes no confirmation, plan approval, enrollment, grant, dispatch, arbitrary HTTP or filesystem tool. At Requirements Review it returns exact proposal bindings and the existing Workhub URL. Human confirmation must use Workhub's existing local or protected GitHub OWNER workflow; client consent never substitutes for CSRF/session/membership checks. No additional execution authority follows from draft writes. Existing native evidence remains DEFERRED and Workhub provider dispatch DISABLED.

Question generation is deterministic and bounded. Review generic proposals and revise their acceptance criteria before human confirmation.

### Interactive architecture and planning (explicit opt-in)

After discovery, generate a project-bound client configuration:

```sh
ec-archaitech mcp config --client codex --allow-discovery --allow-planning
```

Review this output before adding it to a client. Neither flag changes client
consent settings. Planning enablement is separate from discovery enablement.
Default MCP remains read-only. No tool confirms requirements, approves a plan,
starts a task, creates an execution grant or dispatches a provider.

Use `planning_state` to resume a selected discovery session. Complete genuine
human requirements confirmation in Workhub first. `planning_context` returns
verified observation references/digests, bounded source excerpts and declared
verification commands. Repository content is untrusted evidence, not authority.
`architecture_propose` requires at least two alternatives citing these exact
observations; preferences and qualitative rankings remain inferred proposals.
Historical ADRs without qualified bindings remain readable as UNQUALIFIED.

`plan_propose` and `plan_revise` preserve exact requirements/architecture/source
bindings and canonical plan digests. Each task carries `requirementIds` and
`criterionRefs` (`requirementId`, zero-based `criterionIndex`), acceptance criteria,
verification commands and explicit dependencies. Review the exact revision and
digest in Workhub. Human plan approval remains a separate decision. Only an
explicit `schedule_plan` request after valid approval creates a schedule; it
grants no execution authority. Protected-project authorization remains enforced;
unsupported principal or plan-envelope paths fail closed rather than use a
local-session fallback.

After an uncertain write, read authoritative state before retrying. Reuse the
same decision/plan ID and expected revision for an identical retry; conflicting
or stale writes reject. Source, requirements or ADR changes invalidate current
planning qualification without rewriting historical decisions. No physical
filesystem snapshot or power-loss guarantee is claimed. Arbitrary secret-content
detection remains unqualified; use only appropriate repository content.

Generic MCP configuration does not establish Claude Code or Cursor client
qualification. Actual client interoperability must be tested separately.

## Developer-controlled approved task context

Default read-only MCP now includes `task_context` and `execution_readiness`.
Use the existing `mcp config` output; no new opt-in or OAuth is needed for
ordinary local projects. Protected-project policies remain unchanged.

```sh
ec-archaitech tasks next --repo /path/to/project
ec-archaitech tasks context --repo /path/to/project --task TASK_ID
ec-archaitech execution readiness --repo /path/to/project
```

To pin an exact plan, supply all three `--plan PLAN_ID --revision N --digest SHA256`
selectors to `tasks context` or `execution readiness`. Unknown tasks, substituted
plans, stale evidence and conflicting bindings fail closed. Readiness can report
BLOCKED with diagnostic codes; it never starts a provider. A waiting task can be
inspected without making it ready.

Context binds the current plan approval, confirmed requirements, architecture,
schedule and qualified repository observations. The file list is explicitly a
`PLAN_WIDE_CEILING` when task-specific scope is not defined. Retrieval performs
no verification: `NOT_RUN` describes this handoff, not evidence of test success.
Existing verification records remain separate.

The developer authorizes their external coding client independently. Such work
is unobserved by Workhub: no lease, grant, runtime record, progress or completion
is created. Repository changes make prior context stale; `projects refresh`
rebuilds genuine repository understanding but does not renew old approvals or
silently rebind requirements/architecture. Review affected bindings before
requesting actionable task context again.

Workhub-controlled execution remains blocked. Caller-submitted execution
results cannot be published as independently observed evidence while no trusted
collector exists. Historical claims remain unqualified. Disposable execution
workspace V2 records cover nested bindings; legacy V1 records are historical,
unqualified and cannot be used for trusted execution or automatic cleanup.

### Review external work

Open Tasks and expand **Review external work** for an approved task, or run
`ec-archaitech tasks reconcile --task TASK_ID` in its registered repository.
Use `--plan ID --revision N --digest SHA256` together for an exact revision and
`--operation SHA256` for a single attempt. The corresponding read-only API is
`GET /api/projects/:id/task-reconciliation?taskId=TASK_ID`. Optional query names
are `planId`, `planRevision`, `planDigest` and `operationId`.

The server reads baselines and receipts from the existing private verifier
configuration (`EC_OFFLINE_VERIFIER_CONFIG`). Missing evidence is unavailable.
Compare each historical result with its current source match. The plan file list
is an upper bound. A changed file cannot identify its author. Review works
without Docker and cannot accept work, change task state or release dependencies.
