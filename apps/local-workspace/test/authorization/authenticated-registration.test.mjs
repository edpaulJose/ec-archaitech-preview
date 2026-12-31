import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AuthorizationRepository } from '../../src/authorization/authorization-repository.mjs';
import { membershipOperations, ProjectMembershipRegistry } from '../../src/authorization/project-membership.mjs';
import { resolveLocalSessionIdentity } from '../../src/authorization/human-identity.mjs';
import { registerAuthenticatedProject } from '../../src/authorization/authenticated-registration.mjs';
import { loadRegistry } from '../../src/registry.mjs';

test('registration is owner-bound, idempotent and restart-readable', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-registration-data-'));
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-registration-repo-'));
  t.after(() => Promise.all([fs.rm(data, { recursive: true, force: true }), fs.rm(repo, { recursive: true, force: true })]));
  const installationId = '11111111-1111-4111-8111-111111111111';
  const digest = 'c'.repeat(64);
  const repository = new AuthorizationRepository({ dataDirectory: data, operations: membershipOperations });
  await repository.initialize({ kind: 'host', installationId }, async () => true);
  const session = resolveLocalSessionIdentity({ sessionId: 'owner-session' });
  const membershipFactory = async project => {
    const membership = new ProjectMembershipRegistry({ repository, projectId: project.id, installationId, repositoryRoot: repo, repositoryIdentity: repo, projectIdentityDigest: digest });
    try { await repository.initialize({ kind: 'project', installationId, projectId: project.id, repositoryRoot: repo, repositoryIdentity: repo, projectIdentityDigest: digest }, async () => true); } catch (error) { if (error.code !== 'AUTHORIZATION_ALREADY_INITIALIZED') throw error; }
    return membership;
  };
  const first = await registerAuthenticatedProject({ dataDirectory: data, repositoryPath: repo, name: 'Demo', session, membershipRegistry: membershipFactory });
  const second = await registerAuthenticatedProject({ dataDirectory: data, repositoryPath: repo, name: 'Changed', session, membershipRegistry: membershipFactory });
  assert.equal(second.idempotent, true); assert.equal(second.project.id, first.project.id);
  assert.equal((await loadRegistry(data)).projects.length, 1);
  const foreign = resolveLocalSessionIdentity({ sessionId: 'foreign-session' });
  await assert.rejects(registerAuthenticatedProject({ dataDirectory: data, repositoryPath: repo, name: 'Hijack', session: foreign, membershipRegistry: membershipFactory }), /PROJECT_REGISTRATION_CONFLICT/);
});
