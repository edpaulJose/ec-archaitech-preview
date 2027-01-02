import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizationDigest } from '../src/authorization/authorization-repository.mjs';
import { scopeDigest as legacyApprovalScopeDigest } from '../src/authorization/approval-lifecycle.mjs';
import { evaluateExecutionAdmission } from '../src/execution-admission.mjs';

const time = '2026-12-04T03:00:00.000Z';
const future = '2026-12-04T03:05:00.000Z';
const projectId = 'admission-project';
const projectIdentityDigest = 'a'.repeat(64);
const repositoryIdentity = 'github:owner/repository';
const repositoryRoot = '/tmp/admission-repository';
const planDigest = 'b'.repeat(64);
const scope = { files: ['src/a.mjs'], tasks: ['task-1'], verificationCommands: ['pnpm test'] };
const policy = { filesystem: 'workspace-only', network: 'deny', process: 'provider-native', secrets: 'deny' };
const policyDigest = authorizationDigest(policy);

function request(overrides = {}) {
  return { admissionRequestId: 'admission-1', projectId, planId: 'plan-1', planRevision: 1,
    planDigest, taskId: 'task-1', scheduleId: 'schedule-1', leaseId: 'lease-1',
    workspaceId: 'workspace-1', providerId: 'codex', ...overrides };
}

function snapshot() {
  const plan = { schema: 'PLAN-V1', projectId, projectIdentityDigest, canonicalRepositoryRoot: repositoryRoot,
    planId: 'plan-1', planRevision: 1, planDigest, planStatus: 'proposed', repositoryBaseline: 'c'.repeat(40),
    tasks: [{ id: 'task-1', dependencies: [] }], authorizedImplementationScope: structuredClone(scope),
    verificationRequirements: ['pnpm test'], explicitExclusions: [] };
  return {
    expectedProjectIdentityDigest: projectIdentityDigest, expectedRepositoryIdentity: repositoryIdentity,
    expectedRepositoryRoot: repositoryRoot, expectedLeaseOwnerId: 'd'.repeat(64), sourceRevision: 'c'.repeat(40),
    project: { projectId, projectIdentityDigest, repositoryIdentity, canonicalRepositoryRoot: repositoryRoot, status: 'REGISTERED' },
    human: { sessionValidated: true, identityDigest: 'd'.repeat(64), assurance: 'LOCAL_OS_SESSION',
      sessionExpiresAt: null, membership: { active: true, role: 'OWNER', sequence: 2 } },
    latestPlanRevision: 1, plan, planDigestVerified: true,
    approvalProjectionStatus: 'CURRENT', approvalProjection: { status: 'APPROVED' },
    approval: { schema: 'EC-ARCHAITECT-PROJECT-APPROVAL-V1', authority: 'SA-01', active: true, membershipValid: true, decision: 'APPROVED',
      approvalId: 'approval-1', eventId: 'event-1', eventSequence: 7, planRegistryRevision: 3,
      projectId, projectIdentityDigest, repositoryIdentity, canonicalRepositoryRoot: repositoryRoot,
      planId: 'plan-1', planRevision: 1, planDigest, scopeDigest: legacyApprovalScopeDigest(scope),
      exclusionsDigest: authorizationDigest([]) },
    schedule: { scheduleId: 'schedule-1', projectId, projectIdentityDigest, planIdentity: 'plan-1:r1',
      planDigest, revision: 4, current: true, tasks: [{ taskId: 'task-1', dependencies: [], status: 'IN_PROGRESS' }],
      leases: [{ leaseId: 'lease-1', taskId: 'task-1', ownerId: 'd'.repeat(64), status: 'ACTIVE',
        projectId, projectIdentityDigest, planDigest, expiresAt: future }] },
    provider: { providerId: 'codex' },
    providerQualification: { providerId: 'codex', projectId, projectIdentityDigest, status: 'qualified',
      executionAuthorization: 'not-granted', qualificationId: 'provider-qual-1', evidence: ['qualification-report:1'],
      qualifiedAt: time, expiresAt: future, executablePath: '/opt/codex/bin/codex', version: 'codex-cli 1.2.3', executableSha256: 'e'.repeat(64) },
    providerObservation: { verified: true, providerId: 'codex', executablePath: '/opt/codex/bin/codex',
      version: 'codex-cli 1.2.3', executableSha256: 'e'.repeat(64), observedAt: time },
    workspace: { workspaceId: 'workspace-1', projectId, projectIdentityDigest,
      canonicalRepositoryRoot: repositoryRoot, status: 'ACTIVE', integrityStatus: 'CURRENT',
      admissionBinding: { planId: 'plan-1', planRevision: 1, planDigest, taskId: 'task-1',
        sourceRevision: 'c'.repeat(40), approvedFileScope: ['src/a.mjs'],
        verificationRequirements: ['pnpm test'], providerId: 'codex' },
      policy, policyDigest, integrityReceipt: { status: 'CURRENT', workspaceId: 'workspace-1', integrityVerified: true },
      preparationReceipt: { status: 'CURRENT', workspaceId: 'workspace-1', prepared: true } },
    sandbox: { qualificationId: 'sandbox-qual-1', status: 'qualified', current: true,
      evidenceDigest: 'f'.repeat(64), verifiedAt: time, expiresAt: future, projectId, projectIdentityDigest, workspaceId: 'workspace-1',
      planDigest, providerId: 'codex', policyDigest,
      capabilities: { filesystemContainment: true, processIsolation: true, networkIsolation: true, resourceLimits: true } },
    grant: null,
    revisions: { planRegistry: 3, authorization: 7, taskSchedule: 4, providerQualification: 2, workspace: 'workspace-integrity-1' },
  };
}

