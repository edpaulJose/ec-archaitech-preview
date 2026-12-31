import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AuthorizationRepository } from '../../src/authorization/authorization-repository.mjs';
import { ProjectMembershipRegistry, membershipOperations } from '../../src/authorization/project-membership.mjs';
import { resolveLocalSessionIdentity } from '../../src/authorization/human-identity.mjs';

test('membership is durable, project-bound and role constrained', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-membership-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repository = new AuthorizationRepository({ dataDirectory: root, operations: membershipOperations });
  const session = resolveLocalSessionIdentity({ sessionId: 'session-one' });
  const binding = { kind: 'project', installationId: '11111111-1111-4111-8111-111111111111', projectId: 'project-one', repositoryRoot: root, repositoryIdentity: 'repo-one', projectIdentityDigest: 'a'.repeat(64) };
  await repository.initialize({ kind: 'host', installationId: binding.installationId }, async () => true);
  await repository.initialize(binding, async () => true);
  const registry = new ProjectMembershipRegistry({ repository, ...binding });
  await registry.setMember({ session, role: 'OWNER' });
  assert.equal(await registry.hasRole(session, 'OWNER'), true);
  assert.equal((await new ProjectMembershipRegistry({ repository, ...binding }).read()).members[session.identityDigest].role, 'OWNER');
  await assert.rejects(registry.setMember({ session, role: 'NOPE' }), /MEMBERSHIP_ROLE_INVALID/);
  await assert.rejects(new ProjectMembershipRegistry({ repository, ...binding, projectId: 'project-two' }).read(), /AUTHORIZATION_STATE_MISSING|AUTHORIZATION_STATE_INDETERMINATE/);
});
