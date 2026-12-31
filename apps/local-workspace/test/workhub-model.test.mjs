import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkhubModel } from '../public/workhub-model.mjs';

const project = { id: 'project-1', name: 'Fixture project', description: 'A disposable project', repositoryPath: '/tmp/fixture-repo', lastScan: { scanAt: '2026-12-01T00:00:00.000Z' }, lastScanAt: '2026-12-01T00:00:00.000Z' };
const plan = { planId: 'plan-1', planRevision: 2, planStatus: 'proposed', planDigest: 'a'.repeat(64), objective: 'Deliver a small feature', tasks: [{ id: 'task-a' }], authorizedImplementationScope: { files: ['src/feature.mjs'] }, verificationRequirements: ['pnpm test'], unresolvedPlanningItems: [] };
const approvedPlanProjection = { status: 'CURRENT', record: { plans: [plan], approvalProjection: { decisions: [{ planId: 'plan-1', planRevision: 2, planDigest: plan.planDigest, status: 'APPROVED' }] } } };
function workspace(overrides = {}) {
  const base = {
    project: { status: { status: 'planning' }, activeAgentCount: 0, totalTaskCount: 0, lastObservedActivity: null },
    profile: { status: 'CURRENT', readiness: 'CURRENT', freshnessAssessment: { status: 'CURRENT' } },
    planning: {
      discovery: { status: 'CURRENT', record: { sessions: [{ status: 'CONFIRMED', confirmedRequirementsRevision: 4, requirementsRevision: 4 }] } },
      requirements: { status: 'CURRENT', record: { revision: 4, requirements: [] } },
      plans: { status: 'CURRENT', record: { plans: [plan], approvalProjection: { decisions: [{ planId: 'plan-1', planRevision: 2, planDigest: plan.planDigest, status: 'PENDING' }] } } },
      taskSchedule: { status: 'NOT_STARTED', schedule: null, readyTaskIds: [] },
    },
    lifecycle: { status: 'CURRENT', record: { state: 'AWAITING_PLAN_REVIEW' } },
    planningFreshness: { status: 'CURRENT' },
    authorization: { workPackageEvidence: { status: 'DEFERRED', code: 'EVIDENCE_CAPABILITY_DEFERRED' }, codexDispatchGate: 'CLOSED_PENDING_REVIEW', executionAuthorization: 'not-granted' },
    tasks: [], sessions: [], risks: [], verification: [], activity: { items: [] },
  };
  return { ...base, ...overrides, planning: { ...base.planning, ...overrides.planning } };
}
const stage = (model, id) => model.stages.find(item => item.id === id);

test('empty project state does not infer completed lifecycle stages', () => {
  const model = buildWorkhubModel({ project: { ...project, lastScan: null }, workspace: {} });
  assert.equal(model.progress.total, 8);
  assert.equal(model.progress.completed, 0);
  assert(model.stages.every(item => item.status !== 'COMPLETED'));
  assert.equal(stage(model, 'repository').status, 'NOT_STARTED');
  assert.equal(model.nextAction.id, 'scan');
  assert.equal(model.tasks.approvedScheduled, 0);
});

test('empty persisted registries remain a valid start state and recommend discovery', () => {
  const emptyRegistry = (schema, property) => ({ status: 'UNAVAILABLE', diagnostics: ['NO_PERSISTED_RECORD'], record: { [property]: [] } });
  const data = workspace({ planning: {
    discovery: emptyRegistry('discovery', 'sessions'),
    requirements: emptyRegistry('requirements', 'requirements'),
    plans: emptyRegistry('plans', 'plans'),
  }, planningFreshness: { status: 'PARTIAL', diagnostics: ['NO_PERSISTED_RECORD'] } });
  const model = buildWorkhubModel({ project, workspace: data });
  assert.equal(model.nextAction.id, 'discovery');
  assert.equal(stage(model, 'discovery').status, 'NOT_STARTED');
  assert.equal(stage(model, 'requirements').status, 'NOT_STARTED');
  assert.equal(stage(model, 'planning').status, 'NOT_STARTED');
});

