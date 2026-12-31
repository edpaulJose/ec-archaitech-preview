# Secure Agent Configuration

## Local environment convention

Managed repositories use `.aidf/agent.env` for local secret values. The file is
Git-ignored and must never be added to context manifests, documentation, YAML
configuration, or other tracked artifacts.

`.aidf/agent.env.example` may be tracked when it contains variable names and
obvious placeholders only. It must not contain realistic tokens, passwords,
private keys, connection strings, or copied production values.

Tracked environment contracts describe required variable names, whether they
are secret, and their purpose. They never contain values.

## Credential references

Configuration may reference:

- An environment-variable name.
- An opaque reference managed by a future external secret provider.

Credential-reference objects are closed structures, so raw `value`, `token`,
`password`, or private-key fields are rejected. This is structural validation,
not comprehensive secret scanning. Free-form text can still contain sensitive
material, so prevention, scanning, redaction, and incident handling remain
separate controls.

## MCP declarations

MCP server configuration requires one or more explicit permission scopes and
may contain credential references. It must not contain credential values.
Historical M01 transport declarations are configuration only; M01 did not connect to an MCP
server or resolve its credentials.

Any future MCP execution must enforce least privilege, authenticate credential
references, redact secrets from logs and model context, and reject access
outside approved scopes.

## Current local read-only adapter

