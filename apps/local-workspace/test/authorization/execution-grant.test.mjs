import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuthorizationRepository, authorizationDigest } from '../../src/authorization/authorization-repository.mjs';
import { ExecutionGrantLifecycle, executionGrantOperations } from '../../src/authorization/execution-grant.mjs';
import { createGitHubSessionIdentity } from '../../src/authorization/human-identity.mjs';

const hash = 'a'.repeat(64);
const otherHash = 'b'.repeat(64);
const seedOperations = { 'fixture-seed': { kind: 'project', terminal: false, transition({ event }) {
  return event.payload.state;
} } };
const operations = { ...seedOperations, ...executionGrantOperations };

function boundIntent(binding, expiresAt, session) {
  return {
    schema: 'EC-ARCHAITECT-EXECUTION-GRANT-V1', grantId: 'grant-one',
    purpose: 'ONE_TIME_CODEX_QUALIFICATION', maxUses: 1,
    provider: { providerId: 'codex', qualificationId: 'qualification-one', qualificationDigest: hash,
      executableSha256: hash, version: 'fixture', platformProfileDigest: hash },
    repository: { repositoryIdentity: binding.repositoryIdentity, canonicalRoot: binding.repositoryRoot,
      rootInstanceId: 'root-one', baselineHead: 'c'.repeat(40), sourceSnapshotDigest: hash },
    workspace: { workspaceId: 'workspace-one', workspaceIdentityDigest: hash,
      canonicalRoot: path.join(binding.repositoryRoot, 'disposable'), rootInstanceId: 'workspace-root',
      policyDigest: hash, cleanupReceiptId: 'receipt-one' },
    plan: { planId: 'plan-one', revision: 1, planDigest: hash, approvalId: 'approval-one',
      approvalEventId: 'approval-event', approvedScopeDigest: otherHash },
    request: { requestId: 'request-one', requestDigest: hash, workflowId: 'workflow-one', taskId: 'task-one',
      taskIdentityDigest: hash, taskSpecDigest: hash, scheduleId: 'schedule-one' },
    filesystem: { readPaths: ['README.md'], writePaths: ['src/feature.mjs'], excludedPaths: ['secrets'],
      runtimeReadProfileDigest: hash },
    network: { toolMode: 'DENY', toolAllowlist: [], modelAllowlist: [{ scheme: 'https', host: 'api.example.org', port: 443 }],
      transportProfileDigest: hash },
    operations: { allowedCommands: [], promptDigest: hash },
    limits: { wallMs: 1200, cpuMs: 800, memoryBytes: 1048576, maxProcesses: 2,
      maxOutputBytes: 4096, maxWriteBytes: 4096, maxProviderCostMinor: 10, costCurrency: 'USD' },
    expiresAt,
    project: { installationId: binding.installationId, projectId: binding.projectId,
      projectIdentityDigest: binding.projectIdentityDigest },
    approver: { principalId: 'github:101', role: 'OWNER', membershipEventId: 'member-event',
      sessionIdentityDigest: session.sessionIdentityDigest, confirmationId: 'confirmation-one' },
    evidencePolicy: { appendOnlyAudit: true, independentObservation: true,
      boundedRedactedDiagnostics: true, cleanupRequired: true },
  };
}

