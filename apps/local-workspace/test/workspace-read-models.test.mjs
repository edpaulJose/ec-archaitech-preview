import { projectPlanApprovals } from '../src/authorization/approval-lifecycle.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppendOnlyEventStore, createAgentEvent, createAgentIdentity, createProjectIdentity, createProvenance } from '../src/platform-contracts.mjs';
import { buildProjectWorkspace } from '../src/workspace-read-models.mjs';
import { createWorkspaceServer } from '../src/server.mjs';
import { createGitEvidence, createProjectProfile, ProjectProfileStore } from '../src/repository-profile.mjs';
import { ProjectLifecycleStore } from '../src/project-lifecycle.mjs';
import { RequirementsStore } from '../src/requirements-registry.mjs';
import { AuthorizationRepository } from '../src/authorization/authorization-repository.mjs';
import { ExecutionProcessLedger } from '../src/execution-process-supervision.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-read-model-'));
  const repositoryRoot = path.join(root, 'repo');
  await fs.mkdir(repositoryRoot, { recursive: true });
  const project = { id: 'project-one', name: 'Project One', repositoryPath: repositoryRoot, lastScan: { git: { branch: 'main' } } };
  const identity = await createProjectIdentity(project);
  const dataDirectory = path.join(root, 'data');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, repositoryRoot, dataDirectory, project, identity };
}

async function eventFixture(f, { eventId, kind, observedAt, agent, sessionId = 'session-1', payload = {}, sourceType = 'managed-agent' }) {
  const event = createAgentEvent({ projectIdentity: f.identity, agentIdentity: agent, eventId, source: agent?.providerId ?? 'test-provider', sourceType, kind, observedAt, payload: { sessionId, ...payload }, provenance: createProvenance('observed', [`fixture:${eventId}`]) });
  await new AppendOnlyEventStore(f.dataDirectory, f.identity).append(event);
  return event;
}

test('builds an isolated project workspace projection with status, provenance and recovery metadata', async t => {
  const f = await fixture(t);
  const agent = createAgentIdentity({ agentId: 'agent-1', providerId: 'codex', origin: 'managed', projectIdentity: f.identity });
  await eventFixture(f, { eventId: 'e-2', kind: 'agent.working', observedAt: '2026-01-01T00:00:02.000Z', agent, payload: { taskId: 'task-blocked' } });
  await eventFixture(f, { eventId: 'e-1', kind: 'session.started', observedAt: '2026-01-01T00:00:01.000Z', agent });
  const tasks = [{ id: 'task-blocked', projectId: f.project.id, status: 'blocked', objective: 'Investigate', risks: [{ riskId: 'risk-1', description: 'Needs review', severity: 'high' }] }, { id: 'task-done', projectId: f.project.id, status: 'completed', objective: 'Complete' }, { id: 'other-project-task', projectId: 'other', status: 'blocked' }];
  const model = await buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: f.project, registryTasks: tasks });
  assert.equal(model.schema, 'EC-ARCHAITECT-PROJECT-WORKSPACE-READ-MODEL-V1');
  assert.equal(model.project.identity.identityDigest, f.identity.identityDigest);
  assert.equal(model.project.status.status, 'blocked');
  assert.deepEqual(model.tasks.map(task => task.taskId), ['task-blocked', 'task-done']);
  assert(model.project.knownRisks.some(risk => risk.riskId === 'risk-1'));
  assert(model.project.knownRisks.some(risk => risk.riskId === 'task:task-blocked'));
  assert.equal(model.activity.items[0].eventId, 'e-1');
  assert.equal(model.agents[0].origin, 'managed');
  assert.equal(model.freshness.stale, false);
  assert.equal(model.authorization.executionAdmission.status, 'NOT_EVALUATED');
  assert.equal(model.authorization.executionAdmission.executionAuthorization, 'not-granted');
  assert.equal(model.authorization.executionAdmission.providerDispatch, 'disabled');
  const rebuilt = await buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: f.project, registryTasks: tasks });
  assert.equal(rebuilt.freshness.sourceDigest, model.freshness.sourceDigest);
  assert.deepEqual(rebuilt.developerTaskReadiness, model.developerTaskReadiness);
  assert.equal(model.developerTaskReadiness.developerControlled.status, 'BLOCKED');
  assert.equal(model.developerTaskReadiness.developerControlled.workObserved, false);
  assert.equal(model.developerTaskReadiness.controlledExecution.status, 'BLOCKED');
  assert.equal(model.developerTaskReadiness.providerDispatch, 'DISABLED');
  assert.equal(model.developerTaskReadiness.verification, 'NOT_RUN');
});

