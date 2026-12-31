import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createRoleContract } from '../src/agent-role-contracts.mjs';
import { createWorkflow, assignRoleTask, transitionWorkflow, recordHumanApproval, OrchestrationRuntime } from '../src/orchestration-runtime.mjs';
import { createInvocation, validateInvocation, invokeAgent, agentInvocationPolicy } from '../src/agent-invocation.mjs';
import { createContextItem } from '../src/agent-handoff.mjs';

async function fixture(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-f2-')); t.after(() => fs.rm(root, { recursive: true, force: true })); const project = { id: 'f2-project', repositoryPath: root }; return { root, data: path.join(root, 'data'), project, identity: await createProjectIdentity(project) }; }

test('invokes a Product Owner through a validated project-bound contract', async t => {
  const f = await fixture(t), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'runtime', objective: 'capture requirements' }), task = assignRoleTask(workflow, { taskId: 'po-task', role: 'product-owner', objective: 'interpret request' }), contract = createRoleContract({ role: 'product-owner', agentId: 'po-1', projectIdentity: f.identity, runtimeId: 'runtime' }), invocation = createInvocation({ workflow, task, contract, contextSnapshotId: 'snapshot-1' });
  validateInvocation(invocation, { workflowId: workflow.workflowId }); const result = await invokeAgent({ invocation, workflow, task, contract, provider: { available: true, invoke: async ({ input }) => ({ output: { requirements: input.payload.request }, claims: [], status: 'PROPOSED' }) }, requestPayload: { request: 'Add audit logging' } }); assert.equal(result.state, 'COMPLETED'); assert.equal(result.result.role, 'product-owner');
});

test('role-specific context is bounded and stale context is excluded', async t => {
  const f = await fixture(t), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'r', objective: 'architect' }), task = assignRoleTask(workflow, { taskId: 'a', role: 'architect', objective: 'assess' }), contract = createRoleContract({ role: 'architect', agentId: 'a-1', projectIdentity: f.identity, runtimeId: 'r' }), current = createContextItem({ projectIdentity: f.identity, kind: 'architecture', sourceId: 'arch', value: { component: 'api' }, provenance: 'observed', evidenceId: 'e1', freshness: 'CURRENT' }), stale = createContextItem({ projectIdentity: f.identity, kind: 'architecture', sourceId: 'old', value: { component: 'old' }, provenance: 'observed', evidenceId: 'e2', freshness: 'STALE' }), result = await invokeAgent({ invocation: createInvocation({ workflow, task, contract }), workflow, task, contract, contextItems: [current, stale], provider: { available: true, invoke: async ({ context }) => ({ output: { contextCount: context.items.length }, status: 'PROPOSED' }) } }); assert.equal(result.state, 'COMPLETED'); assert.equal(result.context.itemIds.length, 1);
});

test('provider failures, timeout and malformed output never advance the workflow', async t => {
  const f = await fixture(t), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'r', objective: 'plan' }), task = assignRoleTask(workflow, { taskId: 'p', role: 'planner', objective: 'plan' }), contract = createRoleContract({ role: 'planner', agentId: 'p-1', projectIdentity: f.identity, runtimeId: 'r' });
  const unavailable = await invokeAgent({ invocation: createInvocation({ workflow, task, contract }), workflow, task, contract, provider: { available: false } }); assert.equal(unavailable.state, 'BLOCKED');
  const timeout = await invokeAgent({ invocation: createInvocation({ workflow, task: { ...task, taskId: 'p2' }, contract }), workflow, task: { ...task, taskId: 'p2' }, contract, provider: { available: true, invoke: async () => new Promise(() => {}) }, timeoutMs: 10 }); assert.equal(timeout.state, 'TIMED_OUT');
  const malformed = await invokeAgent({ invocation: createInvocation({ workflow, task: { ...task, taskId: 'p3' }, contract }), workflow, task: { ...task, taskId: 'p3' }, contract, provider: { available: true, invoke: async () => ({ claims: [{ bad: true }] }) } }); assert.equal(malformed.state, 'FAILED');
});

test('Developer invocation requires exact human approval and does not self-verify', async t => {
  const f = await fixture(t), workflow = createWorkflow({ projectIdentity: f.identity, runtimeId: 'r', objective: 'implement', plan: { revision: 1 }, planDigest: 'd'.repeat(64) }), task = assignRoleTask(workflow, { taskId: 'd', role: 'developer', objective: 'implement approved change' }), contract = createRoleContract({ role: 'developer', agentId: 'd-1', projectIdentity: f.identity, runtimeId: 'r' });
  transitionWorkflow(workflow, 'REQUIREMENTS'); transitionWorkflow(workflow, 'ARCHITECTURE'); transitionWorkflow(workflow, 'PLANNING'); transitionWorkflow(workflow, 'AWAITING_APPROVAL'); assert.rejects(invokeAgent({ invocation: createInvocation({ workflow, task, contract }), workflow, task, contract, provider: { available: true, execute: async () => ({ output: {} }) } }), /INVOCATION_APPROVAL_REQUIRED/);
  recordHumanApproval(workflow, { planIdentity: 'plan', planDigest: workflow.planDigest, approvedBy: 'human-owner' }); transitionWorkflow(workflow, 'APPROVED', { planDigest: workflow.planDigest }); const result = await invokeAgent({ invocation: createInvocation({ workflow, task, contract }), workflow, task, contract, provider: { available: true, execute: async () => ({ output: { changed: true }, status: 'PROPOSED' }) } }); assert.equal(result.state, 'COMPLETED'); assert.notEqual(result.result.output.verified, true); assert.equal(agentInvocationPolicy.autonomousExecution, false);
});

test('orchestration persists invocation results and deduplicates consequential dispatch', async t => {
  const f = await fixture(t), runtime = new OrchestrationRuntime({ dataDirectory: f.data, projectIdentity: f.identity }), created = await runtime.initialize({ runtimeId: 'r', objective: 'requirements' }), workflow = await runtime.recover(created.workflow.workflowId), task = { ...assignRoleTask(workflow, { taskId: 'po', role: 'product-owner', objective: 'interpret' }), taskIdentityDigest: null }, contract = createRoleContract({ role: 'product-owner', agentId: 'po', projectIdentity: f.identity, runtimeId: 'r' }), provider = { available: true, invoke: async () => ({ output: { requirement: 'x' }, status: 'PROPOSED' }) };
  await runtime.store.save(workflow); const first = await runtime.invoke(workflow.workflowId, { task, contract, provider }); const second = await runtime.invoke(workflow.workflowId, { task, contract, provider }); assert.equal(first.invocationId, second.invocationId); assert.equal((await runtime.recover(workflow.workflowId)).executions.length, 1);
});
