import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../../src/platform-contracts.mjs';
import { EngineeringPlanStore } from '../../src/engineering-plan-approval.mjs';
import { AuthorizationRepository } from '../../src/authorization/authorization-repository.mjs';
import { ProjectMembershipRegistry, membershipOperations } from '../../src/authorization/project-membership.mjs';
import { resolveLocalSessionIdentity } from '../../src/authorization/human-identity.mjs';
import { ApprovalLifecycle, approvalOperations, requirementsConfirmationEvent } from '../../src/authorization/approval-lifecycle.mjs';
import { createGitHubSessionIdentity } from '../../src/authorization/human-identity.mjs';
import { resolveGitHubProjectApprover } from '../../src/authorization/trusted-context.mjs';

const githubRepository = 'github:owner/requirements-test';

const planInput = { objective: 'Bounded approval test', requirementIds: ['REQ-1'], architectureDecisionIds: [], tasks: [{ id: 'TASK-1', objective: 'Test', dependencies: [], acceptanceCriteria: ['Pass'], verificationRequirements: ['node --check test.mjs'], requiredApproval: true }], authorizedImplementationScope: { files: ['test.mjs'], tasks: ['TASK-1'], verificationCommands: ['node --check test.mjs'] }, explicitExclusions: ['provider execution'], permittedRoutineActions: ['bounded tests'], verificationRequirements: ['node --check test.mjs'], risks: [], assumptions: [], deliveryCriteria: [] };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-approval-lifecycle-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'project-one', name: 'Approval', repositoryPath: root });
  const installationId = '11111111-1111-4111-8111-111111111111';
  const repository = new AuthorizationRepository({ dataDirectory: root, operations: { ...membershipOperations, ...approvalOperations } });
  const binding = { kind: 'project', installationId, projectId: identity.projectId, repositoryRoot: identity.repositoryRoot, repositoryIdentity: identity.repositoryRoot, projectIdentityDigest: identity.identityDigest };
  await repository.initialize({ kind: 'host', installationId }, async () => true);
  await repository.initialize(binding, async () => true);
  const membership = new ProjectMembershipRegistry({ repository, ...binding });
  const owner = resolveLocalSessionIdentity({ sessionId: 'owner' });
  const approver = resolveLocalSessionIdentity({ sessionId: 'approver' });
  await membership.setMember({ session: owner, role: 'OWNER' });
  await membership.setMember({ session: approver, role: 'APPROVER' });
  const plans = new EngineeringPlanStore(root, identity);
  const plan = await plans.publish(planInput, { expectedRevision: 0 });
  return { root, identity, repository, membership, owner, approver, plan, lifecycle: new ApprovalLifecycle({ repository, membershipRegistry: membership, projectIdentity: identity, installationId }) };
}

test('approval is project-bound, role-checked, durable and idempotent', async t => {
  const f = await fixture(t);
  const first = await f.lifecycle.decide({ session: f.approver, plan: f.plan, decision: 'APPROVED', approvalId: 'approval-one' });
  assert.equal(first.decision.status, 'ACTIVE');
  assert.equal(first.decision.executionAuthorization, 'not-granted');
  const replay = await f.lifecycle.decide({ session: f.approver, plan: f.plan, decision: 'APPROVED', approvalId: 'approval-one' });
  assert.equal(replay.duplicate, true);
  const recovered = new ApprovalLifecycle({ repository: new AuthorizationRepository({ dataDirectory: f.root, operations: { ...membershipOperations, ...approvalOperations } }), membershipRegistry: f.membership, projectIdentity: f.identity, installationId: '11111111-1111-4111-8111-111111111111' });
  assert.equal((await recovered.read()).state.approvals['approval-one'].status, 'ACTIVE');
});

