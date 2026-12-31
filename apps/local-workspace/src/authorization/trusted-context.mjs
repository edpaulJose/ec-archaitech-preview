import fs from 'node:fs/promises';
import path from 'node:path';
import { assertProjectIdentity } from '../platform-contracts.mjs';
import { assertGitHubSessionIdentity, assertSessionIdentity } from './human-identity.mjs';

export class TrustedContextError extends Error { constructor(code) { super(code); this.code = code; } }

export function resolveGitHubProjectApprover({ session, current, requiredRoles = ['OWNER', 'APPROVER'] }) {
  assertGitHubSessionIdentity(session);
  const member = current.state?.githubMembers?.[session.principalId];
  if (!member || !requiredRoles.includes(member.role)) {
    throw new TrustedContextError('TRUSTED_CONTEXT_ROLE_REQUIRED');
  }
  const membershipEvent = current.events[member.sequence - 1];
  const command = membershipEvent?.command;
  const setMembershipMatches = command?.type === 'github-membership-set' &&
    command.payload?.userId === Number(session.principalId.slice('github:'.length)) &&
    command.payload?.role === member.role;
  const bootstrapMatches = command?.type === 'github-owner-bootstrap' && member.role === 'OWNER' &&
    command.payload?.record?.principalId === session.principalId && command.payload?.record?.role === 'OWNER' &&
    command.payload?.record?.projectId === current.binding.projectId &&
    command.payload?.record?.projectIdentityDigest === current.binding.projectIdentityDigest;
  if (!setMembershipMatches && !bootstrapMatches) {
    throw new TrustedContextError('TRUSTED_CONTEXT_ROLE_REQUIRED');
  }
  return Object.freeze({
    principalId: session.principalId,
    sessionIdentityDigest: session.sessionIdentityDigest,
    membershipEventId: membershipEvent.eventId,
    role: member.role,
    assurance: session.assurance,
    approvalSource: 'GITHUB_OAUTH_EXPLICIT_CONFIRMATION',
  });
}

export async function resolveTrustedProjectContext({ project, projectIdentity, session, membershipRegistry, requiredRoles = [] } = {}) {
  if (!project || !projectIdentity?.projectId || !membershipRegistry) throw new TrustedContextError('TRUSTED_CONTEXT_REQUIRED');
  assertSessionIdentity(session);
  await assertProjectIdentity(projectIdentity, project).catch(() => { throw new TrustedContextError('TRUSTED_CONTEXT_PROJECT_MISMATCH'); });
  const root = await fs.realpath(project.repositoryPath).catch(() => { throw new TrustedContextError('TRUSTED_CONTEXT_ROOT_UNAVAILABLE'); });
  if (!path.isAbsolute(root) || root !== projectIdentity.repositoryRoot) throw new TrustedContextError('TRUSTED_CONTEXT_ROOT_MISMATCH');
  const roles = [...new Set(requiredRoles.map(String))];
  const membership = await membershipRegistry.read();
  const member = membership.members?.[session.identityDigest];
  if (roles.length && (!member || !roles.includes(member.role))) throw new TrustedContextError('TRUSTED_CONTEXT_ROLE_REQUIRED');
  return Object.freeze({ schema: 'EC-ARCHAITECT-TRUSTED-PROJECT-CONTEXT-V1', projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, canonicalRepositoryRoot: root, sessionIdentityDigest: session.identityDigest, role: member?.role ?? null, assurance: session.assurance, membershipRevision: membership.sequence ?? null });
}
