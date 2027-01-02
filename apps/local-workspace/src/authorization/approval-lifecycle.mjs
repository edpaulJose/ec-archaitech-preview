import { validateCompletionChoice } from './authorization-validator.mjs';
import crypto from 'node:crypto';
import { assertSessionIdentity } from './human-identity.mjs';
import { authorizationDigest } from './authorization-repository.mjs';
import { resolveGitHubProjectApprover } from './trusted-context.mjs';
import { PLAN_ENVELOPE_V2, PlanApprovalError, validatePlan } from '../engineering-plan-approval.mjs';

const DIGEST = /^[a-f0-9]{64}$/;
const DECISIONS = new Set(['APPROVED', 'REJECTED']);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => JSON.stringify(value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  : Array.isArray(value) ? value.map(canonical) : value);
const digest = value => sha256(canonical(value));
const scopeDigest = scope => digest(scope);

function binding(identity) {
  const root = identity?.repositoryRoot ?? identity?.canonicalRepositoryRoot;
  const projectIdentityDigest = identity?.identityDigest ?? identity?.projectIdentityDigest;
  if (!identity?.projectId || !root || !projectIdentityDigest) throw new Error('APPROVAL_PROJECT_IDENTITY_REQUIRED');
  return { projectId: String(identity.projectId), projectIdentityDigest: String(projectIdentityDigest), canonicalRepositoryRoot: String(root) };
}

function projectBinding(identity, installationId, repositoryIdentity = null) {
  const b = binding(identity);
  return { kind: 'project', installationId: String(installationId), projectId: b.projectId,
    repositoryRoot: b.canonicalRepositoryRoot,
    repositoryIdentity: String(repositoryIdentity ?? identity.repositoryIdentity ?? b.canonicalRepositoryRoot),
    projectIdentityDigest: b.projectIdentityDigest };
}

const githubApprovalSchema = 'EC-ARCHAITECT-GITHUB-OWNER-PLAN-APPROVAL-V1';
const githubApprovalEvent = 'github-owner-plan-approved';
const githubRequirementsConfirmationSchema = 'EC-ARCHAITECT-GITHUB-OWNER-REQUIREMENTS-CONFIRMATION-V1';
const githubRequirementsConfirmationEvent = 'github-owner-requirements-confirmed-v1';
const githubRequirementsDeferralSchema = 'EC-ARCHAITECT-GITHUB-OWNER-REQUIREMENTS-DEFERRAL-V1';
const githubRequirementsDeferralEvent = 'github-owner-requirements-deferred-v1';
const workspaceEnrollmentEvent = 'github-owner-development-workspace-enrolled-v1';
const workspaceEnrollmentSchema = 'EC-ARCHAITECT-DEVELOPMENT-WORKSPACE-ENROLLMENT-V1';
const noExecution = Object.freeze(Object.fromEntries(
  ['execution', 'provider', 'developer', 'deployment'].map(name => [name + 'Authorization', 'not-granted'])));
const legacyExclusions = values => [...values].map(String).sort();
const planKey = plan => `${plan.planId}:${plan.planRevision}`;
const gitHubRepository = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const digestFields = ['projectIdentityDigest', 'planDigest', 'scopeDigest', 'exclusionsDigest'];
const positiveSequence = value => Number.isSafeInteger(value) && value > 0;
const eventFields = ['schema', 'approvalId', 'projectId', 'repositoryIdentity', 'canonicalRepositoryRoot',
  'planId', 'planRevision', 'planRegistryRevision', 'decision', 'purpose', 'principalId', 'role',
  'assurance', 'membershipSequence', ...digestFields, ...Object.keys(noExecution)];

function replayGitHubApproval({ binding, state, event }) {
  const record = event.payload?.record;
  if (!record || Object.keys(event.payload).length !== 1 ||
      Object.keys(record).length !== eventFields.length || !eventFields.every(key => Object.hasOwn(record, key)) ||
      record.schema !== githubApprovalSchema || record.decision !== 'APPROVED' || record.purpose !== 'PLANNING_ONLY' ||
      typeof record.approvalId !== 'string' || !/^[a-f0-9-]{36}$/.test(record.approvalId) ||
      record.role !== 'OWNER' || record.assurance !== 'GITHUB_OAUTH_USER' ||
      typeof record.principalId !== 'string' || !/^github:[1-9][0-9]*$/.test(record.principalId) ||
      !Number.isSafeInteger(Number(record.principalId.slice(7))) ||
      record.projectId !== binding.projectId || record.projectIdentityDigest !== binding.projectIdentityDigest ||
      record.repositoryIdentity !== binding.repositoryIdentity || !gitHubRepository.test(record.repositoryIdentity) ||
      record.canonicalRepositoryRoot !== binding.repositoryRoot || record.planId !== 'A1-PLAN-01' ||
      !positiveSequence(record.planRevision) || !positiveSequence(record.planRegistryRevision) ||
      !positiveSequence(record.membershipSequence) || record.membershipSequence >= event.sequence ||
      !digestFields.every(key => typeof record[key] === 'string' && DIGEST.test(record[key])) ||
      !Object.keys(noExecution).every(key => record[key] === noExecution[key])) {
    throw new Error('APPROVAL_RECORD_INVALID');
  }
  const member = state?.githubMembers?.[record.principalId];
  if (member?.role !== 'OWNER' || member.sequence !== record.membershipSequence) {
    throw new Error('APPROVAL_ROLE_REQUIRED');
  }
  const previous = state.githubOwnerPlanApprovals ?? {};
  const key = planKey(record);
  if (previous[key] || Object.values(previous).some(item => item.approvalId === record.approvalId) ||
      Object.values(state.approvals ?? {}).some(item => planKey(item) === key)) {
    throw new Error('APPROVAL_ALREADY_DECIDED');
  }
  return { ...state, githubOwnerPlanApprovals: { ...previous, [key]: record } };
}

