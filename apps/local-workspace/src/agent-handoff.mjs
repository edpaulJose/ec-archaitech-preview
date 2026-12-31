import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHandoff, validateHandoff, validateRoleOutput, validateRoleContract } from './agent-role-contracts.mjs';

export const HANDOFF_STATES = Object.freeze(['CREATED', 'VALIDATED', 'PENDING', 'ACCEPTED', 'COMPLETED', 'REJECTED', 'BLOCKED', 'FAILED', 'CANCELLED']);
const TRANSITIONS = Object.freeze({ CREATED: ['VALIDATED', 'FAILED', 'CANCELLED'], VALIDATED: ['PENDING', 'REJECTED', 'BLOCKED', 'FAILED', 'CANCELLED'], PENDING: ['ACCEPTED', 'REJECTED', 'BLOCKED', 'FAILED', 'CANCELLED'], ACCEPTED: ['COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'], COMPLETED: [], REJECTED: [], BLOCKED: ['PENDING', 'CANCELLED'], FAILED: ['PENDING', 'CANCELLED'], CANCELLED: [] });
const ROLE_CONTEXT = Object.freeze({
  architect: new Set(['architecture', 'repository-intelligence', 'source-evidence', 'risk', 'decision', 'technical-constraint']),
  'product-owner': new Set(['requirement', 'product-scope', 'acceptance-criteria', 'feedback', 'decision']),
  planner: new Set(['requirement', 'acceptance-criteria', 'architecture', 'repository-intelligence', 'task-dependency', 'verification', 'risk']),
  developer: new Set(['approved-plan', 'authorized-task', 'source-evidence', 'architecture', 'verification', 'execution-authorization']),
});
function canonical(value) { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function digest(value) { return crypto.createHash('sha256').update(canonical(value)).digest('hex'); }
function identityBody(handoff) { const { handoffId, state, history, failure, rejection, sourceOutput, proposalId, handoffBindingDigest, ...stable } = handoff; return stable; }
function list(value) { return [...new Set((value ?? []).map(String).filter(Boolean))].sort(); }
function assertState(state) { if (!HANDOFF_STATES.includes(state)) throw new Error('HANDOFF_STATE_INVALID'); }
function assertBinding(handoff, projectIdentity, runtimeId = null, sessionIdentityDigest = null, taskIdentityDigest = null) { if (handoff.projectIdentityDigest !== projectIdentity?.identityDigest || handoff.projectId !== projectIdentity?.projectId) throw new Error('HANDOFF_PROJECT_MISMATCH'); if (runtimeId != null && handoff.runtimeId !== runtimeId) throw new Error('HANDOFF_RUNTIME_MISMATCH'); if (sessionIdentityDigest && handoff.sessionIdentityDigest !== sessionIdentityDigest) throw new Error('HANDOFF_SESSION_MISMATCH'); if (taskIdentityDigest && handoff.taskIdentityDigest !== taskIdentityDigest) throw new Error('HANDOFF_TASK_MISMATCH'); }

export function allowedHandoffTransitions(state) { assertState(state); return [...TRANSITIONS[state]]; }

export function createDurableHandoff({ sourceContract, destinationContract = null, destinationRole, output, handoffType = 'RECOMMENDATION', projectIdentity, runtimeId = null, sessionIdentityDigest = null, taskIdentityDigest = null, planIdentity = null, planDigest = null, evidence = [], destinationInputRequirements = null, requestIdentity = null } = {}) {
  validateRoleContract(sourceContract); validateRoleOutput({ contract: sourceContract, output });
  if (sourceContract.bindings.projectIdentityDigest !== projectIdentity?.identityDigest) throw new Error('HANDOFF_PROJECT_MISMATCH');
  const base = createHandoff({ sourceContract, destinationRole, output, handoffType });
  if (destinationContract) { if (destinationContract.role !== destinationRole) throw new Error('HANDOFF_DESTINATION_CONTRACT_REQUIRED'); validateRoleContract(destinationContract, { projectIdentityDigest: projectIdentity?.identityDigest, role: destinationRole }); }
  const body = { ...base, runtimeId: runtimeId ?? base.runtimeId, sessionIdentityDigest: sessionIdentityDigest ?? base.sessionIdentityDigest, taskIdentityDigest: taskIdentityDigest ?? base.taskIdentityDigest, sourceTaskIdentityDigest: taskIdentityDigest ?? sourceContract.bindings.taskIdentityDigest ?? null, destinationContract, destinationContractId: destinationContract?.contractId ?? null, destinationInputRequirements, requestId: requestIdentity?.requestId ?? output.requestId ?? null, taskId: requestIdentity?.taskId ?? output.taskId ?? null, inputIdentity: requestIdentity?.inputIdentity ?? output.inputIdentity ?? null, proposalId: requestIdentity?.proposalId ?? output.proposalId ?? null, planIdentity, planDigest, evidence: list([...evidence, ...(output.evidence ?? [])]), state: 'CREATED', history: [{ state: 'CREATED', at: new Date().toISOString(), evidence: list(evidence) }], failure: null, rejection: null };
  assertBinding(body, projectIdentity, runtimeId, sessionIdentityDigest, taskIdentityDigest);
  return { ...body, handoffId: digest(identityBody(body)) };
}

export function validateDurableHandoff(handoff, { projectIdentity, runtimeId = null, sessionIdentityDigest = null, taskIdentityDigest = null, requireComplete = false } = {}) {
  if (!handoff?.handoffId || !HANDOFF_STATES.includes(handoff.state) || !Array.isArray(handoff.history)) throw new Error('HANDOFF_INVALID');
  if (handoff.handoffId !== digest(identityBody(handoff))) throw new Error('HANDOFF_IDENTITY_MISMATCH');
  assertBinding(handoff, projectIdentity, runtimeId, sessionIdentityDigest, taskIdentityDigest);
  if (!handoff.sourceOutputId || !handoff.sourceRole || !handoff.destinationRole) throw new Error('HANDOFF_BINDING_REQUIRED');
  if (handoff.requestId != null && (!handoff.taskId || !handoff.inputIdentity || !handoff.proposalId)) throw new Error('HANDOFF_REQUEST_IDENTITY_INVALID');
  if (requireComplete && (!handoff.destinationContract || handoff.destinationContractId !== handoff.destinationContract.contractId || handoff.destinationContract.role !== handoff.destinationRole)) throw new Error('HANDOFF_BINDING_REQUIRED');
  if (handoff.destinationContract) validateRoleContract(handoff.destinationContract, { projectIdentityDigest: projectIdentity?.identityDigest, role: handoff.destinationRole });
  if (!Array.isArray(handoff.evidence) || handoff.evidence.some(item => typeof item !== 'string')) throw new Error('HANDOFF_EVIDENCE_INVALID');
  return handoff;
}

export function transitionHandoff(handoff, nextState, { evidence = [], diagnostic = null } = {}) {
  validateDurableHandoff(handoff, { projectIdentity: { projectId: handoff.projectId, identityDigest: handoff.projectIdentityDigest } });
  assertState(nextState); if (!TRANSITIONS[handoff.state].includes(nextState)) throw new Error('HANDOFF_TRANSITION_INVALID');
  const at = new Date().toISOString(); handoff.state = nextState; handoff.history = [...handoff.history, { state: nextState, at, evidence: list(evidence), diagnostic: diagnostic == null ? null : String(diagnostic) }];
  if (['FAILED', 'BLOCKED'].includes(nextState)) handoff.failure = { code: String(diagnostic ?? nextState), at };
  if (nextState === 'REJECTED') handoff.rejection = { reason: String(diagnostic ?? 'destination-rejected'), at };
  return handoff;
}

async function lock(file) { await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); for (let i = 0; i < 100; i += 1) { try { const h = await fs.open(`${file}.lock`, 'wx', 0o600); return async () => { await h.close(); await fs.rm(`${file}.lock`, { force: true }); }; } catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 5)); } } throw new Error('HANDOFF_STORE_BUSY'); }