async function evaluate(state, wanted = request(), options = {}) {
  return evaluateExecutionAdmission({ request: wanted, resolveAuthoritativeState: async () => state,
    now: () => new Date(options.now ?? time) });
}

test('admits a fully bound synthetic task without granting or dispatching execution', async () => {
  const data = snapshot();
  const before = structuredClone(data);
  const result = await evaluate(data);
  assert.equal(result.decision, 'ADMITTED');
  assert.deepEqual(result.reasonCodes, []);
  assert.equal(result.references.taskId, 'task-1');
  assert.equal(result.authoritativeRevisions.taskSchedule, 4);
  assert.equal(result.executionAuthorization, 'not-granted');
  assert.equal(result.providerDispatch, 'disabled');
  assert.equal(result.auditStatus, 'READ_ONLY_DECISION_NOT_PERSISTED');
  assert.equal(result.decisionScope, 'ELIGIBILITY_ONLY');
  assert.equal(result.conditions.lease, 'VERIFIED');
  assert.equal(result.conditions.sandbox, 'VERIFIED');
  assert.deepEqual(result.nextActions, ['Admission establishes eligibility only. Provider dispatch remains disabled; any later execution stage must revalidate current authority and state.']);
  assert.equal(result.consistency, 'DOUBLE_READ_STABLE_NOT_ATOMIC_CROSS_STORE');
  assert.deepEqual(data, before);
});

test('validates and accepts an optional matching synthetic issued grant without consuming it', async () => {
  const data = snapshot();
  data.grant = { grantId: 'grant-1', status: 'ISSUED', expiresAt: future, projectId,
    projectIdentityDigest, planId: 'plan-1', planRevision: 1, planDigest, taskId: 'task-1',
    providerId: 'codex', workspaceId: 'workspace-1', sandboxQualificationId: 'sandbox-qual-1' };
  const before = structuredClone(data.grant);
  const result = await evaluate(data, request({ grantId: 'grant-1' }));
  assert.equal(result.decision, 'ADMITTED');
  assert.deepEqual(data.grant, before);
  assert.equal(result.executionAuthorization, 'not-granted');
});

test('validates the existing GitHub OWNER approval digest contract independently of legacy local approvals', async () => {
  const data = snapshot();
  data.approval.schema = 'EC-ARCHAITECT-GITHUB-OWNER-PLAN-APPROVAL-V1';
  data.approval.scopeDigest = authorizationDigest(scope);
  data.approval.exclusionsDigest = authorizationDigest(data.plan.explicitExclusions);
  const result = await evaluate(data);
  assert.equal(result.decision, 'ADMITTED');
  assert.equal(result.conditions.approvedPlan, 'VERIFIED');
});