function recordFromEvent(event) { return event?.payload?.record ?? null; }

const confirmationFields = Object.freeze([
  'schema', 'confirmationId', 'projectId', 'projectIdentityDigest', 'canonicalRepositoryRoot',
  'repositoryIdentity', 'requirementsRevision', 'requirementsDigest', 'discoverySessionId',
  'discoveryRevision', 'discoveryDigest', 'discoveryRequirementsRevision',
  'discoveryRequirementsDigest', 'discoveryObjectiveDigest', 'discoveryScanIdentity',
  'confirmedRequirementsRevision', 'confirmedRequirementsDigest', 'confirmedDiscoveryRevision',
  'confirmedDiscoveryDigest',
  'decision', 'principalId', 'role', 'assurance', 'membershipSequence', 'requestedAt',
]);

function replayGitHubRequirementsConfirmation({ binding, state, event }) {
  const record = recordFromEvent(event);
  const member = state?.githubMembers?.[record?.principalId];
  const isoTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value && value <= event.recordedAt;
  if (!record || Object.keys(event.payload).length !== 1 ||
      Object.keys(record).length !== confirmationFields.length || !confirmationFields.every(key => Object.hasOwn(record, key)) ||
      record.schema !== githubRequirementsConfirmationSchema ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.confirmationId) ||
      event.requestId !== `requirements-confirm-${record.confirmationId}` ||
      record.projectId !== binding.projectId || record.projectIdentityDigest !== binding.projectIdentityDigest ||
      record.canonicalRepositoryRoot !== binding.repositoryRoot || record.repositoryIdentity !== binding.repositoryIdentity ||
      !gitHubRepository.test(record.repositoryIdentity) ||
      !positiveSequence(record.requirementsRevision) || !positiveSequence(record.discoveryRevision) ||
      record.discoveryRequirementsRevision !== record.requirementsRevision ||
      record.discoveryRequirementsDigest !== record.requirementsDigest ||
      record.confirmedRequirementsRevision !== record.requirementsRevision + 1 ||
      record.confirmedDiscoveryRevision !== record.discoveryRevision + 1 ||
      !['requirementsDigest', 'discoveryDigest', 'discoveryObjectiveDigest', 'discoveryScanIdentity', 'projectIdentityDigest', 'confirmedRequirementsDigest', 'confirmedDiscoveryDigest'].every(key => DIGEST.test(record[key])) ||
      typeof record.discoverySessionId !== 'string' || !/^[a-f0-9-]{36}$/.test(record.discoverySessionId) ||
      record.decision !== 'CONFIRMED' || record.role !== 'OWNER' || record.assurance !== 'GITHUB_OAUTH_USER' ||
      typeof record.principalId !== 'string' || !/^github:[1-9][0-9]*$/.test(record.principalId) ||
      !Number.isSafeInteger(Number(record.principalId.slice(7))) ||
      !positiveSequence(record.membershipSequence) || record.membershipSequence >= event.sequence ||
      member?.role !== 'OWNER' || member.sequence !== record.membershipSequence ||
      !isoTime(record.requestedAt)) throw new Error('REQUIREMENTS_CONFIRMATION_EVENT_INVALID');
  const confirmations = state?.githubRequirementsConfirmations ?? {};
  if (confirmations[record.discoverySessionId]) throw new Error('REQUIREMENTS_ALREADY_CONFIRMED');
  return { ...state, githubRequirementsConfirmations: { ...confirmations, [record.discoverySessionId]: {
    ...record, eventSequence: event.sequence,
    recordedAt: event.recordedAt,
  } } };
}

const deferralFields = Object.freeze([
  'schema', 'requestId', 'projectId', 'projectIdentityDigest', 'canonicalRepositoryRoot',
  'repositoryIdentity', 'eerInitiativeId', 'eerRequirementsRevision', 'eerRequirementsDigest',
  'eerDiscoverySessionId', 'eerDiscoveryRevision', 'eerDiscoveryDigest',
  'coreInitiativeId', 'coreDiscoverySessionId', 'coreRequirementsRevision',
  'coreRequirementsDigest', 'coreDiscoveryRevision', 'coreDiscoveryDigest',
  'reason', 'decision', 'principalId', 'role', 'assurance', 'membershipSequence', 'requestedAt',
]);

