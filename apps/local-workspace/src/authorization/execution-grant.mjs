import { randomUUID } from 'node:crypto';
import { authorizationDigest } from './authorization-repository.mjs';
import { parseGrantIntent, GRANT_INTENT_SCHEMA } from './grant-intent.mjs';
import { assertGitHubSessionIdentity } from './human-identity.mjs';

const GRANT_SCHEMA = 'EC-ARCHAITECT-EXECUTION-GRANT-RECORD-V1';
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

export class ExecutionGrantError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function reject(code) { throw new ExecutionGrantError(code); }

function confirmedIntent(state, confirmationId, intentDigest) {
  const matches = Object.values(state?.grantConfirmations ?? {}).filter(record =>
    record.confirmationId === confirmationId && record.intentDigest === intentDigest && record.confirmedAt);
  if (matches.length !== 1) reject('EXECUTION_GRANT_CONFIRMATION_REQUIRED');
  return matches[0];
}

function activeMembership(state, record) {
  const member = state?.githubMembers?.[record.principalId];
  return member && member.sequence === record.membershipSequence && member.role === record.role &&
    ['OWNER', 'APPROVER'].includes(member.role);
}

function activePlanApproval(state, intent, binding) {
  return Object.values(state?.approvals ?? {}).some(approval =>
    approval.status === 'ACTIVE' && approval.decision === 'APPROVED' &&
    approval.approvalId === intent.plan.approvalId &&
    approval.projectId === binding.projectId &&
    approval.projectIdentityDigest === binding.projectIdentityDigest &&
    approval.canonicalRepositoryRoot === binding.repositoryRoot &&
    approval.planId === intent.plan.planId &&
    approval.planRevision === intent.plan.revision &&
    approval.planDigest === intent.plan.planDigest &&
    approval.scopeDigest === intent.plan.approvedScopeDigest);
}

function assertIntent(record, binding) {
  const intent = record.intent;
  if (!intent || intent.schema !== GRANT_INTENT_SCHEMA || intent.maxUses !== 1 ||
      intent.grantId !== record.grantId || intent.approver?.confirmationId !== record.confirmationId ||
      intent.project?.projectId !== binding.projectId ||
      intent.project?.projectIdentityDigest !== binding.projectIdentityDigest ||
      intent.repository?.canonicalRoot !== binding.repositoryRoot ||
      intent.repository?.repositoryIdentity !== binding.repositoryIdentity ||
      authorizationDigest(intent) !== record.intentDigest ||
      !timestamp(intent.expiresAt) || !digest(record.admissionDigest)) {
    reject('EXECUTION_GRANT_BINDING_INVALID');
  }
}