test('rejects each missing, stale, substituted, or contradictory authority binding', async t => {
  const cases = [
    ['missing human authority', data => { data.human.sessionValidated = false; }, 'HUMAN_AUTHORITY_INVALID'],
    ['expired GitHub session', data => { data.human.assurance = 'GITHUB_OAUTH_USER'; data.human.sessionExpiresAt = time; }, 'HUMAN_AUTHORITY_INVALID'],
    ['missing current project role', data => { data.human.membership.role = 'READER'; }, 'PROJECT_MEMBERSHIP_INVALID'],
    ['revoked membership', data => { data.human.membership.active = false; }, 'PROJECT_MEMBERSHIP_INVALID'],
    ['cross-project project', data => { data.project.projectId = 'other'; }, 'PROJECT_BINDING_MISMATCH'],
    ['unapproved plan', data => { data.approval = null; }, 'PLAN_NOT_APPROVED'],
    ['membership-bound approval is inactive', data => { data.approval.membershipValid = false; }, 'PLAN_NOT_APPROVED'],
    ['stale plan revision', data => { data.latestPlanRevision = 2; }, 'PLAN_REVISION_STALE'],
    ['modified plan digest', data => { data.planDigestVerified = false; }, 'PLAN_DIGEST_MISMATCH'],
    ['execution excluded by plan', data => { data.plan.explicitExclusions = ['Provider execution']; }, 'PLAN_EXECUTION_EXCLUDED'],
    ['missing approved verification strategy', data => { data.plan.authorizedImplementationScope.verificationCommands = []; }, 'PLAN_EXECUTION_EXCLUDED'],
    ['wrong approved task', data => { data.plan.tasks[0].id = 'other-task'; }, 'TASK_NOT_IN_APPROVED_PLAN'],
    ['unready dependency', data => { data.plan.tasks[0].dependencies = ['prerequisite']; data.schedule.tasks[0].dependencies = ['prerequisite']; }, 'TASK_DEPENDENCY_NOT_READY'],
    ['missing lease', data => { data.schedule.leases = []; }, 'TASK_LEASE_MISSING'],
    ['expired lease', data => { data.schedule.leases[0].expiresAt = time; }, 'TASK_LEASE_STALE'],
    ['wrong lease owner', data => { data.schedule.leases[0].ownerId = 'other-runner'; }, 'TASK_LEASE_OWNER_MISMATCH'],
    ['unqualified provider', data => { data.providerQualification.status = 'unavailable'; }, 'PROVIDER_UNQUALIFIED'],
    ['changed provider binary', data => { data.providerObservation.executableSha256 = '9'.repeat(64); }, 'PROVIDER_IDENTITY_MISMATCH'],
    ['provider path differs from qualification', data => { data.providerObservation.executablePath = '/opt/other/codex'; }, 'PROVIDER_IDENTITY_MISMATCH'],
    ['provider version differs from qualification', data => { data.providerObservation.version = 'codex-cli 9.9.9'; }, 'PROVIDER_IDENTITY_MISMATCH'],
    ['stale provider observation', data => { data.providerObservation.observedAt = '2026-12-04T02:54:59.999Z'; }, 'PROVIDER_IDENTITY_MISMATCH'],
    ['missing workspace', data => { data.workspace = null; }, 'WORKSPACE_NOT_PREPARED'],
    ['stale workspace receipt', data => { data.workspace.preparationReceipt.status = 'STALE'; }, 'WORKSPACE_NOT_PREPARED'],
    ['workspace plan substitution', data => { data.workspace.admissionBinding.planDigest = '9'.repeat(64); }, 'WORKSPACE_BINDING_MISMATCH'],
    ['workspace project substitution', data => { data.workspace.projectIdentityDigest = '9'.repeat(64); }, 'WORKSPACE_BINDING_MISMATCH'],
    ['unverified workspace integrity', data => { data.workspace.integrityStatus = 'UNVERIFIED'; }, 'WORKSPACE_INTEGRITY_UNVERIFIED'],
    ['missing native sandbox evidence', data => { data.sandbox = null; }, 'SANDBOX_UNQUALIFIED'],
    ['expired sandbox evidence', data => { data.sandbox.expiresAt = time; }, 'SANDBOX_UNQUALIFIED'],
    ['cross-project sandbox evidence', data => { data.sandbox.projectId = 'other'; }, 'SANDBOX_POLICY_MISMATCH'],
    ['sandbox network substitution', data => { data.sandbox.capabilities.networkIsolation = false; }, 'SANDBOX_POLICY_MISMATCH'],
    ['expired grant', data => { data.grant = { grantId: 'grant-1', status: 'ISSUED', expiresAt: time }; }, 'GRANT_EXPIRED'],
    ['revoked grant', data => { data.grant = { grantId: 'grant-1', status: 'REVOKED', expiresAt: future }; }, 'GRANT_REVOKED'],
    ['consumed grant', data => { data.grant = { grantId: 'grant-1', status: 'CONSUMED', expiresAt: future }; }, 'GRANT_ALREADY_CONSUMED'],
    ['grant project substitution', data => { data.grant = { grantId: 'grant-1', status: 'ISSUED', expiresAt: future, projectId: 'other' }; }, 'GRANT_BINDING_MISMATCH'],
  ];
  for (const [name, mutate, expected] of cases) await t.test(name, async () => {
    const data = snapshot(); mutate(data);
    const grantApplicable = ['expired grant', 'revoked grant', 'consumed grant', 'grant project substitution'].includes(name);
    const result = await evaluate(data, request({ grantId: grantApplicable ? 'grant-1' : undefined }));
    assert.equal(result.decision, 'REJECTED');
    assert(result.reasonCodes.includes(expected), `${expected} missing from ${result.reasonCodes.join(',')}`);
    assert.equal(result.providerDispatch, 'disabled');
    assert.equal(result.executionAuthorization, 'not-granted');
  });
});