test('requirements are complete only when confirmation matches the persisted revision', () => {
  const stale = workspace({ planning: { discovery: { status: 'CURRENT', record: { sessions: [{ status: 'CONFIRMED', confirmedRequirementsRevision: 3, requirementsRevision: 3 }] } } } });
  assert.equal(stage(buildWorkhubModel({ project, workspace: stale }), 'requirements').status, 'IN_PROGRESS');
  const current = buildWorkhubModel({ project, workspace: workspace() });
  assert.equal(stage(current, 'requirements').status, 'COMPLETED');
  assert.equal(stage(current, 'discovery').status, 'COMPLETED');
});

test('a pending plan is not approved and recommends exact-plan review', () => {
  const model = buildWorkhubModel({ project, workspace: workspace() });
  assert.equal(stage(model, 'planning').status, 'COMPLETED');
  assert.equal(stage(model, 'approval').status, 'WAITING');
  assert.equal(stage(model, 'schedule').status, 'NOT_STARTED');
  assert.equal(model.nextAction.id, 'approval');
});

test('incomplete scope blocks planning and cannot produce an approval recommendation', () => {
  const incompletePlan = { ...plan, authorizedImplementationScope: { files: [] }, verificationRequirements: [], unresolvedPlanningItems: ['repository scope unresolved'] };
  const data = workspace({ planning: { plans: { status: 'CURRENT', record: { plans: [incompletePlan], approvalProjection: { decisions: [{ planId: 'plan-1', planRevision: 2, planDigest: incompletePlan.planDigest, status: 'PENDING' }] } } } } });
  const model = buildWorkhubModel({ project, workspace: data });
  assert.equal(stage(model, 'planning').status, 'BLOCKED');
  assert.equal(model.nextAction.id, 'scope');
});

test('approved schedule counts stay separate from observed runtime tasks', () => {
  const schedule = { planIdentity: 'plan-1:r2', planDigest: plan.planDigest, tasks: [
    { taskId: 'task-a', status: 'SCHEDULED', dependencies: [] },
    { taskId: 'task-b', status: 'SCHEDULED', dependencies: ['task-a'] },
    { taskId: 'task-c', status: 'COMPLETED', dependencies: [] },
    { taskId: 'task-d', status: 'BLOCKED', dependencies: ['missing'] },
  ] };
  const data = workspace({
    planning: { plans: approvedPlanProjection, taskSchedule: { status: 'CURRENT', schedule, readyTaskIds: ['task-a'] } },
    tasks: [{ taskId: 'runtime-1', status: 'ready' }],
  });
  const model = buildWorkhubModel({ project, workspace: data });
  assert.equal(stage(model, 'approval').status, 'COMPLETED');
  assert.equal(stage(model, 'schedule').status, 'COMPLETED');
  assert.deepEqual(model.tasks, { approvedScheduled: 4, ready: 1, waiting: 1, completed: 1, blocked: 1, runtimeObserved: 1 });
  assert.equal(stage(model, 'execution').status, 'DEFERRED');
  assert.equal(model.capabilities.providerDispatch, 'DISABLED');
  assert.equal(model.capabilities.executionAuthorization, 'not-granted');
  assert.equal(model.nextAction.id, 'blocked-tasks');
});

test('a schedule with a different plan revision or digest is never presented as current work', () => {
  const data = workspace({ planning: { plans: approvedPlanProjection, taskSchedule: { status: 'CURRENT', schedule: { planIdentity: 'plan-1:r1', planDigest: 'b'.repeat(64), tasks: [{ taskId: 'stale', status: 'SCHEDULED' }] }, readyTaskIds: ['stale'] } } });
  const model = buildWorkhubModel({ project, workspace: data });
  assert.equal(stage(model, 'schedule').status, 'UNAVAILABLE');
  assert.equal(model.tasks.approvedScheduled, 0);
  assert.equal(model.nextAction.id, 'schedule-conflict');
});

