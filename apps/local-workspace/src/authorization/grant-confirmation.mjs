import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { authorizationDigest } from './authorization-repository.mjs';
import { resolveGitHubProjectApprover } from './trusted-context.mjs';
import { bindGrantIntent, GrantConfirmationError, parseGrantIntent } from './grant-intent.mjs';

const CHALLENGE_MS = 2 * 60_000;
const hashChallenge = challenge => createHash('sha256').update(challenge).digest('hex');
const hashString = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

function liveMember(state, record) {
  const member = state?.githubMembers?.[record.principalId];
  return member && member.sequence === record.membershipSequence && member.role === record.role &&
    ['OWNER', 'APPROVER'].includes(member.role);
}

export const grantConfirmationOperations = Object.freeze({
  'grant-challenge-create': { kind: 'project', terminal: false, transition({ state, event, binding }) {
    const record = event.payload.record;
    if (!record || record.projectId !== binding.projectId ||
        record.projectIdentityDigest !== binding.projectIdentityDigest || !liveMember(state, record) ||
        !hashString(record.challengeHash) || !hashString(record.intentDigest) || !hashString(record.sessionIdentityDigest) ||
        !stamp(record.expiresAt) || !(event.recordedAt < record.expiresAt) ||
        Date.parse(record.expiresAt) - Date.parse(event.recordedAt) > CHALLENGE_MS ||
        state?.grantConfirmations?.[record.challengeHash]) {
      throw new GrantConfirmationError('GRANT_CHALLENGE_INVALID', 409);
    }
    return { ...state, grantConfirmations: { ...state.grantConfirmations, [record.challengeHash]: record } };
  } },
  'grant-challenge-confirm': { kind: 'project', terminal: false, transition({ state, event }) {
    const { challengeHash, intentDigest, sessionIdentityDigest } = event.payload;
    const record = state?.grantConfirmations?.[challengeHash];
    if (!record || record.confirmedAt || !(event.recordedAt < record.expiresAt) ||
        !liveMember(state, record) || record.intentDigest !== intentDigest ||
        record.sessionIdentityDigest !== sessionIdentityDigest) {
      throw new GrantConfirmationError('GRANT_CHALLENGE_INVALID', 409);
    }
    return { ...state, grantConfirmations: { ...state.grantConfirmations,
      [challengeHash]: { ...record, confirmedAt: event.recordedAt } } };
  } },
});

export class GrantConfirmation {
  constructor({ repository, binding, plans }) {
    this.repository = repository;
    this.binding = binding;
    this.plans = plans;
  }

  async #resolve(current, candidate, session, isSessionCurrent, grantId, confirmationId) {
    if (isSessionCurrent() !== true) throw new GrantConfirmationError('GITHUB_SESSION_REQUIRED', 401);
    const approver = resolveGitHubProjectApprover({ session, current });
    const { plans } = await this.plans.read();
    if (isSessionCurrent() !== true) throw new GrantConfirmationError('GITHUB_SESSION_REQUIRED', 401);
    const revisions = plans.filter(item => item.planId === candidate.plan.planId)
      .sort((a, b) => b.planRevision - a.planRevision);
    const plan = revisions[0]?.planRevision === candidate.plan.revision ? revisions[0] : null;
    return bindGrantIntent({ candidate, binding: current.binding, current, plan, approver, grantId, confirmationId });
  }

  async begin({ intent, session, isSessionCurrent }) {
    const candidate = parseGrantIntent(intent);
    const challenge = randomBytes(32).toString('base64url');
    const challengeHash = hashChallenge(challenge);
    const grantId = randomUUID();
    const confirmationId = randomUUID();
    let review;
    const requireSession = () => {
      if (isSessionCurrent() !== true) throw new GrantConfirmationError('GITHUB_SESSION_REQUIRED', 401);
    };
    const result = await this.repository.transact(this.binding, async ({ current }) => {
      review = await this.#resolve(current, candidate, session, isSessionCurrent, grantId, confirmationId);
      const expiresAt = new Date(Math.min(Date.now() + CHALLENGE_MS, Date.parse(candidate.expiresAt), session.expiresAt)).toISOString();
      const record = {
        challengeHash, grantId, confirmationId, expiresAt,
        projectId: current.binding.projectId, projectIdentityDigest: current.binding.projectIdentityDigest,
        principalId: session.principalId, role: review.approver.role,
        membershipEventId: review.approver.membershipEventId,
        membershipSequence: current.state.githubMembers[session.principalId].sequence,
        assurance: review.approver.assurance, approvalSource: review.approver.approvalSource,
        sessionIdentityDigest: session.sessionIdentityDigest, intentDigest: authorizationDigest(review),
        planId: review.plan.planId, planRevision: review.plan.revision, planDigest: review.plan.planDigest,
        taskId: review.request.taskId, executionRequestId: review.request.requestId,
      };
      return { requestId: `challenge-${confirmationId}`, expectedSequence: current.sequence,
        type: 'grant-challenge-create', payload: { record } };
    }, { beforePublish: requireSession });
    const { intentDigest, expiresAt } = result.event.command.payload.record;
    return { challenge, confirmationId, expiresAt, intentDigest, intent: review };
  }

  async confirm({ challenge, intent, session, isSessionCurrent }) {
    if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      throw new GrantConfirmationError('GRANT_CHALLENGE_INVALID', 409);
    }
    const challengeHash = hashChallenge(challenge);
    const candidate = parseGrantIntent(intent);
    const requireSession = () => {
      if (isSessionCurrent() !== true) throw new GrantConfirmationError('GITHUB_SESSION_REQUIRED', 401);
    };
    const result = await this.repository.transact(this.binding, async ({ current }) => {
      const prior = current.state?.grantConfirmations?.[challengeHash];
      if (!prior || prior.sessionIdentityDigest !== session?.sessionIdentityDigest ||
          prior.principalId !== session.principalId) {
        throw new GrantConfirmationError('GRANT_CHALLENGE_INVALID', 409);
      }
      if (prior.confirmedAt) throw new GrantConfirmationError('GRANT_CHALLENGE_ALREADY_USED', 409);
      if (Date.parse(prior.expiresAt) <= Date.now()) throw new GrantConfirmationError('GRANT_CHALLENGE_EXPIRED', 409);
      const review = await this.#resolve(current, candidate, session, isSessionCurrent, prior.grantId, prior.confirmationId);
      const intentDigest = authorizationDigest(review);
      if (intentDigest !== prior.intentDigest) throw new GrantConfirmationError('GRANT_INTENT_CHANGED', 409);
      return { requestId: `confirm-${prior.confirmationId}`, expectedSequence: current.sequence,
        type: 'grant-challenge-confirm', payload: { challengeHash, intentDigest, sessionIdentityDigest: session.sessionIdentityDigest } };
    }, { beforePublish: requireSession });
    const record = result.view.state.grantConfirmations[challengeHash];
    return {
      confirmationId: record.confirmationId, intentDigest: record.intentDigest, confirmedAt: record.confirmedAt,
      principalId: record.principalId, membershipEventId: record.membershipEventId, role: record.role,
      assurance: record.assurance, auditEventId: result.event.eventId,
    };
  }
}
