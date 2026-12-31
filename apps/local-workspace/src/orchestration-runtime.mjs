import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HandoffStore, createDurableHandoff, validateDurableHandoff, transitionHandoff } from './agent-handoff.mjs';
import { validateRoleContract, validateRoleOutput, AGENT_ROLES } from './agent-role-contracts.mjs';
import { analyzeTaskDependencies } from './task-dependency-intelligence.mjs';
import { createInvocation, InvocationStore, invokeAgent } from './agent-invocation.mjs';

export const WORKFLOW_STATES = Object.freeze([
  'CREATED', 'REQUIREMENTS', 'ARCHITECTURE', 'PLANNING', 'AWAITING_APPROVAL',
  'APPROVED', 'IMPLEMENTATION', 'VERIFICATION', 'AWAITING_ACCEPTANCE',
  'COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED',
]);

const TRANSITIONS = Object.freeze({
  CREATED: ['REQUIREMENTS', 'BLOCKED', 'FAILED', 'CANCELLED'],
  REQUIREMENTS: ['ARCHITECTURE', 'BLOCKED', 'FAILED', 'CANCELLED'],
  ARCHITECTURE: ['PLANNING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  PLANNING: ['AWAITING_APPROVAL', 'BLOCKED', 'FAILED', 'CANCELLED'],
  AWAITING_APPROVAL: ['APPROVED', 'BLOCKED', 'CANCELLED'],
  APPROVED: ['IMPLEMENTATION', 'BLOCKED', 'CANCELLED'],
  IMPLEMENTATION: ['VERIFICATION', 'BLOCKED', 'FAILED', 'CANCELLED'],
  VERIFICATION: ['AWAITING_ACCEPTANCE', 'BLOCKED', 'FAILED', 'CANCELLED'],
  AWAITING_ACCEPTANCE: ['COMPLETED', 'BLOCKED', 'CANCELLED'],
  COMPLETED: [],
  BLOCKED: ['REQUIREMENTS', 'ARCHITECTURE', 'PLANNING', 'AWAITING_APPROVAL', 'CANCELLED'],
  FAILED: ['REQUIREMENTS', 'ARCHITECTURE', 'PLANNING', 'CANCELLED'],
  CANCELLED: [],
});
export const WORKFLOW_TRANSITIONS = TRANSITIONS;

const ROLES = new Set(AGENT_ROLES);
const now = () => new Date().toISOString();
const unique = values => [...new Set((values ?? []).map(String).filter(Boolean))].sort();
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
const assertState = state => { if (!WORKFLOW_STATES.includes(state)) throw new Error('WORKFLOW_STATE_INVALID'); };
const processStartIdentity = pid => { try { const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000 }); return result.status === 0 ? result.stdout.trim() || null : null; } catch { return null; } };

export function allowedWorkflowTransitions(state) { assertState(state); return [...TRANSITIONS[state]]; }

function stableWorkflowBody(workflow) {
  return { schema: workflow.schema, version: workflow.version, projectId: workflow.projectId,
    projectIdentityDigest: workflow.projectIdentityDigest, runtimeId: workflow.runtimeId,
    sessionIdentityDigest: workflow.sessionIdentityDigest, objective: workflow.objective, roles: workflow.roles };
}