test('approval rejects unauthorized role, changed scope and duplicate decision', async t => {
  const f = await fixture(t);
  await assert.rejects(f.lifecycle.decide({ session: resolveLocalSessionIdentity({ sessionId: 'reader' }), plan: f.plan, decision: 'APPROVED' }), /APPROVAL_ROLE_REQUIRED/);
  await assert.rejects(f.lifecycle.decide({ session: f.approver, plan: f.plan, decision: 'APPROVED', authorizedImplementationScope: { files: ['other.mjs'], tasks: ['TASK-1'], verificationCommands: [] } }), /APPROVAL_SCOPE_MISMATCH/);
  await f.lifecycle.decide({ session: f.approver, plan: f.plan, decision: 'APPROVED', approvalId: 'approval-one' });
  await assert.rejects(f.lifecycle.decide({ session: f.approver, plan: f.plan, decision: 'APPROVED', approvalId: 'approval-two' }), /APPROVAL_ALREADY_DECIDED/);
});

test('approval rejection and owner revocation are durable and preserve history', async t => {
  const f = await fixture(t);
  const rejected = await f.lifecycle.decide({ session: f.approver, plan: f.plan, decision: 'REJECTED', approvalId: 'approval-rejected', reason: 'insufficient evidence' });
  assert.equal(rejected.decision.status, 'REJECTED');
  const approved = await f.lifecycle.decide({ session: f.approver, plan: f.plan, decision: 'APPROVED', approvalId: 'approval-approved' });
  const revoked = await f.lifecycle.revoke({ session: f.owner, approvalId: approved.decision.approvalId, reason: 'scope review' });
  assert.equal(revoked.decision.status, 'REVOKED');
  assert.equal((await f.lifecycle.read()).state.history.length, 3);
  const replay = await f.lifecycle.revoke({ session: f.owner, approvalId: approved.decision.approvalId });
  assert.equal(replay.duplicate, true);
});

test('approval uses membership in the locked decision transaction', async t => {
  const f = await fixture(t);
  assert.equal(await f.membership.hasRole(f.approver, 'APPROVER'), true);
  const lifecycle = new ApprovalLifecycle({
    repository: {
      async transact(binding, decide) {
        await f.membership.revoke(f.approver.identityDigest);
        return new AuthorizationRepository({
          dataDirectory: f.root,
          operations: { ...membershipOperations, ...approvalOperations },
        }).transact(binding, decide);
      },
    },
    membershipRegistry: f.membership,
    projectIdentity: f.identity,
    installationId: '11111111-1111-4111-8111-111111111111',
  });
  await assert.rejects(lifecycle.decide({
    session: f.approver,
    plan: f.plan,
    decision: 'APPROVED',
    approvalId: 'stale-membership',
  }), /APPROVAL_ROLE_REQUIRED/);
  const persisted = await f.lifecycle.read();
  assert.equal(persisted.state.members[f.approver.identityDigest], undefined);
  assert.equal(persisted.events.at(-1).command.type, 'membership-revoke');
  assert.ok(persisted.events.every(event => event.command.type !== 'approval-decision'));
});

test('legacy local decisions keep their original event type and cannot be relabelled as GitHub planning approval', async t => {
  const f = await fixture(t);
  const result = await f.lifecycle.decide({ session: f.owner, plan: f.plan, decision: 'APPROVED',
    explicitExclusions: f.plan.explicitExclusions });
  assert.equal(result.event.command.type, 'approval-decision');
  const record = result.event.command.payload.record;
  assert.equal(record.actorIdentityDigest, f.owner.identityDigest);
  assert.equal(record.principalId, undefined);
  assert.equal((await f.lifecycle.read()).state.githubOwnerPlanApprovals, undefined);
});