test('approved work-package projections preserve plan bindings and do not infer acceptance', () => {
  const packageTask = { id: 'A1P-01', title: 'Evidence resolver', objective: 'Qualify evidence resolution', scope: 'Resolve verified artifacts', dependencies: [], acceptanceCriteria: ['Artifacts are project-bound', 'Invalid artifacts fail closed'], verificationRequirements: ['pnpm test'] };
  const approvedPlan = { ...plan, tasks: [packageTask], requirementIds: ['REQ-01'], verificationRequirements: ['pnpm test'] };
  const plans = { status: 'CURRENT', record: { plans: [approvedPlan], approvalProjection: { authority: 'read-only-projection', decisions: [{ planId: approvedPlan.planId, planRevision: approvedPlan.planRevision, planDigest: approvedPlan.planDigest, status: 'APPROVED' }] } } };
  const schedule = { planIdentity: `${approvedPlan.planId}:r${approvedPlan.planRevision}`, planDigest: approvedPlan.planDigest, tasks: [{ taskId: 'A1P-01', objective: packageTask.objective, dependencies: [], status: 'READY' }] };
  const model = buildWorkhubModel({ project, workspace: workspace({ planning: { plans, taskSchedule: { status: 'CURRENT', schedule, readyTaskIds: ['A1P-01'] } } }) });
  assert.equal(model.workPackageState, 'CURRENT');
  assert.equal(model.workPackages.length, 1);
  assert.equal(model.workPackages[0].kind, 'WORK_PACKAGE');
  assert.equal(model.workPackages[0].planDigest, plan.planDigest);
  assert.deepEqual(model.workPackages[0].requirementIds, ['REQ-01']);
  assert.equal(model.workPackages[0].requirementMapping, 'Plan-level only; this record does not map requirements to individual tasks.');
  assert.deepEqual(model.workPackages[0].acceptanceCriteria.map(item => item.status), ['OUTSTANDING', 'OUTSTANDING']);
  assert.equal(model.workPackages[0].readiness, 'READY');
  assert.equal(model.workPackages[0].status, 'READY');
  assert.equal(model.workProgress.acceptanceRecords, 'UNAVAILABLE');
  assert.equal(model.workProgress.acceptedWorkPackages, null);
  assert.equal(model.workPackages[0].verifiedTaskCompletion, false);
});

test('work-package dependencies explain waiting and blocked prerequisites', () => {
  const tasks = [
    { id: 'A1P-01', title: 'Prerequisite', objective: 'Prepare prerequisite', scope: 'Scope one', dependencies: [], acceptanceCriteria: ['Ready'], verificationRequirements: [] },
    { id: 'A1P-02', title: 'Dependent', objective: 'Build dependent work', scope: 'Scope two', dependencies: ['A1P-01'], acceptanceCriteria: ['Works'], verificationRequirements: [] },
  ];
  const approvedPlan = { ...plan, tasks };
  const plans = { status: 'CURRENT', record: { plans: [approvedPlan], approvalProjection: { decisions: [{ planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest, status: 'APPROVED' }] } } };
  const schedule = { planIdentity: `${plan.planId}:r${plan.planRevision}`, planDigest: plan.planDigest, tasks: tasks.map(task => ({ taskId: task.id, objective: task.objective, dependencies: task.dependencies, status: 'READY' })) };
  const data = workspace({ planning: { plans, taskSchedule: { status: 'CURRENT', schedule, readyTaskIds: ['A1P-01'] } } });
  const model = buildWorkhubModel({ project, workspace: data });
  assert.equal(model.workPackages[0].status, 'READY');
  assert.equal(model.workPackages[1].status, 'WAITING');
  assert.deepEqual(model.workPackages[1].blockers, ['A1P-01 has not reached the schedule prerequisite state.']);
  const blockedSchedule = { ...schedule, tasks: [{ ...schedule.tasks[0], status: 'BLOCKED' }, schedule.tasks[1]] };
  const blocked = buildWorkhubModel({ project, workspace: workspace({ planning: { plans, taskSchedule: { status: 'CURRENT', schedule: blockedSchedule, readyTaskIds: [] } } }) });
  assert.equal(blocked.workPackages[1].status, 'BLOCKED');
  assert.match(blocked.workPackages[1].blockers[0], /A1P-01 is blocked/);
});