async function fixture(t, { expired = false } = {}) {
  const dataDirectory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ec-execution-grant-')));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const binding = { kind: 'project', installationId: 'local-workspace', projectId: 'project-one',
    repositoryRoot: dataDirectory, repositoryIdentity: 'fixture:project-one', projectIdentityDigest: hash };
  const repository = new AuthorizationRepository({ dataDirectory, operations });
  await repository.initialize({ kind: 'host', installationId: binding.installationId }, async () => true);
  await repository.initialize(binding, async () => true);
  const session = createGitHubSessionIdentity(101, Date.now() + 120_000);
  const expiresAt = new Date(Date.now() + (expired ? -1000 : 60_000)).toISOString();
  const intent = boundIntent(binding, expiresAt, session);
  const intentDigest = authorizationDigest(intent);
  const state = {
    githubMembers: { 'github:101': { sequence: 1, role: 'OWNER' } },
    approvals: { 'approval-one': { approvalId: 'approval-one', status: 'ACTIVE', decision: 'APPROVED',
      projectId: binding.projectId, projectIdentityDigest: binding.projectIdentityDigest,
      canonicalRepositoryRoot: binding.repositoryRoot, planId: 'plan-one', planRevision: 1,
      planDigest: hash, scopeDigest: otherHash } },
    grantConfirmations: { [hash]: { confirmationId: 'confirmation-one', grantId: 'grant-one',
      intentDigest, confirmedAt: new Date(Date.now() - 1000).toISOString(), expiresAt,
      principalId: 'github:101', role: 'OWNER', membershipSequence: 1,
      membershipEventId: 'member-event', sessionIdentityDigest: session.sessionIdentityDigest } },
  };
  await repository.transact(binding, ({ current }) => ({ requestId: 'seed', expectedSequence: current.sequence,
    type: 'fixture-seed', payload: { state } }));
  const lifecycle = new ExecutionGrantLifecycle({ repository, binding,
    verifyAdmission: async () => ({ verified: true, dispatchGate: 'CLOSED', evidenceDigest: otherHash }) });
  const issue = () => lifecycle.issue({ confirmedIntent: intent, confirmationId: 'confirmation-one',
    session, isSessionCurrent: () => true });
  const consume = (overrides = {}) => lifecycle.consume({ grantId: 'grant-one', intentDigest,
    admissionDigest: otherHash, executionRequestId: 'request-one', taskId: 'task-one', leaseId: 'lease-one',
    verifyCurrent: async () => true, ...overrides });
  return { dataDirectory, binding, repository, lifecycle, intent, intentDigest, session, issue, consume };
}

test('grant issue persists exact confirmed intent and refuses duplicate issue', async t => {
  const f = await fixture(t);
  const issued = await f.issue();
  assert.equal(issued.grant.status, 'ISSUED');
  assert.equal(issued.grant.intentDigest, f.intentDigest);
  await assert.rejects(f.issue(), /EXECUTION_GRANT_ALREADY_ISSUED/);
  const reopened = new AuthorizationRepository({ dataDirectory: f.dataDirectory, operations });
  const { view } = await reopened.transact(f.binding);
  assert.equal(view.state.executionGrants['grant-one'].status, 'ISSUED');
  assert.equal(view.events.filter(event => event.command.type === 'execution-grant-issue').length, 1);
});

test('grant issue rejects changed intent, absent admission proof, and expiration', async t => {
  const f = await fixture(t);
  await assert.rejects(f.lifecycle.issue({ confirmedIntent: f.intent, confirmationId: 'confirmation-one',
    session: { ...f.session }, isSessionCurrent: () => true }), /EXECUTION_GRANT_SESSION_REQUIRED/);
  await assert.rejects(f.lifecycle.issue({ confirmedIntent: { ...f.intent, expiresAt: new Date(Date.now() + 30_000).toISOString() },
    confirmationId: 'confirmation-one', session: f.session, isSessionCurrent: () => true }),
  /EXECUTION_GRANT_CONFIRMATION_REQUIRED/);
  const unverified = new ExecutionGrantLifecycle({ repository: f.repository, binding: f.binding,
    verifyAdmission: async () => ({ verified: false, dispatchGate: 'CLOSED', evidenceDigest: otherHash }) });
  await assert.rejects(unverified.issue({ confirmedIntent: f.intent, confirmationId: 'confirmation-one',
    session: f.session, isSessionCurrent: () => true }), /EXECUTION_GRANT_ADMISSION_UNVERIFIED/);
  const expired = await fixture(t, { expired: true });
  await assert.rejects(expired.issue(), /EXECUTION_GRANT_ISSUE_DENIED/);
});

test('grant consumption is single-use under concurrency and remains consumed after restart', async t => {
  const f = await fixture(t);
  await f.issue();
  const responses = await Promise.allSettled([f.consume(), f.consume()]);
  assert.deepEqual(responses.map(item => item.status).sort(), ['fulfilled', 'rejected']);
  assert.match(responses.find(item => item.status === 'rejected').reason.message, /EXECUTION_GRANT_CONSUME_DENIED/);
  const reopened = new AuthorizationRepository({ dataDirectory: f.dataDirectory, operations });
  const { view } = await reopened.transact(f.binding);
  assert.equal(view.state.executionGrants['grant-one'].status, 'CONSUMED');
  assert.equal(view.events.filter(event => event.command.type === 'execution-grant-consume').length, 1);
  await assert.rejects(f.consume(), /EXECUTION_GRANT_CONSUME_DENIED/);
});

