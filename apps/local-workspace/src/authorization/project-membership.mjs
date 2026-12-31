import { randomUUID } from 'node:crypto';
import { resolveLocalSessionIdentity, assertSessionIdentity, githubPrincipalId } from './human-identity.mjs';

const ROLES = Object.freeze(['OWNER', 'ADMIN', 'APPROVER', 'READER']);
function withLocalMembers(state, members) {
  // Membership changes may follow approvals and confirmations. Keep their
  // projections available after replay and restart.
  return { ...state, members };
}

const operations = Object.freeze({
  'membership-set': { kind: 'project', terminal: false, transition: ({ state, event }) => {
    const { member } = event.payload;
    if (!member?.identityDigest || !ROLES.includes(member.role)) throw new Error('MEMBERSHIP_INVALID');
    const members = { ...(state?.members ?? {}), [member.identityDigest]: Object.freeze({ ...member }) };
    return withLocalMembers(state, members);
  } },
  'membership-revoke': { kind: 'project', terminal: false, transition: ({ state, event }) => {
    const id = event.payload?.identityDigest;
    if (typeof id !== 'string' || !state?.members?.[id]) throw new Error('MEMBERSHIP_INVALID');
    const members = { ...state.members };
    delete members[id];
    return withLocalMembers(state, members);
  } },
  'github-membership-set': { kind: 'project', terminal: false, transition: ({ state, event }) => {
    const { userId, role } = event.payload;
    if (!ROLES.includes(role)) throw new Error('MEMBERSHIP_ROLE_INVALID');
    const principalId = githubPrincipalId(userId);
    return { ...state, githubMembers: {
      ...state?.githubMembers, [principalId]: { principalId, role, sequence: event.sequence },
    } };
  } },
  'github-membership-revoke': { kind: 'project', terminal: true, transition: ({ state, event }) => {
    const principalId = githubPrincipalId(event.payload.userId);
    if (!state?.githubMembers?.[principalId]) throw new Error('MEMBERSHIP_INVALID');
    const githubMembers = { ...state.githubMembers };
    delete githubMembers[principalId];
    return { ...state, githubMembers };
  } },
  'github-owner-bootstrap': { kind: 'project', terminal: false, transition: ({ state, event, binding }) => {
    const record = event.payload?.record;
    const fields = ['userId', 'principalId', 'role', 'projectId', 'projectIdentityDigest',
      'canonicalRepositoryRoot', 'repositoryIdentity', 'localOwnerIdentityDigest', 'sessionIdentityDigest',
      'approvalSource', 'confirmedAt'];
    const userId = record?.userId;
    const principalId = githubPrincipalId(userId);
    if (!record || Object.keys(record).length !== fields.length || fields.some(field => !Object.hasOwn(record, field)) ||
        state?.githubOwnerBootstrap || state?.githubMembers?.[principalId] ||
        record?.principalId !== principalId || record?.role !== 'OWNER' ||
        record?.projectId !== binding.projectId || record?.projectIdentityDigest !== binding.projectIdentityDigest ||
        record?.canonicalRepositoryRoot !== binding.repositoryRoot || record?.repositoryIdentity !== binding.repositoryIdentity ||
        record?.approvalSource !== 'GITHUB_OAUTH_EXPLICIT_OWNER_BOOTSTRAP' ||
        typeof record?.localOwnerIdentityDigest !== 'string' || !/^[a-f0-9]{64}$/.test(record.localOwnerIdentityDigest) ||
        typeof record?.sessionIdentityDigest !== 'string' || !/^[a-f0-9]{64}$/.test(record.sessionIdentityDigest) ||
        typeof record?.confirmedAt !== 'string' || !Number.isFinite(Date.parse(record.confirmedAt)) ||
        new Date(record.confirmedAt).toISOString() !== record.confirmedAt || record.confirmedAt > event.recordedAt) {
      throw new Error('OWNER_BOOTSTRAP_INVALID');
    }
    const member = Object.freeze({ principalId, role: 'OWNER', sequence: event.sequence });
    return { ...state,
      githubMembers: { ...state?.githubMembers, [principalId]: member },
      // This permanent tombstone survives OWNER revocation and prevents a second bootstrap.
      githubOwnerBootstrap: Object.freeze({ ...record, sequence: event.sequence }),
    };
  } },
});