function replayGitHubRequirementsDeferral({ binding, state, event }) {
  const record = recordFromEvent(event);
  const member = state?.githubMembers?.[record?.principalId];
  if (!record || Object.keys(event.payload ?? {}).length !== 1 ||
      Object.keys(record).length !== deferralFields.length || !deferralFields.every(key => Object.hasOwn(record, key)) ||
      record.schema !== githubRequirementsDeferralSchema || event.requestId !== record.requestId ||
      !/^requirements-defer-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.requestId) ||
      record.projectId !== binding.projectId || record.projectIdentityDigest !== binding.projectIdentityDigest ||
      record.canonicalRepositoryRoot !== binding.repositoryRoot ||
      record.repositoryIdentity !== binding.repositoryIdentity || !gitHubRepository.test(record.repositoryIdentity) ||
      record.eerInitiativeId !== 'EER' || record.coreInitiativeId !== 'CORE-SDLC' ||
      record.eerInitiativeId === record.coreInitiativeId ||
      !positiveSequence(record.eerRequirementsRevision) || !positiveSequence(record.eerDiscoveryRevision) ||
      record.coreRequirementsRevision !== record.eerRequirementsRevision + 1 ||
      record.coreDiscoveryRevision !== record.eerDiscoveryRevision + 1 ||
      !['eerRequirementsDigest', 'eerDiscoveryDigest', 'coreRequirementsDigest', 'coreDiscoveryDigest'].every(key => DIGEST.test(record[key])) ||
      !/^[a-f0-9-]{36}$/.test(record.eerDiscoverySessionId) ||
      !/^[a-f0-9-]{36}$/.test(record.coreDiscoverySessionId) ||
      record.eerDiscoverySessionId === record.coreDiscoverySessionId ||
      typeof record.reason !== 'string' || !record.reason.trim() || record.reason.length > 2000 ||
      record.decision !== 'DEFERRED' || record.role !== 'OWNER' || record.assurance !== 'GITHUB_OAUTH_USER' ||
      !/^github:[1-9][0-9]*$/.test(record.principalId) ||
      !Number.isSafeInteger(Number(record.principalId.slice(7))) ||
      !positiveSequence(record.membershipSequence) || record.membershipSequence >= event.sequence ||
      member?.role !== 'OWNER' || member.sequence !== record.membershipSequence ||
      typeof record.requestedAt !== 'string' || !Number.isFinite(Date.parse(record.requestedAt)) ||
      new Date(record.requestedAt).toISOString() !== record.requestedAt || record.requestedAt > event.recordedAt) {
    throw new Error('REQUIREMENTS_DEFERRAL_EVENT_INVALID');
  }
  const previous = state?.githubRequirementsDeferrals ?? {};
  if (previous[record.eerInitiativeId] || Object.values(previous).some(item => item.requestId === record.requestId)) {
    throw new Error('REQUIREMENTS_ALREADY_DEFERRED');
  }
  return { ...state, githubRequirementsDeferrals: { ...previous, [record.eerInitiativeId]: {
    ...record, eventSequence: event.sequence, recordedAt: event.recordedAt,
  } } };
}

const enrollmentFields = Object.freeze(['schema', 'decisionId', 'requestId', 'projectId', 'projectIdentityDigest',
  'repositoryIdentity', 'publishedRepositoryRoot', 'workspaceId', 'purpose', 'workspaceRealpath',
  'gitCommonDirectory', 'origin', 'baselineCommit', 'currentCommit', 'branch', 'detached',
  'inventoryAlgorithm', 'inventoryDigest', 'entryCount', 'decision', 'principalId', 'role',
  'assurance', 'membershipSequence', 'requestedAt']);