test('rechecks all authoritative sources and rejects changes between reads', async () => {
  const data = snapshot(); let reads = 0;
  const result = await evaluateExecutionAdmission({ request: request(), now: () => new Date(time),
    resolveAuthoritativeState: async () => { reads += 1; const copy = structuredClone(data); if (reads === 2) copy.human.membership.sequence += 1; return copy; } });
  assert.equal(reads, 2);
  assert.deepEqual(result.reasonCodes, ['ADMISSION_STATE_CHANGED_DURING_EVALUATION']);
  assert.equal(result.decision, 'REJECTED');
});

test('rejects plan, membership, lease, workspace, and provider changes observed during admission', async t => {
  const changes = [
    ['plan registry revision', state => { state.revisions.planRegistry += 1; }],
    ['membership revocation', state => { state.human.membership.active = false; }],
    ['lease owner change', state => { state.schedule.leases[0].ownerId = 'other-runner'; }],
    ['workspace replacement', state => { state.workspace.rootInstanceId = 'replacement-root'; }],
    ['provider receipt revision', state => { state.revisions.providerQualification += 1; }],
  ];
  for (const [name, mutate] of changes) await t.test(name, async () => {
    const base = snapshot(); let reads = 0;
    const result = await evaluateExecutionAdmission({ request: request(), now: () => new Date(time),
      resolveAuthoritativeState: async () => { reads += 1; const copy = structuredClone(base); if (reads === 2) mutate(copy); return copy; } });
    assert.equal(result.decision, 'REJECTED');
    assert.deepEqual(result.reasonCodes, ['ADMISSION_STATE_CHANGED_DURING_EVALUATION']);
  assert.equal(result.conditions.lease, 'RECHECK_REQUIRED');
  assert(result.nextActions.some(action => /refresh|retry/i.test(action)));
  });
});

