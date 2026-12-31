import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createRoleContract } from '../src/agent-role-contracts.mjs';
import { createWorkflow, validateWorkflow, assignRoleTask, transitionWorkflow, recordHumanApproval, recordWorkflowVerification, OrchestrationRuntime } from '../src/orchestration-runtime.mjs';
import { executeTask, createTask, authorizeTask } from '../src/agent-engine.mjs';
import { detectAssistantProvider, invokeCodexImplementation } from '../src/assistant.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-f3-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src')); await fs.writeFile(path.join(root, 'README.md'), '# fixture\n'); await fs.writeFile(path.join(root, 'src', 'index.mjs'), 'export const ok = true;\n');
  execFileSync('git', ['init', '-q', root]); execFileSync('git', ['-C', root, 'config', 'user.email', 'f3@example.invalid']); execFileSync('git', ['-C', root, 'config', 'user.name', 'F3 Fixture']); execFileSync('git', ['-C', root, 'add', '.']); execFileSync('git', ['-C', root, 'commit', '-qm', 'fixture']);
  const project = { id: 'f3-project', name: 'F3 fixture', repositoryPath: root }; return { root, data: path.join(root, '.data'), project, identity: await createProjectIdentity(project) };
}

test('deterministic four-role workflow reaches independently verified completion', async t => {
  const f = await fixture(t), runtime = new OrchestrationRuntime({ dataDirectory: f.data, projectIdentity: f.identity }), created = await runtime.initialize({ runtimeId: 'f3-runtime', objective: 'Add a validated feature endpoint' }); let workflow = await runtime.recover(created.workflow.workflowId);
  const invokeRole = async (role, taskId, objective, output, provider = null) => {
    const task = assignRoleTask(workflow, { taskId, role, objective }); await runtime.store.save(workflow); const contract = createRoleContract({ role, agentId: `${role}-fixture`, projectIdentity: f.identity, runtimeId: workflow.runtimeId }); const result = await runtime.invoke(workflow.workflowId, { task, contract, provider: provider ?? { available: true, invoke: async () => ({ output, status: 'PROPOSED' }) } }); workflow = await runtime.recover(workflow.workflowId); return result;
  };
  transitionWorkflow(workflow, 'REQUIREMENTS'); await runtime.store.save(workflow); const po = await invokeRole('product-owner', 'requirements', 'Interpret the request', { functionalRequirements: ['validated feature endpoint'], acceptanceCriteria: ['feature file exists'] }); assert.equal(po.state, 'COMPLETED');
  transitionWorkflow(workflow, 'ARCHITECTURE'); await runtime.store.save(workflow); const architect = await invokeRole('architect', 'architecture', 'Assess the repository', { recommendation: 'Add a bounded module' }); assert.equal(architect.state, 'COMPLETED');
  transitionWorkflow(workflow, 'PLANNING'); await runtime.store.save(workflow); const planner = await invokeRole('planner', 'planning', 'Create an implementation plan', { tasks: ['implement feature', 'run verification'] }); assert.equal(planner.state, 'COMPLETED');
  workflow.planIdentity = 'f3-plan-1'; workflow.planDigest = 'f'.repeat(64); workflow.plan = { revision: 1 }; transitionWorkflow(workflow, 'AWAITING_APPROVAL'); await runtime.store.save(workflow); recordHumanApproval(workflow, { planIdentity: workflow.planIdentity, planDigest: workflow.planDigest, approvedBy: 'human-owner', authorizedFileScope: ['src/feature.mjs'], verificationRequirements: ['node --check src/feature.mjs'] }); transitionWorkflow(workflow, 'APPROVED', { actor: 'human-owner', planDigest: workflow.planDigest }); await runtime.store.save(workflow);
  const controlledTask = await createTask({ project: f.project, objective: 'Add feature', request: 'Add feature', expectedFiles: ['src/feature.mjs'], verificationCommands: ['node --test src/index.mjs'], acceptanceCriteria: ['feature file exists'] }); await authorizeTask({ task: controlledTask, project: f.project, planDigest: controlledTask.planDigest });
  const controlledResult = await executeTask({ task: controlledTask, project: f.project, provider: { label: 'fixture-controlled' }, implementation: async () => { await fs.writeFile(path.join(f.root, 'src', 'feature.mjs'), 'export function feature(value) { if (!value) throw new Error("invalid"); return value; }\n'); return { answer: 'changed one authorized file', diagnostics: { exitCode: 0 } }; } });
  const developerTask = await invokeRole('developer', 'developer', 'Implement the approved feature', { executionStatus: controlledResult.status }, { available: true, execute: async () => ({ output: { executionStatus: controlledResult.status }, status: 'PROPOSED' }) }); assert.equal(developerTask.state, 'COMPLETED');
  assert.equal(controlledResult.status, 'completed'); assert.deepEqual(controlledResult.execution.unauthorizedPaths, []); workflow.state = 'IMPLEMENTATION'; workflow.executions.push({ executionId: controlledResult.id, status: controlledResult.status, taskId: controlledTask.id }); workflow.state = 'VERIFICATION'; const verification = controlledResult.execution.verification[0]; assert.equal(verification.status, 'VERIFIED'); recordWorkflowVerification(workflow, { projectIdentityDigest: f.identity.identityDigest, passed: true, evidence: [verification.executionId], executionId: controlledResult.id }); transitionWorkflow(workflow, 'AWAITING_ACCEPTANCE', { evidence: [verification.executionId] }); const poAcceptance = await invokeRole('product-owner', 'acceptance', 'Review verified result', { recommendation: 'accept' }); assert.equal(poAcceptance.state, 'COMPLETED'); transitionWorkflow(workflow, 'COMPLETED', { actor: 'human-owner', evidence: [verification.executionId] }); await runtime.store.save(workflow); const recovered = await runtime.recover(workflow.workflowId); assert.equal(recovered.state, 'COMPLETED'); assert.equal(recovered.executions.length >= 1, true); assert.equal(recovered.history.length >= 7, true);
});