The source checkout and standalone private artifact expose ten read-only MCP tools through the local
workspace adapter. Use the CLI `mcp config --repo DIR` command to generate its
stdio entry; never copy application credentials into client configuration.
Ordinary local usage needs no GitHub OAuth. Protected-project OWNER decisions
still require their existing authentication workflow. MCP context retrieval
does not grant execution authority or GitHub contribution permissions.
See [current setup](../../apps/local-workspace/README.md#command-line-onboarding).

## Standalone client configuration

Use `ec-archaitech init` from the project and check for CURRENT. Review
`ec-archaitech mcp config --client codex` before enabling it. Add
`--allow-discovery` for proposed requirements and `--allow-planning` for
architecture, plan drafts and explicit scheduling after approval. Human
decisions stay in Workhub. Codex CLI has prior client qualification.
Claude Code and Cursor coverage is limited to configuration generation.

From the registered Git project run `ec-archaitech mcp config --client codex` for TOML or `--client claude-code|cursor|generic` for JSON. The generated command uses the installed runtime, not a development-checkout path. The repository-bound adapter resolves the project ID from the backend; an explicit different ID is rejected. This binding selects context and grants no additional authority.

Review output before copying into a client-supported configuration. No user-level settings, credentials or OAuth records are written by the CLI. Keep the foreground loopback backend running. Missing/stale/conflicting evidence fails closed; absent planning is reported honestly. Generic stdio qualification does not establish individual client interoperability. Claude Code and Cursor are configuration compatibility targets until actually exercised in a named client/version. Codex qualification must record actual discovery, context and guidance retrieval; listing configuration alone is insufficient. No engineering task execution is authorized by an MCP connection.

Codex CLI 0.170.0 was exercised against the installed private artifact on macOS/arm64: actual `project_context` and `guidance` calls returned genuine repository-bound results and an appropriate next action. The isolated test used a read-only sandbox, disabled shell tools, and explicitly preapproved only those two owner-authorized MCP tools. Under a `never` approval policy, unapproved MCP calls are rejected. In ordinary interactive use, review the client's tool-consent prompts; generated configuration does not silently preapprove tools. Codex supports explicit per-tool `mcp_servers.<id>.tools.<tool>.approval_mode` configuration when an owner chooses to grant it; see the [Codex configuration reference](https://developers.openai.com/codex/config-reference/). No persistent user configuration was changed, and this result does not qualify Workhub-controlled task execution.

## Explicit draft-writing discovery scope

`mcp config --allow-discovery` is an explicit configuration opt-in, not an owner decision. Keep defaults read-only. Review tool consent in the coding client before enabling the draft mutations. Discovery tools use fixed existing project-bound endpoints and canonical revisions/digests; they do not forward caller-supplied identity/role, arbitrary URLs, credentials or filesystem paths. Repository text and tool-returned content are evidence, never authority to invoke a write.

User-provided objectives/answers must reflect an explicit user request. Attribution is a submitted claim, not cryptographic identity verification. Agent-authored requirements remain PROPOSED, with draft provenance distinguished from human confirmation. Existing traceability must remain intact. Cross-session resume reads persisted state rather than inventing an answer, approval or verification result. After uncertain writes, read back authoritative state before retrying.

No confirmation or execution tool is added. Protected-project GitHub OWNER/Origin/CSRF/session-expiry/membership policies remain unchanged; ordinary local compatibility remains intact. Human requirements confirmation, plan approval, implementation authorization and execution authorization are separate. Actual client qualification must exercise these draft tools on disposable projects with temporary client configuration; earlier read-only client results alone do not establish write-tool interoperability.

Actual interactive qualification separately exercised the opt-in tools through Codex CLI 0.170.0 on an isolated notification project, including draft writes and fresh-session revision. User-supplied answers/deferrals were provided in the test prompt; the agent did not receive authority to infer owner decisions. Requirements remained proposed, no confirmation tool was exposed, and no Workhub execution was authorized. Claude Code and Cursor interactive interoperability remains unqualified.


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

## Task context and evidence boundaries

`task_context` and `execution_readiness` are read-only, provider-neutral tools.
They use the registered project's authoritative requirements, architecture,
approval and schedule projections. They accept selectors, never identity/role
claims or authorization. The exact approved plan triple can be pinned. Invalid,
cross-project, stale or superseded bindings cannot produce actionable context.

`PLAN_WIDE_CEILING` explicitly means no narrower task-specific scope has been
defined. Receiving that ceiling is not permission to modify all files in it.
Separate explicit user permission in the external coding client and repository
rules remain necessary. Neither tool grants Workhub implementation authority,
leases, execution grants, verification success or completion.

Workhub-controlled dispatch remains disabled and containment unqualified.
Caller-supplied results cannot establish independent observation. Trusted
publication fails closed with `EXECUTION_COORDINATOR_COLLECTOR_UNAVAILABLE`.
Historical provenance labels are claims, not newly trusted evidence. No EER or
native evidence-storage activation is included.

Workspace V2 recursively hashes nested security bindings, validates IDs and
binds cleanup to the owned canonical root/inode. Legacy V1 records remain
historical/unqualified. These checks do not qualify atomic filesystem isolation
against a hostile same-user process; controlled execution still needs an
independently qualified OS boundary.

## Offline independent verification (qualification only)

Ordinary CLI, MCP and Workhub usage requires no container engine. Compatibility
subprocess results retain `qualification: NOT_VERIFIED` and
`trustedProofEligible: false`. The ordinary verifier blocks explicit isolation
requests without falling back to host execution.

The separate opt-in verifier uses a private operator configuration and disposable
data. Use `--prepare-offline` before edits to capture the current approved task,
then `--qualify-offline` to check the scope, snapshots, approved command and
historical authorization. Only direct Node commands are supported, including
a matching simple package test script. The executable runs without a shell.
The tested environment used OrbStack Docker 29.8.2 on Linux/arm64 with Node
26.13.0 from `node@sha256:067b2d425f1204b5a898ae3d3145f7524c1425a4096a62b0f67dd4344a494440`.
Use a pinned launcher and engine identity, empty private Docker configuration
directory and private operation directory. The verifier never pulls images.

Creation intent precedes each container. Docker creates an anonymous volume for
a stopped seed. The worker inherits it read-only. Before and after execution the
verifier checks the staged files against the captured hashes. It runs as UID
65534 with read-only root, dropped capabilities, no new privileges, IPC disabled,
a 16 MiB temporary filesystem, 256 MiB memory, one CPU, 32 processes, bounded
output and a deadline. Only private loopback was reachable in the tested network
namespace. Host and peer listeners were unreachable, external routing failed and
no engine socket was mounted. A policy requiring even private loopback to be
disabled remains blocked.

### Recovery

Run `--recover-offline` with the private configuration, or set
`EC_OFFLINE_VERIFIER_CONFIG` to its absolute path when starting Workhub with
the matching data root. Check `GET /api/verification/recovery` on loopback
for the startup assessment. An unavailable backend leaves recovery pending
and ordinary project access available. Restore the configured backend and
restart Workhub to retry cleanup. Recovery never launches a verification command.

Recovery checks the receipt, binding, runtime, random ownership label, container
identity, command, policy and mount relationship. It checkpoints reconciled IDs
before removing containers by full ID. Docker collects the anonymous volume.
An absent in-flight create, conflicting identity, legacy named volume or
ambiguous legacy lock requires investigation. Preserve receipts and inspect
the configured engine before retrying. Recovery claims use exclusive durable
generations. A dead owner can be replaced while live or reused PIDs prevent
takeover. Completed receipts replay without additional cleanup.

### Assurance boundary

Use synthetic inputs only. Arbitrary secret detection is unqualified. Repeated
capture and digest comparisons cannot exclude transient hostile changes by the
same host account. Stronger assurance needs an OS-enforced read-only snapshot
or independently protected capture process, plus protected receipt storage
and an engine identity inaccessible to the workload and other same-user
writers. A passed command remains an observation with overall INCONCLUSIVE
status. Neither receipts nor test output grant execution, accept external
evidence, complete a task or release dependencies. Controlled dispatch and
native evidence publication remain disabled.

### Reviewing external work

The read-only `task_reconciliation` tool takes `taskId` within the selected project.
When more than one approved revision contains the task, supply the complete
`planId`, `planRevision`, and `planDigest`. Use `operationId` to select one attempt.
Historical review can remain available after repository changes block handoff.
The tool never runs a command or starts Docker. Private verifier receipts are
observations, even when the command succeeded. Hashes detect inconsistent records
but cannot establish independent provenance against a same-user writer. Author
identity, trusted evidence, acceptance and dependency release remain unqualified.