export { operations as membershipOperations, ROLES as MEMBERSHIP_ROLES };

export class ProjectMembershipRegistry {
  #repository; #binding;
  constructor({ repository, projectId, installationId, repositoryRoot, repositoryIdentity, projectIdentityDigest }) {
    if (!repository || typeof projectId !== 'string' || typeof installationId !== 'string' || typeof repositoryRoot !== 'string' || typeof repositoryIdentity !== 'string' || typeof projectIdentityDigest !== 'string') throw new Error('MEMBERSHIP_CONFIGURATION_INVALID');
    this.#repository = repository; this.#binding = { kind: 'project', installationId, projectId, repositoryRoot, repositoryIdentity, projectIdentityDigest };
  }
  async read() {
    const view = (await this.#repository.transact(this.#binding)).view;
    return { ...(view.state ?? { members: {} }), sequence: view.sequence };
  }
  async setMember({ session = resolveLocalSessionIdentity(), role }) {
    assertSessionIdentity(session);
    if (!ROLES.includes(role)) throw new Error('MEMBERSHIP_ROLE_INVALID');
    return this.#repository.transact(this.#binding, ({ current }) => ({ requestId: `membership-set-${session.identityDigest}-${role}`, expectedSequence: current.sequence, type: 'membership-set', payload: { member: { identityDigest: session.identityDigest, sessionId: session.sessionId, role } } }));
  }
  async revoke(identityDigest) {
    if (typeof identityDigest !== 'string' || !identityDigest) throw new Error('MEMBERSHIP_IDENTITY_INVALID');
    return this.#repository.transact(this.#binding, ({ current }) => ({ requestId: `membership-revoke-${identityDigest}-${current.sequence}`, expectedSequence: current.sequence, type: 'membership-revoke', payload: { identityDigest } }));
  }
  async hasRole(session, role) { assertSessionIdentity(session); if (!ROLES.includes(role)) throw new Error('MEMBERSHIP_ROLE_INVALID'); return (await this.read()).members?.[session.identityDigest]?.role === role; }

  // Trusted local operator API. The HTTP login does not provision membership.
  async setGitHubMember({ userId, role }) {
    githubPrincipalId(userId);
    if (!ROLES.includes(role)) throw new Error('MEMBERSHIP_ROLE_INVALID');
    if (role === 'OWNER') throw new Error('MEMBERSHIP_OWNER_BOOTSTRAP_REQUIRED');
    return this.#repository.transact(this.#binding, ({ current }) => ({
      requestId: `github-member-${randomUUID()}`,
      expectedSequence: current.sequence,
      type: 'github-membership-set',
      payload: { userId, role },
    }));
  }

  async bootstrapGitHubOwner({ userId, principalId, projectIdentityDigest, canonicalRepositoryRoot,
    repositoryIdentity, localOwnerIdentityDigest, sessionIdentityDigest, confirmedAt }) {
    githubPrincipalId(userId);
    if (principalId !== githubPrincipalId(userId) || projectIdentityDigest !== this.#binding.projectIdentityDigest ||
        canonicalRepositoryRoot !== this.#binding.repositoryRoot || repositoryIdentity !== this.#binding.repositoryIdentity) throw new Error('OWNER_BOOTSTRAP_BINDING_MISMATCH');
    return this.#repository.transact(this.#binding, ({ current }) => {
      if (current.state?.githubOwnerBootstrap || current.state?.githubMembers?.[principalId]) throw new Error('OWNER_BOOTSTRAP_ALREADY_COMPLETED');
      return { requestId: `github-owner-bootstrap-${userId}`, expectedSequence: current.sequence,
        type: 'github-owner-bootstrap', payload: { record: {
          userId, principalId, role: 'OWNER', projectId: this.#binding.projectId,
          projectIdentityDigest, canonicalRepositoryRoot, localOwnerIdentityDigest,
          repositoryIdentity, sessionIdentityDigest, approvalSource: 'GITHUB_OAUTH_EXPLICIT_OWNER_BOOTSTRAP', confirmedAt,
        } } };
    });
  }

  async revokeGitHubMember(userId) {
    githubPrincipalId(userId);
    return this.#repository.transact(this.#binding, ({ current }) => ({
      requestId: `github-member-revoke-${randomUUID()}`,
      expectedSequence: current.sequence,
      type: 'github-membership-revoke',
      payload: { userId },
    }));
  }
}
