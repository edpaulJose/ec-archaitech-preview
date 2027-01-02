import { createHash, randomBytes } from 'node:crypto';
import { parseBoundGrantIntent } from './authorization/grant-intent.mjs';
import { verifyIsolationReport } from './execution-broker.mjs';
import { scopeDigest as legacyApprovalScopeDigest } from './authorization/approval-lifecycle.mjs';

export const EXECUTION_ADMISSION_SCHEMA = 'EC-ARCHAITECT-EXECUTION-ADMISSION-V1';

const REASONS = Object.freeze({
  HUMAN_AUTHORITY_INVALID: 'A current server-validated human session with an active execution-admission role is required.',
  PROJECT_MEMBERSHIP_INVALID: 'The current human is not an active OWNER or APPROVER in this project.',
  PROJECT_BINDING_MISMATCH: 'The project or canonical repository binding does not match the registered project.',
  PLAN_NOT_APPROVED: 'The exact current plan revision does not have a valid authoritative approval.',
  PLAN_REVISION_STALE: 'The requested plan revision is not the latest current revision.',
  PLAN_DIGEST_MISMATCH: 'The persisted plan digest does not match the requested approved plan.',
  PLAN_EXECUTION_EXCLUDED: 'The approved plan excludes provider execution or lacks an approved implementation scope.',
  TASK_NOT_IN_APPROVED_PLAN: 'The task is not present in both the approved plan and its current schedule.',
  TASK_DEPENDENCY_NOT_READY: 'One or more task dependencies are not completed.',
  TASK_STATUS_INVALID: 'The task status is inconsistent with an active execution lease.',
  TASK_LEASE_MISSING: 'No current active lease is bound to this task.',
  TASK_LEASE_STALE: 'The task lease is expired or does not match the current project, plan, or task.',
  TASK_LEASE_OWNER_MISMATCH: 'The current task lease owner does not match the trusted execution owner.',
  PROVIDER_UNQUALIFIED: 'The selected provider has no current qualified receipt for this project.',
  PROVIDER_IDENTITY_MISMATCH: 'The provider executable path, version, or observed binary digest is not verified.',
  WORKSPACE_NOT_PREPARED: 'A current prepared disposable workspace receipt is required.',
  WORKSPACE_BINDING_MISMATCH: 'The workspace is not bound to this project, plan revision, task, source revision, and approved scope.',
  WORKSPACE_INTEGRITY_UNVERIFIED: 'Workspace integrity has not been independently verified as current.',
  SANDBOX_UNQUALIFIED: 'Current operating-system sandbox qualification evidence is unavailable.',
  SANDBOX_POLICY_MISMATCH: 'The verified sandbox policy does not match the approved filesystem, network, process, and resource limits.',
  GRANT_EXPIRED: 'The referenced execution grant has expired.',
  GRANT_REVOKED: 'The referenced execution grant has been revoked.',
  GRANT_ALREADY_CONSUMED: 'The referenced execution grant has already been consumed.',
  GRANT_BINDING_MISMATCH: 'The referenced grant does not match this exact project, plan, task, provider, workspace, or sandbox.',
  ADMISSION_STATE_CHANGED_DURING_EVALUATION: 'Authoritative state changed while admission was being evaluated; refresh and retry.',
  AUTHORITATIVE_STATE_UNAVAILABLE: 'One or more authoritative records could not be verified.',
});