test('projects only persisted test process state without implying provider execution authority', async t => {
  const f = await fixture(t);
  await fs.mkdir(f.dataDirectory, { recursive: true });
  const repository = new AuthorizationRepository({ dataDirectory: f.dataDirectory, operations: {} });
  const binding = { kind: 'project', installationId: 'local-workspace',
    projectId: f.identity.projectId, projectIdentityDigest: f.identity.identityDigest,
    repositoryRoot: f.identity.repositoryRoot, repositoryIdentity: f.identity.repositoryRoot };
  await repository.initialize({ kind: 'host', installationId: 'local-workspace' }, async () => true);
  await repository.initialize(binding, async () => true);
  const ledger = new ExecutionProcessLedger({ dataDirectory: f.dataDirectory,
    projectId: f.identity.projectId });
  await ledger.prepare({ executionRequestId: 'request-one', grantId: 'grant-fixture',
    grantStatus: 'CONSUMED', taskId: 'task-one', workspaceId: 'workspace-one',
    leaseId: 'lease-one', maxOutputBytes: 32 });
  const model = await buildProjectWorkspace({ dataDirectory: f.dataDirectory,
    project: f.project });
  assert.equal(model.authorization.status, 'CURRENT');
  assert.equal(model.authorization.executionProcesses.length, 1);
  assert.equal(model.authorization.executionProcesses[0].state, 'PREPARED');
  assert.equal(model.authorization.executionProcesses[0].qualification, 'TEST_LEDGER_ONLY');
  assert.equal(model.authorization.executionProcesses[0].outputTruncated, false);
  assert.deepEqual(model.authorization.executionProcesses[0].childProcessIds, []);
  assert.equal(model.authorization.sandboxQualification, 'NOT_VERIFIED');
  assert.equal(model.authorization.workPackageEvidence.status, 'DEFERRED');
  assert.equal(model.authorization.workPackageEvidence.code, 'EVIDENCE_CAPABILITY_DEFERRED');
  assert.equal(model.authorization.executionAuthorization, 'not-granted');
});

test('projects a persisted profile with freshness, Git evidence and provenance', async t => {
  const f = await fixture(t);
  const git = createGitEvidence({ projectIdentity: f.identity, repositoryIdentity: 'fixture', isRepository: true, head: 'a'.repeat(40), branchState: 'main', relevantHistoryIdentity: 'b'.repeat(64), completeness: 'COMPLETE', status: 'CURRENT' });
  const profile = createProjectProfile({ projectIdentity: f.identity, gitEvidence: git, manifestDigest: 'c'.repeat(64), indexSnapshotId: 'd'.repeat(64), graphSnapshotId: 'e'.repeat(64), architectureDigest: 'f'.repeat(64), memoryReferences: ['memory:one'], freshnessAssessment: { projectIdentityDigest: f.identity.identityDigest, scanIdentityDigest: 'b'.repeat(64), sourceContentDigests: {} }, completeness: 'COMPLETE', readiness: 'CURRENT' });
  await new ProjectProfileStore(f.dataDirectory, f.identity).publish(profile);
  const model = await buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: f.project });
  assert.equal(model.profile.status, 'CURRENT');
  assert.equal(model.repositoryUnderstanding.status, 'CONFLICT');
  assert.equal(model.profile.freshnessAssessment.status, 'CONFLICT');
  assert.equal(model.profile.snapshotStatus, 'CURRENT');
  assert.equal(model.profile.readiness, 'CURRENT');
  assert.equal(model.profile.gitEvidence.head, 'a'.repeat(40));
  assert.equal(model.profile.freshnessAssessment.projectIdentityDigest, f.identity.identityDigest);
  assert.deepEqual(model.profile.memoryReferences, ['memory:one']);
  assert.deepEqual(model.profile.provenance.evidence, [profile.integrityDigest]);
});