function replayWorkspaceEnrollment({ binding, state, event }) {
  const record = event.payload?.record;
  const member = state?.githubMembers?.[record?.principalId];
  if (!record || Object.keys(event.payload ?? {}).length !== 1 ||
      Object.keys(record).length !== enrollmentFields.length || !enrollmentFields.every(field => Object.hasOwn(record, field)) ||
      record.schema !== workspaceEnrollmentSchema || event.requestId !== record.requestId ||
      !/^workspace-enroll-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.requestId) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.decisionId) ||
      record.requestId !== `workspace-enroll-${record.decisionId}` || record.decision !== 'ENROLLED' ||
      record.projectId !== binding.projectId || record.projectIdentityDigest !== binding.projectIdentityDigest ||
      record.repositoryIdentity !== binding.repositoryIdentity || record.publishedRepositoryRoot !== binding.repositoryRoot ||
      record.origin !== binding.repositoryIdentity.toLowerCase() ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(record.workspaceId) || typeof record.purpose !== 'string' ||
      !record.purpose.trim() || record.purpose.length > 500 ||
      ![record.workspaceRealpath, record.gitCommonDirectory].every(value => typeof value === 'string' && value.startsWith('/')) ||
      ![record.baselineCommit, record.currentCommit].every(value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value)) ||
      typeof record.inventoryDigest !== 'string' || !DIGEST.test(record.inventoryDigest) ||
      record.inventoryAlgorithm !== 'EC-ARCHAITECT-WORKSPACE-INVENTORY-V1' ||
      !Number.isSafeInteger(record.entryCount) || record.entryCount < 1 || record.entryCount > 50_000 ||
      typeof record.detached !== 'boolean' || (record.detached ? record.branch !== null : !/^[^\s]{1,256}$/.test(record.branch)) ||
      record.role !== 'OWNER' || record.assurance !== 'GITHUB_OAUTH_USER' ||
      !/^github:[1-9][0-9]*$/.test(record.principalId) || !positiveSequence(record.membershipSequence) ||
      record.membershipSequence >= event.sequence || member?.role !== 'OWNER' || member.sequence !== record.membershipSequence ||
      typeof record.requestedAt !== 'string' || !Number.isFinite(Date.parse(record.requestedAt)) ||
      new Date(record.requestedAt).toISOString() !== record.requestedAt || record.requestedAt > event.recordedAt)
    throw new Error('WORKSPACE_ENROLLMENT_EVENT_INVALID');
  const history = state?.developmentWorkspaceEnrollments ?? [];
  if (history.some(item => item.decisionId === record.decisionId || item.requestId === record.requestId ||
      (item.workspaceId === record.workspaceId && item.inventoryDigest === record.inventoryDigest &&
        item.currentCommit === record.currentCommit)))
    throw new Error('WORKSPACE_ENROLLMENT_DUPLICATE');
  return { ...state, developmentWorkspaceEnrollments: [...history, {
    ...record, eventSequence: event.sequence, recordedAt: event.recordedAt,
  }] };
}

export const completionDecisionTypes = Object.freeze({
  task: 'external-task-decision-v1',
  delivery: 'delivery-decision-v1',
});

const completionDigests = ['projectIdentityDigest', 'planDigest', 'requirementsDigest',
  'architectureDigest', 'scopeDigest', 'approvedScopeDigest', 'workspaceDigest', 'afterDigest', 'policyDigest',
  'criteriaDigest', 'verificationDigest', 'receiptDigest'];
const subjectFields = {
  task: ['taskId', 'operationId', 'taskDigest', 'beforeDigest', 'commandDigest', 'actorId', 'actorAssurance'],
  delivery: ['deliveryId', 'buildDigest', 'userTestDigest', 'acceptedTasksDigest'],
};
const isDigest = value => typeof value === 'string' && DIGEST.test(value);
const isId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(value);
const sameSubject = (a, b) => a.kind === b.kind && a.planId === b.planId &&
  a.planRevision === b.planRevision && a.taskId === b.taskId;

function validateCompletionReview(review, binding, state, accepting) {
  const fields = subjectFields[review?.kind];
  const approval = state?.githubOwnerPlanApprovals?.[planKey(review)] ?? state?.approvals?.[review.approvalId];
  const expected = ['kind', 'projectId', 'repositoryIdentity', 'planId', 'planRevision', 'approvalId',
    'approvalEventId', 'outcome', ...completionDigests, ...(Array.isArray(fields) ? fields : [])];
  if (!Array.isArray(fields) || !expected.every(key => Object.hasOwn(review, key)) ||
      Object.keys(review).length !== expected.length || !isId(review.planId) || !positiveSequence(review.planRevision) ||
      !isId(review.approvalId) || !isId(review.approvalEventId) || review.projectId !== binding.projectId ||
      review.projectIdentityDigest !== binding.projectIdentityDigest || review.repositoryIdentity !== binding.repositoryIdentity ||
      !completionDigests.every(key => isDigest(review[key])) || !fields.filter(k => k.endsWith('Digest')).every(k => isDigest(review[k])) ||
      !['VERIFIED', 'FAILED', 'INCONCLUSIVE'].includes(review.outcome) || (accepting && review.outcome !== 'VERIFIED') ||
      (review.kind === 'task' ? (!isId(review.taskId) || !isId(review.operationId) || typeof review.actorId !== 'string' || !review.actorId.trim() ||
        review.actorId.length > 256 || !['CLAIMED', 'INDEPENDENTLY_IDENTIFIED'].includes(review.actorAssurance)) : !isId(review.deliveryId)) ||
      approval?.decision !== 'APPROVED' || approval.approvalId !== review.approvalId ||
      approval.projectId !== review.projectId || approval.projectIdentityDigest !== review.projectIdentityDigest ||
      approval.canonicalRepositoryRoot !== binding.repositoryRoot || approval.planDigest !== review.planDigest ||
      planKey(approval) !== planKey(review) || approval.scopeDigest !== review.approvedScopeDigest ||
      (review.kind === 'task' && approval.schema !== githubApprovalSchema &&
        !approval.authorizedImplementationScope?.tasks?.includes(review.taskId)) ||
      (approval.schema !== githubApprovalSchema && approval.status !== 'ACTIVE')) {
    throw new Error('COMPLETION_REVIEW_INVALID');
  }
}