const ORDER = Object.freeze(Object.keys(REASONS));
const CONDITION_REASONS = Object.freeze({
  humanAuthority: ['HUMAN_AUTHORITY_INVALID', 'PROJECT_MEMBERSHIP_INVALID'],
  project: ['PROJECT_BINDING_MISMATCH'],
  approvedPlan: ['PLAN_NOT_APPROVED', 'PLAN_REVISION_STALE', 'PLAN_DIGEST_MISMATCH', 'PLAN_EXECUTION_EXCLUDED'],
  task: ['TASK_NOT_IN_APPROVED_PLAN', 'TASK_DEPENDENCY_NOT_READY', 'TASK_STATUS_INVALID'],
  lease: ['TASK_LEASE_MISSING', 'TASK_LEASE_STALE', 'TASK_LEASE_OWNER_MISMATCH'],
  provider: ['PROVIDER_UNQUALIFIED', 'PROVIDER_IDENTITY_MISMATCH'],
  workspace: ['WORKSPACE_NOT_PREPARED', 'WORKSPACE_BINDING_MISMATCH', 'WORKSPACE_INTEGRITY_UNVERIFIED'],
  sandbox: ['SANDBOX_UNQUALIFIED', 'SANDBOX_POLICY_MISMATCH'],
  grant: ['GRANT_EXPIRED', 'GRANT_REVOKED', 'GRANT_ALREADY_CONSUMED', 'GRANT_BINDING_MISMATCH'],
});
const NEXT_ACTIONS = Object.freeze({
  ADMISSION_STATE_CHANGED_DURING_EVALUATION: 'Refresh all project, plan, membership, lease, provider, workspace, and grant state, then start a new evaluation.',
  AUTHORITATIVE_STATE_UNAVAILABLE: 'Restore access to the authoritative project and authorization records, then evaluate again.',
  HUMAN_AUTHORITY_INVALID: 'Refresh the local workspace session, then evaluate again.',
  PROJECT_MEMBERSHIP_INVALID: 'Have an authorized project owner restore an active OWNER or APPROVER membership.',
  PROJECT_BINDING_MISMATCH: 'Verify the registered project and canonical repository binding.',
  PLAN_NOT_APPROVED: 'Review and approve the exact current plan through the existing approval workflow.',
  PLAN_REVISION_STALE: 'Refresh the plan and use its current revision.',
  PLAN_DIGEST_MISMATCH: 'Resolve the plan integrity mismatch before continuing.',
  PLAN_EXECUTION_EXCLUDED: 'Add a complete implementation scope and verification strategy through a new approved plan revision.',
  TASK_NOT_IN_APPROVED_PLAN: 'Refresh the current approved schedule and select a task that belongs to the exact approved plan.',
  TASK_DEPENDENCY_NOT_READY: 'Complete the task prerequisites before evaluating this task.',
  TASK_STATUS_INVALID: 'Refresh task state and acquire a current task lease before evaluating.',
  TASK_LEASE_MISSING: 'Acquire a current lease for this task under the authenticated local session.',
  TASK_LEASE_STALE: 'Reacquire the task lease after refreshing current project and plan state.',
  TASK_LEASE_OWNER_MISMATCH: 'Use the session that owns the active task lease or acquire a new lease for this session.',
  PROVIDER_UNQUALIFIED: 'Complete and record current Codex provider qualification for this project.',
  PROVIDER_IDENTITY_MISMATCH: 'Reinspect the installed Codex executable and bind its path, version, and digest to a current qualification receipt.',
  WORKSPACE_NOT_PREPARED: 'Prepare the project-bound disposable workspace for this exact plan and task.',
  WORKSPACE_BINDING_MISMATCH: 'Recreate or rebind the disposable workspace to the current project, plan, task, source revision, and approved scope.',
  WORKSPACE_INTEGRITY_UNVERIFIED: 'Run independent workspace integrity verification before continuing.',
  SANDBOX_UNQUALIFIED: 'Obtain current independent operating-system containment qualification evidence.',
  SANDBOX_POLICY_MISMATCH: 'Requalify the sandbox against the exact filesystem, network, process, and resource policy.',
  GRANT_EXPIRED: 'Request a fresh separately authorized execution grant if a later execution stage requires one.',
  GRANT_REVOKED: 'Do not reuse the revoked grant; obtain fresh authorization if a later execution stage requires it.',
  GRANT_ALREADY_CONSUMED: 'Do not replay a consumed grant.',
  GRANT_BINDING_MISMATCH: 'Resolve the grant binding mismatch; do not attempt provider dispatch.',
});
const SHA256 = /^[a-f0-9]{64}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonempty = value => typeof value === 'string' && value.length > 0 && value.length <= 2048;

function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  throw new TypeError('EXECUTION_ADMISSION_SNAPSHOT_INVALID');
}

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

function exactRequest(request) {
  const allowed = ['admissionRequestId', 'projectId', 'planId', 'planRevision', 'planDigest', 'taskId',
    'scheduleId', 'leaseId', 'workspaceId', 'providerId', 'grantId'];
  return request && Object.getPrototypeOf(request) === Object.prototype &&
    Object.keys(request).every(key => allowed.includes(key)) &&
    ['admissionRequestId', 'projectId', 'planId', 'taskId', 'scheduleId', 'providerId']
      .every(key => nonempty(request[key])) && positive(request.planRevision) && SHA256.test(request.planDigest) &&
    (request.leaseId == null || nonempty(request.leaseId)) &&
    (request.workspaceId == null || nonempty(request.workspaceId)) &&
    (request.grantId == null || nonempty(request.grantId));
}