test('requirements confirmation and OWNER revocation serialize under the SA-01 project transaction lock', async t => {
  let pausePublication = false, releasePublication;
  let reachedPublication;
  const reached = new Promise(resolve => { reachedPublication = resolve; });
  const publicationGate = new Promise(resolve => { releasePublication = resolve; });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-requirements-confirm-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'confirmation-project', name: 'Confirmation', repositoryPath: root });
  const installationId = 'local-workspace';
  const binding = { kind: 'project', installationId, projectId: identity.projectId,
    repositoryRoot: identity.repositoryRoot, repositoryIdentity: githubRepository,
    projectIdentityDigest: identity.identityDigest };
  const repository = new AuthorizationRepository({ dataDirectory: root,
    operations: { ...membershipOperations, ...approvalOperations },
    checkpoint: async stage => {
      if (pausePublication && stage === 'before-rename') {
        pausePublication = false; reachedPublication(); await publicationGate;
      }
    } });
  await repository.initialize({ kind: 'host', installationId }, async () => true);
  await repository.initialize(binding, async () => true);
  const membership = new ProjectMembershipRegistry({ repository, ...binding });
  const localOwner = resolveLocalSessionIdentity({ sessionId: 'confirmation-bootstrap-owner' });
  await membership.bootstrapGitHubOwner({ userId: 122, principalId: 'github:122',
    projectIdentityDigest: identity.identityDigest, canonicalRepositoryRoot: identity.repositoryRoot,
    repositoryIdentity: githubRepository, localOwnerIdentityDigest: localOwner.identityDigest,
    sessionIdentityDigest: 'b'.repeat(64), confirmedAt: new Date().toISOString() });
  const session = createGitHubSessionIdentity(122, Date.now() + 60_000);
  const confirmationId = '18b945a7-35ad-4cef-8a70-5e6c9d0ab07d';
  const command = async current => {
    const actor = resolveGitHubProjectApprover({ session, current, requiredRoles: ['OWNER'] });
    const at = new Date().toISOString();
    const record = { schema: 'EC-ARCHAITECT-GITHUB-OWNER-REQUIREMENTS-CONFIRMATION-V1',
      confirmationId, projectId: identity.projectId, projectIdentityDigest: identity.identityDigest,
      canonicalRepositoryRoot: identity.repositoryRoot, repositoryIdentity: githubRepository,
      requirementsRevision: 1, requirementsDigest: '1'.repeat(64), discoverySessionId: 'd9d2e4e1-7d03-4bce-a53c-c7ebad5a3d37',
      discoveryRevision: 1, discoveryDigest: '2'.repeat(64), discoveryRequirementsRevision: 1,
      discoveryRequirementsDigest: '1'.repeat(64), discoveryObjectiveDigest: '3'.repeat(64),
      discoveryScanIdentity: '4'.repeat(64), confirmedRequirementsRevision: 2,
      confirmedRequirementsDigest: '5'.repeat(64), confirmedDiscoveryRevision: 2,
      confirmedDiscoveryDigest: '6'.repeat(64), decision: 'CONFIRMED', principalId: actor.principalId,
      role: actor.role, assurance: actor.assurance,
      membershipSequence: current.state.githubMembers[actor.principalId].sequence, requestedAt: at };
    return { requestId: requirementsConfirmationEvent.requestId(confirmationId),
      expectedSequence: current.sequence, type: requirementsConfirmationEvent.type, payload: { record } };
  };
  pausePublication = true;
  const confirmation = repository.transact(binding, ({ current }) => command(current));
  await reached;
  let revoked = false;
  const revocation = membership.revokeGitHubMember(122).then(result => { revoked = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(revoked, false, 'revocation must wait behind the in-flight confirmation transaction');
  releasePublication();
  const confirmed = await confirmation;
  const revokedResult = await revocation;
  const view = (await repository.transact(binding)).view;
  const confirmationEvent = confirmed.event;
  const revocationEvent = revokedResult.event;
  assert.equal(confirmationEvent.command.type, requirementsConfirmationEvent.type);
  assert.equal(confirmationEvent.command.payload.record.membershipSequence,
    view.events.find(event => event.command.type === 'github-owner-bootstrap').sequence);
  assert.ok(confirmationEvent.sequence < revocationEvent.sequence);
  assert.equal(view.state.githubMembers['github:122'], undefined);
  assert.equal(view.state.githubRequirementsConfirmations['d9d2e4e1-7d03-4bce-a53c-c7ebad5a3d37'].confirmationId, confirmationId);
  await assert.rejects(repository.transact(binding, ({ current }) => command(current)), /TRUSTED_CONTEXT_ROLE_REQUIRED/);
  assert.equal((await repository.transact(binding)).view.events.filter(event => event.command.type === requirementsConfirmationEvent.type).length, 1);
});