// Resolve a lost response without ever processing a second decision. Returned
// history is informational only, including after revocation or proof expiry.
export function completionDecisionRetry(current, actor, kind, input) {
  const choice = validateCompletionChoice(input);
  const record = current.state?.completionHistory?.find(item => item.choice.requestId === choice.requestId);
  if (!record) return null;
  if (record.principalId !== actor.principalId || record.review.kind !== kind ||
      record.membershipSequence !== current.state.githubMembers?.[actor.principalId]?.sequence ||
      authorizationDigest(record.choice) !== authorizationDigest(choice))
    throw new Error('COMPLETION_REQUEST_CONFLICT');
  return { historical: true, eventId: record.eventId, sequence: record.eventSequence,
    decision: record.choice.decision, reviewDigest: record.choice.reviewDigest };
}

// Historical replay validates the decision as of its sequence. It never
// establishes present custody or releases work from a mutable local ledger.
function replayCompletion({ binding, state, event }) {
  const record = recordFromEvent(event);
  const fields = ['schema', 'choice', 'review', 'principalId', 'assurance', 'membershipSequence',
    'previousEventId', 'ledgerHead', 'role'];
  const member = state?.githubMembers?.[record?.principalId];
  if (!record || Object.keys(event.payload).length !== 1 || Object.keys(record).length !== fields.length ||
      !fields.every(key => Object.hasOwn(record, key)) || record.schema !== 'EC-ARCHAITECT-HUMAN-COMPLETION-V1' ||
      !isDigest(record.ledgerHead) || record.ledgerHead !== event.priorHash || !isId(event.eventId) ||
      record.role !== 'OWNER' || record.assurance !== 'GITHUB_OAUTH_USER' ||
      !/^github:[1-9][0-9]*$/.test(record.principalId) || member?.role !== 'OWNER' ||
      member.sequence !== record.membershipSequence || !positiveSequence(member.sequence) ||
      member.sequence >= event.sequence || !record.review) throw new Error('COMPLETION_EVENT_INVALID');
  const choice = validateCompletionChoice(record.choice);
  const { review } = record;
  validateCompletionReview(review, binding, state, choice.decision === 'ACCEPT');
  if (![githubApprovalEvent, 'approval-decision'].includes(event.approvalCommand?.type) ||
      event.approvalCommand.payload.record.approvalId !== review.approvalId ||
      event.type !== completionDecisionTypes[review.kind] || event.requestId !== 'completion-' + choice.requestId ||
      event.sequence !== choice.expectedSequence + 1 || authorizationDigest(review) !== choice.reviewDigest)
    throw new Error('COMPLETION_BINDING_CONFLICT');
  const history = state.completionHistory ?? [];
  const previous = history.findLast(item => sameSubject(item.review, review));
  if ((previous?.eventId ?? null) !== record.previousEventId ||
      history.some(item => item.choice.reviewDigest === choice.reviewDigest || item.choice.requestId === choice.requestId))
    throw new Error('COMPLETION_DECISION_CONFLICT');
  return { ...state, completionHistory: [...history, {
    ...record, eventId: event.eventId, eventSequence: event.sequence, recordedAt: event.recordedAt,
  }] };
}

export const approvalOperations = Object.freeze({
  [completionDecisionTypes.task]: Object.freeze({ kind: 'project', terminal: false, replayOnly: true, transition: replayCompletion }),
  [completionDecisionTypes.delivery]: Object.freeze({ kind: 'project', terminal: false, replayOnly: true, transition: replayCompletion }),
  [githubApprovalEvent]: { kind: 'project', terminal: false, transition: replayGitHubApproval },
  [githubRequirementsConfirmationEvent]: { kind: 'project', terminal: false, transition: replayGitHubRequirementsConfirmation },
  [githubRequirementsDeferralEvent]: { kind: 'project', terminal: false, transition: replayGitHubRequirementsDeferral },
  [workspaceEnrollmentEvent]: { kind: 'project', terminal: false, transition: replayWorkspaceEnrollment },
  'approval-decision': { kind: 'project', terminal: false, transition: ({ state, event }) => {
    const record = recordFromEvent(event);
    if (!record || typeof record.approvalId !== 'string' || !DECISIONS.has(record.decision) || !DIGEST.test(record.planDigest) || !DIGEST.test(record.scopeDigest) || !record.actorIdentityDigest) throw new Error('APPROVAL_RECORD_INVALID');
    const current = state ?? {};
    const approvals = current.approvals ?? {};
    const history = current.history ?? [];
    const prior = approvals[record.approvalId];
    if (prior && digest(prior) !== digest(record)) throw new Error('APPROVAL_ID_CONFLICT');
    const active = Object.values(approvals).find(item => item.planId === record.planId && item.planRevision === record.planRevision && item.decision === 'APPROVED' && item.status === 'ACTIVE');
    if (record.decision === 'APPROVED' && active && active.approvalId !== record.approvalId) throw new Error('APPROVAL_ALREADY_DECIDED');
    const next = { ...record, status: record.decision === 'APPROVED' ? 'ACTIVE' : 'REJECTED' };
    return { ...current, approvals: { ...approvals, [record.approvalId]: next }, history: [...history, next] };
  } },
  'approval-revoke': { kind: 'project', terminal: false, transition: ({ state, event }) => {
    const approvalId = event.payload?.approvalId;
    const current = state ?? {};
    const approvals = current.approvals ?? {};
    const history = current.history ?? [];
    const prior = approvals[approvalId];
    if (!prior || prior.status !== 'ACTIVE') throw new Error('APPROVAL_NOT_ACTIVE');
    const revoked = { ...prior, status: 'REVOKED', revokedBy: event.payload.actorIdentityDigest, revokedAt: event.recordedAt };
    return { ...current, approvals: { ...approvals, [approvalId]: revoked }, history: [...history, revoked] };
  } },
});