function check(snapshot, request, now) {
  const codes = new Set();
  const project = snapshot?.project;
  const plan = snapshot?.plan;
  const approval = snapshot?.approval;
  const schedule = snapshot?.schedule;
  const task = schedule?.tasks?.find(item => item.taskId === request.taskId);
  const planTask = plan?.tasks?.find(item => item.id === request.taskId);
  const lease = request.leaseId ? schedule?.leases?.find(item => item.leaseId === request.leaseId && item.taskId === request.taskId) : null;
  const provider = snapshot?.provider;
  const qualification = snapshot?.providerQualification;
  const observation = snapshot?.providerObservation;
  const workspace = snapshot?.workspace;
  const sandbox = snapshot?.sandbox;
  const grant = request.grantId ? snapshot?.grant : null;
  const roles = ['OWNER', 'APPROVER'];
  const currentProject = project?.projectId === request.projectId &&
    project?.projectIdentityDigest === snapshot?.expectedProjectIdentityDigest &&
    project?.repositoryIdentity === snapshot?.expectedRepositoryIdentity &&
    project?.canonicalRepositoryRoot === snapshot?.expectedRepositoryRoot && project?.status === 'REGISTERED';

  const localSession = snapshot?.human?.assurance === 'LOCAL_OS_SESSION' && snapshot?.human?.sessionValidated === true;
  const githubSession = snapshot?.human?.assurance === 'GITHUB_OAUTH_USER' &&
    snapshot?.human?.sessionValidated === true && validTime(snapshot?.human?.sessionExpiresAt) &&
    Date.parse(snapshot.human.sessionExpiresAt) > now;
  if ((!localSession && !githubSession) || !nonempty(snapshot?.human?.identityDigest)) {
    codes.add('HUMAN_AUTHORITY_INVALID');
  }
  if (!snapshot?.human?.membership?.active || !roles.includes(snapshot.human.membership.role) ||
      !positive(snapshot.human.membership.sequence)) codes.add('PROJECT_MEMBERSHIP_INVALID');

  if (!currentProject || !SHA256.test(snapshot.expectedProjectIdentityDigest) || !nonempty(snapshot.sourceRevision)) codes.add('PROJECT_BINDING_MISMATCH');
  if (!plan || plan.planId !== request.planId || !positive(plan.planRevision) ||
      plan.planRevision !== request.planRevision || snapshot.latestPlanRevision !== request.planRevision ||
      plan.planStatus === 'superseded') codes.add('PLAN_REVISION_STALE');
  if (!plan || plan.planDigest !== request.planDigest || !SHA256.test(plan.planDigest ?? '') ||
      snapshot.planDigestVerified !== true || plan.projectId !== request.projectId ||
      plan.projectIdentityDigest !== snapshot.expectedProjectIdentityDigest ||
      plan.canonicalRepositoryRoot !== snapshot.expectedRepositoryRoot) codes.add('PLAN_DIGEST_MISMATCH');
  if (snapshot?.approvalProjectionStatus !== 'CURRENT' || snapshot?.approvalProjection?.status !== 'APPROVED' ||
      !approval || approval.authority !== 'SA-01' || approval.decision !== 'APPROVED' ||
      approval.projectId !== request.projectId || approval.projectIdentityDigest !== snapshot.expectedProjectIdentityDigest ||
      approval.repositoryIdentity !== snapshot.expectedRepositoryIdentity || approval.canonicalRepositoryRoot !== snapshot.expectedRepositoryRoot ||
      approval.planId !== request.planId || approval.planRevision !== request.planRevision ||
      approval.planDigest !== request.planDigest || approval.active !== true || approval.membershipValid !== true ||
      !nonempty(approval.approvalId) || !nonempty(approval.eventId) || !positive(approval.eventSequence) ||
      !positive(approval.planRegistryRevision) || approval.planRegistryRevision > (snapshot.revisions?.planRegistry ?? 0) ||
      !((approval.schema === 'EC-ARCHAITECT-PROJECT-APPROVAL-V1' &&
        approval.scopeDigest === legacyApprovalScopeDigest(plan?.authorizedImplementationScope ?? null)) ||
        (approval.schema === 'EC-ARCHAITECT-GITHUB-OWNER-PLAN-APPROVAL-V1' &&
          approval.scopeDigest === hash(plan?.authorizedImplementationScope ?? null))) ||
      approval.exclusionsDigest !== hash(plan?.explicitExclusions ?? null)) codes.add('PLAN_NOT_APPROVED');
  const files = plan?.authorizedImplementationScope?.files;
  const verification = plan?.authorizedImplementationScope?.verificationCommands;
  if (!Array.isArray(files) || !files.length || !Array.isArray(verification) || !verification.length ||
      !plan?.authorizedImplementationScope?.tasks?.includes(request.taskId) ||
      !Array.isArray(plan?.explicitExclusions) || plan.explicitExclusions.some(value =>
        /\b(?:provider|codex|developer|coding.agent) execution\b|\bexecution grants?\b/i.test(String(value)))) {
    codes.add('PLAN_EXECUTION_EXCLUDED');
  }

  if (!planTask || !task || !schedule || schedule.scheduleId !== request.scheduleId ||
      schedule.projectId !== request.projectId || schedule.projectIdentityDigest !== snapshot.expectedProjectIdentityDigest ||
      schedule.planIdentity !== `${request.planId}:r${request.planRevision}` || schedule.planDigest !== request.planDigest ||
      schedule.current !== true || !positive(schedule.revision) || !Array.isArray(planTask.dependencies) ||
      canonical(task.dependencies ?? []) !== canonical(planTask.dependencies ?? [])) codes.add('TASK_NOT_IN_APPROVED_PLAN');
  if (schedule && schedule.planVerificationRequirements &&
      canonical(schedule.planVerificationRequirements) !== canonical(plan?.verificationRequirements ?? [])) {
    codes.add('TASK_NOT_IN_APPROVED_PLAN');
  }
  if (task && (task.dependencies ?? []).some(dependency =>
    schedule.tasks.find(item => item.taskId === dependency)?.status !== 'COMPLETED')) codes.add('TASK_DEPENDENCY_NOT_READY');
  if (task && task.status !== 'IN_PROGRESS') codes.add('TASK_STATUS_INVALID');

  if (!lease || lease.status !== 'ACTIVE') codes.add('TASK_LEASE_MISSING');
  if (lease && (!validTime(lease.expiresAt) || Date.parse(lease.expiresAt) <= now || lease.projectId !== request.projectId ||
      lease.projectIdentityDigest !== snapshot.expectedProjectIdentityDigest || lease.planDigest !== request.planDigest ||
      lease.taskId !== request.taskId)) codes.add('TASK_LEASE_STALE');
  if (lease && (!nonempty(lease.ownerId) || lease.ownerId !== snapshot.expectedLeaseOwnerId)) {
    codes.add('TASK_LEASE_OWNER_MISMATCH');
  }

  if (!provider || provider.providerId !== request.providerId || provider.providerId !== 'codex' ||
      !qualification || qualification.providerId !== request.providerId || qualification.status !== 'qualified' ||
      qualification.executionAuthorization !== 'not-granted' || !nonempty(qualification.qualificationId) ||
      !Array.isArray(qualification.evidence) || !qualification.evidence.length ||
      !validTime(qualification.qualifiedAt) || Date.parse(qualification.qualifiedAt) > now ||
      (qualification.expiresAt != null && (!validTime(qualification.expiresAt) || Date.parse(qualification.expiresAt) <= now)) ||
      qualification.projectId !== request.projectId ||
      qualification.projectIdentityDigest !== snapshot.expectedProjectIdentityDigest) codes.add('PROVIDER_UNQUALIFIED');
  if (!observation || observation.verified !== true || observation.providerId !== request.providerId ||
      !nonempty(observation.executablePath) || observation.executablePath[0] !== '/' ||
      !nonempty(observation.version) || !SHA256.test(observation.executableSha256 ?? '') ||
      !validTime(observation.observedAt) || Date.parse(observation.observedAt) > now ||
      now - Date.parse(observation.observedAt) > 5 * 60_000 ||
      qualification?.executablePath !== observation.executablePath ||
      qualification?.version !== observation.version || qualification?.executableSha256 !== observation.executableSha256) {
    codes.add('PROVIDER_IDENTITY_MISMATCH');
  }

  if (!workspace || workspace.workspaceId !== request.workspaceId || workspace.status !== 'ACTIVE' ||
      workspace.projectId !== request.projectId || workspace.preparationReceipt?.status !== 'CURRENT' ||
      workspace.preparationReceipt?.workspaceId !== workspace.workspaceId) codes.add('WORKSPACE_NOT_PREPARED');
  if (!workspace || workspace.projectIdentityDigest !== snapshot.expectedProjectIdentityDigest ||
      workspace.canonicalRepositoryRoot !== snapshot.expectedRepositoryRoot ||
      workspace.admissionBinding?.planId !== request.planId || workspace.admissionBinding?.planRevision !== request.planRevision ||
      workspace.admissionBinding?.planDigest !== request.planDigest || workspace.admissionBinding?.taskId !== request.taskId ||
      workspace.admissionBinding?.sourceRevision !== snapshot.sourceRevision ||
      canonical(workspace.admissionBinding?.approvedFileScope ?? null) !== canonical(files ?? null) ||
      canonical(workspace.admissionBinding?.verificationRequirements ?? null) !== canonical(plan?.verificationRequirements ?? null) ||
      workspace.admissionBinding?.providerId !== request.providerId || workspace.policy?.filesystem !== 'workspace-only' ||
      workspace.policy?.network !== 'deny' || workspace.policy?.process !== 'provider-native' ||
      workspace.policy?.secrets !== 'deny') codes.add('WORKSPACE_BINDING_MISMATCH');
  if (workspace && (workspace.integrityStatus !== 'CURRENT' ||
      workspace.integrityReceipt?.status !== 'CURRENT' || workspace.integrityReceipt?.workspaceId !== workspace.workspaceId ||
      workspace.integrityReceipt?.integrityVerified !== true)) codes.add('WORKSPACE_INTEGRITY_UNVERIFIED');

  if (!sandbox || sandbox.status !== 'qualified' || sandbox.current !== true ||
      !nonempty(sandbox.qualificationId) || !SHA256.test(sandbox.evidenceDigest ?? '') ||
      !validTime(sandbox.verifiedAt) || Date.parse(sandbox.verifiedAt) > now ||
      !validTime(sandbox.expiresAt) || Date.parse(sandbox.expiresAt) <= now) {
    codes.add('SANDBOX_UNQUALIFIED');
  }
  if (!sandbox || sandbox.projectId !== request.projectId ||
      sandbox.projectIdentityDigest !== snapshot.expectedProjectIdentityDigest ||
      sandbox.workspaceId !== request.workspaceId || sandbox.planDigest !== request.planDigest ||
      sandbox.providerId !== request.providerId || sandbox.capabilities?.filesystemContainment !== true ||
      sandbox.capabilities?.processIsolation !== true || sandbox.capabilities?.networkIsolation !== true ||
      sandbox.capabilities?.resourceLimits !== true || !SHA256.test(sandbox.policyDigest ?? '') || sandbox.policyDigest !== workspace?.policyDigest ||
      sandbox.policyDigest !== hash(workspace?.policy ?? null)) {
    codes.add('SANDBOX_POLICY_MISMATCH');
  }

  if (request.grantId && !grant) codes.add('GRANT_BINDING_MISMATCH');
  if (grant) {
    if (grant.status === 'REVOKED') codes.add('GRANT_REVOKED');
    if (grant.status === 'CONSUMED') codes.add('GRANT_ALREADY_CONSUMED');
    if (!validTime(grant.expiresAt) || Date.parse(grant.expiresAt) <= now) codes.add('GRANT_EXPIRED');
    if (grant.grantId !== request.grantId || grant.status !== 'ISSUED' || grant.projectId !== request.projectId ||
        grant.projectIdentityDigest !== snapshot.expectedProjectIdentityDigest || grant.planId !== request.planId ||
        grant.planRevision !== request.planRevision || grant.planDigest !== request.planDigest ||
        grant.taskId !== request.taskId || grant.providerId !== request.providerId ||
        grant.workspaceId !== request.workspaceId || grant.sandboxQualificationId !== sandbox?.qualificationId) {
      codes.add('GRANT_BINDING_MISMATCH');
    }
  }

  const reasonCodes = ORDER.filter(code => codes.has(code));
  const references = {
    projectId: currentProject ? project.projectId : null,
    planId: plan?.planId === request.planId ? plan.planId : null,
    planRevision: plan?.planRevision ?? null,
    planDigest: plan?.planDigest ?? null,
    taskId: task?.taskId ?? null,
    scheduleId: schedule?.scheduleId ?? null,
    leaseId: lease?.leaseId ?? null,
    providerQualificationId: qualification?.qualificationId ?? null,
    workspaceId: workspace?.workspaceId ?? null,
    sandboxQualificationId: sandbox?.qualificationId ?? null,
    grantId: grant?.grantId ?? null,
  };
  return { reasonCodes, references, revisions: snapshot?.revisions ?? {}, authoritativeStateDigest: hash(snapshot) };
}