test('lease or grant expiry during evaluation is rejected using the final clock', async () => {
  const data = snapshot(); let tick = 0;
  const result = await evaluateExecutionAdmission({ request: request(), resolveAuthoritativeState: async () => structuredClone(data),
    now: () => new Date(tick++ === 0 ? time : future) });
  assert.equal(result.decision, 'REJECTED');
  assert(result.reasonCodes.includes('TASK_LEASE_STALE'));
});

test('duplicate read-only evaluations are stable for the same snapshot and clock', async () => {
  const data = snapshot();
  const one = await evaluate(data);
  const two = await evaluate(data);
  assert.equal(one.decisionDigest, two.decisionDigest);
  assert.equal(one.auditStatus, 'READ_ONLY_DECISION_NOT_PERSISTED');
});

test('rejects caller-supplied authority fields and unavailable authoritative state', async () => {
  const forged = await evaluate(snapshot(), request({ role: 'OWNER' }));
  assert.equal(forged.decision, 'REJECTED');
  assert(forged.reasonCodes.includes('AUTHORITATIVE_STATE_UNAVAILABLE'));
  const unavailable = await evaluateExecutionAdmission({ request: request(), resolveAuthoritativeState: async () => { throw new Error('fixture failure'); }, now: () => new Date(time) });
  assert.equal(unavailable.decision, 'REJECTED');
  assert.deepEqual(unavailable.reasonCodes, ['AUTHORITATIVE_STATE_UNAVAILABLE']);
});

test('in-place changes to the same resolver object cannot hide state drift', async () => {
  const state = snapshot();
  let n = 0;
  const result = await evaluateExecutionAdmission({ request: request(), now: () => new Date(time),
    resolveAuthoritativeState() {
      if (n++) state.revisions.authorization++;
      return state;
    } });
  assert.deepEqual(result.reasonCodes, ['ADMISSION_STATE_CHANGED_DURING_EVALUATION']);
});

test('rejects missing expiry, substituted grant ID and a policy not matching its digest', async () => {
  const data = snapshot();
  data.grant = { grantId: 'foreign', status: 'ISSUED', projectId,
    projectIdentityDigest, planId: 'plan-1', planRevision: 1, planDigest, taskId: 'task-1',
    providerId: 'codex', workspaceId: 'workspace-1', sandboxQualificationId: 'sandbox-qual-1' };
  data.workspace.policy = { ...policy, extraMounts: ['/'] };
  const result = await evaluate(data, request({ grantId: 'grant-1' }));
  for (const reason of ['GRANT_BINDING_MISMATCH', 'GRANT_EXPIRED', 'SANDBOX_POLICY_MISMATCH'])
    assert(result.reasonCodes.includes(reason));
  assert.equal(result.providerDispatch, 'disabled');
});