export const requirementsConfirmationEvent = Object.freeze({
  schema: githubRequirementsConfirmationSchema,
  type: githubRequirementsConfirmationEvent,
  requestId: confirmationId => `requirements-confirm-${confirmationId}`,
  fields: confirmationFields,
});
export const requirementsDeferralEvent = Object.freeze({
  schema: githubRequirementsDeferralSchema,
  type: githubRequirementsDeferralEvent,
  requestId: id => `requirements-defer-${id}`,
  fields: deferralFields,
});
export const developmentWorkspaceEnrollmentEvent = Object.freeze({
  schema: workspaceEnrollmentSchema, type: workspaceEnrollmentEvent, fields: enrollmentFields,
  requestId: id => `workspace-enroll-${id}`,
});

export class ApprovalLifecycle {
  constructor({ repository, membershipRegistry, projectIdentity, installationId = 'local', repositoryIdentity = null }) {
    if (!repository || !membershipRegistry) throw new Error('APPROVAL_CONFIGURATION_INVALID');
    this.repository = repository;
    this.membershipRegistry = membershipRegistry;
    this.projectIdentity = projectIdentity;
    this.binding = projectBinding(projectIdentity, installationId, repositoryIdentity);
  }

  #assertRole(current, session, roles) {
    const member = current.state?.members?.[session.identityDigest];
    if (!member || !roles.includes(member.role)) throw new Error('APPROVAL_ROLE_REQUIRED');
  }

  async decide({ session, plan, decision, approvalId = crypto.randomUUID(), reason = '', authorizedImplementationScope, explicitExclusions = plan?.explicitExclusions ?? [], permittedRoutineActions = [], plans = null }) {
    session = assertSessionIdentity(Object.freeze({ ...session }));
    if (!DECISIONS.has(decision)) throw new Error('APPROVAL_DECISION_INVALID');
    validatePlan(plan, this.projectIdentity);
    if (plan.schema === PLAN_ENVELOPE_V2) throw new Error('APPROVAL_GITHUB_OWNER_REQUIRED');
    const scope = authorizedImplementationScope ?? plan.authorizedImplementationScope;
    if (!Array.isArray(plan.authorizedImplementationScope?.files) || !plan.authorizedImplementationScope.files.length ||
        !Array.isArray(plan.authorizedImplementationScope?.verificationCommands) || !plan.authorizedImplementationScope.verificationCommands.length ||
        (plan.unresolvedPlanningItems?.length ?? 0) > 0) throw new Error('APPROVAL_SCOPE_INCOMPLETE');
    if (plan.repositoryFindings && plan.authorizedImplementationScope.files.some(file =>
      !plan.repositoryFindings.some(item => item.path === file && item.status === 'POTENTIALLY_AFFECTED'))) {
      throw new Error('APPROVAL_SCOPE_EVIDENCE_MISMATCH');
    }
    if (plan.verificationStrategy && plan.authorizedImplementationScope.verificationCommands.some(command =>
      !plan.verificationStrategy.some(item => item.command === command && item.status === 'EXISTING'))) {
      throw new Error('APPROVAL_VERIFICATION_EVIDENCE_MISMATCH');
    }
    if (canonical(scope) !== canonical(plan.authorizedImplementationScope)) throw new Error('APPROVAL_SCOPE_MISMATCH');
    const record = { schema: 'EC-ARCHAITECT-PROJECT-APPROVAL-V1', approvalId: String(approvalId), projectId: this.projectIdentity.projectId, projectIdentityDigest: this.projectIdentity.identityDigest, canonicalRepositoryRoot: this.projectIdentity.repositoryRoot, planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest, scopeDigest: scopeDigest(scope), authorizedImplementationScope: scope, explicitExclusions: legacyExclusions(explicitExclusions), permittedRoutineActions: [...permittedRoutineActions].map(String).sort(), decision, reason: String(reason), actorIdentityDigest: session.identityDigest, executionAuthorization: 'not-granted', providerAuthorization: 'not-granted', developerAuthorization: 'not-granted', deploymentAuthorization: 'not-granted' };
    const decide = async registry => {
      let result;
      try {
        result = await this.repository.transact(this.binding, ({ current }) => {
          this.#assertRole(current, session, ['OWNER', 'APPROVER']);
          if (registry) {
            requireConsistentReferences(registry, current);
            if (!registry.plans.some(item => planKey(item) === planKey(plan) && item.planDigest === plan.planDigest)) {
              throw new PlanApprovalError('PLAN_REVISION_CONFLICT');
            }
          }
          return { requestId: `approval-${record.approvalId}-${decision.toLowerCase()}`, expectedSequence: current.sequence, type: 'approval-decision', payload: { record } };
        });
      } catch (error) {
        if (error.code !== 'AUTHORIZATION_REQUEST_CONFLICT') throw error;
        const current = await this.read(); const existing = current.state?.approvals?.[record.approvalId];
        if (!existing || existing.planDigest !== record.planDigest || existing.scopeDigest !== record.scopeDigest || existing.decision !== record.decision) throw error;
        return { decision: existing, event: null, duplicate: true, view: current };
      }
      return { decision: result.view.state.approvals[record.approvalId], event: result.event, duplicate: result.duplicate, view: result.view };
    };
    return plans ? plans.withLockedRegistry(decide) : decide(null);
  }

  async revoke({ session, approvalId, reason = '' }) {
    session = assertSessionIdentity(Object.freeze({ ...session }));
    let result;
    try {
      result = await this.repository.transact(this.binding, ({ current }) => {
        this.#assertRole(current, session, ['OWNER', 'ADMIN']);
        return { requestId: `approval-revoke-${approvalId}-${session.identityDigest}`, expectedSequence: current.sequence, type: 'approval-revoke', payload: { approvalId: String(approvalId), actorIdentityDigest: session.identityDigest, reason: String(reason) } };
      });
    } catch (error) {
      if (error.code !== 'AUTHORIZATION_REQUEST_CONFLICT') throw error;
      const current = await this.read(); const existing = current.state?.approvals?.[approvalId];
      if (!existing || existing.status !== 'REVOKED') throw error;
      return { decision: existing, event: null, duplicate: true, view: current };
    }
    return { decision: result.view.state.approvals[approvalId], event: result.event, duplicate: result.duplicate, view: result.view };
  }

  async read() { return (await this.repository.transact(this.binding)).view; }
}