function resultFor(request, evaluatedAt, evaluation, changed = false) {
  const codes = changed ? ['ADMISSION_STATE_CHANGED_DURING_EVALUATION'] : evaluation.reasonCodes;
  const reasonCodes = ORDER.filter(code => codes.includes(code));
  const stateChanged = reasonCodes.includes('ADMISSION_STATE_CHANGED_DURING_EVALUATION') ||
    reasonCodes.includes('AUTHORITATIVE_STATE_UNAVAILABLE');
  const conditions = Object.fromEntries(Object.entries(CONDITION_REASONS).map(([name, relevant]) => [
    name,
    name === 'grant' && !request.grantId ? 'NOT_REQUESTED' :
      stateChanged ? 'RECHECK_REQUIRED' :
        relevant.some(code => reasonCodes.includes(code)) ? 'BLOCKED' : 'VERIFIED',
  ]));
  const nextActions = reasonCodes.length
    ? [...new Set(reasonCodes.map(code => NEXT_ACTIONS[code]).filter(Boolean))]
    : ['Admission establishes eligibility only. Provider dispatch remains disabled; any later execution stage must revalidate current authority and state.'];
  const result = {
    schema: EXECUTION_ADMISSION_SCHEMA,
    decision: reasonCodes.length ? 'REJECTED' : 'ADMITTED',
    reasonCodes,
    explanations: reasonCodes.map(code => ({ code, message: REASONS[code] })),
    conditions,
    nextActions,
    request: { admissionRequestId: request.admissionRequestId, projectId: request.projectId,
      planId: request.planId, planRevision: request.planRevision, taskId: request.taskId,
      scheduleId: request.scheduleId, leaseId: request.leaseId ?? null, providerId: request.providerId,
      workspaceId: request.workspaceId ?? null, grantId: request.grantId ?? null },
    references: evaluation.references ?? {},
    evaluatedAt,
    authoritativeRevisions: evaluation.revisions ?? {},
    authoritativeStateDigest: evaluation.authoritativeStateDigest ?? null,
    consistency: 'DOUBLE_READ_STABLE_NOT_ATOMIC_CROSS_STORE',
    decisionScope: 'ELIGIBILITY_ONLY',
    executionAuthorization: 'not-granted',
    providerDispatch: 'disabled',
    auditStatus: 'READ_ONLY_DECISION_NOT_PERSISTED',
  };
  result.decisionDigest = hash(result);
  return Object.freeze(result);
}

