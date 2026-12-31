import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../../src/platform-contracts.mjs';
import { AuthorizationRepository } from '../../src/authorization/authorization-repository.mjs';
import { ProjectMembershipRegistry, membershipOperations } from '../../src/authorization/project-membership.mjs';
import { approvalOperations } from '../../src/authorization/approval-lifecycle.mjs';
import { resolveLocalSessionIdentity } from '../../src/authorization/human-identity.mjs';
import { resolveTrustedProjectContext, TrustedContextError } from '../../src/authorization/trusted-context.mjs';

test('trusted context binds canonical root, session and membership role', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-trusted-context-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'context-project', repositoryPath: root });
  const installationId = '11111111-1111-4111-8111-111111111111';
  const binding = { kind: 'project', installationId, projectId: identity.projectId, repositoryRoot: identity.repositoryRoot, repositoryIdentity: identity.repositoryRoot, projectIdentityDigest: identity.identityDigest };
  const repository = new AuthorizationRepository({ dataDirectory: root, operations: { ...membershipOperations, ...approvalOperations } });
  await repository.initialize({ kind: 'host', installationId }, async () => true); await repository.initialize(binding, async () => true);
  const membershipRegistry = new ProjectMembershipRegistry({ repository, ...binding }); const session = resolveLocalSessionIdentity({ sessionId: 'context-session' });
  await membershipRegistry.setMember({ session, role: 'APPROVER' });
  const context = await resolveTrustedProjectContext({ project: { id: 'context-project', repositoryPath: root }, projectIdentity: identity, session, membershipRegistry, requiredRoles: ['APPROVER'] });
  assert.equal(context.projectIdentityDigest, identity.identityDigest); assert.equal(context.role, 'APPROVER'); assert.equal(context.assurance, 'LOCAL_OS_SESSION');
  await assert.rejects(resolveTrustedProjectContext({ project: { id: 'other', repositoryPath: root }, projectIdentity: identity, session, membershipRegistry }), error => error instanceof TrustedContextError && error.code === 'TRUSTED_CONTEXT_PROJECT_MISMATCH');
  await assert.rejects(resolveTrustedProjectContext({ project: { id: 'context-project', repositoryPath: root }, projectIdentity: identity, session: resolveLocalSessionIdentity({ sessionId: 'foreign' }), membershipRegistry, requiredRoles: ['OWNER'] }), /TRUSTED_CONTEXT_ROLE_REQUIRED/);
});