export { digest as approvalDigest, scopeDigest };


export async function approveGitHubOwnerPlan({ context, session, isSessionCurrent, planId, input }) {
  const { binding, repository, plans, repositoryIdentity } = context;
  const requireSession = () => {
    if (!isSessionCurrent() || !(Date.now() < session.expiresAt)) throw new Error('GITHUB_SESSION_REQUIRED');
  };
  requireSession();
  if (!gitHubRepository.test(binding.repositoryIdentity) || repositoryIdentity !== binding.repositoryIdentity) {
    throw new PlanApprovalError('PLAN_REPOSITORY_BINDING_CONFLICT');
  }
  return plans.withLockedRegistry(async registry => {
    const { event, duplicate } = await repository.transact(binding, ({ current }) => {
      requireSession();
      const actor = resolveGitHubProjectApprover({ session, current, requiredRoles: ['OWNER'] });
      requireConsistentReferences(registry, current);
      if (registry.revision !== input.expectedRegistryRevision) throw new PlanApprovalError('PLAN_REVISION_CONFLICT');
      const revisions = registry.plans.filter(plan => plan.planId === planId)
        .sort((a, b) => b.planRevision - a.planRevision);
      const plan = revisions[0];
      if (!plan) throw new PlanApprovalError('PLAN_NOT_FOUND');
      if (plan.schema !== PLAN_ENVELOPE_V2 || plan.planStatus !== 'proposed' ||
          plan.planRevision !== input.planRevision || plan.planDigest !== input.planDigest) {
        throw new PlanApprovalError('PLAN_REVISION_CONFLICT');
      }
      validatePlan(plan, binding);
      if (registry.approvals.some(item => planKey(item) === planKey(plan))) {
        throw new PlanApprovalError('PLAN_APPROVAL_PROJECTION_CONFLICT');
      }
      const key = planKey(plan);
      if (current.state?.githubOwnerPlanApprovals?.[key] ||
          Object.values(current.state?.approvals ?? {}).some(item => planKey(item) === key)) {
        throw new PlanApprovalError('APPROVAL_ALREADY_DECIDED');
      }
      const record = {
        schema: githubApprovalSchema, approvalId: crypto.randomUUID(),
        projectId: binding.projectId, projectIdentityDigest: binding.projectIdentityDigest,
        canonicalRepositoryRoot: binding.repositoryRoot, repositoryIdentity: binding.repositoryIdentity,
        planId, planRevision: plan.planRevision, planDigest: plan.planDigest, planRegistryRevision: registry.revision,
        scopeDigest: authorizationDigest(plan.authorizedImplementationScope),
        exclusionsDigest: authorizationDigest(plan.explicitExclusions),
        decision: 'APPROVED', purpose: 'PLANNING_ONLY', principalId: actor.principalId,
        role: actor.role, assurance: actor.assurance, membershipSequence: current.state.githubMembers[actor.principalId].sequence,
        ...noExecution,
      };
      return { requestId: 'github-plan-' + authorizationDigest({ planId, revision: plan.planRevision }),
        expectedSequence: current.sequence, type: githubApprovalEvent, payload: { record } };
    }, { beforePublish: requireSession });
    if (duplicate) throw new PlanApprovalError('APPROVAL_ALREADY_DECIDED');
    return approvalReceipt(event);
  });
}