test('reports missing and cyclic task dependencies without repairing them', async t => {
  const f = await fixture(t);
  const tasks = [
    { id: 'a', projectId: f.project.id, status: 'ready', dependencies: ['b', 'missing'] },
    { id: 'b', projectId: f.project.id, status: 'ready', dependencies: ['a'] },
  ];
  const model = await buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: f.project, registryTasks: tasks });
  assert.equal(model.graph.valid, false);
  assert(model.graph.issues.some(issue => issue.code === 'MISSING_TASK_REFERENCE' && issue.reference === 'missing'));
  assert(model.graph.issues.some(issue => issue.code === 'TASK_DEPENDENCY_CYCLE'));
  assert.deepEqual(model.graph.edges, [{ from: 'a', to: 'b', kind: 'depends-on' }, { from: 'a', to: 'missing', kind: 'depends-on' }, { from: 'b', to: 'a', kind: 'depends-on' }]);
});

test('projects failed verification, unknown provider state, and separates activity from changes', async t => {
  const f = await fixture(t);
  const tasks = [{ id: 'task-verify', projectId: f.project.id, status: 'ready', execution: { verification: [{ command: 'pnpm test', exitCode: 1, error: 'assertion failed' }] } }];
  await eventFixture(f, { eventId: 'provider-activity', kind: 'agent.response', observedAt: '2026-01-01T00:00:01.000Z', agent: null, sourceType: 'provider', payload: { taskId: 'task-verify' } });
  const model = await buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: f.project, registryTasks: tasks });
  assert.equal(model.project.status.status, 'failed');
  assert.equal(model.tasks[0].verification.status, 'failed');
  assert.equal(model.verification[0].result, 'failed');
  assert.equal(model.agents[0].origin, 'unknown');
  assert.equal(model.changes.length, 0, 'provider activity is not a file change');
});

test('deduplicates events, preserves deterministic pagination, and rejects cross-project records', async t => {
  const f = await fixture(t);
  const agent = createAgentIdentity({ agentId: 'agent-1', providerId: 'codex', origin: 'external', projectIdentity: f.identity });
  const first = await eventFixture(f, { eventId: 'duplicate', kind: 'session.started', observedAt: '2026-01-01T00:00:02.000Z', agent, sourceType: 'external-agent' });
  await eventFixture(f, { eventId: 'earlier', kind: 'file.modified', observedAt: '2026-01-01T00:00:01.000Z', agent, sourceType: 'external-agent', payload: { path: 'src/app.ts', changeType: 'modified' } });
  const log = path.join(f.dataDirectory, 'events', `${f.project.id}.jsonl`);
  await fs.appendFile(log, `${JSON.stringify(first)}\n`);
  const page = await buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: f.project, page: { offset: 0, limit: 1 } });
  assert.equal(page.activity.total, 2);
  assert.equal(page.activity.items.length, 1);
  assert.equal(page.activity.items[0].eventId, 'earlier');
  assert.equal(page.changes[0].path, 'src/app.ts');
  assert.equal(page.agents[0].origin, 'external');
  await fs.appendFile(log, `${JSON.stringify({ ...first, projectId: 'other-project' })}\n`);
  await assert.rejects(() => buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: f.project }), /EVENT_PROJECT_BINDING_MISMATCH|WORKSPACE_EVENT_PROJECT_MISMATCH|EVENT_LOG_TAMPERED/);
});

test('exposes read-only workspace and section routes bound to the registered project', async t => {
  const f = await fixture(t);
  const server = createWorkspaceServer({ dataDirectory: f.dataDirectory, assistantProvider: { configured: false, label: 'Not configured' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${url}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: f.project.name, repositoryPath: f.repositoryRoot }) }).then(response => response.json());
  const workspace = await fetch(`${url}/api/projects/${registration.project.id}/workspace`).then(async response => ({ status: response.status, body: await response.json() }));
  assert.equal(workspace.status, 200);
  assert.equal(workspace.body.workspace.schema, 'EC-ARCHAITECT-PROJECT-WORKSPACE-READ-MODEL-V1');
  const tasks = await fetch(`${url}/api/projects/${registration.project.id}/workspace/tasks`).then(response => response.json());
  assert.deepEqual(tasks.tasks, []);
  const profile = await fetch(`${url}/api/projects/${registration.project.id}/workspace/profile`).then(async response => ({ status: response.status, body: await response.json() }));
  assert.equal(profile.status, 200);
  assert.equal(profile.body.profile.status, 'UNAVAILABLE');
  assert.match(profile.body.profile.projectIdentityDigest, /^[a-f0-9]{64}$/);
  const impact = await fetch(`${url}/api/projects/${registration.project.id}/workspace/impact?taskId=missing`).then(response => response.json());
  assert.deepEqual(impact.impact.roots, []);
  assert.equal(impact.impact.regressionVerificationRequired, true);
  const architecture = await fetch(`${url}/api/projects/${registration.project.id}/workspace/architecture`).then(async response => ({ status: response.status, body: await response.json() }));
  assert.equal(architecture.status, 200);
  assert.equal(architecture.body.architecture.schema, 'EC-ARCHAITECT-ARCHITECTURE-INTELLIGENCE-V1');
  assert.equal(architecture.body.architecture.projectIdentity.projectId, registration.project.id);
  const history = await fetch(`${url}/api/projects/${registration.project.id}/workspace/execution-history?limit=1`).then(response => response.json());
  assert.deepEqual(history.executionHistory, []);
  const missing = await fetch(`${url}/api/projects/not-a-project/workspace`);
  assert.equal(missing.status, 404);
});