test('task and delivery decisions replay separately with immutable bindings but cannot be minted on a local ledger', async t => {
  const { authorizationDigest } = await import('../../src/authorization/authorization-repository.mjs');
  const { completionDecisionTypes, completionDecisionRetry } = await import('../../src/authorization/approval-lifecycle.mjs');
  const f = await fixture(t);
  const result = await f.lifecycle.decide({ session: f.owner, plan: f.plan, decision: 'APPROVED' });
  const { binding, head, sequence } = result.view;
  const principalId = 'github:202';
  // Historical event decoder only. A synthetic member is never written into the store.
  const state = { ...result.view.state, githubMembers: { [principalId]: { role: 'OWNER', sequence: 1 } } };
  const sha = 'a'.repeat(64);
  const common = {
    projectId: binding.projectId, repositoryIdentity: binding.repositoryIdentity, projectIdentityDigest: binding.projectIdentityDigest,
    planId: f.plan.planId, planRevision: f.plan.planRevision, planDigest: f.plan.planDigest,
    approvalId: result.decision.approvalId, approvalEventId: result.event.eventId,
    scopeDigest: sha, approvedScopeDigest: result.decision.scopeDigest, requirementsDigest: sha, architectureDigest: sha,
    workspaceDigest: sha, afterDigest: sha, policyDigest: sha, criteriaDigest: sha, verificationDigest: sha,
    receiptDigest: sha, outcome: 'VERIFIED',
  };
  for (const review of [
    { ...common, kind: 'task', taskId: 'TASK-1', operationId: 'operation-one', taskDigest: sha, beforeDigest: sha,
      commandDigest: sha, actorId: 'developer', actorAssurance: 'CLAIMED' },
    { ...common, kind: 'delivery', deliveryId: 'release-one', buildDigest: sha, userTestDigest: sha, acceptedTasksDigest: sha },
  ]) {
    const choice = { requestId: '0051b431-1577-443c-a17c-eedf20577d69', decision: 'ACCEPT', reason: '',
      expectedSequence: sequence, reviewDigest: authorizationDigest(review) };
    const record = { schema: 'EC-ARCHAITECT-HUMAN-COMPLETION-V1', review, choice, membershipSequence: 1,
      principalId, assurance: 'GITHUB_OAUTH_USER', role: 'OWNER', previousEventId: null, ledgerHead: head };
    const command = { requestId: 'completion-' + choice.requestId, expectedSequence: sequence,
      type: completionDecisionTypes[review.kind], payload: { record } };
    const event = { ...command, sequence: sequence + 1, approvalCommand: result.event.command, priorHash: head,
      recordedAt: new Date().toISOString(), eventId: 'event-one' };
    const replay = (e, s = state) => approvalOperations[command.type].transition({ event: e, binding, state: s });
    const decoded = replay(event);
    assert.equal(decoded.completionHistory[0].choice.decision, 'ACCEPT');
    assert.equal(state.completionHistory, undefined);
    assert.deepEqual(replay(JSON.parse(JSON.stringify(event))), decoded);
    const retry = input => completionDecisionRetry({ state: decoded }, { principalId }, review.kind, input);
    assert.equal(retry(choice).historical, true);
    assert.throws(() => retry({ ...choice, reason: 'changed' }), /REQUEST_CONFLICT/);
    assert.throws(() => replay(event, decoded), /DECISION_CONFLICT/);
    assert.throws(() => replay(event, { ...state, githubMembers: {} }), /EVENT_INVALID/);
    assert.throws(() => replay({ ...event, priorHash: '0'.repeat(64) }), /EVENT_INVALID/);
    assert.throws(() => replay({ ...event, sequence: sequence + 2 }), /BINDING_CONFLICT/);
    for (const change of [{ projectId: 'foreign' }, { receiptDigest: '0'.repeat(64) }, { outcome: 'FAILED' },
      { planDigest: '1'.repeat(64) }, { approvedScopeDigest: '2'.repeat(64) }, { trustedProofEligible: true }]) {
      assert.throws(() => replay({ ...event, payload: { record: { ...record, review: { ...review, ...change } } } }),
        /COMPLETION_/);
    }
    const reject = { ...record, choice: { ...choice, decision: 'REJECT', reason: 'Correct empty input' } };
    assert.equal(replay({ ...event, payload: { record: reject } }).completionHistory[0].choice.reason, 'Correct empty input');
    await assert.rejects(f.repository.transact(binding, () => command), /AUTHORIZATION_PROTECTED_LEDGER_REQUIRED/);
  }
  assert.equal((await f.lifecycle.read()).head, head);
});