function approvalReceipt(event) {
  return { ...event.command.payload.record, eventId: event.eventId,
    eventSequence: event.sequence, recordedAt: event.recordedAt };
}

function reconcileApprovalReferences(registry, view) {
  const plans = new Map();
  let conflict = false;
  for (const plan of registry.plans) {
    const key = planKey(plan);
    if (plans.has(key)) conflict = true;
    plans.set(key, plan);
  }
  const eventsByPlan = new Map();
  for (const event of view.events) {
    const type = event.command.type;
    if (type !== githubApprovalEvent && type !== 'approval-decision') continue;
    const record = event.command.payload.record;
    const key = planKey(record);
    const plan = plans.get(key);
    const github = type === githubApprovalEvent;
    const exactReference = plan && record.projectId === registry.projectId &&
      record.projectIdentityDigest === registry.projectIdentityDigest &&
      record.canonicalRepositoryRoot === registry.canonicalRepositoryRoot &&
      record.planDigest === plan.planDigest && github === (plan.schema === PLAN_ENVELOPE_V2);
    const exactBinding = exactReference && (github
      ? record.repositoryIdentity === view.binding.repositoryIdentity &&
        record.planRegistryRevision <= registry.revision &&
        record.scopeDigest === authorizationDigest(plan.authorizedImplementationScope) &&
        record.exclusionsDigest === authorizationDigest(plan.explicitExclusions)
      : record.scopeDigest === scopeDigest(plan.authorizedImplementationScope));
    if (!exactBinding) conflict = true;
    const completeExclusions = github || (Array.isArray(record.explicitExclusions) &&
      record.explicitExclusions.every(value => typeof value === 'string') &&
      authorizationDigest(legacyExclusions(record.explicitExclusions)) ===
        authorizationDigest(legacyExclusions(plan?.explicitExclusions ?? [])));
    const decisionStatus = github ? 'ACTIVE' : view.state?.approvals?.[record.approvalId]?.status;
    if (!decisionStatus) conflict = true;
    const history = eventsByPlan.get(key) ?? [];
    history.push({ ...approvalReceipt(event), decisionStatus,
      bindingStatus: !exactBinding ? 'CONFLICT' : completeExclusions ? 'EXACT' : 'INCOMPLETE_LEGACY_EXCLUSIONS' });
    eventsByPlan.set(key, history);
  }
  return { conflict, eventsByPlan };
}

function requireConsistentReferences(registry, current) {
  if (reconcileApprovalReferences(registry, current).conflict) {
    throw new PlanApprovalError('PLAN_APPROVAL_PROJECTION_CONFLICT');
  }
}

export function projectPlanApprovals(registry, view) {
  const { approvals: legacy, integrityDigest, plans, ...planData } = registry;
  const reconciliation = view ? reconcileApprovalReferences(registry, view) : null;
  const decisions = plans.map(plan => {
    const key = planKey(plan);
    const candidates = reconciliation?.eventsByPlan.get(key) ?? [];
    const active = candidates.filter(record => record.decisionStatus === 'ACTIVE' && record.decision === 'APPROVED');
    const claims = legacy.filter(record => planKey(record) === key);
    if (plan.approval) claims.push(plan.approval);
    const conflict = reconciliation?.conflict || active.length > 1 ||
      claims.some(claim => claim.projectId !== registry.projectId ||
        claim.projectIdentityDigest !== registry.projectIdentityDigest ||
        claim.canonicalRepositoryRoot !== registry.canonicalRepositoryRoot || claim.planDigest !== plan.planDigest ||
        claim.scopeDigest !== scopeDigest(plan.authorizedImplementationScope) ||
        !Array.isArray(claim.explicitExclusions) ||
        authorizationDigest(legacyExclusions(claim.explicitExclusions)) !==
          authorizationDigest(legacyExclusions(plan.explicitExclusions)) ||
        !active.some(record => record.approvalId === claim.approvalId));
    const latest = candidates.at(-1);
    const current = active[0] ?? latest;
    const status = !view ? 'UNAVAILABLE' : conflict || current?.bindingStatus === 'INCOMPLETE_LEGACY_EXCLUSIONS'
      ? 'CONFLICT' : plan.planStatus === 'superseded' ? 'SUPERSEDED'
        : active.length ? 'APPROVED' : latest?.decisionStatus ?? 'PENDING';
    return { planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest, status,
      approval: status === 'APPROVED' ? active[0] : null, history: candidates };
  });
  const status = !view ? 'UNAVAILABLE' : reconciliation.conflict || decisions.some(item => item.status === 'CONFLICT')
    ? 'CONFLICT' : 'CURRENT';
  return { ...planData, plans: plans.map(plan => ({ ...plan, approval: null })), registryIntegrityDigest: integrityDigest,
    approvals: decisions.flatMap(item => item.approval ? [item.approval] : []),
    approvalProjection: { authority: 'read-only-projection', status, planRegistryRevision: registry.revision,
      authorizationSequence: view?.sequence ?? null, decisions } };
}