export class HandoffStore {
  constructor(dataDirectory, projectIdentity) { if (!dataDirectory || !projectIdentity?.identityDigest) throw new Error('HANDOFF_STORE_INPUT_INVALID'); this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; }
  #file(id) { return path.join(this.dataDirectory, 'handoffs', this.projectIdentity.projectId, `${id}.json`); }
  async create(handoff) { validateDurableHandoff(handoff, { projectIdentity: this.projectIdentity }); const file = this.#file(handoff.handoffId); const release = await lock(file); try { try { const existing = JSON.parse(await fs.readFile(file, 'utf8')); if (existing.handoffId !== handoff.handoffId) throw new Error('HANDOFF_IDENTITY_CONFLICT'); return { duplicate: true, handoff: existing }; } catch (error) { if (error.code !== 'ENOENT') throw error; } await fs.writeFile(file, `${JSON.stringify(handoff, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); return { duplicate: false, handoff }; } finally { await release(); } }
  async transition(handoffId, nextState, options = {}) { const file = this.#file(handoffId); const release = await lock(file); try { const current = JSON.parse(await fs.readFile(file, 'utf8')); validateDurableHandoff(current, { projectIdentity: this.projectIdentity }); const updated = transitionHandoff(current, nextState, options); const temp = `${file}.tmp-${crypto.randomUUID()}`; await fs.writeFile(temp, `${JSON.stringify(updated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); await fs.rename(temp, file); return updated; } catch (error) { if (error.code === 'ENOENT') throw new Error('HANDOFF_NOT_FOUND'); throw error; } finally { await release(); } }
  async get(handoffId) { try { const handoff = JSON.parse(await fs.readFile(this.#file(handoffId), 'utf8')); return validateDurableHandoff(handoff, { projectIdentity: this.projectIdentity }); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
  async list() { let names = []; try { names = await fs.readdir(path.join(this.dataDirectory, 'handoffs', this.projectIdentity.projectId)); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } return (await Promise.all(names.filter(name => name.endsWith('.json')).sort().map(name => this.get(name.slice(0, -5))))).filter(Boolean); }
}

export function createContextItem({ projectIdentity, kind, sourceId, evidenceId = null, value, provenance = 'unverified', freshness = 'CURRENT', authority = 'proposed', taskIdentityDigest = null, status = 'current' } = {}) { if (!projectIdentity?.identityDigest || !kind || !sourceId || value == null) throw new Error('SHARED_CONTEXT_ITEM_INVALID'); if (!['observed', 'inferred', 'assumption', 'unverified'].includes(provenance)) throw new Error('SHARED_CONTEXT_PROVENANCE_INVALID'); return Object.freeze({ schema: 'EC-ARCHAITECT-SHARED-CONTEXT-ITEM-V1', version: 1, itemId: digest({ projectIdentityDigest: projectIdentity.identityDigest, kind, sourceId, evidenceId, value, taskIdentityDigest }), projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, kind: String(kind), sourceId: String(sourceId), evidenceId: evidenceId == null ? null : String(evidenceId), value, provenance, freshness: String(freshness), authority: String(authority), taskIdentityDigest, status: String(status) }); }

export function resolveSharedContext({ items = [], role, projectIdentity, taskIdentityDigest = null, maxItems = 100, includeStale = false } = {}) { if (!ROLE_CONTEXT[role]) throw new Error('SHARED_CONTEXT_ROLE_INVALID'); if (!Number.isSafeInteger(maxItems) || maxItems < 1) throw new Error('SHARED_CONTEXT_LIMIT_INVALID'); const allowed = ROLE_CONTEXT[role]; const result = []; for (const item of items) { if (item.projectIdentityDigest !== projectIdentity?.identityDigest) throw new Error('SHARED_CONTEXT_PROJECT_MISMATCH'); if (taskIdentityDigest && item.taskIdentityDigest && item.taskIdentityDigest !== taskIdentityDigest) continue; if (!allowed.has(item.kind)) continue; if (!includeStale && ['STALE', 'PARTIAL', 'FAILED', 'UNVERIFIED'].includes(String(item.freshness).toUpperCase())) continue; result.push(item); } return Object.freeze({ schema: 'EC-ARCHAITECT-SHARED-CONTEXT-V1', version: 1, role, projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, taskIdentityDigest, items: result.sort((a, b) => a.itemId.localeCompare(b.itemId)).slice(0, maxItems), excludedCount: items.length - result.length, authority: 'source-bound-context-only' }); }

export const handoffPolicy = Object.freeze({ states: HANDOFF_STATES, routes: 'E1-role-contract-routes', persistence: 'project-scoped-json-record', autonomousExecution: false, autonomousApproval: false, staleContext: 'reject-by-default' });
