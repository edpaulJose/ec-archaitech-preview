import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createDelegation, DelegationRuntime, detectProviderAdapters, normalizeDelegationEvent, normalizeProviderAdapter, persistVerifiedOutcome, serializeDelegation, transitionDelegation } from '../src/delegation-runtime.mjs';
import { EngineeringMemoryStore } from '../src/engineering-memory.mjs';
async function fixture(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-delegation-')); t.after(() => fs.rm(root, { recursive: true, force: true })); return { root, data: path.join(root, 'data'), project: { id: 'delegation-project', name: 'Delegation fixture', repositoryPath: root } }; }
function instruction(identity) { return { instructionId: 'inst-1', instructionRevision: 1, instructionDigest: 'a'.repeat(64), projectIdentity: identity, objective: 'Change one file', authorizedFileScope: ['src/index.mjs'], technicalConstraints: ['scope'], acceptanceCriteria: ['passes'], }; }

test('normalizes adapters and detects installed providers without requiring all providers', () => {
  const adapters = detectProviderAdapters(); assert.equal(adapters.length, 3); assert(adapters.every(adapter => adapter.providerId)); assert(adapters.some(adapter => adapter.providerId === 'codex-cli')); assert(adapters.every(adapter => typeof adapter.available === 'boolean'));
  assert.throws(() => normalizeProviderAdapter({ providerId: 'bad' }), /DELEGATION_ADAPTER_INVALID/);
});

test('delegation binds canonical instruction, approval and provider serialization', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project), inst = instruction(identity), approval = { instructionDigest: inst.instructionDigest, taskId: 'task-1', projectIdentityDigest: identity.identityDigest }, delegation = createDelegation({ projectIdentity: identity, taskId: 'task-1', instruction: inst, approval, providerId: 'codex-cli', authorizedFileScope: inst.authorizedFileScope, verificationRequirements: ['node --test'] });
  assert.equal(delegation.state, 'approved'); const adapter = normalizeProviderAdapter({ providerId: 'codex-cli', label: 'Codex', available: true, prepare: async value => value });
  assert.equal(serializeDelegation(delegation, inst).instructionDigest, inst.instructionDigest); assert.throws(() => createDelegation({ projectIdentity: identity, taskId: 'task-1', instruction: inst, approval: { ...approval, instructionDigest: 'b'.repeat(64) }, providerId: 'codex-cli' }), /DELEGATION_APPROVAL_MISMATCH/); assert.equal(adapter.capabilities.managedWrites, false);
});

test('normalizes project-bound provider events with ordering uncertainty', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project), inst = instruction(identity), delegation = createDelegation({ projectIdentity: identity, taskId: 'task-1', instruction: inst, approval: { instructionDigest: inst.instructionDigest, taskId: 'task-1', projectIdentityDigest: identity.identityDigest }, providerId: 'codex-cli', verificationRequirements: ['node --test'] });
  const event = normalizeDelegationEvent({ delegation, type: 'progress', payload: { text: 'working' } }); assert.equal(event.projectId, identity.projectId); assert.equal(event.ordering, 'uncertain'); assert.equal(event.provenance.kind, 'observed');
});

test('runtime serializes project execution and requires independent verification', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project), inst = instruction(identity), delegation = createDelegation({ projectIdentity: identity, taskId: 'task-1', instruction: inst, approval: { instructionDigest: inst.instructionDigest, taskId: 'task-1', projectIdentityDigest: identity.identityDigest }, providerId: 'codex-cli', verificationRequirements: ['node --test'] }), runtime = new DelegationRuntime(f.data), adapter = normalizeProviderAdapter({ providerId: 'codex-cli', label: 'Codex', available: true, prepare: async () => {} });
  const result = await runtime.execute({ delegation, instruction: inst, adapter, runProvider: async () => ({ exitCode: 0, answer: 'done' }), verify: async () => ({ passed: true, evidence: ['test-pass'] }) }); assert.equal(result.state, 'completed'); assert.equal(result.execution.completedWithEvidence, true); assert.deepEqual((await runtime.recover(delegation.delegationId)).state, 'completed'); const memoryResult = await persistVerifiedOutcome({ memoryStore: new EngineeringMemoryStore(f.data, identity), delegation: result, verification: result.execution.verification }); assert.equal(memoryResult.appended, true);
  const second = createDelegation({ projectIdentity: identity, taskId: 'task-2', instruction: inst, approval: { instructionDigest: inst.instructionDigest, taskId: 'task-2', projectIdentityDigest: identity.identityDigest }, providerId: 'codex-cli', verificationRequirements: ['node --test'] });
  const pending = runtime.execute({ delegation: second, instruction: inst, adapter, runProvider: async () => { await new Promise(resolve => setTimeout(resolve, 40)); return { exitCode: 0 }; }, verify: async () => ({ passed: true }) }); await assert.rejects(() => runtime.execute({ delegation: createDelegation({ projectIdentity: identity, taskId: 'task-3', instruction: inst, approval: { instructionDigest: inst.instructionDigest, taskId: 'task-3', projectIdentityDigest: identity.identityDigest }, providerId: 'codex-cli', verificationRequirements: ['node --test'] }), instruction: inst, adapter, runProvider: async () => ({ exitCode: 0 }), verify: async () => ({ passed: true }) }), /DELEGATION_PROJECT_BUSY/); await pending;
});

test('provider success without verification fails honestly and lifecycle rejects invalid transitions', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project), inst = instruction(identity), delegation = createDelegation({ projectIdentity: identity, taskId: 'task-1', instruction: inst, approval: { instructionDigest: inst.instructionDigest, taskId: 'task-1', projectIdentityDigest: identity.identityDigest }, providerId: 'codex-cli', verificationRequirements: ['node --test'] }), runtime = new DelegationRuntime(f.data), adapter = normalizeProviderAdapter({ providerId: 'codex-cli', label: 'Codex', available: true, prepare: async () => {} });
  const result = await runtime.execute({ delegation, instruction: inst, adapter, runProvider: async () => ({ exitCode: 0 }), verify: async () => ({ passed: false, evidence: ['failed-test'] }) }); assert.equal(result.state, 'failed'); assert.equal(result.execution.completedWithEvidence, false); assert.throws(() => transitionDelegation(result, 'completed'), /DELEGATION_TRANSITION_INVALID/);
});