test('projects persisted planning records with explicit unavailable states and isolation', async t => {
  const f = await fixture(t);
  const lifecycle = new ProjectLifecycleStore(f.dataDirectory, f.identity);
  await lifecycle.create({ intent: 'new', objective: 'Build a planning experience' });
  const requirements = new RequirementsStore(f.dataDirectory, f.identity);
  await requirements.upsert({ requirementId: 'REQ-1', classification: 'functional', text: 'Show planning state', acceptanceCriteria: ['Workspace renders the state'], status: 'proposed', evidence: [{ reference: 'spec:1', kind: 'document', status: 'CURRENT' }] });
  const model = await buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: f.project });
  assert.equal(model.lifecycle.status, 'CURRENT');
  assert.equal(model.lifecycle.record.projectId, f.project.id);
  assert.equal(model.requirements.status, 'CURRENT');
  assert.equal(model.requirements.record.requirements[0].requirementId, 'REQ-1');
  assert.equal(model.architectureDecisions.status, 'UNAVAILABLE');
  assert.equal(model.engineeringPlans.status, 'UNAVAILABLE');
  assert.equal(model.planningFreshness.status, 'PARTIAL');
  const other = { ...f.project, id: 'project-two', name: 'Project Two' };
  const otherModel = await buildProjectWorkspace({ dataDirectory: f.dataDirectory, project: other });
  assert.equal(otherModel.lifecycle.status, 'UNAVAILABLE');
  assert.equal(otherModel.requirements.status, 'UNAVAILABLE');
});

test('serves planning sections as read-only projections', async t => {
  const f = await fixture(t);
  const server = createWorkspaceServer({ dataDirectory: f.dataDirectory, assistantProvider: { configured: false, label: 'Not configured' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${url}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: f.project.name, repositoryPath: f.repositoryRoot }) }).then(response => response.json());
  const result = await fetch(`${url}/api/projects/${registration.project.id}/workspace/planning`).then(response => response.json());
  assert.equal(result.lifecycle.status, 'UNAVAILABLE');
  assert.equal(result.lifecycle.record, null);
  assert.deepEqual(result.lifecycle.diagnostics, ['NO_PERSISTED_RECORD']);
  assert.equal(result.requirements.status, 'UNAVAILABLE');
  assert.equal(result.architectureDecisions.status, 'UNAVAILABLE');
  assert.equal(result.engineeringPlans.status, 'UNAVAILABLE');
  assert.equal(result.planningFreshness.status, 'PARTIAL');
  assert.equal(result.engineeringPlans.record?.approvals?.length ?? 0, 0);
});

test('execution admission endpoint derives authority server-side and returns a read-only decision', async t => {
  const f = await fixture(t);
  const server = createWorkspaceServer({ dataDirectory: f.dataDirectory,
    assistantProvider: { configured: false, label: 'Not configured' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const registration = await fetch(`${base}/api/projects`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: f.project.name,
      repositoryPath: f.repositoryRoot }) }).then(response => response.json());
  const route = `${base}/api/projects/${registration.project.id}/execution-admission`;
  const forged = await fetch(route, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ planId: 'plan-1', planRevision: 1, planDigest: 'a'.repeat(64),
      taskId: 'task-1', scheduleId: 'schedule-1', providerId: 'codex', role: 'OWNER' }) });
  assert.equal(forged.status, 403);
  assert.equal((await forged.json()).code, 'REQUEST_AUTHORITY_FIELDS_REJECTED');
  const response = await fetch(route, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ planId: 'plan-1', planRevision: 1, planDigest: 'a'.repeat(64),
      taskId: 'task-1', scheduleId: 'schedule-1', providerId: 'codex' }) });
  assert.equal(response.status, 200);
  const { admission } = await response.json();
  assert.equal(admission.decision, 'REJECTED');
  assert(admission.reasonCodes.includes('AUTHORITATIVE_STATE_UNAVAILABLE'));
  assert.equal(admission.executionAuthorization, 'not-granted');
  assert.equal(admission.providerDispatch, 'disabled');
});

