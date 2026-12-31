import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AuthorizationRepository } from '../../src/authorization/authorization-repository.mjs';
import { membershipOperations, ProjectMembershipRegistry } from '../../src/authorization/project-membership.mjs';
import { ProjectOwnerBootstrap } from '../../src/authorization/owner-bootstrap.mjs';
import { createGitHubSessionIdentity, resolveLocalSessionIdentity } from '../../src/authorization/human-identity.mjs';
import { createProjectIdentity } from '../../src/platform-contracts.mjs';

const OWNER = 'github:8070605';
const REMOTE = 'github:fixture-org/fixture-app';

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-owner-bootstrap-'));
  const rootInput = path.join(base, 'repository'); await fs.mkdir(rootInput);
  const root = await fs.realpath(rootInput);
  const dataDirectory = path.join(base, 'data');
  await fs.mkdir(dataDirectory);
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const project = { id: 'ec-archaitech', name: 'EC ArchAItect', repositoryPath: root,
    repositoryIdentity: REMOTE, ownerIdentityDigest: resolveLocalSessionIdentity({ sessionId: 'workspace-local-session' }).identityDigest };
  const identity = await createProjectIdentity(project);
  const binding = { kind: 'project', installationId: 'local-workspace', projectId: project.id,
    repositoryRoot: root, repositoryIdentity: REMOTE, projectIdentityDigest: identity.identityDigest };
  const operations = membershipOperations;
  let repository = new AuthorizationRepository({ dataDirectory, operations });
  await repository.initialize({ kind: 'host', installationId: 'local-workspace' }, async () => true);
  await repository.initialize(binding, async () => true);
  let membership = new ProjectMembershipRegistry({ repository, ...binding });
  const localOwner = resolveLocalSessionIdentity({ sessionId: 'workspace-local-session' });
  const context = { project, identity, binding, repository, membership, localOwner, repositoryIdentity: REMOTE };
  const service = new ProjectOwnerBootstrap({ expectedPrincipalId: OWNER, expectedRepositoryId: REMOTE, targetRepositoryRoot: root });
  const session = createGitHubSessionIdentity(8070605, Date.now() + 5 * 60_000);
  const current = () => true;
  return {
    base, root, dataDirectory, project, identity, binding, context, service, session, current,
    async restart() {
      repository = new AuthorizationRepository({ dataDirectory, operations });
      membership = new ProjectMembershipRegistry({ repository, ...binding });
      context.repository = repository; context.membership = membership;
      return membership;
    },
  };
}

test('one-time owner bootstrap persists exact project and identity pairing across restart', async t => {
  const f = await fixture(t);
  const challenge = await f.service.challenge({ context: f.context, session: f.session, isSessionCurrent: f.current });
  assert.equal(challenge.pairing.projectId, f.project.id);
  assert.equal(challenge.pairing.repositoryRoot, f.root);
  assert.equal(challenge.pairing.repositoryIdentity, REMOTE);
  assert.equal(challenge.pairing.githubPrincipalId, OWNER);
  assert.equal(challenge.pairing.role, 'OWNER');
  const result = await f.service.confirm({ context: f.context, session: f.session, isSessionCurrent: f.current,
    challenge: challenge.challenge, intentDigest: challenge.intentDigest, confirm: true });
  assert.equal(result.principalId, OWNER);
  assert.equal(result.role, 'OWNER');
  assert.equal(result.executionAuthorization, 'not-granted');
  assert.ok(result.auditEventId);
  const membership = await f.restart();
  const recovered = await membership.read();
  assert.equal(recovered.githubMembers[OWNER].role, 'OWNER');
  assert.equal(recovered.githubOwnerBootstrap.principalId, OWNER);
  await assert.rejects(() => f.service.confirm({ context: f.context, session: f.session, isSessionCurrent: f.current,
    challenge: challenge.challenge, intentDigest: challenge.intentDigest, confirm: true }), /OWNER_BOOTSTRAP_CHALLENGE_INVALID/);
  await assert.rejects(() => membership.setGitHubMember({ userId: 8070605, role: 'OWNER' }), /MEMBERSHIP_OWNER_BOOTSTRAP_REQUIRED/);
  await membership.revokeGitHubMember(8070605);
  const afterRevoke = await membership.read();
  assert.equal(afterRevoke.githubMembers[OWNER], undefined);
  assert.ok(afterRevoke.githubOwnerBootstrap, 'revocation does not reset one-time bootstrap');
  await assert.rejects(() => f.service.challenge({ context: f.context, session: f.session, isSessionCurrent: f.current }), /OWNER_BOOTSTRAP_ALREADY_COMPLETED/);
});

