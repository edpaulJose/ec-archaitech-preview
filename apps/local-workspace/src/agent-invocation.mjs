import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRoleInput, createRoleOutput, validateRoleContract, validateRoleInput, validateRoleOutput, AGENT_ROLES } from './agent-role-contracts.mjs';
import { resolveSharedContext } from './agent-handoff.mjs';

const ROLE_SET = new Set(AGENT_ROLES);
const now = () => new Date().toISOString();
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}` : JSON.stringify(value);
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
const processStartIdentity = pid => { try { const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000 }); return result.status === 0 ? result.stdout.trim() || null : null; } catch { return null; } };
const clean = value => String(value ?? '').replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]').replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED TOKEN]').slice(0, 4000);

export const INVOCATION_STATES = Object.freeze(['CREATED', 'RUNNING', 'COMPLETED', 'REJECTED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'BLOCKED']);
const ROLE_MODE = Object.freeze({ 'product-owner': 'ANALYZE', architect: 'ANALYZE', planner: 'PLAN', developer: 'IMPLEMENT' });

function binding({ workflow, task, contract, contextSnapshotId }) {
  if (!workflow?.workflowId || !workflow.projectIdentityDigest || task?.projectIdentityDigest !== workflow.projectIdentityDigest || contract?.bindings?.projectIdentityDigest !== workflow.projectIdentityDigest) throw new Error('INVOCATION_PROJECT_MISMATCH');
  if (contract.bindings.runtimeId && contract.bindings.runtimeId !== workflow.runtimeId) throw new Error('INVOCATION_RUNTIME_MISMATCH');
  return { workflowId: workflow.workflowId, projectId: workflow.projectId, projectIdentityDigest: workflow.projectIdentityDigest, runtimeId: workflow.runtimeId, sessionIdentityDigest: workflow.sessionIdentityDigest, role: contract.role, agentId: contract.agentId, contractVersion: contract.version, taskId: task.taskId, handoffId: task.handoffId ?? null, contextSnapshotId: contextSnapshotId ?? null };
}

export function createInvocation({ workflow, task, contract, contextSnapshotId = null } = {}) {
  validateRoleContract(contract); if (!ROLE_SET.has(contract.role) || !task?.taskId) throw new Error('INVOCATION_INPUT_INVALID');
  const body = { schema: 'EC-ARCHAITECT-AGENT-INVOCATION-V1', version: 1, ...binding({ workflow, task, contract, contextSnapshotId }), mode: ROLE_MODE[contract.role], state: 'CREATED', createdAt: now(), updatedAt: now(), result: null, diagnostics: [], history: [{ state: 'CREATED', at: now(), actor: 'coordinator' }] };
  return { ...body, invocationId: digest({ schema: body.schema, version: body.version, workflowId: body.workflowId, role: body.role, taskId: body.taskId, handoffId: body.handoffId, contextSnapshotId: body.contextSnapshotId }) };
}

export function validateInvocation(invocation, expected = {}) {
  if (!invocation?.invocationId || invocation.schema !== 'EC-ARCHAITECT-AGENT-INVOCATION-V1' || !INVOCATION_STATES.includes(invocation.state)) throw new Error('INVOCATION_INVALID');
  const expectedId = digest({ schema: invocation.schema, version: invocation.version, workflowId: invocation.workflowId, role: invocation.role, taskId: invocation.taskId, handoffId: invocation.handoffId, contextSnapshotId: invocation.contextSnapshotId });
  if (expectedId !== invocation.invocationId) throw new Error('INVOCATION_IDENTITY_MISMATCH');
  for (const [key, value] of Object.entries(expected)) if (value != null && invocation[key] !== value) throw new Error(`INVOCATION_${String(key).toUpperCase()}_MISMATCH`);
  return invocation;
}

function transition(invocation, state, diagnostic = null) { if (!INVOCATION_STATES.includes(state)) throw new Error('INVOCATION_STATE_INVALID'); invocation.state = state; invocation.updatedAt = now(); invocation.history.push({ state, at: invocation.updatedAt, actor: 'coordinator', diagnostic: diagnostic == null ? null : String(diagnostic) }); return invocation; }

export class InvocationStore {
  constructor(dataDirectory, projectIdentity) { if (!dataDirectory || !projectIdentity?.identityDigest) throw new Error('INVOCATION_STORE_INPUT_INVALID'); this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; }
  #file(id) { return path.join(this.dataDirectory, 'agent-invocations', this.projectIdentity.projectId, `${id}.json`); }
  async create(invocation) { validateInvocation(invocation, { projectId: this.projectIdentity.projectId, projectIdentityDigest: this.projectIdentity.identityDigest }); const file = this.#file(invocation.invocationId); await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const lock = `${file}.lock`; let handle; let token; for (let attempt = 0; attempt < 100; attempt += 1) { try { handle = await fs.open(lock, 'wx', 0o600); token = crypto.randomUUID(); await handle.writeFile(JSON.stringify({ token, pid: process.pid, processStartedAt: processStartIdentity(process.pid), acquiredAt: now() }), 'utf8'); break; } catch (error) { if (error.code !== 'EEXIST') throw error; let owner = null; try { owner = JSON.parse(await fs.readFile(lock, 'utf8')); } catch {} if (owner?.pid) { const alive = processStartIdentity(owner.pid); if (!alive || (owner.processStartedAt && alive !== owner.processStartedAt)) { await fs.rm(lock, { force: true }); continue; } } await new Promise(resolve => setTimeout(resolve, 5)); } } if (!handle) throw new Error('INVOCATION_STORE_BUSY'); try { try { const existing = JSON.parse(await fs.readFile(file, 'utf8')); return { duplicate: true, invocation: validateInvocation(existing, { projectId: this.projectIdentity.projectId }) }; } catch (error) { if (error.code !== 'ENOENT') throw error; } await fs.writeFile(file, `${JSON.stringify(invocation, null, 2)}\n`, { mode: 0o600 }); return { duplicate: false, invocation }; } finally { try { const current = JSON.parse(await fs.readFile(lock, 'utf8')); if (current.token === token) await fs.rm(lock, { force: true }); } catch {} await handle.close(); } }
  async get(id) { try { return validateInvocation(JSON.parse(await fs.readFile(this.#file(id), 'utf8')), { projectId: this.projectIdentity.projectId, projectIdentityDigest: this.projectIdentity.identityDigest }); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
  async save(invocation) { validateInvocation(invocation, { projectId: this.projectIdentity.projectId, projectIdentityDigest: this.projectIdentity.identityDigest }); const file = this.#file(invocation.invocationId), temp = `${file}.tmp-${crypto.randomUUID()}`; await fs.writeFile(temp, `${JSON.stringify(invocation, null, 2)}\n`, { mode: 0o600 }); await fs.rename(temp, file); return invocation; }
}

export async function invokeAgent({ invocation, workflow, task, contract, contextItems = [], provider, providerInvoker = null, project, requestPayload = {}, timeoutMs = 90_000, signal } = {}) {
  validateInvocation(invocation, { workflowId: workflow.workflowId, projectId: workflow.projectId, role: contract.role }); validateRoleContract(contract); const context = resolveSharedContext({ items: contextItems, role: contract.role, projectIdentity: workflow.projectIdentity ?? { projectId: workflow.projectId, identityDigest: workflow.projectIdentityDigest }, taskIdentityDigest: task.taskIdentityDigest ?? null, maxItems: 100 });
  if (!provider?.available) { transition(invocation, 'BLOCKED', 'PROVIDER_UNAVAILABLE'); invocation.diagnostics.push({ code: 'PROVIDER_UNAVAILABLE', at: now() }); return invocation; }
  if (contract.role === 'developer') {
    const approval = workflow.approvals?.find(item => item.status === 'APPROVED' && item.planDigest === workflow.planDigest);
    if (workflow.state !== 'APPROVED' && workflow.state !== 'IMPLEMENTATION') throw new Error('INVOCATION_APPROVAL_REQUIRED');
    if (!approval) throw new Error('INVOCATION_APPROVAL_REQUIRED');
    if (typeof provider.execute !== 'function' && typeof providerInvoker !== 'function') throw new Error('DEVELOPER_EXECUTOR_UNAVAILABLE');
  } else if (typeof provider.invoke !== 'function' && typeof providerInvoker !== 'function') throw new Error('REASONING_PROVIDER_UNAVAILABLE');
  const input = createRoleInput({ contract, payload: { ...requestPayload, context: context.items, mode: invocation.mode }, evidence: context.items.map(item => item.evidenceId).filter(Boolean), status: 'READY' }); validateRoleInput({ contract, input }); transition(invocation, 'RUNNING');
  let raw;
  try {
    const invoke = providerInvoker ?? (contract.role === 'developer' ? provider.execute : provider.invoke);
    let timeoutHandle;
    try {
      raw = await Promise.race([Promise.resolve(invoke({ invocation, workflow, task, contract, input, context, project, signal })), new Promise((_, reject) => { timeoutHandle = setTimeout(() => reject(Object.assign(new Error('INVOCATION_TIMEOUT'), { code: 'INVOCATION_TIMEOUT' })), timeoutMs); })]);
    } finally { if (timeoutHandle) clearTimeout(timeoutHandle); }
    if (signal?.aborted) throw Object.assign(new Error('INVOCATION_CANCELLED'), { code: 'INVOCATION_CANCELLED' });
    const output = raw?.schema === contract.outputSchema ? raw : createRoleOutput({ contract, output: raw?.output ?? raw ?? {}, claims: raw?.claims ?? [], evidence: raw?.evidence ?? context.items.map(item => item.evidenceId).filter(Boolean), status: raw?.status ?? 'PROPOSED', planDigest: raw?.planDigest ?? workflow.planDigest, verificationRequestId: raw?.verificationRequestId ?? null });
    validateRoleOutput({ contract, output }); invocation.result = output; invocation.context = { schema: context.schema, itemIds: context.items.map(item => item.itemId), excludedCount: context.excludedCount }; transition(invocation, 'COMPLETED'); return invocation;
  } catch (error) { const code = error.code ?? error.message; invocation.diagnostics.push({ code: String(code), message: clean(error.message ?? code), at: now() }); transition(invocation, code === 'INVOCATION_TIMEOUT' ? 'TIMED_OUT' : code === 'INVOCATION_CANCELLED' ? 'CANCELLED' : 'FAILED', code); return invocation; }
}

export const agentInvocationPolicy = Object.freeze({ schema: 'EC-ARCHAITECT-AGENT-INVOCATION-POLICY-V1', roles: [...AGENT_ROLES], autonomousExecution: false, autonomousApproval: false, sequentialOnly: true, developerSelfVerification: false, providerFallback: 'explicit-only', rawOutputAuthoritative: false });