test('verification states require matching execution evidence and never imply independent review', () => {
  const packageTask = { id: 'A1P-01', title: 'Verification states', objective: 'Exercise recorded checks', scope: 'Test display', dependencies: [], acceptanceCriteria: ['Results are truthful'], verificationRequirements: ['cmd pass', 'cmd fail', 'cmd interrupt', 'cmd no evidence', 'cmd missing'] };
  const approvedPlan = { ...plan, tasks: [packageTask], verificationRequirements: packageTask.verificationRequirements };
  const plans = { status: 'CURRENT', record: { plans: [approvedPlan], approvalProjection: { decisions: [{ planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest, status: 'APPROVED' }] } } };
  const schedule = { planIdentity: `${plan.planId}:r${plan.planRevision}`, planDigest: plan.planDigest, tasks: [{ taskId: 'A1P-01', objective: packageTask.objective, dependencies: [], status: 'READY' }] };
  const records = [
    { verificationId: 'pass', taskId: 'A1P-01', description: 'cmd pass', result: 'passed', exitCode: 0, evidence: ['run:1'], completedAt: '2026-12-01T00:00:00.000Z' },
    { verificationId: 'fail', taskId: 'A1P-01', description: 'cmd fail', result: 'failed', exitCode: 1, evidence: ['run:2'] },
    { verificationId: 'interrupt', taskId: 'A1P-01', description: 'cmd interrupt', result: 'interrupted', exitCode: null, evidence: [] },
    { verificationId: 'no-evidence', taskId: 'A1P-01', description: 'cmd no evidence', result: 'passed', exitCode: 0, evidence: [] },
  ];
  const runtimeTask = { taskId: 'A1P-01', status: 'completed', completionEvidence: 'runtime-completion-ref' };
  const model = buildWorkhubModel({ project, workspace: workspace({ planning: { plans, taskSchedule: { status: 'CURRENT', schedule, readyTaskIds: ['A1P-01'] } }, tasks: [runtimeTask], verification: records }) });
  assert.deepEqual(model.workPackages[0].verification.map(item => item.status), ['PASSED', 'FAILED', 'INTERRUPTED', 'UNVERIFIED', 'NOT_RUN']);
  assert.equal(model.workPackages[0].verification[0].independentStatus, 'UNVERIFIED');
  assert.equal(model.workPackages[0].independentVerificationStatus, 'UNVERIFIED');
  assert.equal(model.workPackages[0].verificationStatus, 'FAILED');
  assert.equal(model.workPackages[0].status, 'FAILED');
  assert.equal(model.workPackages[0].verifiedTaskCompletion, false);
  assert.equal(model.workPackages[0].outstandingAcceptanceCriteria, 1);
});

test('completed schedule state alone never counts as verified implementation or package acceptance', () => {
  const packageTask = { id: 'A1P-01', title: 'No false completion', objective: 'Keep completion evidence grounded', scope: 'Scope', dependencies: [], acceptanceCriteria: ['Verified'], verificationRequirements: ['test command'] };
  const approvedPlan = { ...plan, tasks: [packageTask] };
  const plans = { status: 'CURRENT', record: { plans: [approvedPlan], approvalProjection: { decisions: [{ planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest, status: 'APPROVED' }] } } };
  const schedule = { planIdentity: `${plan.planId}:r${plan.planRevision}`, planDigest: plan.planDigest, tasks: [{ taskId: 'A1P-01', objective: packageTask.objective, dependencies: [], status: 'COMPLETED' }] };
  const model = buildWorkhubModel({ project, workspace: workspace({ planning: { plans, taskSchedule: { status: 'CURRENT', schedule, readyTaskIds: [] } } }) });
  assert.equal(model.workPackages[0].status, 'WAITING');
  assert.equal(model.workPackages[0].verifiedTaskCompletion, false);
  assert.equal(model.workProgress.verifiedTaskCompletion, 0);
  assert.equal(model.workProgress.acceptedWorkPackages, null);
  assert.equal(model.workPackages[0].verification[0].status, 'NOT_RUN');
});

