import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProjectIdentity, createSessionIdentity, createTaskIdentity } from '../src/platform-contracts.mjs';
import { AGENT_ROLES, createConflict, createHandoff, createRoleContract, createRoleInput, createRoleOutput, roleAuthority, validateHandoff, validateRoleInput, validateRoleOutput } from '../src/agent-role-contracts.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-role-'));
  const project = { id: 'role-project', name: 'Role project', repositoryPath: root };
  const identity = await createProjectIdentity(project);
  const sessionAgent = { agentId: 'architect-1', providerId: 'internal', origin: 'managed', projectId: identity.projectId, projectIdentityDigest: identity.identityDigest, identityDigest: 'a'.repeat(64) };
  const session = createSessionIdentity({ sessionId: 'session-1', agentIdentity: sessionAgent });
  const task = createTaskIdentity({ taskId: 'task-1', projectIdentity: identity });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { identity, session, task };
}

test('defines all four stable role identities and authority boundaries', async t => {
  const { identity, session, task } = await fixture(t);
  for (const role of AGENT_ROLES) {
    const contract = createRoleContract({ role, agentId: `${role}-1`, projectIdentity: identity, runtimeId: 'runtime-1', sessionIdentity: session, taskIdentity: task });
    assert.equal(contract.bindings.projectIdentityDigest, identity.identityDigest);
    assert.equal(contract.authority.mayApprove, false);
    assert.equal(roleAuthority(role).mayMutateRepository, false);
  }
});

test('validates project, runtime, task and role input bindings', async t => {
  const { identity, session, task } = await fixture(t);
  const contract = createRoleContract({ role: 'planner', agentId: 'planner-1', projectIdentity: identity, runtimeId: 'runtime-1', sessionIdentity: session, taskIdentity: task });
  const input = createRoleInput({ contract, payload: { requirements: ['bounded'] }, evidence: ['req-1'] });
  assert.equal(validateRoleInput({ contract, input }).schema, contract.inputSchema);
  assert.throws(() => validateRoleInput({ contract, input: { ...input, projectIdentityDigest: 'b'.repeat(64) } }), /PROJECT_MISMATCH/);
  assert.throws(() => validateRoleInput({ contract, input: { ...input, runtimeId: 'other' } }), /RUNTIME_MISMATCH/);
});

test('requires provenance and evidence for factual role claims', async t => {
  const { identity } = await fixture(t);
  const contract = createRoleContract({ role: 'architect', agentId: 'architect-1', projectIdentity: identity });
  assert.throws(() => createRoleOutput({ contract, output: { recommendation: 'x' }, claims: [{ id: 'c', description: 'Observed fact', provenance: 'observed' }] }), /EVIDENCE_REQUIRED/);
  const output = createRoleOutput({ contract, output: { recommendation: 'x' }, claims: [{ id: 'c', description: 'Observed fact', provenance: 'observed', evidence: ['file:src/a.js'] }] });
  assert.equal(validateRoleOutput({ contract, output }).outputId, output.outputId);
  assert.throws(() => validateRoleOutput({ contract, output: { ...output, projectIdentityDigest: 'c'.repeat(64) } }), /BINDING_MISMATCH/);
});

test('developer cannot self-verify or claim repository authority', async t => {
  const { identity } = await fixture(t);
  const contract = createRoleContract({ role: 'developer', agentId: 'developer-1', projectIdentity: identity });
  assert.throws(() => createRoleOutput({ contract, output: { verified: true }, status: 'COMPLETED' }), /SELF_VERIFY/);
  const output = createRoleOutput({ contract, output: { changedFiles: ['src/a.js'], verified: false }, evidence: ['execution:1'] });
  assert.equal(output.authority.mayExecute, true);
  assert.equal(output.authority.mayVerify, false);
});

test('handoffs are routed, project-bound and output-bound', async t => {
  const { identity } = await fixture(t);
  const source = createRoleContract({ role: 'planner', agentId: 'planner-1', projectIdentity: identity });
  const output = createRoleOutput({ contract: source, output: { plan: ['task-1'] }, evidence: ['requirements:1'] });
  const handoff = createHandoff({ sourceContract: source, destinationRole: 'developer', output });
  assert.equal(validateHandoff({ handoff, output, projectIdentityDigest: identity.identityDigest }).sourceOutputId, output.outputId);
  assert.throws(() => validateHandoff({ handoff, output: { ...output, outputId: '0'.repeat(64) } }), /OUTPUT_MISMATCH/);
  assert.throws(() => createHandoff({ sourceContract: source, destinationRole: 'architect', output }), /ROUTE_INVALID/);
});

test('invalid handoffs and cross-project contracts fail closed', async t => {
  const { identity } = await fixture(t);
  const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-role-other-')); t.after(() => fs.rm(otherRoot, { recursive: true, force: true }));
  const other = await createProjectIdentity({ id: 'other', name: 'Other', repositoryPath: otherRoot });
  assert.throws(() => createRoleContract({ role: 'planner', agentId: 'p', projectIdentity: null }), /ROLE_PROJECT_IDENTITY_REQUIRED/);
  const source = createRoleContract({ role: 'architect', agentId: 'a', projectIdentity: identity });
  const output = createRoleOutput({ contract: source, output: { design: 'x' } });
  assert.throws(() => createHandoff({ sourceContract: source, destinationRole: 'product-owner', output }), /ROUTE_INVALID/);
});

test('conflicts preserve all positions and require human resolution', async t => {
  const { identity, task } = await fixture(t);
  const conflict = createConflict({ projectIdentity: identity, taskIdentity: task, subject: 'storage strategy', positions: [{ role: 'architect', outputId: 'a', conclusion: 'filesystem', provenance: 'inferred', evidence: ['arch:1'] }, { role: 'planner', outputId: 'b', conclusion: 'database', provenance: 'assumption', evidence: ['plan:1'] }] });
  assert.equal(conflict.positions.length, 2); assert.equal(conflict.resolutionAuthority, 'human-project-owner');
  assert.throws(() => createConflict({ projectIdentity: identity, subject: 'x', positions: [{ role: 'architect', outputId: 'a', conclusion: 'one', provenance: 'observed' }] }), /POSITIONS_REQUIRED/);
});
