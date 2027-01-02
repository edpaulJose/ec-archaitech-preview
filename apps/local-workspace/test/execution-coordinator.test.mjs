import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createWorkspacePolicy, DisposableExecutionWorkspaceStore } from '../src/disposable-execution-workspace.mjs';
import { createExecutionRequest, validateExecutionRequest, recordObservedEvidence, assessExecutionEvidence, assertProviderExecutionUnavailable, ExecutionCoordinatorStore, executionCoordinatorPolicy } from '../src/execution-coordinator.mjs';

async function fixture(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-wp11-04-')); t.after(() => fs.rm(root, { recursive: true, force: true })); const identity = await createProjectIdentity({ id: `wp11-04-${crypto.randomUUID()}`, repositoryPath: root }); return { root, identity, data: path.join(root, 'data') }; }

test('prepares a project-bound, scope-bound execution request without granting execution', async t => {
  const f = await fixture(t); const workspaceStore = new DisposableExecutionWorkspaceStore(f.data, f.identity); const policy = createWorkspacePolicy({ projectIdentity: f.identity }); const workspace = await workspaceStore.create({ policy }); const request = createExecutionRequest({ projectIdentity: f.identity, workflowId: 'workflow-1', taskId: 'task-1', planDigest: 'a'.repeat(64), workspace, approvedFileScope: ['src/index.js'], verificationRequirements: ['test'], commands: ['npm test'] }); const store = new ExecutionCoordinatorStore(f.data, f.identity); const created = await store.create(request); assert.equal(created.duplicate, false); assert.equal((await store.get(request.requestId)).status, 'READY_FOR_PROVIDER'); assert.equal(request.executionAuthorization, 'not-granted'); assert.equal(executionCoordinatorPolicy.targetRepositoryWrites, 'not-authorized');
});

test('rejects scope, command, project and tamper substitutions', async t => {
  const f = await fixture(t); const workspaceStore = new DisposableExecutionWorkspaceStore(f.data, f.identity); const workspace = await workspaceStore.create({ policy: createWorkspacePolicy({ projectIdentity: f.identity }) }); assert.throws(() => createExecutionRequest({ projectIdentity: f.identity, workflowId: 'w', taskId: 't', planDigest: 'b'.repeat(64), workspace, approvedFileScope: ['../escape'] }), /SCOPE_INVALID/); assert.throws(() => createExecutionRequest({ projectIdentity: f.identity, workflowId: 'w', taskId: 't', planDigest: 'b'.repeat(64), workspace, commands: ['sh -c whoami'] }), /COMMAND_NOT_ALLOWLISTED/); const request = createExecutionRequest({ projectIdentity: f.identity, workflowId: 'w', taskId: 't', planDigest: 'b'.repeat(64), workspace, approvedFileScope: ['src/a'] }); assert.throws(() => recordObservedEvidence(request, { changedFiles: ['src/other'] }, f.identity), /SCOPE_VIOLATION/); const other = await fixture(t); assert.throws(() => validateExecutionRequest(request, other.identity), /INTEGRITY_INVALID/); assert.throws(() => assertProviderExecutionUnavailable({ available: true }), /AUTH_REQUIRED/);
});

test('caller reports cannot publish independently observed evidence or mutate lifecycle', async t => {
  const f = await fixture(t), workspaceStore = new DisposableExecutionWorkspaceStore(f.data, f.identity);
  const workspace = await workspaceStore.create({ policy: createWorkspacePolicy({ projectIdentity: f.identity }) });
  const request = createExecutionRequest({ projectIdentity: f.identity, workflowId: 'w', taskId: 't', planDigest: 'c'.repeat(64), workspace, approvedFileScope: ['src/a'] });
  const before = structuredClone(request);
  for (const claims of [{}, { collector: true, provenance: 'independently-observed', verified: true }])
    assert.throws(() => recordObservedEvidence(request, { changedFiles: ['src/a'], commandResults: [{ command: 'npm test', exitCode: 0, output: 'ok' }], verification: ['test-run-1'], ...claims }, f.identity), /COLLECTOR_UNAVAILABLE/);
  assert.deepEqual(request, before); assert.equal(request.evidence.length, 0); assert.equal(request.status, 'READY_FOR_PROVIDER');
  request.status = 'COMPLETED'; assert.throws(() => validateExecutionRequest(request, f.identity), /INTEGRITY_INVALID/);
});

test('historical independently-observed labels and untrusted reports remain unqualified projections', () => {
  const record = { evidence: [{ evidenceId: 'old', provenance: 'independently-observed' }, { evidenceId: 'report', provenance: 'reported' }] };
  const before = structuredClone(record), assessment = assessExecutionEvidence(record);
  assert.equal(assessment[0].assurance, 'HISTORICAL_UNQUALIFIED');
  assert.equal(assessment[1].assurance, 'REPORTED_UNVERIFIED');
  assert(assessment.every(item => !item.trusted && item.verificationStatus === 'UNVERIFIED' && item.runtimeAuthority === 'NONE'));
  assert.deepEqual(record, before);
});

test('concurrent intent publication is exclusive and a conflicting repeat cannot replace it', async t => {
  const f = await fixture(t);
  const workspaces = new DisposableExecutionWorkspaceStore(f.data, f.identity);
  const workspace = await workspaces.create({ policy: createWorkspacePolicy({ projectIdentity: f.identity }) });
  const record = createExecutionRequest({ projectIdentity: f.identity, workflowId: 'demo', taskId: 'task',
    planDigest: 'a'.repeat(64), workspace, approvedFileScope: ['a.ts'] });
  const store = new ExecutionCoordinatorStore(f.data, f.identity);
  const results = await Promise.all(Array.from({ length: 6 }, () => store.create(record)));
  assert.equal(results.filter(x => !x.duplicate).length, 1);
  const altered = { ...record, taskId: 'other' };
  delete altered.integrityDigest;
  const { authorizationDigest } = await import('../src/authorization/authorization-repository.mjs');
  altered.integrityDigest = authorizationDigest(altered);
  await assert.rejects(store.create(altered), /REQUEST_CONFLICT/);
  await assert.rejects(store.get('../sibling'), /INPUT_INVALID/);
  assert.deepEqual(await new ExecutionCoordinatorStore(f.data, f.identity).get(record.requestId), record);
});