export const executionGrantOperations = Object.freeze({
  'execution-grant-issue': { kind: 'project', terminal: false, transition({ state, event, binding }) {
    const record = event.payload.record;
    if (!record || record.schema !== GRANT_SCHEMA || !record.grantId ||
        state?.executionGrants?.[record.grantId] || record.status !== 'ISSUED' ||
        !timestamp(record.issuedAt) || record.issuedAt > event.recordedAt || !timestamp(record.expiresAt) ||
        !(event.recordedAt < record.expiresAt)) reject('EXECUTION_GRANT_ISSUE_INVALID');
    assertIntent(record, binding);
    if (record.expiresAt !== record.intent.expiresAt ||
        record.principalId !== record.intent.approver.principalId ||
        record.role !== record.intent.approver.role ||
        record.membershipEventId !== record.intent.approver.membershipEventId ||
        !activeMembership(state, record) || !activePlanApproval(state, record.intent, binding)) {
      reject('EXECUTION_GRANT_AUTHORITY_INVALID');
    }
    const confirmation = confirmedIntent(state, record.confirmationId, record.intentDigest);
    if (confirmation.grantId !== record.grantId || confirmation.principalId !== record.principalId ||
        confirmation.membershipSequence !== record.membershipSequence ||
        confirmation.sessionIdentityDigest !== record.sessionIdentityDigest ||
        Object.values(state.executionGrants ?? {}).some(item => item.confirmationId === record.confirmationId)) {
      reject('EXECUTION_GRANT_CONFIRMATION_INVALID');
    }
    return { ...state, executionGrants: { ...state.executionGrants, [record.grantId]: record } };
  } },
  'execution-grant-consume': { kind: 'project', terminal: false, transition({ state, event, binding }) {
    const { grantId, intentDigest, admissionDigest, executionRequestId, taskId, leaseId } = event.payload;
    const record = state?.executionGrants?.[grantId];
    if (!record || record.status !== 'ISSUED' || !(event.recordedAt < record.expiresAt) ||
        record.intentDigest !== intentDigest || record.admissionDigest !== admissionDigest ||
        record.intent.request.requestId !== executionRequestId || record.intent.request.taskId !== taskId ||
        typeof leaseId !== 'string' || !leaseId || !activeMembership(state, record) ||
        !activePlanApproval(state, record.intent, binding)) reject('EXECUTION_GRANT_CONSUME_DENIED');
    assertIntent(record, binding);
    const next = { ...record, status: 'CONSUMED', consumedAt: event.recordedAt,
      consumptionEventSequence: event.sequence, leaseId };
    return { ...state, executionGrants: { ...state.executionGrants, [grantId]: next } };
  } },
  'execution-grant-revoke': { kind: 'project', terminal: false, transition({ state, event, binding }) {
    const { grantId, principalId, membershipSequence } = event.payload;
    const record = state?.executionGrants?.[grantId];
    const member = state?.githubMembers?.[principalId];
    if (!record || record.status === 'REVOKED' ||
        record.intent.project.projectId !== binding.projectId ||
        !member || member.sequence !== membershipSequence || member.role !== 'OWNER') {
      reject('EXECUTION_GRANT_REVOKE_DENIED');
    }
    const next = { ...record, status: 'REVOKED', revokedAt: event.recordedAt,
      revocationEventSequence: event.sequence, revokedBy: principalId,
      terminationRequested: record.status === 'CONSUMED' };
    return { ...state, executionGrants: { ...state.executionGrants, [grantId]: next } };
  } },
});

/** A storage operation only. The live dispatch path remains disabled. */
export class ExecutionGrantLifecycle {
  constructor({ repository, binding, verifyAdmission }) {
    if (!repository || !binding || typeof verifyAdmission !== 'function') reject('EXECUTION_GRANT_CONFIGURATION_INVALID');
    this.repository = repository;
    this.binding = binding;
    this.verifyAdmission = verifyAdmission;
  }

  async issue({ confirmedIntent: intent, confirmationId, session, isSessionCurrent }) {
    try { assertGitHubSessionIdentity(session); } catch { reject('EXECUTION_GRANT_SESSION_REQUIRED'); }
    if (isSessionCurrent?.() !== true) reject('EXECUTION_GRANT_SESSION_REQUIRED');
    const candidate = parseGrantIntent(Object.fromEntries(Object.keys(intent ?? {}).filter(key =>
      ['provider', 'repository', 'workspace', 'plan', 'request', 'filesystem', 'network', 'operations', 'limits', 'expiresAt'].includes(key))
      .map(key => [key, key === 'plan' ? {
        planId: intent.plan?.planId, revision: intent.plan?.revision, planDigest: intent.plan?.planDigest,
      } : intent[key]])));
    const result = await this.repository.transact(this.binding, async ({ current }) => {
      const state = current.state;
      const digestOfIntent = authorizationDigest(intent);
      const confirmation = confirmedIntent(state, confirmationId, digestOfIntent);
      if (confirmation.principalId !== session.principalId ||
          confirmation.sessionIdentityDigest !== session.sessionIdentityDigest ||
          confirmation.grantId !== intent.grantId || !activeMembership(state, confirmation) ||
          Date.parse(confirmation.expiresAt) <= Date.now() ||
          Date.parse(candidate.expiresAt) <= Date.now() ||
          intent.project?.projectId !== current.binding.projectId ||
          intent.repository?.repositoryIdentity !== current.binding.repositoryIdentity ||
          intent.repository?.canonicalRoot !== current.binding.repositoryRoot ||
          !activePlanApproval(state, intent, current.binding)) reject('EXECUTION_GRANT_ISSUE_DENIED');
      if (state.executionGrants?.[intent.grantId]) reject('EXECUTION_GRANT_ALREADY_ISSUED');
      const admission = await this.verifyAdmission({ intent, binding: current.binding });
      if (!admission || admission.verified !== true || admission.dispatchGate !== 'CLOSED' ||
          !digest(admission.evidenceDigest)) reject('EXECUTION_GRANT_ADMISSION_UNVERIFIED');
      const issuedAt = new Date().toISOString();
      const record = { schema: GRANT_SCHEMA, grantId: intent.grantId, confirmationId,
        intent, intentDigest: digestOfIntent, admissionDigest: admission.evidenceDigest,
        principalId: confirmation.principalId, role: confirmation.role,
        membershipEventId: confirmation.membershipEventId,
        membershipSequence: confirmation.membershipSequence,
        sessionIdentityDigest: confirmation.sessionIdentityDigest,
        status: 'ISSUED', issuedAt, expiresAt: intent.expiresAt };
      return { requestId: `grant-issue-${record.grantId}`, expectedSequence: current.sequence,
        type: 'execution-grant-issue', payload: { record } };
    }, { beforePublish: () => {
      try { assertGitHubSessionIdentity(session); } catch { reject('EXECUTION_GRANT_SESSION_REQUIRED'); }
      if (isSessionCurrent() !== true) reject('EXECUTION_GRANT_SESSION_REQUIRED');
    } });
    return { grant: result.view.state.executionGrants[intent.grantId], eventId: result.event.eventId };
  }