/** Evaluate two complete authoritative snapshots; any observed drift is rejected. No input is mutated. */
export async function evaluateExecutionAdmission({ request, resolveAuthoritativeState, now = () => new Date() } = {}) {
  const evaluatedAtValue = now();
  const evaluatedAt = evaluatedAtValue instanceof Date ? evaluatedAtValue.toISOString() : String(evaluatedAtValue);
  const at = Date.parse(evaluatedAt);
  const safeRequest = exactRequest(request) ? Object.freeze({ ...request }) : {
    admissionRequestId: nonempty(request?.admissionRequestId) ? request.admissionRequestId : 'invalid-request',
    projectId: nonempty(request?.projectId) ? request.projectId : 'invalid-project',
    planId: nonempty(request?.planId) ? request.planId : 'invalid-plan',
    planRevision: positive(request?.planRevision) ? request.planRevision : 1,
    planDigest: SHA256.test(request?.planDigest ?? '') ? request.planDigest : '0'.repeat(64),
    taskId: nonempty(request?.taskId) ? request.taskId : 'invalid-task',
    scheduleId: nonempty(request?.scheduleId) ? request.scheduleId : 'invalid-schedule',
    leaseId: nonempty(request?.leaseId) ? request.leaseId : null,
    workspaceId: nonempty(request?.workspaceId) ? request.workspaceId : null,
    providerId: nonempty(request?.providerId) ? request.providerId : 'codex',
    grantId: null,
  };
  if (typeof resolveAuthoritativeState !== 'function' || !Number.isFinite(at)) {
    return resultFor(safeRequest, evaluatedAt, { reasonCodes: ['AUTHORITATIVE_STATE_UNAVAILABLE'], references: {}, revisions: {} });
  }
  try {
    const first = await resolveAuthoritativeState(safeRequest);
    if (!first || !first.project || !first.plan || !first.schedule || !first.expectedProjectIdentityDigest ||
        !first.expectedRepositoryRoot || !first.expectedRepositoryIdentity) {
      return resultFor(safeRequest, evaluatedAt, { reasonCodes: ['AUTHORITATIVE_STATE_UNAVAILABLE'], references: {}, revisions: {} });
    }
    const initial = check(first, safeRequest, at);
    const second = await resolveAuthoritativeState(safeRequest);
    if (!second || initial.authoritativeStateDigest !== hash(second)) return resultFor(safeRequest, evaluatedAt, initial, true);
    const finalClock = now();
    const finalAt = finalClock instanceof Date ? finalClock.getTime() : Date.parse(String(finalClock));
    if (!Number.isFinite(finalAt) || finalAt < at) return resultFor(safeRequest, evaluatedAt,
      { reasonCodes: ['AUTHORITATIVE_STATE_UNAVAILABLE'], references: {}, revisions: {} });
    const finalCheck = check(second, safeRequest, finalAt);
    if (!exactRequest(request) || Object.keys(request).length !== Object.keys(safeRequest).length ||
        Object.keys(safeRequest).some(key => request[key] !== safeRequest[key])) {
      finalCheck.reasonCodes.push('AUTHORITATIVE_STATE_UNAVAILABLE');
    }
    return resultFor(safeRequest, evaluatedAt, finalCheck);
  } catch {
    return resultFor(safeRequest, evaluatedAt, { reasonCodes: ['AUTHORITATIVE_STATE_UNAVAILABLE'], references: {}, revisions: {} });
  }
}