test('work packages are unavailable for pending approval and stale approval digests', () => {
  const pending = buildWorkhubModel({ project, workspace: workspace() });
  assert.equal(pending.workPackageState, 'WAITING');
  assert.deepEqual(pending.workPackages, []);
  const stalePlans = { ...approvedPlanProjection, record: { ...approvedPlanProjection.record, approvalProjection: { decisions: [{ planId: plan.planId, planRevision: plan.planRevision, planDigest: 'b'.repeat(64), status: 'APPROVED' }] } } };
  const stale = buildWorkhubModel({ project, workspace: workspace({ planning: { plans: stalePlans } }) });
  assert.equal(stale.workPackageState, 'BLOCKED');
  assert.deepEqual(stale.workPackages, []);
});

test('verification is complete only with successful exit status and evidence', () => {
  const missingEvidence = workspace({ verification: [{ result: 'passed', exitCode: 0, evidence: [] }] });
  assert.equal(stage(buildWorkhubModel({ project, workspace: missingEvidence }), 'verification').status, 'WAITING');
  const unrun = workspace({ verification: [{ result: 'passed', exitCode: null, evidence: ['command:existing'] }] });
  assert.equal(stage(buildWorkhubModel({ project, workspace: unrun }), 'verification').status, 'WAITING');
  const passed = workspace({ verification: [{ result: 'passed', exitCode: 0, evidence: ['sha256:abc'] }] });
  const verificationModel = buildWorkhubModel({ project, workspace: passed });
  assert.equal(verificationModel.health.verification, '1/1 verified');
  assert.equal(stage(verificationModel, 'verification').status, 'WAITING', 'verification alone does not establish delivery');
  const failed = workspace({ verification: [{ result: 'failed', exitCode: 1, evidence: ['test:run'] }] });
  assert.equal(stage(buildWorkhubModel({ project, workspace: failed }), 'verification').status, 'BLOCKED');
});

test('delivery requires both a delivered lifecycle and completed verification', () => {
  const deliveredWithoutVerification = workspace({ lifecycle: { status: 'CURRENT', record: { state: 'DELIVERED' } } });
  assert.equal(stage(buildWorkhubModel({ project, workspace: deliveredWithoutVerification }), 'verification').status, 'BLOCKED');
  const delivered = workspace({ lifecycle: { status: 'CURRENT', record: { state: 'DELIVERED' } }, verification: [{ result: 'passed', exitCode: 0, evidence: ['sha256:abc'] }] });
  assert.equal(stage(buildWorkhubModel({ project, workspace: delivered }), 'verification').status, 'COMPLETED');
});

test('unavailable planning remains unavailable and recent activity uses persisted timestamps', () => {
  const data = workspace({ planning: { plans: { status: 'UNAVAILABLE', diagnostics: ['REGISTRY_READ_FAILED'], record: null } }, planningFreshness: { status: 'PARTIAL' }, activity: { items: [
    { eventId: 'old', observedAt: '2026-01-01T00:00:00.000Z', type: 'old' },
    { eventId: 'new', observedAt: '2026-12-01T00:00:00.000Z', type: 'new' },
  ] } });
  const model = buildWorkhubModel({ project, workspace: data });
  assert.equal(stage(model, 'planning').status, 'UNAVAILABLE');
  assert.equal(model.nextAction.id, 'planning-integrity');
  assert.equal(model.activity[0].eventId, 'new');
  assert.equal(model.health.planningConsistency, 'PARTIAL');
});