test('grant rejects substituted request and can be revoked before or after consumption', async t => {
  const f = await fixture(t);
  await f.issue();
  await assert.rejects(f.consume({ executionRequestId: 'other-request' }), /EXECUTION_GRANT_CONSUME_DENIED/);
  const revoked = await f.lifecycle.revoke({ grantId: 'grant-one', session: f.session,
    isSessionCurrent: () => true });
  assert.equal(revoked.grant.status, 'REVOKED');
  await assert.rejects(f.consume(), /EXECUTION_GRANT_CONSUME_DENIED/);
  await assert.rejects(f.lifecycle.revoke({ grantId: 'grant-one', session: f.session,
    isSessionCurrent: () => true }), /EXECUTION_GRANT_REVOKE_DENIED/);
  const g = await fixture(t);
  await g.issue();
  await g.consume();
  const consumedRevocation = await g.lifecycle.revoke({ grantId: 'grant-one', session: g.session,
    isSessionCurrent: () => true });
  assert.equal(consumedRevocation.grant.status, 'REVOKED');
  assert.equal(consumedRevocation.grant.terminationRequested, true);
});

test('cross-project grant substitution fails closed', async t => {
  const f = await fixture(t);
  const wrong = new ExecutionGrantLifecycle({ repository: f.repository,
    binding: { ...f.binding, projectId: 'project-two' },
    verifyAdmission: async () => ({ verified: true, dispatchGate: 'CLOSED', evidenceDigest: otherHash }) });
  await assert.rejects(wrong.issue({ confirmedIntent: f.intent, confirmationId: 'confirmation-one',
    session: f.session, isSessionCurrent: () => true }));
});

test('stale task lease and changed provider or workspace admission fail before consumption', async t => {
  const f = await fixture(t);
  await f.issue();
  await assert.rejects(f.consume({ verifyCurrent: async () => false }), /EXECUTION_GRANT_ADMISSION_UNVERIFIED/);
  await assert.rejects(f.consume({ intentDigest: otherHash }), /EXECUTION_GRANT_CONSUME_DENIED/);
  await assert.rejects(f.consume({ admissionDigest: hash }), /EXECUTION_GRANT_CONSUME_DENIED/);
  assert.equal((await f.repository.transact(f.binding)).view.state.executionGrants['grant-one'].status, 'ISSUED');
});

test('membership or approval revocation prevents consumption and preserves unused grant', async t => {
  const f = await fixture(t);
  await f.issue();
  await f.repository.transact(f.binding, ({ current }) => ({ requestId: 'fixture-revoke-member',
    expectedSequence: current.sequence, type: 'fixture-seed', payload: { state: {
      ...current.state, githubMembers: { ...current.state.githubMembers,
        'github:101': { sequence: current.sequence + 1, role: 'READER' } },
    } } }));
  await assert.rejects(f.consume(), /EXECUTION_GRANT_CONSUME_DENIED/);
  const g = await fixture(t);
  await g.issue();
  await g.repository.transact(g.binding, ({ current }) => ({ requestId: 'fixture-revoke-approval',
    expectedSequence: current.sequence, type: 'fixture-seed', payload: { state: {
      ...current.state, approvals: { 'approval-one': { ...current.state.approvals['approval-one'], status: 'REVOKED' } },
    } } }));
  await assert.rejects(g.consume(), /EXECUTION_GRANT_CONSUME_DENIED/);
});

test('grant deadline is rechecked at publication after asynchronous admission', async t => {
  const f = await fixture(t);
  await f.issue();
  const currentTime = Date.now();
  t.mock.method(Date, 'now', () => currentTime);
  await assert.rejects(f.consume({ verifyCurrent: async () => {
    Date.now.mock.mockImplementation(() => currentTime + 120000);
    return true;
  } }), /EXECUTION_GRANT_CONSUME_DENIED/);
  Date.now.mock.restore();
  const current = await f.repository.transact(f.binding);
  assert.equal(current.view.state.executionGrants['grant-one'].status, 'ISSUED');
});