test('owner bootstrap rejects wrong identity, local owner, repository, project and stale auth', async t => {
  const f = await fixture(t);
  const wrongPrincipal = createGitHubSessionIdentity(55, Date.now() + 5 * 60_000);
  await assert.rejects(() => f.service.challenge({ context: f.context, session: wrongPrincipal, isSessionCurrent: f.current }), /OWNER_BOOTSTRAP_PRINCIPAL_MISMATCH/);
  await assert.rejects(() => f.service.challenge({ context: f.context, session: f.session, isSessionCurrent: () => false }), /GITHUB_SESSION_REQUIRED/);
  const wrongLocalContext = { ...f.context, localOwner: resolveLocalSessionIdentity({ sessionId: 'someone-else' }) };
  await assert.rejects(() => f.service.challenge({ context: wrongLocalContext, session: f.session, isSessionCurrent: f.current }), /OWNER_BOOTSTRAP_LOCAL_OWNER_MISMATCH/);
  const wrongRemote = { ...f.context, repositoryIdentity: 'github:someone/else', binding: { ...f.binding, repositoryIdentity: 'github:someone/else' } };
  await assert.rejects(() => f.service.challenge({ context: wrongRemote, session: f.session, isSessionCurrent: f.current }), /OWNER_BOOTSTRAP_PROJECT_BINDING_MISMATCH/);
  const foreign = { ...f.context, project: { ...f.project, id: 'other-project' }, identity: { ...f.identity, projectId: 'other-project' } };
  await assert.rejects(() => f.service.challenge({ context: foreign, session: f.session, isSessionCurrent: f.current }), /OWNER_BOOTSTRAP_PROJECT_BINDING_MISMATCH/);
});

test('concurrent bootstrap challenges produce exactly one durable OWNER event', async t => {
  const f = await fixture(t);
  const a = await f.service.challenge({ context: f.context, session: f.session, isSessionCurrent: f.current });
  const b = await f.service.challenge({ context: f.context, session: f.session, isSessionCurrent: f.current });
  const results = await Promise.allSettled([
    f.service.confirm({ context: f.context, session: f.session, isSessionCurrent: f.current, challenge: a.challenge, intentDigest: a.intentDigest, confirm: true }),
    f.service.confirm({ context: f.context, session: f.session, isSessionCurrent: f.current, challenge: b.challenge, intentDigest: b.intentDigest, confirm: true }),
  ]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(results.filter(item => item.status === 'rejected' &&
    /OWNER_BOOTSTRAP_(?:ALREADY_COMPLETED|CONTEXT_CHANGED)/.test(item.reason.message)).length, 1);
  assert.equal((await f.context.membership.read()).githubOwnerBootstrap.sequence, 1);
});

test('owner bootstrap rejects altered intent, expired challenge and session substitution', async t => {
  const f = await fixture(t);
  const challenge = await f.service.challenge({ context: f.context, session: f.session, isSessionCurrent: f.current });
  const other = createGitHubSessionIdentity(8070605, Date.now() + 5 * 60_000);
  await assert.rejects(() => f.service.confirm({ context: f.context, session: other, isSessionCurrent: f.current,
    challenge: challenge.challenge, intentDigest: challenge.intentDigest, confirm: true }), /OWNER_BOOTSTRAP_CHALLENGE_INVALID/);
  await assert.rejects(() => f.service.confirm({ context: f.context, session: f.session, isSessionCurrent: f.current,
    challenge: challenge.challenge, intentDigest: 'f'.repeat(64), confirm: true }), /OWNER_BOOTSTRAP_CHALLENGE_INVALID/);
  const clock = { now: Date.now() };
  const timed = new ProjectOwnerBootstrap({ expectedPrincipalId: OWNER, expectedRepositoryId: REMOTE, targetRepositoryRoot: f.root, now: () => clock.now });
  const timedChallenge = await timed.challenge({ context: f.context, session: f.session, isSessionCurrent: f.current });
  clock.now += 121_000;
  await assert.rejects(() => timed.confirm({ context: f.context, session: f.session, isSessionCurrent: f.current,
    challenge: timedChallenge.challenge, intentDigest: timedChallenge.intentDigest, confirm: true }), /OWNER_BOOTSTRAP_CHALLENGE_EXPIRED/);
});

test('tampering with the persisted OWNER bootstrap history fails closed', async t => {
  const f = await fixture(t);
  const challenge = await f.service.challenge({ context: f.context, session: f.session, isSessionCurrent: f.current });
  await f.service.confirm({ context: f.context, session: f.session, isSessionCurrent: f.current,
    challenge: challenge.challenge, intentDigest: challenge.intentDigest, confirm: true });
  const aggregatePath = path.join(f.dataDirectory, 'authorization', `project-${f.project.id}`, 'aggregate.json');
  const aggregate = JSON.parse(await fs.readFile(aggregatePath, 'utf8'));
  aggregate.events[0].command.payload.record.principalId = 'github:55';
  await fs.writeFile(aggregatePath, JSON.stringify(aggregate));
  await assert.rejects(() => f.context.membership.read(), /AUTHORIZATION_STATE_INDETERMINATE/);
});