test('plan projection fails closed on a legacy claim without SA-01 evidence or with unavailable SA-01', () => {
  const plan = { planId: 'historical-plan', planRevision: 1, planDigest: 'a'.repeat(64), planStatus: 'proposed' };
  const registry = { projectId: 'fixture', projectIdentityDigest: 'b'.repeat(64), canonicalRepositoryRoot: '/fixture',
    revision: 1, integrityDigest: 'c'.repeat(64), plans: [plan], approvals: [{ ...plan, approvalId: 'legacy' }] };
  const view = { sequence: 0, events: [] };
  const conflicted = projectPlanApprovals(registry, view);
  assert.equal(conflicted.approvalProjection.decisions[0].status, 'CONFLICT');
  assert.deepEqual(conflicted.approvals, []);
  const unavailable = projectPlanApprovals(registry, null);
  assert.equal(unavailable.approvalProjection.decisions[0].status, 'UNAVAILABLE');
  assert.deepEqual(unavailable.approvals, []);
  assert.equal(registry.approvals[0].approvalId, 'legacy');
  assert.equal(projectPlanApprovals({ ...registry, approvals: [] }, view).approvalProjection.decisions[0].status, 'PENDING');
});

test('historical attempts remain separate from source validity, private material and acceptance', async () => {
  const { projectTaskReview } = await import('../src/workspace-read-models.mjs');
  const review = projectTaskReview({ projectId: 'local', approval: { eventId: 'history' }, decision: 'APPROVED',
    task: { id: 'example', dependencies: [], requirementIds: ['r1'] },
    plan: { planId: 'plan', authorizedImplementationScope: { files: ['app.js', '.env'], verificationCommands: ['node --test'] } },
    evidence: { status: 'AVAILABLE', attempts: ['FAILED','PASSED'].map(outcome => ({ outcome, snapshot: 'STALE',
      commands: [{ requested: 'node --test /private/path', exitCode: outcome === 'PASSED' ? 0 : 1, output: 'sensitive' }],
      changes: { changedPaths: ['app.js', 'credentials.json'], unauthorizedPaths: ['credentials.json'], added: [], modified: ['app.js'], deletions: [], preExistingChangedPaths: [], preExistingUnchangedPaths: [] } })) } });
  assert.deepEqual(review.attempts.map(item => item.outcome), ['FAILED', 'PASSED']);
  assert(review.attempts.every(item => item.scope === 'OUT_OF_SCOPE' && item.snapshot === 'STALE'));
  assert.doesNotMatch(JSON.stringify(review), /credentials.json|sensitive|private\/path|\.env/);
  assert.equal(review.acceptance, 'BLOCKED');
  assert.equal(review.trustedProofEligible, false);
  assert.match(review.nextAction, /unexpected/);
});

test('a historical link cannot replace a fresh project review when preparing a correction', async () => {
  const { requireCurrentFeedback } = await import('../src/delivery-feedback-contracts.mjs');
  const source = { requestId: 'feedback', feedbackDigest: 'a'.repeat(64), reviewDigest: 'b'.repeat(64),
    requirementId: 'R1', taskId: 'task', planId: 'plan', planRevision: 1, planDigest: 'c'.repeat(64) };
  const entry = { ...source, current: true, reviewedDigest: source.reviewDigest };
  const review = { ...source, decision: 'APPROVED', profileDigest: 'd'.repeat(64), feedbackEligible: true,
    requirementIds: ['R1'], feedback: [entry] };
  assert.equal(requireCurrentFeedback(review, source), entry);
  for (const substitution of [{ planRevision: 2 }, { taskId: 'other' }, { decision: 'SUPERSEDED' },
    { profileDigest: null }, { requirementIds: [] }, { feedback: [{ ...entry, current: false }] },
    { feedback: [{ ...entry, replacedBy: 'other' }] }]) {
    assert.throws(() => requireCurrentFeedback({ ...review, ...substitution }, source), /FEEDBACK_REVIEW_STALE/);
  }
});
