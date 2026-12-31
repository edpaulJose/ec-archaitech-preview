import { AuthorizationRepository } from '../src/authorization/authorization-repository.mjs';
import { approvalOperations, scopeDigest } from '../src/authorization/approval-lifecycle.mjs';
import { membershipOperations, ProjectMembershipRegistry } from '../src/authorization/project-membership.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { resolveLocalSessionIdentity } from '../src/authorization/human-identity.mjs';
import { EngineeringPlanStore, createApprovalEnvelope, validatePlan, generateBoundedEngineeringPlan, PLAN_ENVELOPE_V2,
  PROPOSED_CONFIRMATION_SCHEMA, approvedTaskContext, taskExecutionReadiness } from '../src/engineering-plan-approval.mjs';
import { createWorkspaceServer } from '../src/server.mjs';

test('bounded planning derives only repository-backed scope and declared verification commands', async t => {
  const f = await fixture(t);
  const generated = await generateBoundedEngineeringPlan({ project: f.project, objective: 'Improve greeting parsing', scan: { totalFilesObserved: 2, technologies: { frameworks: [], languages: [] } }, context: { files: [
    { path: 'src/greeting.mjs', content: 'export function parseGreeting(input) {}' },
    { path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/*.test.mjs' } }) },
  ], relationships: [], selection: {} } });
  assert(generated.authorizedImplementationScope.files.includes('src/greeting.mjs'));
  assert(generated.authorizedImplementationScope.verificationCommands.includes('npm run test'));
  assert(generated.repositoryFindings.some(item => item.path === 'src/greeting.mjs' && item.status === 'POTENTIALLY_AFFECTED'));
  assert.equal(generated.verificationStrategy[0].result, 'NOT_RUN');
  assert.deepEqual(generated.unresolvedPlanningItems, []);
  const changed = { ...generated, verificationStrategy: [{ ...generated.verificationStrategy[0], command: 'npm run lint' }] };
  assert.throws(() => validatePlan(changed, f.identity), /PLAN_INTEGRITY_INVALID/);
  const store = new EngineeringPlanStore(f.data, f.identity);
  const persisted = await store.publish(generated);
  const reread = (await new EngineeringPlanStore(f.data, f.identity).read()).plans[0];
  assert.deepEqual(reread.repositoryFindings, generated.repositoryFindings);
  assert.deepEqual(reread.verificationStrategy, generated.verificationStrategy);
  assert.deepEqual(reread.unresolvedPlanningItems, []);
  assert.equal(reread.planDigest, persisted.planDigest);
  const tampered = { ...reread, verificationStrategy: [{ ...reread.verificationStrategy[0], command: 'npm run lint' }] };
  assert.throws(() => validatePlan(tampered, f.identity), /PLAN_INTEGRITY_INVALID/);
  for (const changed of [
    { ...reread, repositoryFindings: reread.repositoryFindings.map(item => ({ ...item, rationale: 'Changed rationale' })) },
    { ...reread, unresolvedPlanningItems: ['A required scope item remains unresolved'] },
  ]) assert.throws(() => validatePlan(changed, f.identity), /PLAN_INTEGRITY_INVALID/);
});

test('registered objective schedules only the exact approved dependent plan', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.project.repositoryPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(f.project.repositoryPath, 'src', 'error-messages.mjs'), 'export function errorMessage(error) { return String(error); }\n');
  await fs.writeFile(path.join(f.project.repositoryPath, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body) => { const response = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const onboard = await post('/api/projects/onboard', { name: 'Disposable planning', repositoryPath: f.project.repositoryPath });
  assert.equal(onboard.status, 201);
  const projectId = onboard.body.project.id;
  const prefix = `/api/projects/${projectId}`;
  const tasks = [
    { id: 'DISCOVER', objective: 'Document existing behavior', dependencies: [], acceptanceCriteria: ['Behavior documented'], verificationRequirements: [], requiredApproval: true },
    { id: 'CHANGE', objective: 'Plan the bounded change', dependencies: ['DISCOVER'], acceptanceCriteria: ['Plan reviewed'], verificationRequirements: [], requiredApproval: true },
  ];
  assert.equal((await post(`${prefix}/engineering/plan/register`, { objective: 'Improve error messages', expectedScanAt: 'stale', expectedRevision: 0, tasks })).status, 409);
  const confirmed = await completeGuidedRequirements(base, projectId, 'Improve error messages', post);
  const registered = await post(`${prefix}/engineering/plan/register`, { objective: 'Improve error messages', expectedScanAt: onboard.body.project.lastScanAt, expectedRevision: 0, discoverySessionId: confirmed.sessionId, confirmedRequirementsRevision: confirmed.confirmedRequirementsRevision, tasks });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const saved = registered.body.plan;
  assert(saved.authorizedImplementationScope.files.includes('src/error-messages.mjs'));
  assert(saved.authorizedImplementationScope.verificationCommands.includes('npm run test'));
  assert.deepEqual(saved.unresolvedPlanningItems, []);
  const schedulePath = `${prefix}/engineering-plans/${saved.planId}/schedule`;
  const binding = { planRevision: 1, planDigest: saved.planDigest, expectedRegistryRevision: 1 };
  assert.equal((await post(schedulePath, binding)).status, 403);
  assert.equal((await post(`${prefix}/engineering-plans/${saved.planId}/approve`, { planRevision: 1, role: 'OWNER' })).status, 403);
  assert.equal((await post(`${prefix}/engineering-plans/${saved.planId}/approve`, { planRevision: 1, planDigest: '0'.repeat(64), authorizedImplementationScope: saved.authorizedImplementationScope })).status, 409);
  assert.equal((await post(`${prefix}/engineering-plans/${saved.planId}/approve`, { planRevision: 1, authorizedImplementationScope: { files: ['outside'], tasks: ['DISCOVER', 'CHANGE'], verificationCommands: [] } })).status, 409);
  const approval = await post(`${prefix}/engineering-plans/${saved.planId}/approve`, { planRevision: 1, authorizedImplementationScope: saved.authorizedImplementationScope, explicitExclusions: saved.explicitExclusions });
  assert.equal(approval.status, 200, JSON.stringify(approval.body));
  assert.equal((await post(`${prefix}/engineering-plans/${saved.planId}/approve`, { planRevision: 1, authorizedImplementationScope: saved.authorizedImplementationScope })).status, 409);
  const first = await post(schedulePath, binding);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.deepEqual(first.body.schedule.tasks[1].dependencies, ['DISCOVER']);
  const scheduledTasks = await fetch(`${base}${prefix}/workspace/tasks`).then(response => response.json());
  assert.deepEqual(scheduledTasks.tasks, [], 'legacy runtime task records stay separate');
  assert.equal(scheduledTasks.taskSchedule.status, 'CURRENT');
  assert.deepEqual(scheduledTasks.taskSchedule.schedule.tasks.map(task => task.taskId), ['DISCOVER', 'CHANGE']);
  assert.deepEqual(scheduledTasks.taskSchedule.readyTaskIds, ['DISCOVER']);
  assert.deepEqual(scheduledTasks.taskSchedule.schedule.tasks[1].dependencies, ['DISCOVER']);
  assert.equal((await post(schedulePath, binding)).status, 200);
  assert.equal((await post(schedulePath, { ...binding, planDigest: '0'.repeat(64) })).status, 409);
  assert.equal((await post(schedulePath, { ...binding, expectedRegistryRevision: 0 })).status, 409);
  const requirementRegistry = await fetch(`${base}${prefix}/requirements`).then(response => response.json());
  const linkedRequirement = requirementRegistry.requirements.requirements.find(item => item.requirementId === confirmed.requirementIds[0]);
  const changedRequirement = await post(`${prefix}/requirements`, { ...linkedRequirement, text: `${linkedRequirement.text}\nMaterial behavior change`, expectedRevision: requirementRegistry.requirements.revision });
  assert.equal(changedRequirement.status, 200);
  assert.equal((await post(schedulePath, binding)).status, 409, 'a plan cannot be scheduled after its confirmed requirements revision changes');
  const otherRepository = path.join(f.root, 'other-repo'); await fs.mkdir(otherRepository);
  const other = await post('/api/projects/onboard', { name: 'Another disposable project', repositoryPath: otherRepository });
  assert.equal(other.status, 201);
  assert.notEqual((await post(`/api/projects/${other.body.project.id}/engineering-plans/${saved.planId}/schedule`, binding)).status, 201);
  const otherTasks = await fetch(`${base}/api/projects/${other.body.project.id}/workspace/tasks`).then(response => response.json());
  assert.equal(otherTasks.taskSchedule.status, 'NOT_STARTED');
  assert.equal((await post(`${prefix}/agent/runtime/${crypto.randomUUID()}/execute`, {})).status, 404);
  const store = new (await import('../src/task-orchestration.mjs')).TaskOrchestrationStore(f.data, await createProjectIdentity({ ...f.project, id: projectId }));
  assert.deepEqual(await store.ready(first.body.schedule.scheduleId), ['DISCOVER']);
  const beforeRestart = await fetch(`${base}${prefix}/workspace`).then(async response => ({ status: response.status, body: await response.json() }));
  assert.equal(beforeRestart.status, 200, JSON.stringify(beforeRestart.body));
  const beforeWorkspace = beforeRestart.body.workspace;
  assert.equal(beforeWorkspace.planning.taskSchedule.status, 'CURRENT');
  assert.deepEqual(beforeWorkspace.planning.taskSchedule.readyTaskIds, ['DISCOVER']);
  assert.equal(beforeWorkspace.planning.plans.record.approvalProjection.decisions[0].status, 'APPROVED');
  await new Promise(resolve => server.close(resolve));
  const recoveredServer = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => recoveredServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => recoveredServer.close(resolve)));
  const recovered = await fetch(`http://127.0.0.1:${recoveredServer.address().port}${prefix}/workspace`).then(response => response.json());
  assert.equal(recovered.workspace.planning.taskSchedule.status, 'CURRENT');
  assert.deepEqual(recovered.workspace.planning.taskSchedule.readyTaskIds, ['DISCOVER']);
  const recoveredTasks = await fetch(`http://127.0.0.1:${recoveredServer.address().port}${prefix}/workspace/tasks`).then(response => response.json());
  assert.deepEqual(recoveredTasks.taskSchedule.schedule.tasks.map(task => task.taskId), ['DISCOVER', 'CHANGE']);
  assert.equal(recovered.workspace.planning.plans.record.approvalProjection.decisions[0].status, 'APPROVED');
  const recoveredBase = `http://127.0.0.1:${recoveredServer.address().port}`;
  const postRecovered = async (route, body) => { const response = await fetch(`${recoveredBase}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() }; };
  const identity = await createProjectIdentity({ ...f.project, id: projectId });
  const repository = new AuthorizationRepository({ dataDirectory: f.data, operations: { ...membershipOperations, ...approvalOperations } });
  const membership = new ProjectMembershipRegistry({ repository, projectId, installationId: 'local-workspace', repositoryRoot: identity.repositoryRoot, repositoryIdentity: identity.repositoryRoot, projectIdentityDigest: identity.identityDigest });
  const ownerIdentityDigest = Object.keys((await membership.read()).members)[0];
  assert.match(ownerIdentityDigest, /^[a-f0-9]{64}$/);
  const leased = await store.acquire(first.body.schedule.scheduleId, 'DISCOVER', { ownerId: ownerIdentityDigest });
  const admissionResponse = await fetch(`${recoveredBase}${prefix}/execution-admission`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planId: saved.planId,
      planRevision: saved.planRevision, planDigest: saved.planDigest, taskId: 'DISCOVER',
      scheduleId: first.body.schedule.scheduleId, leaseId: leased.lease.leaseId, providerId: 'codex' }) });
  assert.equal(admissionResponse.status, 200);
  const { admission } = await admissionResponse.json();
  assert.equal(admission.decision, 'REJECTED');
  assert.equal(admission.conditions.lease, 'VERIFIED', 'server binds the active lease to its derived local session identity');
  assert(!admission.reasonCodes.includes('TASK_LEASE_MISSING'));
  assert(!admission.reasonCodes.includes('TASK_LEASE_OWNER_MISMATCH'));
  assert(admission.reasonCodes.includes('PROVIDER_UNQUALIFIED'));
  assert(admission.reasonCodes.includes('SANDBOX_UNQUALIFIED'));
  assert(admission.reasonCodes.includes('WORKSPACE_NOT_PREPARED'));
  assert(admission.reasonCodes.includes('PLAN_EXECUTION_EXCLUDED'));
  assert(admission.nextActions.some(action => /operating-system containment qualification/i.test(action)));
  assert.equal(admission.executionAuthorization, 'not-granted');
  assert.equal(admission.providerDispatch, 'disabled');
  await membership.revoke(ownerIdentityDigest);
  const revoked = await fetch(`http://127.0.0.1:${recoveredServer.address().port}${schedulePath}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(binding) });
  assert.equal(revoked.status, 403);
  const admissionPayload = { planId: saved.planId, planRevision: saved.planRevision, planDigest: saved.planDigest,
    taskId: 'DISCOVER', scheduleId: first.body.schedule.scheduleId, leaseId: leased.lease.leaseId, providerId: 'codex' };
  const revokedAdmission = await postRecovered(`${prefix}/execution-admission`, admissionPayload);
  assert.equal(revokedAdmission.body.admission.decision, 'REJECTED');
  assert(revokedAdmission.body.admission.reasonCodes.includes('PROJECT_MEMBERSHIP_INVALID'));
  const membershipView = await membership.read();
  await repository.transact({ kind: 'project', installationId: 'local-workspace', projectId,
    repositoryRoot: identity.repositoryRoot, repositoryIdentity: identity.repositoryRoot,
    projectIdentityDigest: identity.identityDigest }, ({ current }) => ({
    requestId: `test-owner-reenrollment-${crypto.randomUUID()}`, expectedSequence: current.sequence,
    type: 'membership-set', payload: { member: { identityDigest: ownerIdentityDigest,
      sessionId: 'workspace-local-session', role: 'OWNER' } },
  }));
  assert.equal(membershipView.members[ownerIdentityDigest], undefined);
  const reenrolledAdmission = await postRecovered(`${prefix}/execution-admission`, admissionPayload);
  assert.equal(reenrolledAdmission.body.admission.decision, 'REJECTED');
  assert(reenrolledAdmission.body.admission.reasonCodes.includes('PLAN_NOT_APPROVED'),
    'legacy local approval cannot be reused across a membership revocation and reenrollment');
  const revisedResponse = await fetch(`${recoveredBase}/api/projects/${projectId}/engineering-plans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...saved, objective: 'Change the approved objective and its implementation requirements.' }) });
  const revised = { status: revisedResponse.status, body: await revisedResponse.json() };
  assert.equal(revised.status, 201, JSON.stringify(revised.body));
  assert.equal(revised.body.plan.planRevision, 2);
  assert.notEqual(revised.body.plan.planDigest, saved.planDigest);
  const amendedWorkspace = await fetch(`${recoveredBase}${prefix}/workspace`).then(response => response.json());
  const amendedDecision = amendedWorkspace.workspace.planning.plans.record.approvalProjection.decisions.find(item => item.planId === saved.planId && item.planRevision === 2);
  assert.equal(amendedDecision.status, 'PENDING');
  const supersededTasks = await fetch(`${recoveredBase}${prefix}/workspace/tasks`).then(response => response.json());
  assert.equal(supersededTasks.taskSchedule.status, 'NOT_STARTED');
  assert.equal(supersededTasks.taskSchedule.schedule, null);
});

async function fixture(t, id = crypto.randomUUID()) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-m10-plan-')), repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath); t.after(() => fs.rm(root, { recursive: true, force: true })); const project = { id, name: 'Plan fixture', repositoryPath }; return { root, data: path.join(root, 'data'), project, identity: await createProjectIdentity(project) }; }
async function completeGuidedRequirements(base, projectId, objective, post) {
  const prefix = `/api/projects/${projectId}`, get = async route => { const response = await fetch(`${base}${route}`); return { status: response.status, body: await response.json() }; };
  const discovery = await get(`${prefix}/guided-discovery`), started = await post(`${prefix}/guided-discovery`, { intent: 'improve', objective, expectedRevision: discovery.body.discovery.revision });
  assert([200, 201].includes(started.status), JSON.stringify(started.body)); let record = started.body.discovery, session = started.body.session;
  for (const item of session.questions.filter(question => question.resolution === 'open')) {
    const answered = await post(`${prefix}/guided-discovery/${session.sessionId}/answer`, { questionId: item.questionId, response: 'Keep existing behavior compatible and expose the outcome to the user.', expectedRevision: record.revision });
    assert.equal(answered.status, 200, JSON.stringify(answered.body)); record = answered.body.discovery; session = answered.body.session;
  }
  const requirements = await get(`${prefix}/requirements`), drafted = await post(`${prefix}/guided-discovery/${session.sessionId}/requirements`, { expectedRevision: record.revision, expectedRequirementsRevision: requirements.body.requirements.revision });
  assert.equal(drafted.status, 200, JSON.stringify(drafted.body)); record = drafted.body.discovery; session = drafted.body.session;
  const confirmed = await post(`${prefix}/guided-discovery/${session.sessionId}/confirm`, { requirementsRevision: session.requirementsRevision, expectedRevision: record.revision });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body)); return confirmed.body.session;
}
const plan = (id = crypto.randomUUID(), overrides = {}) => ({ planId: id, objective: 'Implement bounded planning capability', requirementIds: ['REQ-1'], architectureDecisionIds: [], tasks: [{ id: 'TASK-1', objective: 'Implement capability', dependencies: [], acceptanceCriteria: ['Behavior is verified'], verificationRequirements: ['node --check src/example.mjs'], requiredApproval: true }], authorizedImplementationScope: { files: ['src/example.mjs'], tasks: ['TASK-1'], verificationCommands: ['node --check src/example.mjs'] }, explicitExclusions: ['provider execution', 'Developer execution', 'deployment'], permittedRoutineActions: ['bounded local tests'], risks: ['Evidence may become stale'], assumptions: ['Repository is available'], deliveryCriteria: ['Independent verification passes'], verificationRequirements: ['node --check src/example.mjs'], ...overrides });
const canonical = value => JSON.stringify(Array.isArray(value) ? value.map(item => JSON.parse(canonical(item))) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(canonical(value[key]))])) : value);
const digest = value => crypto.createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const expectedDigest = value => digest(Object.fromEntries(Object.entries(value).filter(([key]) =>
  !['planDigest', 'approval', 'createdAt', 'updatedAt', 'planStatus'].includes(key))));
const ids = Array.from({ length: 6 }, (_, index) => `A1P-0${index + 1}`);
const bindings = ['challengeId', 'exclusionsDigest', 'expiresAt', 'intentDigest', 'intentType',
  'membershipRevision', 'planDigest', 'planId', 'planRevision', 'principalId', 'projectId',
  'scopeDigest', 'sessionId'];
const criteria = Array.from({ length: 14 }, (_, index) => ({
  id: `AC-${String(index + 1).padStart(2, '0')}`, text: `Security criterion ${index + 1} must pass.`,
}));
const v2Plan = (overrides = {}) => ({
  schema: PLAN_ENVELOPE_V2, planId: 'A1-PLAN-01',
  title: 'Project-bound human intent confirmation qualification',
  objective: 'Specify non-executing confirmation for an authenticated project OWNER.',
  proposedConfirmationContract: { schema: PROPOSED_CONFIRMATION_SCHEMA,
    contractId: 'EC-HUMAN-INTENT-CONFIRMATION-V1', status: 'PROPOSED_NOT_IMPLEMENTED',
    intentTypes: ['PLAN_APPROVAL', 'QUALIFICATION_ONLY'], requiredBindings: bindings,
    securityAcceptanceCriteria: criteria },
  tasks: ids.map((id, index) => ({ id, title: `Package ${index + 1}`,
    objective: `Define package ${index + 1}`, scope: `Bounded package ${index + 1}`,
    dependencies: index ? [ids[index - 1]] : [],
    acceptanceCriteria: [`Package ${index + 1} is independently verified.`],
    verificationRequirements: [], requiredApproval: true })),
  authorizedImplementationScope: { files: [], tasks: ids, verificationCommands: [] },
  explicitExclusions: ['provider execution', 'Developer execution', 'deployment', 'execution grants'],
  ...overrides,
});

test('WP10-04 persists project-bound plans and deterministic task graph', async t => { const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity), saved = await store.publish(plan(), { expectedRevision: 0 }); assert.equal(saved.planRevision, 1); assert.match(saved.planDigest, /^[a-f0-9]{64}$/); assert.equal(saved.executionAuthorization, 'not-granted'); validatePlan(saved, f.identity); assert.equal((await new EngineeringPlanStore(f.data, f.identity).read()).plans.length, 1); });
test('WP10-04 rejects dependency cycles and preserves immutable revisions', async t => { const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity), id = crypto.randomUUID(); await assert.rejects(() => store.publish(plan(id, { tasks: [{ id: 'A', objective: 'A', dependencies: ['B'], acceptanceCriteria: ['A'] }, { id: 'B', objective: 'B', dependencies: ['A'], acceptanceCriteria: ['B'] }] })), /ENGINEERING_TASK_DEPENDENCY_CYCLE/); const first = await store.publish(plan(id), { expectedRevision: 0 }); const second = await store.publish(plan(id, { objective: 'Amended plan' }), { expectedRevision: 1 }); assert.equal(first.planRevision, 1); assert.equal(second.planRevision, 2); assert.equal((await store.read()).plans.length, 2); assert.equal((await store.read()).plans[0].planStatus, 'superseded'); });
test('the plan store cannot persist approvals and the legacy envelope still validates exact scope', async t => {
  const f = await fixture(t);
  const store = new EngineeringPlanStore(f.data, f.identity);
  const saved = await store.publish(plan());
  const envelope = createApprovalEnvelope(saved, { approvedBy: 'fixture' }, f.identity);
  assert.equal(envelope.planDigest, saved.planDigest);
  assert.equal(envelope.executionAuthorization, 'not-granted');
  assert.throws(() => createApprovalEnvelope(saved, { approvedBy: 'fixture',
    authorizedImplementationScope: { ...saved.authorizedImplementationScope, files: ['src/other.mjs'] },
  }, f.identity), /PLAN_APPROVAL_SCOPE_MISMATCH/);
  assert.equal(typeof store.approve, 'undefined');
  assert.equal((await store.read()).revision, 1);
  assert.deepEqual((await store.read()).approvals, []);
});

test('material repository scope and verification evidence are digest-bound and required for approval', async t => {
  const f = await fixture(t);
  const generated = await generateBoundedEngineeringPlan({ project: f.project, objective: 'Improve error messages', scan: {}, context: { files: [
    { path: 'src/error-messages.mjs', content: 'export function errorMessage() {}' },
    { path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test' } }) },
  ], relationships: [], selection: {} } });
  const store = new EngineeringPlanStore(f.data, f.identity), saved = await store.publish(generated);
  const incomplete = { ...saved, unresolvedPlanningItems: ['Mandatory scope unresolved'] };
  incomplete.planDigest = expectedDigest(incomplete);
  assert.throws(() => createApprovalEnvelope(incomplete, { approvedBy: 'fixture' }, f.identity), /PLAN_SCOPE_INCOMPLETE/);
  const unsupported = { ...saved, authorizedImplementationScope: { ...saved.authorizedImplementationScope, files: ['src/not-observed.mjs'] }, unresolvedPlanningItems: ['Implementation path is not supported by repository evidence: src/not-observed.mjs'] };
  unsupported.planDigest = expectedDigest(unsupported);
  assert.throws(() => createApprovalEnvelope(unsupported, { approvedBy: 'fixture' }, f.identity), /PLAN_SCOPE_INCOMPLETE/);
  const changed = { ...saved, repositoryFindings: saved.repositoryFindings.map(item => item.path === 'src/error-messages.mjs' ? { ...item, status: 'CONTEXT_ONLY' } : item) };
  assert.throws(() => validatePlan(changed, f.identity), /PLAN_INTEGRITY_INVALID/);
});

test('legacy approval lifecycle rejects empty mandatory scope and verification', async t => {
  const f = await fixture(t), server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const onboard = await fetch(`${base}/api/projects/onboard`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Incomplete plan', repositoryPath: f.project.repositoryPath }) });
  const project = (await onboard.json()).project;
  const post = async (route, body) => { const response = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const confirmed = await completeGuidedRequirements(base, project.id, 'Unmatched topic with no checked files', post);
  const registered = await post(`/api/projects/${project.id}/engineering/plan/register`, { objective: 'Unmatched topic with no checked files', expectedScanAt: project.lastScanAt, expectedRevision: 0, discoverySessionId: confirmed.sessionId, confirmedRequirementsRevision: confirmed.confirmedRequirementsRevision });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const saved = registered.body.plan;
  assert(saved.unresolvedPlanningItems.length > 0);
  const approval = await fetch(`${base}/api/projects/${project.id}/engineering-plans/${saved.planId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planRevision: saved.planRevision, planDigest: saved.planDigest, authorizedImplementationScope: saved.authorizedImplementationScope, explicitExclusions: saved.explicitExclusions }) });
  assert.notEqual(approval.status, 200);
});

test('WP10-04 rejects tampered plans', async t => {
  const f = await fixture(t, 'project-a');
  const store = new EngineeringPlanStore(f.data, f.identity);
  await store.publish(plan());
  const file = path.join(f.data, 'engineering-plans', 'project-a.json');
  const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
  persisted.plans[0].objective = 'tampered';
  await fs.writeFile(file, JSON.stringify(persisted));
  await assert.rejects(() => store.read(), /PLAN_REGISTRY_INTEGRITY_INVALID|PLAN_INTEGRITY_INVALID/);
});

test('WP10-04 exposes plan and approval API without execution authority', async t => { const f = await fixture(t), server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve))); const base = `http://127.0.0.1:${server.address().port}`; const onboard = await fetch(`${base}/api/projects/onboard`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Plan API', description: '', repositoryPath: f.identity.repositoryRoot }) }); const project = (await onboard.json()).project; const response = await fetch(`${base}/api/projects/${project.id}/engineering-plans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(plan()) }); assert.equal(response.status, 201); const saved = (await response.json()).plan; const approval = await fetch(`${base}/api/projects/${project.id}/engineering-plans/${saved.planId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvedBy: 'human', authorizedImplementationScope: saved.authorizedImplementationScope, explicitExclusions: saved.explicitExclusions }) }); assert.equal(approval.status, 200); assert.equal((await approval.json()).approval.envelope.executionAuthorization, 'not-granted'); });

test('HTTP approval ignores caller names and rejects foreign session membership', async t => { const f = await fixture(t), server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve))); const base = `http://127.0.0.1:${server.address().port}`; const onboard = await fetch(`${base}/api/projects/onboard`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Membership API', description: '', repositoryPath: f.identity.repositoryRoot }) }); const project = (await onboard.json()).project; const response = await fetch(`${base}/api/projects/${project.id}/engineering-plans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(plan()) }); const saved = (await response.json()).plan; const foreign = { schema: 'EC-ARCHAITECT-LOCAL-SESSION-IDENTITY-V1', sessionId: 'foreign', osUser: (await import('node:os')).userInfo().username, uid: typeof process.getuid === 'function' ? process.getuid() : null, platform: process.platform, assurance: 'LOCAL_OS_SESSION' }; foreign.identityDigest = (await import('node:crypto')).createHash('sha256').update(JSON.stringify(foreign)).digest('hex'); const approval = await fetch(`${base}/api/projects/${project.id}/engineering-plans/${saved.planId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvedBy: 'owner', session: foreign, authorizedImplementationScope: saved.authorizedImplementationScope, explicitExclusions: saved.explicitExclusions }) }); assert.equal(approval.status, 403); });

test('V1 plan digest and persisted schema remain unchanged', async t => {
  const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity);
  const saved = await store.publish(plan(), { expectedRevision: 0 });
  assert.equal(saved.schema, 'EC-ARCHAITECT-ENGINEERING-PLAN-ENVELOPE-V1');
  assert.equal(saved.planDigest, expectedDigest(saved));
  const reread = await new EngineeringPlanStore(f.data, f.identity).read();
  assert.deepEqual(reread.plans[0], saved);
  assert.equal(reread.schema, 'EC-ARCHAITECT-PLAN-REGISTRY-V1');
  assert.equal(reread.revision, 1);
  // The older V1 validator would reject a V2 envelope before writing it.
  assert.notEqual(PLAN_ENVELOPE_V2, saved.schema);
});

test('V2 persists title, proposed contract, six tasks, five edges and fourteen criteria', async t => {
  const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity);
  const saved = await store.publish(v2Plan(), { expectedRevision: 0 });
  assert.equal(saved.schema, PLAN_ENVELOPE_V2);
  assert.equal(saved.title, 'Project-bound human intent confirmation qualification');
  assert.equal(saved.proposedConfirmationContract.status, 'PROPOSED_NOT_IMPLEMENTED');
  assert.deepEqual(saved.proposedConfirmationContract.intentTypes, ['PLAN_APPROVAL', 'QUALIFICATION_ONLY']);
  assert.equal(saved.proposedConfirmationContract.securityAcceptanceCriteria.length, 14);
  assert.deepEqual(saved.tasks.map(task => task.id), ids);
  assert.equal(saved.tasks.reduce((count, task) => count + task.dependencies.length, 0), 5);
  assert.equal(saved.planDigest, expectedDigest(saved));
  const restarted = new EngineeringPlanStore(f.data, f.identity);
  assert.deepEqual((await restarted.read()).plans[0], saved);
  assert.equal((await restarted.read()).approvals.length, 0);
  assert.equal(saved.executionAuthorization, 'not-granted');
  assert.equal(saved.providerAuthorization, 'not-granted');
  assert.equal(saved.developerAuthorization, 'not-granted');
  assert.equal(saved.deploymentAuthorization, 'not-granted');
});

test('V2 digest binds title and every proposed contract field', async t => {
  const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity);
  const saved = await store.publish(v2Plan());
  const changed = [
    copy => { copy.title += ' changed'; },
    copy => { copy.proposedConfirmationContract.schema += '-changed'; },
    copy => { copy.proposedConfirmationContract.contractId += '-changed'; },
    copy => { copy.proposedConfirmationContract.status += '-changed'; },
    copy => { copy.proposedConfirmationContract.intentTypes[0] = 'changed'; },
    copy => { copy.proposedConfirmationContract.requiredBindings[0] = 'changed'; },
    copy => { copy.proposedConfirmationContract.securityAcceptanceCriteria[0].text += ' changed'; },
    copy => { copy.tasks[0].scope += ' changed'; },
    copy => { copy.tasks[1].dependencies = []; },
  ];
  for (const mutate of changed) {
    const copy = structuredClone(saved); mutate(copy);
    assert.notEqual(expectedDigest(copy), saved.planDigest);
    assert.throws(() => validatePlan(copy, f.identity), /PLAN_V2_|PLAN_INTEGRITY_INVALID/);
  }
});

test('V2 rejects unknown, incomplete, malformed and duplicate metadata', async t => {
  const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity);
  const variants = [
    input => { input.unknown = true; },
    input => { delete input.title; },
    input => { delete input.proposedConfirmationContract.requiredBindings; },
    input => { input.proposedConfirmationContract.unknown = true; },
    input => { input.proposedConfirmationContract.intentTypes.push('PLAN_APPROVAL'); },
    input => { input.proposedConfirmationContract.requiredBindings[1] = 'challengeId'; },
    input => { input.proposedConfirmationContract.securityAcceptanceCriteria[1].id = 'AC-01'; },
    input => { input.proposedConfirmationContract.securityAcceptanceCriteria.pop(); },
    input => { input.tasks[1].id = 'A1P-01'; },
    input => { input.tasks[1].dependencies = []; },
    input => { delete input.tasks[2]; },
    input => { input.tasks[0].title = 123; },
    input => { input.proposedConfirmationContract.status = 'IMPLEMENTED'; },
  ];
  for (const mutate of variants) {
    const input = structuredClone(v2Plan()); mutate(input);
    await assert.rejects(() => store.publish(input), /PLAN_V2_|ENGINEERING_TASK_/);
    assert.equal((await store.read()).revision, 0);
  }
  const unversioned = structuredClone(v2Plan());
  delete unversioned.schema;
  await assert.rejects(() => store.publish(unversioned), /PLAN_V2_SCHEMA_REQUIRED/);
  await assert.rejects(() => store.publish(plan('A1-PLAN-01')), /PLAN_V2_SCHEMA_REQUIRED/);
});

test('V2 rejects duplicate identifiers before normalization without changing the registry', async t => {
  const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity);
  const cases = [
    ['REQUIREMENT_IDS', input => { input.requirementIds = ['REQ-1', 'REQ-1']; }],
    ['ARCHITECTURE_DECISION_IDS', input => { input.architectureDecisionIds = ['ADR-1', 'ADR-1']; }],
    ['AUTHORIZED_FILES', input => { input.authorizedImplementationScope.files = ['src/a.mjs', 'src/a.mjs']; }],
    ['AUTHORIZED_TASK_IDS', input => { input.authorizedImplementationScope.tasks.push('A1P-01'); }],
    ['AUTHORIZED_VERIFICATION_COMMANDS', input => { input.authorizedImplementationScope.verificationCommands = ['node --check src/a.mjs', 'node --check src/a.mjs']; }],
    ['EXPLICIT_EXCLUSIONS', input => { input.explicitExclusions.push('deployment'); }],
    ['PERMITTED_ROUTINE_ACTIONS', input => { input.permittedRoutineActions = ['review', 'review']; }],
    ['RISKS', input => { input.risks = ['risk', 'risk']; }],
    ['ASSUMPTIONS', input => { input.assumptions = ['assumption', 'assumption']; }],
    ['DELIVERY_CRITERIA', input => { input.deliveryCriteria = ['verified', 'verified']; }],
    ['VERIFICATION_REQUIREMENTS', input => { input.verificationRequirements = ['node --test', 'node --test']; }],
  ];
  for (const [field, modify] of cases) {
    const input = structuredClone(v2Plan()); modify(input);
    await assert.rejects(() => store.publish(input, { expectedRevision: 0 }),
      error => error.code === `PLAN_V2_DUPLICATE_${field}`);
    assert.equal((await store.read()).revision, 0);
  }
  await assert.rejects(() => store.publish(v2Plan({ requirementIds: ['REQ-1', 'REQ-2'], architectureDecisionIds: ['ADR-1', 'ADR-2'] }), { expectedRevision: 0 }), /PLAN_ARCHITECTURE_NOT_CURRENT/);
  // Envelope compatibility remains tested without fabricating ADR evidence.
  const valid = v2Plan({ requirementIds: ['REQ-1', 'REQ-2'],
    architectureDecisionIds: [] });
  const saved = await store.publish(valid, { expectedRevision: 0 });
  assert.deepEqual(saved.requirementIds, ['REQ-1', 'REQ-2']);
  assert.deepEqual(saved.authorizedImplementationScope.tasks, ids);
  assert.equal(saved.planDigest, expectedDigest(saved));
  assert.deepEqual((await store.read()).plans[0], saved);
});

test('V2 rejects downgrade, cross-project substitution and stale concurrent writers', async t => {
  const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity);
  const saved = await store.publish(v2Plan(), { expectedRevision: 0 });
  await assert.rejects(() => store.publish(plan('A1-PLAN-01'), { expectedRevision: 1 }), /PLAN_SCHEMA_DOWNGRADE_REJECTED/);
  const other = await fixture(t);
  assert.throws(() => validatePlan(saved, other.identity), /PLAN_PROJECT_BINDING_MISMATCH/);
  const second = new EngineeringPlanStore(f.data, f.identity);
  const attempts = await Promise.allSettled([
    store.publish(v2Plan({ objective: 'Revision two A' }), { expectedRevision: 1 }),
    second.publish(v2Plan({ objective: 'Revision two B' }), { expectedRevision: 1 }),
  ]);
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(item => item.status === 'rejected' && /PLAN_REVISION_CONFLICT/.test(item.reason.message)).length, 1);
  const current = await store.read();
  assert.equal(current.revision, 2);
  assert.equal(current.plans[0].planDigest, saved.planDigest);
  assert.equal(current.plans[0].planStatus, 'superseded');
});

test('interrupted V2 temporary publication leaves prior registry authoritative', async t => {
  const f = await fixture(t), store = new EngineeringPlanStore(f.data, f.identity);
  const first = await store.publish(v2Plan(), { expectedRevision: 0 });
  const file = path.join(f.data, 'engineering-plans', `${f.identity.projectId}.json`);
  const priorBytes = await fs.readFile(file);
  await fs.writeFile(`${file}.tmp-interrupted`, '{"partial":');
  const recovered = await new EngineeringPlanStore(f.data, f.identity).read();
  assert.equal(recovered.revision, 1);
  assert.equal(recovered.plans[0].planDigest, first.planDigest);
  assert.deepEqual(await fs.readFile(file), priorBytes);
});

test('legacy HTTP approval inherits plan exclusions and preserves incomplete historical evidence', async t => {
  const f = await fixture(t);
  const server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const enrolled = await post('/api/projects/onboard', { name: 'Local approval', repositoryPath: f.identity.repositoryRoot });
  assert.equal(enrolled.status, 201);
  const { project } = await enrolled.json();
  const route = `/api/projects/${project.id}/engineering-plans`;
  const oldPlan = (await (await post(route, plan())).json()).plan;
  const repository = new AuthorizationRepository({ dataDirectory: f.data,
    operations: { ...membershipOperations, ...approvalOperations } });
  const binding = { kind: 'project', installationId: 'local-workspace', projectId: project.id,
    repositoryRoot: oldPlan.canonicalRepositoryRoot, repositoryIdentity: oldPlan.canonicalRepositoryRoot,
    projectIdentityDigest: oldPlan.projectIdentityDigest };
  await repository.transact(binding, ({ current }) => ({
    type: 'approval-decision', requestId: 'historical-approval', expectedSequence: current.sequence,
    payload: { record: {
      schema: 'EC-ARCHAITECT-PROJECT-APPROVAL-V1',
      approvalId: 'historical-approval', decision: 'APPROVED', projectId: project.id,
      projectIdentityDigest: oldPlan.projectIdentityDigest, canonicalRepositoryRoot: oldPlan.canonicalRepositoryRoot,
      planId: oldPlan.planId, planRevision: oldPlan.planRevision, planDigest: oldPlan.planDigest,
      scopeDigest: scopeDigest(oldPlan.authorizedImplementationScope), explicitExclusions: [],
      actorIdentityDigest: Object.values(current.state.members)[0].identityDigest,
    } },
  }));
  const historical = (await repository.transact(binding)).view.events.at(-1);
  const saved = (await (await post(route, plan())).json()).plan;
  const response = await post(`${route}/${saved.planId}/approve`, { planRevision: saved.planRevision });
  assert.equal(response.status, 200);
  const { approval } = await response.json();
  assert.deepEqual(approval.envelope.explicitExclusions, saved.explicitExclusions);
  const { view } = await repository.transact(binding);
  assert.deepEqual(view.events[historical.sequence - 1], historical);
  assert.deepEqual(view.state.approvals[approval.envelope.approvalId].explicitExclusions, saved.explicitExclusions);
  const { plans: projected } = await fetch(base + route).then(result => result.json());
  const incomplete = projected.approvalProjection.decisions.find(item => item.planId === oldPlan.planId);
  assert.equal(incomplete.status, 'CONFLICT');
  assert.equal(incomplete.history[0].bindingStatus, 'INCOMPLETE_LEGACY_EXCLUSIONS');
  const current = projected.approvalProjection.decisions.find(item => item.planId === saved.planId);
  assert.equal(current.status, 'APPROVED');
  assert.deepEqual(current.approval.explicitExclusions, saved.explicitExclusions);
});


test('task-context selection and missing authoritative state fail closed without mutation', () => {
  const workspace = { project: { identity: { projectId: 'p', identityDigest: 'i', repositoryRoot: '/repo' } }, planning: {} };
  const before = JSON.stringify(workspace);
  for (const selection of [{ role: 'OWNER' }, { taskId: '../x' , approved: true }, { planId: 'one' }, { planRevision: 0 }, { taskId: '' }]) assert.throws(() => approvedTaskContext(workspace, selection), /TASK_CONTEXT_SELECTION_INVALID/);
  assert.throws(() => approvedTaskContext(workspace), /TASK_CONTEXT_REPOSITORY_STALE/);
  const readiness = taskExecutionReadiness(workspace);
  assert.equal(readiness.developerControlled.status, 'BLOCKED');
  assert.equal(readiness.controlledExecution.status, 'BLOCKED');
  assert.equal(readiness.verification, 'NOT_RUN');
  assert.equal(JSON.stringify(workspace), before);
});