test('approval and identity failures block consequential execution', async t => {
  const f = await fixture(t), runtime = new OrchestrationRuntime({ dataDirectory: f.data, projectIdentity: f.identity }), created = await runtime.initialize({ runtimeId: 'r', objective: 'restricted change' }), workflow = await runtime.recover(created.workflow.workflowId), task = assignRoleTask(workflow, { taskId: 'developer', role: 'developer', objective: 'write' }), contract = createRoleContract({ role: 'developer', agentId: 'd', projectIdentity: f.identity, runtimeId: 'r' });
  await runtime.store.save(workflow); await assert.rejects(() => runtime.invoke(workflow.workflowId, { task, contract, provider: { available: true, execute: async () => ({ output: {} }) } }), /INVOCATION_APPROVAL_REQUIRED/); assert.equal((await runtime.recover(workflow.workflowId)).executions.length, 0); assert.throws(() => validateWorkflow(workflow, { projectIdentity: { projectId: 'other', identityDigest: f.identity.identityDigest } }), /WORKFLOW_PROJECT_MISMATCH/);
});

test('opt-in live Codex Developer qualification uses the controlled executor', { skip: !process.env.F3_LIVE }, async t => {
  const f = await fixture(t), provider = detectAssistantProvider(); assert.equal(provider.id, 'codex-cli'); assert.equal(provider.available, true); const task = await createTask({ project: f.project, objective: 'Create src/live-result.mjs exporting a constant named liveResult', request: 'Create one small module only.', expectedFiles: ['src/live-result.mjs'], verificationCommands: ['node --test src/index.mjs'], acceptanceCriteria: ['The authorized module exists and parses.'] }); await authorizeTask({ task, project: f.project, planDigest: task.planDigest });
  const result = await executeTask({ task, project: f.project, provider, implementation: invokeCodexImplementation, runVerificationCommands: true }); assert.equal(result.status, 'completed'); assert.deepEqual(result.execution.unauthorizedPaths, []); assert.equal(result.execution.verification.every(item => item.status === 'VERIFIED'), true); assert.equal((await fs.stat(path.join(f.root, 'src', 'live-result.mjs'))).isFile(), true);
});