export function admissionProjection({ schedule = null, sandboxQualification = 'NOT_VERIFIED' } = {}) {
  return Object.freeze({ schema: EXECUTION_ADMISSION_SCHEMA, status: 'NOT_EVALUATED', decision: null,
    reasonCodes: [], validatedTask: null, scheduleId: schedule?.scheduleId ?? null,
    sandboxQualification, executionAuthorization: 'not-granted', providerDispatch: 'disabled',
    nextActions: ['Select a scheduled task and request an admission evaluation.',
      'Complete provider, workspace, lease, and native sandbox qualification before any execution stage.'] });
}

export const executionAdmissionReasons = REASONS;

// Internal preflight only. No HTTP/CLI input can select a trust anchor, assert
// a grant, or turn a matching observation into execution authority.
export async function inspectControlledExecution({ request, resolveAuthoritativeState, measure, publicKey, now = () => new Date() }) {
  const closed = { dispatchGate: 'CLOSED', executionAuthorization: 'not-granted' };
  try {
    const copy = Object.freeze({ ...request });
    let state;
    const read = async () => (state = structuredClone(await resolveAuthoritativeState(copy)));
    const eligibility = await evaluateExecutionAdmission({ request: copy, resolveAuthoritativeState: read, now });
    if (eligibility.decision !== 'ADMITTED' || !copy.grantId) return { ...closed, status: 'ADMISSION_REQUIRED' };
    const { grant, implementation, runtime, workspace, providerQualification, human } = state;
    const intent = grant.intent;
    parseBoundGrantIntent(intent);
    if (intent.maxUses !== 1 || intent.grantId !== copy.grantId || grant.intentDigest !== hash(intent) ||
        intent.project.projectIdentityDigest !== state.expectedProjectIdentityDigest || intent.project.projectId !== copy.projectId ||
        intent.repository.repositoryIdentity !== state.expectedRepositoryIdentity ||
        intent.repository.canonicalRoot !== state.expectedRepositoryRoot || intent.repository.baselineHead !== state.sourceRevision ||
        intent.repository.sourceSnapshotDigest !== workspace.snapshotDigest ||
        intent.repository.rootInstanceId !== state.project.rootInstanceId ||
        intent.workspace.canonicalRoot !== workspace.workspaceRoot ||
        intent.workspace.workspaceIdentityDigest !== workspace.identityDigest ||
        intent.workspace.rootInstanceId !== workspace.rootInstanceId ||
        intent.request.taskSpecDigest !== hash(state.plan.tasks.find(task => task.id === copy.taskId)) ||
        intent.request.requestDigest !== state.executionRequestDigest ||
        intent.provider.platformProfileDigest !== runtime.runtimeDigest ||
        intent.provider.qualificationDigest !== hash(providerQualification) ||
        intent.network.transportProfileDigest !== runtime.brokerDigest ||
        !validTime(providerQualification.expiresAt) ||
        !validTime(human.sessionExpiresAt) ||
        intent.plan.planId !== copy.planId || intent.plan.revision !== copy.planRevision ||
        intent.plan.planDigest !== copy.planDigest || intent.plan.approvalEventId !== state.approval.eventId ||
        intent.request.taskId !== copy.taskId || intent.request.scheduleId !== copy.scheduleId ||
        intent.workspace.workspaceId !== copy.workspaceId || intent.workspace.policyDigest !== workspace.policyDigest ||
        intent.provider.providerId !== copy.providerId || intent.provider.qualificationId !== providerQualification.qualificationId ||
        intent.provider.version !== state.providerObservation.version ||
        intent.plan.approvedScopeDigest !== state.approval.scopeDigest ||
        intent.approver.principalId !== human.principalId || !nonempty(human.principalId) ||
        grant.membershipSequence !== human.membership.sequence ||
        intent.provider.executableSha256 !== state.providerObservation.executableSha256 || grant.expiresAt !== intent.expiresAt ||
        human.assurance !== 'GITHUB_OAUTH_USER' || human.membership.role !== 'OWNER' ||
        implementation?.active !== true || implementation.membershipSequence !== human.membership.sequence ||
        implementation.intentDigest !== grant.intentDigest || implementation.leaseId !== copy.leaseId ||
        implementation.ownerId !== human.identityDigest || implementation.eventId === state.approval.eventId ||
        !nonempty(implementation.eventId) || !validTime(implementation.expiresAt) ||
        Date.parse(implementation.expiresAt) <= now().getTime() ||
        intent.request.taskIdentityDigest !== state.taskIdentityDigest ||
        intent.operations.promptDigest !== state.approvedPromptDigest ||
        hash(intent.operations.allowedCommands) !== state.approvedCommandsDigest ||
        hash(intent.limits) !== state.approvedLimitsDigest ||
        hash(intent.filesystem) !== state.approvedFilesystemDigest ||
        !intent.filesystem.writePaths.length ||
        intent.filesystem.writePaths.some(file => !state.plan.authorizedImplementationScope.files.includes(file))) {
      return { ...closed, status: 'AUTHORITY_MISMATCH' };
    }
    const binding = Object.freeze({ challenge: randomBytes(32).toString('hex'),
      stateDigest: eligibility.authoritativeStateDigest, intentDigest: grant.intentDigest,
      policyDigest: workspace.policyDigest, runtimeDigest: runtime.runtimeDigest, imageDigest: runtime.imageDigest,
      launcherDigest: runtime.launcherDigest, brokerDigest: runtime.brokerDigest,
      snapshotDigest: workspace.snapshotDigest, implementationAuthorizationDigest: hash(implementation) });
    const { report, signature } = await measure(binding);
    const refreshed = await evaluateExecutionAdmission({ request: copy, resolveAuthoritativeState: read, now });
    if (refreshed.decision !== 'ADMITTED' || refreshed.authoritativeStateDigest !== binding.stateDigest ||
        Date.parse(implementation.expiresAt) <= now().getTime()) return { ...closed, status: 'ADMISSION_CHANGED' };
    const result = verifyIsolationReport({ report, signature, publicKey, expected: binding, at: now().getTime() });
    return { ...closed, status: 'PREFLIGHT_ONLY', reportDigest: result.reportDigest };
  } catch {
    return { ...closed, status: 'PREFLIGHT_UNVERIFIED' };
  }
}
