import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createRoleContract, createRoleOutput } from '../src/agent-role-contracts.mjs';
import { createWorkflow, validateWorkflow, transitionWorkflow, allowedWorkflowTransitions, assignRoleTask, resolveWorkflowDependencies, recordHumanApproval, invalidateApprovals, recordWorkflowConflict, resolveWorkflowConflict, recordWorkflowFeedback, replanWorkflow, nextSequentialTask, recordWorkflowVerification, WorkflowStore, OrchestrationRuntime, orchestrationPolicy } from '../src/orchestration-runtime.mjs';

async function fixture(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-f1-')); t.after(() => fs.rm(root, { recursive: true, force: true })); const project = { id: 'f1-project', repositoryPath: root }; return { root, data: path.join(root, 'data'), project, identity: await createProjectIdentity(project) }; }

test('creates a project-bound workflow and enforces lifecycle transitions', async t => {
  const f = await fixture(t); const workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'runtime-1', objective: 'improve project' });
  assert.equal(workflow.state, 'CREATED'); assert.equal(workflow.projectIdentityDigest, f.identity.identityDigest); validateWorkflow(workflow, { projectIdentity: f.identity });
  assert.deepEqual(allowedWorkflowTransitions('CREATED'), ['REQUIREMENTS', 'BLOCKED', 'FAILED', 'CANCELLED']);
  transitionWorkflow(workflow, 'REQUIREMENTS'); assert.throws(() => transitionWorkflow(workflow, 'COMPLETED'), /WORKFLOW_TRANSITION_INVALID/);
});

test('persists idempotently and rejects stale concurrent updates', async t => {
  const f = await fixture(t), store = new WorkflowStore(f.data, f.identity), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'r', objective: 'inspect' });
  const first = await store.create(workflow); assert.equal(first.duplicate, false); const duplicate = await store.create(workflow); assert.equal(duplicate.duplicate, true);
  const a = await store.get(workflow.workflowId), b = await store.get(workflow.workflowId); transitionWorkflow(a, 'REQUIREMENTS'); await store.save(a); transitionWorkflow(b, 'REQUIREMENTS'); await assert.rejects(() => store.save(b), /WORKFLOW_CONCURRENT_UPDATE/);
});

test('resolves sequential dependencies and rejects cycles', async t => {
  const f = await fixture(t), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'r', objective: 'build' });
  assignRoleTask(workflow, { taskId: 'requirements', role: 'product-owner', objective: 'capture requirements' });
  assignRoleTask(workflow, { taskId: 'plan', role: 'planner', objective: 'create plan', dependencies: ['requirements'] });
  const resolved = resolveWorkflowDependencies(workflow); assert.equal(resolved.graph.valid, true); assert.equal(workflow.tasks[1].status, 'waiting-prerequisites');
  workflow.tasks[0].status = 'completed'; resolveWorkflowDependencies(workflow); assert.equal(workflow.tasks[1].status, 'ready');
  workflow.tasks[0].dependencies = ['plan']; assert.throws(() => resolveWorkflowDependencies(workflow), /WORKFLOW_DEPENDENCY_INVALID/);
});

test('requires human approval bound to the exact plan and invalidates stale approvals', async t => {
  const f = await fixture(t), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'r', objective: 'implement', plan: { name: 'p' }, planDigest: 'd'.repeat(64) });
  transitionWorkflow(workflow, 'REQUIREMENTS'); transitionWorkflow(workflow, 'ARCHITECTURE'); transitionWorkflow(workflow, 'PLANNING'); transitionWorkflow(workflow, 'AWAITING_APPROVAL');
  assert.throws(() => recordHumanApproval(workflow, { planIdentity: 'p', planDigest: 'd'.repeat(64), approvedBy: 'coordinator' }), /WORKFLOW_HUMAN_APPROVAL_REQUIRED/);
  const approval = recordHumanApproval(workflow, { planIdentity: 'plan-1', planDigest: workflow.planDigest, approvedBy: 'human-owner', authorizedFileScope: ['src/a.mjs'] }); assert.equal(approval.status, 'APPROVED'); invalidateApprovals(workflow); assert.equal(workflow.approvals[0].status, 'INVALIDATED');
});