  async consume({ grantId, intentDigest, admissionDigest, executionRequestId, taskId, leaseId, verifyCurrent }) {
    if (typeof verifyCurrent !== 'function') reject('EXECUTION_GRANT_ADMISSION_UNVERIFIED');
    const result = await this.repository.transact(this.binding, async ({ current }) => {
      const record = current.state?.executionGrants?.[grantId];
      if (!record || record.status !== 'ISSUED' ||
          record.intentDigest !== intentDigest || record.admissionDigest !== admissionDigest ||
          record.intent.request.requestId !== executionRequestId || record.intent.request.taskId !== taskId ||
          Date.parse(record.expiresAt) <= Date.now()) reject('EXECUTION_GRANT_CONSUME_DENIED');
      if (await verifyCurrent({ intent: record.intent, leaseId }) !== true) reject('EXECUTION_GRANT_ADMISSION_UNVERIFIED');
      return { requestId: `grant-consume-${grantId}`, expectedSequence: current.sequence,
        type: 'execution-grant-consume', payload: { grantId, intentDigest, admissionDigest,
          executionRequestId, taskId, leaseId } };
    });
    return { grant: result.view.state.executionGrants[grantId], eventId: result.event.eventId };
  }

  async revoke({ grantId, session, isSessionCurrent }) {
    try { assertGitHubSessionIdentity(session); } catch { reject('EXECUTION_GRANT_SESSION_REQUIRED'); }
    if (isSessionCurrent?.() !== true) reject('EXECUTION_GRANT_SESSION_REQUIRED');
    const result = await this.repository.transact(this.binding, ({ current }) => {
      const member = current.state?.githubMembers?.[session.principalId];
      const record = current.state?.executionGrants?.[grantId];
      if (!member || member.role !== 'OWNER' || !record || record.status === 'REVOKED') {
        reject('EXECUTION_GRANT_REVOKE_DENIED');
      }
      return { requestId: `grant-revoke-${grantId}`, expectedSequence: current.sequence,
        type: 'execution-grant-revoke', payload: { grantId, principalId: session.principalId,
          membershipSequence: member.sequence } };
    }, { beforePublish: () => {
      try { assertGitHubSessionIdentity(session); } catch { reject('EXECUTION_GRANT_SESSION_REQUIRED'); }
      if (isSessionCurrent() !== true) reject('EXECUTION_GRANT_SESSION_REQUIRED');
    } });
    return { grant: result.view.state.executionGrants[grantId], eventId: result.event.eventId };
  }
}