test('controlled preflight requires distinct implementation authority and signed current containment on an unchanged lease', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { inspectControlledExecution } = await import('../src/execution-admission.mjs');
  const { requiredIsolationProbes } = await import('../src/execution-broker.mjs');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const state = snapshot();
  const hash = authorizationDigest;
  const wanted = request({ grantId: 'grant-1' });
  Object.assign(state.human, { assurance: 'GITHUB_OAUTH_USER', sessionExpiresAt: future, principalId: 'github:101' });
  state.project.rootInstanceId = 'root';
  state.executionRequestDigest = hash('request');
  state.runtime = { runtimeDigest: hash('runtime'), imageDigest: hash('image'),
    launcherDigest: hash('launcher'), brokerDigest: hash('broker') };
  Object.assign(state.workspace, { workspaceRoot: '/tmp/disposable', rootInstanceId: 'scratch',
    identityDigest: hash('workspace'), snapshotDigest: hash('snapshot') });
  const intent = {
    grantId: wanted.grantId, maxUses: 1, project: { projectId, projectIdentityDigest },
    approver: { principalId: state.human.principalId },
    repository: { repositoryIdentity, canonicalRoot: repositoryRoot, rootInstanceId: 'root',
      baselineHead: state.sourceRevision, sourceSnapshotDigest: state.workspace.snapshotDigest },
    plan: { planId: wanted.planId, revision: 1, planDigest, approvalEventId: state.approval.eventId,
      approvedScopeDigest: state.approval.scopeDigest },
    provider: { providerId: 'codex', qualificationId: state.providerQualification.qualificationId,
      qualificationDigest: hash(state.providerQualification), executableSha256: state.providerObservation.executableSha256,
      version: state.providerObservation.version, platformProfileDigest: state.runtime.runtimeDigest },
    request: { taskId: wanted.taskId, scheduleId: wanted.scheduleId, requestId: 'request-1',
      requestDigest: state.executionRequestDigest, workflowId: 'workflow', taskIdentityDigest: hash('task'),
      taskSpecDigest: hash(state.plan.tasks[0]) },
    workspace: { workspaceId: wanted.workspaceId, policyDigest, workspaceIdentityDigest: state.workspace.identityDigest,
      rootInstanceId: 'scratch', canonicalRoot: state.workspace.workspaceRoot, cleanupReceiptId: 'cleanup' },
    filesystem: { readPaths: ['src/a.mjs'], writePaths: ['src/a.mjs'], excludedPaths: ['private'],
      runtimeReadProfileDigest: hash('read') },
    operations: { allowedCommands: [], promptDigest: hash('instructions') },
    network: { toolMode: 'DENY', toolAllowlist: [], transportProfileDigest: state.runtime.brokerDigest,
      modelAllowlist: [{ scheme: 'https', host: 'example.invalid', port: 443 }] },
    limits: { wallMs: 500, cpuMs: 200, memoryBytes: 1024, maxProcesses: 1,
      maxOutputBytes: 50, maxWriteBytes: 10, maxProviderCostMinor: 1, costCurrency: 'USD' },
    expiresAt: future,
  };
  state.approvedCommandsDigest = hash(intent.operations.allowedCommands);
  state.approvedFilesystemDigest = hash(intent.filesystem);
  state.approvedLimitsDigest = hash(intent.limits);
  state.taskIdentityDigest = hash('task');
  state.approvedPromptDigest = hash('instructions');
  state.grant = { grantId: wanted.grantId, status: 'ISSUED', expiresAt: future, projectId,
    projectIdentityDigest, planId: 'plan-1', planRevision: 1, planDigest, taskId: 'task-1', membershipSequence: 2,
    providerId: 'codex', workspaceId: 'workspace-1', sandboxQualificationId: 'sandbox-qual-1', intent, intentDigest: hash(intent) };
  const run = (during = () => {}) => inspectControlledExecution({ request: wanted, now: () => new Date(time),
    resolveAuthoritativeState: () => state, publicKey, measure(binding) {
      during();
      const report = { schema: 'EC-ARCHAITECT-CONTROLLED-ISOLATION-V1', binding, observedAt: Date.parse(time),
        expiresAt: Date.parse(future), probes: Object.fromEntries(requiredIsolationProbes.map(k =>
          [k, { outcome: 'PASS', receiptDigest: hash(k) }])) };
      return { report, signature: sign(null, Buffer.from(hash(report), 'hex'), privateKey) };
    } });
  assert.equal((await run()).status, 'AUTHORITY_MISMATCH');
  state.implementation = { active: true, membershipSequence: 2, eventId: 'implementation-1', intentDigest: hash(intent),
    leaseId: wanted.leaseId, ownerId: state.human.identityDigest, expiresAt: future };
  const result = await run();
  assert.equal(result.status, 'PREFLIGHT_ONLY');
  assert.equal(result.dispatchGate, 'CLOSED');
  assert.equal(result.executionAuthorization, 'not-granted');
  for (const key of ['approvedCommandsDigest', 'approvedLimitsDigest', 'taskIdentityDigest', 'approvedPromptDigest', 'approvedFilesystemDigest']) {
    const original = state[key];
    state[key] = hash('substitute');
    assert.equal((await run()).status, 'AUTHORITY_MISMATCH');
    state[key] = original;
  }
  assert.equal((await run(() => { state.human.membership.active = false; })).status, 'ADMISSION_CHANGED');
  assert.equal(state.grant.status, 'ISSUED');
});