test('routes a validated role output through durable handoff without autonomous execution', async t => {
  const f = await fixture(t), runtime = new OrchestrationRuntime({ dataDirectory: f.data, projectIdentity: f.identity });
  const created = await runtime.initialize({ runtimeId: 'r', objective: 'plan change' }); const contract = createRoleContract({ role: 'product-owner', agentId: 'po', projectIdentity: f.identity, runtimeId: 'r' });
  const output = createRoleOutput({ contract, output: { requirements: ['one'] }, status: 'PROPOSED' }); const result = await runtime.dispatch(created.workflow.workflowId, { contract, output, destinationRole: 'architect' }); assert.equal(result.handoff.state, 'CREATED');
  const duplicate = await runtime.dispatch(created.workflow.workflowId, { contract, output, destinationRole: 'architect' }); assert.equal(duplicate.duplicate, true); assert.equal(orchestrationPolicy.autonomousExecution, false);
});

test('preserves conflicts, feedback and replanning while requiring independent verification', async t => {
  const f = await fixture(t), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'r', objective: 'change', plan: { revision: 1 }, planDigest: 'a'.repeat(64) });
  assignRoleTask(workflow, { taskId: 'first', role: 'architect', objective: 'evaluate' }); assert.equal(nextSequentialTask(workflow).taskId, 'first');
  const conflict = recordWorkflowConflict(workflow, { subject: 'scope', positions: [{ role: 'architect', value: 'x' }, { role: 'planner', value: 'y' }], evidence: ['e1'] }); assert.equal(workflow.state, 'BLOCKED'); assert.equal(conflict.status, 'UNRESOLVED');
  assert.throws(() => resolveWorkflowConflict(workflow, conflict.conflictId, { decision: 'x', resolvedBy: 'coordinator' }), /WORKFLOW_HUMAN_RESOLUTION_REQUIRED/); resolveWorkflowConflict(workflow, conflict.conflictId, { decision: 'x', resolvedBy: 'human-owner' });
  const feedback = recordWorkflowFeedback(workflow, { executionId: 'exec-1', content: 'reconsider scope' }); assert.equal(feedback.executionId, 'exec-1'); replanWorkflow(workflow, { planIdentity: 'plan-2', planDigest: 'b'.repeat(64), plan: { revision: 2 } }); assert.equal(workflow.state, 'AWAITING_APPROVAL'); assert.equal(workflow.approvals.length, 0);
  assert.throws(() => recordWorkflowVerification(workflow, { projectIdentityDigest: f.identity.identityDigest, passed: false }), /WORKFLOW_VERIFICATION_INVALID/);
});

test('reclaims locks owned by a terminated process', async t => {
  const f = await fixture(t), store = new WorkflowStore(f.data, f.identity), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'r', objective: 'lock recovery' }); await store.create(workflow); const file = path.join(f.data, 'workflows', f.identity.projectId, `${workflow.workflowId}.json`), lock = `${file}.lock`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import fs from 'node:fs/promises'; const file=process.argv[1]; const h=await fs.open(file,'wx'); await h.writeFile(JSON.stringify({token:'dead',pid:process.pid,processStartedAt:(await import('node:child_process')).spawnSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8'}).stdout.trim()})); await h.close(); process.kill(process.pid,'SIGKILL');`, lock], { stdio: ['ignore', 'ignore', 'ignore'] }); await new Promise(resolve => child.once('close', resolve)); const loaded = await store.get(workflow.workflowId); transitionWorkflow(loaded, 'REQUIREMENTS'); await store.save(loaded); assert.equal((await store.get(workflow.workflowId)).state, 'REQUIREMENTS');
});