function bindingError(workflow, projectIdentity) {
  if (!projectIdentity?.identityDigest || workflow.projectId !== projectIdentity.projectId || workflow.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('WORKFLOW_PROJECT_MISMATCH');
}

export function createWorkflow({ projectIdentity, runtimeId, sessionIdentityDigest = null, request, objective = request?.objective, roles = [...AGENT_ROLES], tasks = [], plan = null, planDigest = null } = {}) {
  if (!projectIdentity?.identityDigest || !runtimeId || !objective) throw new Error('WORKFLOW_BINDING_REQUIRED');
  if (!Array.isArray(roles) || roles.some(role => !ROLES.has(role))) throw new Error('WORKFLOW_ROLE_INVALID');
  const at = now();
  const body = {
    schema: 'EC-ARCHAITECT-ORCHESTRATION-WORKFLOW-V1', version: 1,
    projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest,
    runtimeId: String(runtimeId), sessionIdentityDigest: sessionIdentityDigest == null ? null : String(sessionIdentityDigest),
    objective: String(objective), roles: unique(roles), tasks: Array.isArray(tasks) ? tasks : [],
    plan, planDigest: planDigest == null ? null : String(planDigest), assignments: [], handoffs: [],
    approvals: [], executions: [], verifications: [], feedback: [], conflicts: [], recovery: [],
    state: 'CREATED', history: [{ state: 'CREATED', at, actor: 'coordinator', trigger: 'workflow-created', evidence: [] }],
    createdAt: at, updatedAt: at, revision: 0, failure: null, block: null, cancellation: null,
  };
  return { ...body, workflowId: digest(stableWorkflowBody(body)) };
}

export function validateWorkflow(workflow, { projectIdentity, runtimeId = null } = {}) {
  if (!workflow || workflow.schema !== 'EC-ARCHAITECT-ORCHESTRATION-WORKFLOW-V1' || workflow.version !== 1 || !workflow.workflowId) throw new Error('WORKFLOW_INVALID');
  assertState(workflow.state);
  if (workflow.workflowId !== digest(stableWorkflowBody(workflow))) throw new Error('WORKFLOW_IDENTITY_MISMATCH');
  if (projectIdentity) bindingError(workflow, projectIdentity);
  if (runtimeId != null && workflow.runtimeId !== String(runtimeId)) throw new Error('WORKFLOW_RUNTIME_MISMATCH');
  if (!Array.isArray(workflow.history) || !Array.isArray(workflow.tasks) || !Array.isArray(workflow.handoffs)) throw new Error('WORKFLOW_RECORD_INVALID');
  return workflow;
}

export function transitionWorkflow(workflow, nextState, { actor = 'coordinator', trigger = 'explicit', evidence = [], diagnostic = null, planDigest = null } = {}) {
  validateWorkflow(workflow, { projectIdentity: { projectId: workflow.projectId, identityDigest: workflow.projectIdentityDigest } });
  assertState(nextState);
  if (!TRANSITIONS[workflow.state].includes(nextState)) throw new Error('WORKFLOW_TRANSITION_INVALID');
  if (nextState === 'APPROVED' && (!planDigest || planDigest !== workflow.planDigest)) throw new Error('WORKFLOW_APPROVAL_PLAN_REQUIRED');
  if (nextState === 'COMPLETED' && (!workflow.verifications.length || workflow.verifications.some(item => item.passed !== true))) throw new Error('WORKFLOW_VERIFICATION_REQUIRED');
  const at = now(); workflow.state = nextState; workflow.updatedAt = at; workflow.revision = (workflow.revision ?? 0) + 1;
  workflow.history.push({ state: nextState, previousState: workflow.history.at(-1)?.state ?? null, at, actor: String(actor), trigger: String(trigger), evidence: unique(evidence), planDigest: planDigest ?? workflow.planDigest ?? null, diagnostic: diagnostic == null ? null : String(diagnostic) });
  if (nextState === 'BLOCKED') workflow.block = { diagnostic: String(diagnostic ?? 'WORKFLOW_BLOCKED'), at };
  if (nextState === 'FAILED') workflow.failure = { diagnostic: String(diagnostic ?? 'WORKFLOW_FAILED'), at };
  if (nextState === 'CANCELLED') workflow.cancellation = { actor: String(actor), at };
  return workflow;
}

export function assignRoleTask(workflow, { taskId, role, objective, dependencies = [], handoffId = null } = {}) {
  validateWorkflow(workflow, { projectIdentity: { projectId: workflow.projectId, identityDigest: workflow.projectIdentityDigest } });
  if (!taskId || !ROLES.has(role) || !objective) throw new Error('WORKFLOW_TASK_INVALID');
  if (workflow.tasks.some(task => task.taskId === String(taskId))) throw new Error('WORKFLOW_TASK_DUPLICATE');
  const task = { taskId: String(taskId), role, objective: String(objective), dependencies: unique(dependencies), status: dependencies.length ? 'waiting-prerequisites' : 'ready', handoffId, projectId: workflow.projectId, projectIdentityDigest: workflow.projectIdentityDigest, authorizationGranted: false, createdAt: now() };
  workflow.tasks.push(task); workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; return task;
}

export function resolveWorkflowDependencies(workflow) {
  const graph = analyzeTaskDependencies({ projectId: workflow.projectId, tasks: workflow.tasks.map(task => ({ id: task.taskId, projectId: workflow.projectId, status: task.status, dependencies: task.dependencies })) });
  if (!graph.valid) throw new Error('WORKFLOW_DEPENDENCY_INVALID');
  const completed = new Set(workflow.tasks.filter(task => task.status === 'completed').map(task => task.taskId));
  for (const task of workflow.tasks) if (task.status === 'waiting-prerequisites' && task.dependencies.every(id => completed.has(id))) task.status = 'ready';
  workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; return { workflow, graph };
}

export function recordHumanApproval(workflow, { planIdentity, planDigest, approvedBy, authorizedFileScope = [], verificationRequirements = [] } = {}) {
  if (workflow.state !== 'AWAITING_APPROVAL') throw new Error('WORKFLOW_APPROVAL_STATE_INVALID');
  if (!planIdentity || !planDigest || planDigest !== workflow.planDigest) throw new Error('WORKFLOW_APPROVAL_PLAN_MISMATCH');
  if (!approvedBy || /^agent|coordinator$/i.test(String(approvedBy))) throw new Error('WORKFLOW_HUMAN_APPROVAL_REQUIRED');
  const approval = { approvalId: crypto.randomUUID(), planIdentity: String(planIdentity), planDigest: String(planDigest), approvedBy: String(approvedBy), authorizedFileScope: unique(authorizedFileScope), verificationRequirements: unique(verificationRequirements), approvedAt: now(), status: 'APPROVED' };
  workflow.approvals.push(approval); workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; return approval;
}

export function invalidateApprovals(workflow, reason = 'plan-superseded') { for (const approval of workflow.approvals) if (approval.status === 'APPROVED') { approval.status = 'INVALIDATED'; approval.invalidatedAt = now(); approval.reason = String(reason); } workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; return workflow; }

export function recordWorkflowVerification(workflow, result) {
  if (!result || result.projectIdentityDigest !== workflow.projectIdentityDigest || result.passed !== true) throw new Error('WORKFLOW_VERIFICATION_INVALID');
  workflow.verifications.push({ ...result, recordedAt: now() }); workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; return workflow;
}

export function recordWorkflowConflict(workflow, { conflictId = crypto.randomUUID(), subject, positions = [], evidence = [] } = {}) {
  if (!subject || !Array.isArray(positions) || positions.length < 2) throw new Error('WORKFLOW_CONFLICT_INVALID');
  const conflict = { conflictId: String(conflictId), subject: String(subject), positions: positions.map(position => ({ ...position })), evidence: unique(evidence), status: 'UNRESOLVED', createdAt: now() };
  workflow.conflicts.push(conflict); workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1;
  if (!['COMPLETED', 'CANCELLED'].includes(workflow.state)) { workflow.state = 'BLOCKED'; workflow.block = { diagnostic: 'WORKFLOW_CONFLICT_UNRESOLVED', conflictId: conflict.conflictId, at: now() }; workflow.history.push({ state: 'BLOCKED', previousState: workflow.history.at(-1)?.state ?? null, at: now(), actor: 'coordinator', trigger: 'conflict-detected', evidence: [conflict.conflictId] }); }
  return conflict;
}

export function resolveWorkflowConflict(workflow, conflictId, { decision, resolvedBy } = {}) {
  if (!decision || !resolvedBy || /^agent|coordinator$/i.test(String(resolvedBy))) throw new Error('WORKFLOW_HUMAN_RESOLUTION_REQUIRED');
  const conflict = workflow.conflicts.find(item => item.conflictId === conflictId); if (!conflict) throw new Error('WORKFLOW_CONFLICT_NOT_FOUND');
  conflict.status = 'RESOLVED'; conflict.decision = decision; conflict.resolvedBy = String(resolvedBy); conflict.resolvedAt = now(); workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; return conflict;
}

export function recordWorkflowFeedback(workflow, { executionId, feedbackId = crypto.randomUUID(), content, evidence = [] } = {}) {
  if (!executionId || !content) throw new Error('WORKFLOW_FEEDBACK_INVALID');
  const feedback = { feedbackId: String(feedbackId), executionId: String(executionId), content, evidence: unique(evidence), recordedAt: now(), status: 'RECEIVED' }; workflow.feedback.push(feedback); workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; return feedback;
}

export function replanWorkflow(workflow, { planIdentity, planDigest, plan, reason = 'feedback' } = {}) {
  if (!planIdentity || !planDigest || !plan) throw new Error('WORKFLOW_REPLAN_INVALID');
  if (planDigest === workflow.planDigest) throw new Error('WORKFLOW_REPLAN_IDENTITY_REUSED');
  const previous = { planIdentity: workflow.planIdentity ?? null, planDigest: workflow.planDigest, plan: workflow.plan, reason: String(reason), supersededAt: now() };
  workflow.planHistory = [...(workflow.planHistory ?? []), previous]; workflow.planIdentity = String(planIdentity); workflow.planDigest = String(planDigest); workflow.plan = plan; invalidateApprovals(workflow, 'plan-superseded'); workflow.state = 'AWAITING_APPROVAL'; workflow.history.push({ state: 'AWAITING_APPROVAL', previousState: workflow.history.at(-1)?.state ?? null, at: now(), actor: 'coordinator', trigger: 'replan', evidence: [...workflow.feedback.map(item => item.feedbackId), planDigest] }); workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; return workflow;
}

export function nextSequentialTask(workflow) {
  const completed = new Set(workflow.tasks.filter(task => task.status === 'completed').map(task => task.taskId));
  return workflow.tasks.find(task => task.status === 'ready' && task.dependencies.every(id => completed.has(id)) && !task.authorizationGranted) ?? null;
}

function attachVersion(workflow) { Object.defineProperty(workflow, '_loadedRevision', { value: workflow.revision ?? 0, writable: true, enumerable: false, configurable: true }); return workflow; }

export class WorkflowStore {
  constructor(dataDirectory, projectIdentity) { if (!dataDirectory || !projectIdentity?.identityDigest) throw new Error('WORKFLOW_STORE_INPUT_INVALID'); this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; }
  #file(id) { return path.join(this.dataDirectory, 'workflows', this.projectIdentity.projectId, `${id}.json`); }
  async #lock(file) { await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const lock = `${file}.lock`; for (let i = 0; i < 100; i += 1) { try { const handle = await fs.open(lock, 'wx', 0o600); const token = crypto.randomUUID(); await handle.writeFile(JSON.stringify({ token, pid: process.pid, processStartedAt: processStartIdentity(process.pid), acquiredAt: now() }), 'utf8'); await handle.close(); return async () => { try { const current = JSON.parse(await fs.readFile(lock, 'utf8')); if (current.token === token) await fs.rm(lock, { force: true }); } catch {} }; } catch (error) { if (error.code !== 'EEXIST') throw error; let owner = null; try { owner = JSON.parse(await fs.readFile(lock, 'utf8')); } catch {} if (owner?.pid) { const alive = processStartIdentity(owner.pid); if (!alive || (owner.processStartedAt && alive !== owner.processStartedAt)) { await fs.rm(lock, { force: true }); continue; } } await new Promise(resolve => setTimeout(resolve, 5)); } } throw new Error('WORKFLOW_STORE_BUSY'); }
  async create(workflow) { validateWorkflow(workflow, { projectIdentity: this.projectIdentity }); const file = this.#file(workflow.workflowId), release = await this.#lock(file); try { try { const existing = JSON.parse(await fs.readFile(file, 'utf8')); validateWorkflow(existing, { projectIdentity: this.projectIdentity }); return { duplicate: true, workflow: attachVersion(existing) }; } catch (error) { if (error.code !== 'ENOENT') throw error; } await fs.writeFile(file, `${JSON.stringify(workflow, null, 2)}\n`, { mode: 0o600 }); return { duplicate: false, workflow: attachVersion(workflow) }; } finally { await release(); } }
  async get(id) { try { const workflow = JSON.parse(await fs.readFile(this.#file(id), 'utf8')); return attachVersion(validateWorkflow(workflow, { projectIdentity: this.projectIdentity })); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
  async save(workflow) { validateWorkflow(workflow, { projectIdentity: this.projectIdentity }); const file = this.#file(workflow.workflowId), release = await this.#lock(file); try { const current = await this.get(workflow.workflowId); if (current && current.revision !== workflow._loadedRevision) throw new Error('WORKFLOW_CONCURRENT_UPDATE'); const temp = `${file}.tmp-${crypto.randomUUID()}`; await fs.writeFile(temp, `${JSON.stringify(workflow, null, 2)}\n`, { mode: 0o600 }); await fs.rename(temp, file); return attachVersion(workflow); } finally { await release(); } }
  async list() { try { const names = await fs.readdir(path.join(this.dataDirectory, 'workflows', this.projectIdentity.projectId)); return (await Promise.all(names.filter(name => name.endsWith('.json')).sort().map(name => this.get(name.slice(0, -5))))).filter(Boolean); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } }
}

export class OrchestrationRuntime {
  constructor({ dataDirectory, projectIdentity, handoffStore = null, invocationStore = null } = {}) { if (!dataDirectory || !projectIdentity?.identityDigest) throw new Error('ORCHESTRATION_INPUT_INVALID'); this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; this.store = new WorkflowStore(dataDirectory, projectIdentity); this.handoffStore = handoffStore ?? new HandoffStore(dataDirectory, projectIdentity); this.invocationStore = invocationStore ?? new InvocationStore(dataDirectory, projectIdentity); }
  async initialize(args) { const workflow = createWorkflow({ ...args, projectIdentity: this.projectIdentity }); return this.store.create(workflow); }
  async recover(workflowId) { return this.store.get(workflowId); }
  async transition(workflowId, nextState, options = {}) { const workflow = await this.store.get(workflowId); if (!workflow) throw new Error('WORKFLOW_NOT_FOUND'); transitionWorkflow(workflow, nextState, options); return this.store.save(workflow); }
  async assign(workflowId, args) { const workflow = await this.store.get(workflowId); if (!workflow) throw new Error('WORKFLOW_NOT_FOUND'); const task = assignRoleTask(workflow, args); await this.store.save(workflow); return task; }
  async dispatch(workflowId, { contract, output, destinationRole, taskId = null, planIdentity = null, planDigest = null } = {}) { const workflow = await this.store.get(workflowId); if (!workflow) throw new Error('WORKFLOW_NOT_FOUND'); validateRoleContract(contract); validateRoleOutput({ contract, output }); const existing = workflow.handoffs.find(item => item.outputId === output.outputId && item.destinationRole === destinationRole); if (existing) return { duplicate: true, handoff: await this.handoffStore.get(existing.handoffId) }; const handoff = createDurableHandoff({ sourceContract: contract, destinationRole, output, projectIdentity: this.projectIdentity, runtimeId: workflow.runtimeId, taskIdentityDigest: taskId, planIdentity, planDigest }); const created = await this.handoffStore.create(handoff); workflow.handoffs.push({ handoffId: handoff.handoffId, taskId, sourceRole: contract.role, destinationRole, outputId: output.outputId, dispatchedAt: now() }); await this.store.save(workflow); return { duplicate: created.duplicate, handoff: created.handoff }; }
  async acknowledgeHandoff(workflowId, handoffId, nextState = 'ACCEPTED', options = {}) { const workflow = await this.store.get(workflowId); if (!workflow || !workflow.handoffs.some(item => item.handoffId === handoffId)) throw new Error('WORKFLOW_HANDOFF_NOT_FOUND'); const handoff = await this.handoffStore.transition(handoffId, nextState, options); return handoff; }
  async approve(workflowId, approval) { const workflow = await this.store.get(workflowId); if (!workflow) throw new Error('WORKFLOW_NOT_FOUND'); recordHumanApproval(workflow, approval); transitionWorkflow(workflow, 'APPROVED', { actor: approval.approvedBy, trigger: 'human-approval', evidence: [approval.planDigest], planDigest: approval.planDigest }); return this.store.save(workflow); }
  async verify(workflowId, result) { const workflow = await this.store.get(workflowId); if (!workflow) throw new Error('WORKFLOW_NOT_FOUND'); recordWorkflowVerification(workflow, result); return this.store.save(workflow); }
  async invoke(workflowId, { task, contract, contextItems = [], provider, providerInvoker = null, project, requestPayload = {}, timeoutMs, signal } = {}) { const workflow = await this.store.get(workflowId); if (!workflow) throw new Error('WORKFLOW_NOT_FOUND'); const invocation = createInvocation({ workflow, task, contract, contextSnapshotId: requestPayload.contextSnapshotId ?? null }); const created = await this.invocationStore.create(invocation); if (created.duplicate) return created.invocation; const result = await invokeAgent({ invocation: created.invocation, workflow, task, contract, contextItems, provider, providerInvoker, project, requestPayload, timeoutMs, signal }); await this.invocationStore.save(result); workflow.executions.push({ invocationId: result.invocationId, taskId: task.taskId, role: contract.role, state: result.state, recordedAt: now() }); workflow.updatedAt = now(); workflow.revision = (workflow.revision ?? 0) + 1; await this.store.save(workflow); return result; }
  async recoverPending(workflowId) { const workflow = await this.recover(workflowId); if (!workflow) throw new Error('WORKFLOW_NOT_FOUND'); return { workflow, pendingHandoffs: workflow.handoffs.filter(item => !['COMPLETED', 'REJECTED', 'CANCELLED'].includes(item.state)), pendingTasks: workflow.tasks.filter(task => ['ready', 'waiting-prerequisites'].includes(task.status)) }; }
}

// Naming aliases keep the coordinator discoverable to callers that use the
// architecture terminology while retaining one implementation.
export const WorkflowCoordinator = OrchestrationRuntime;
export const createOrchestrationRuntime = options => new OrchestrationRuntime(options);

export const orchestrationPolicy = Object.freeze({ schema: 'EC-ARCHAITECT-ORCHESTRATION-POLICY-V1', roles: [...AGENT_ROLES], sequentialOnly: true, autonomousExecution: false, autonomousApproval: false, developerSelfVerification: false, humanApprovalRequired: true, crossFileAtomicity: false });
