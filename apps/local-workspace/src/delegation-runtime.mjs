import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { invokeCodexImplementation } from './assistant.mjs';
import { createAgentEvent, createProvenance } from './platform-contracts.mjs';
import { serializeInstructionForProvider } from './engineering-intelligence.mjs';
import { createMemoryEntry } from './engineering-memory.mjs';

export const DELEGATION_STATES = Object.freeze(['proposed', 'awaiting-approval', 'approved', 'queued', 'preparing', 'running', 'reviewing-changes', 'verifying', 'completed', 'failed', 'blocked', 'cancelled']);
const TRANSITIONS = Object.freeze({ proposed: ['awaiting-approval', 'cancelled'], 'awaiting-approval': ['approved', 'blocked', 'cancelled'], approved: ['queued', 'cancelled'], queued: ['preparing', 'cancelled'], preparing: ['running', 'failed', 'cancelled'], running: ['reviewing-changes', 'failed', 'cancelled'], 'reviewing-changes': ['verifying', 'failed', 'blocked'], verifying: ['completed', 'failed', 'blocked'], completed: [], failed: ['queued', 'cancelled'], blocked: ['queued', 'cancelled'], cancelled: [] });
const unique = values => [...new Set((values ?? []).map(String).filter(Boolean))];

function executable(command) {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(directory, command);
    try { fsSync.accessSync(candidate, fsSync.constants.X_OK); return candidate; } catch {}
  }
  return null;
}
export function normalizeProviderAdapter({ providerId, label, available = false, authenticationStatus = 'unknown', version = null, capabilities = {}, prepare = async value => value, execute = null, cancel = async () => false }) {
  if (!providerId || !label || typeof prepare !== 'function' || typeof cancel !== 'function') throw new Error('DELEGATION_ADAPTER_INVALID');
  return { providerId: String(providerId), label: String(label), available: Boolean(available), authenticationStatus: String(authenticationStatus), version, capabilities: { discovery: false, authentication: false, streaming: false, fileActivity: false, cancellation: false, managedWrites: false, ...capabilities }, prepare, execute, cancel };
}

export function detectProviderAdapters() {
  const codexPath = executable('codex'), claudePath = executable('claude'), cursorPath = executable('cursor-agent') ?? executable('cursor');
  return [
    normalizeProviderAdapter({ providerId: 'codex-cli', label: 'OpenAI Codex CLI', available: Boolean(codexPath), authenticationStatus: codexPath ? 'not-verified' : 'unavailable', capabilities: { authentication: false, streaming: Boolean(codexPath), cancellation: Boolean(codexPath), managedWrites: Boolean(codexPath) }, prepare: value => ({ ...value, executablePath: codexPath }), execute: codexPath ? ({ projectRoot, prompt, signal, provider }) => invokeCodexImplementation({ projectRoot, prompt, provider, signal }) : null }),
    normalizeProviderAdapter({ providerId: 'claude-code', label: 'Anthropic Claude Code', available: Boolean(claudePath), authenticationStatus: claudePath ? 'not-verified' : 'unavailable', capabilities: { authentication: false, streaming: Boolean(claudePath), cancellation: Boolean(claudePath), managedWrites: false }, prepare: value => ({ ...value, executablePath: claudePath }) }),
    normalizeProviderAdapter({ providerId: 'cursor-agent', label: 'Cursor Agent', available: Boolean(cursorPath), authenticationStatus: cursorPath ? 'not-verified' : 'unavailable', capabilities: { authentication: false, streaming: false, cancellation: false, managedWrites: false }, prepare: value => ({ ...value, executablePath: cursorPath }) }),
  ];
}

export function createDelegation({ projectIdentity, taskId, instruction, approval, providerId, authorizedFileScope = [], verificationRequirements = [] }) {
  if (!projectIdentity?.identityDigest || !taskId || !instruction?.instructionDigest || !approval?.instructionDigest) throw new Error('DELEGATION_BINDING_REQUIRED');
  if (approval.instructionDigest !== instruction.instructionDigest || approval.taskId !== taskId || approval.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('DELEGATION_APPROVAL_MISMATCH');
  const scope = unique(authorizedFileScope).sort(); const verification = unique(verificationRequirements);
  const at = new Date().toISOString();
  return { schema: 'EC-ARCHAITECT-DELEGATION-V1', delegationId: crypto.randomUUID(), projectIdentity, taskId, instructionId: instruction.instructionId, instructionRevision: instruction.instructionRevision, instructionDigest: instruction.instructionDigest, approvalDigest: approval.instructionDigest, providerId: String(providerId), authorizedFileScope: scope, verificationRequirements: verification, createdAt: at, state: 'approved', history: [{ state: 'approved', at, evidence: ['human-approval'] }], execution: null };
}

export function transitionDelegation(delegation, nextState, evidence = []) {
  if (!delegation || !DELEGATION_STATES.includes(delegation.state) || !TRANSITIONS[delegation.state]?.includes(nextState)) throw new Error('DELEGATION_TRANSITION_INVALID');
  if (['reviewing-changes', 'verifying', 'completed'].includes(nextState) && !evidence.length) throw new Error('DELEGATION_EVIDENCE_REQUIRED');
  const at = new Date().toISOString(); delegation.state = nextState; delegation.history.push({ state: nextState, at, evidence: unique(evidence) }); return delegation;
}

export function serializeDelegation(delegation, instruction) {
  if (delegation.instructionDigest !== instruction.instructionDigest || delegation.instructionRevision !== instruction.instructionRevision) throw new Error('DELEGATION_INSTRUCTION_STALE');
  const serialized = serializeInstructionForProvider(instruction, delegation.providerId);
  if (serialized.instructionDigest !== delegation.instructionDigest) throw new Error('DELEGATION_SERIALIZATION_DIGEST_CHANGED');
  return serialized;
}

export function normalizeDelegationEvent({ delegation, type, payload = {}, provenance = 'observed', sequence = null }) {
  return createAgentEvent({ projectIdentity: delegation.projectIdentity, eventId: `${delegation.delegationId}:${type}:${sequence ?? crypto.randomUUID()}`, source: delegation.providerId, sourceType: 'managed-agent', kind: `execution.${type}`, payload: { taskId: delegation.taskId, ...payload }, sequence, provenance: createProvenance(provenance, [`delegation:${delegation.delegationId}`]) });
}

export async function persistVerifiedOutcome({ memoryStore, delegation, verification }) {
  if (!memoryStore || delegation?.state !== 'completed' || verification?.passed !== true) throw new Error('DELEGATION_VERIFIED_OUTCOME_REQUIRED');
  const entry = createMemoryEntry({ projectIdentity: delegation.projectIdentity, category: 'plan', subject: `delegation:${delegation.delegationId}`, content: { taskId: delegation.taskId, providerId: delegation.providerId, instructionDigest: delegation.instructionDigest, result: 'verified-completed' }, provenance: 'observed', evidenceReferences: verification.evidence ?? [], sourceTaskOrDecision: delegation.taskId });
  return memoryStore.append(entry);
}

export class DelegationRuntime {
  constructor(dataDirectory) { this.dataDirectory = dataDirectory; this.activeProjects = new Set(); }
  #file(delegationId) { return path.join(this.dataDirectory, 'delegations', `${delegationId}.json`); }
  async persist(delegation) { await fs.mkdir(path.dirname(this.#file(delegation.delegationId)), { recursive: true, mode: 0o700 }); const file = this.#file(delegation.delegationId); const temp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`; await fs.writeFile(temp, `${JSON.stringify(delegation, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); await fs.rename(temp, file); try { await fs.chmod(file, 0o600); } catch {} return delegation; }
  async recover(delegationId) { try { return JSON.parse(await fs.readFile(this.#file(delegationId), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
  async execute({ delegation, instruction, adapter, runProvider, verify, signal }) {
    if (!adapter?.available) throw new Error('DELEGATION_PROVIDER_UNAVAILABLE');
    if (adapter.providerId !== delegation.providerId) throw new Error('DELEGATION_PROVIDER_MISMATCH');
    if (this.activeProjects.has(delegation.projectIdentity.projectId)) throw new Error('DELEGATION_PROJECT_BUSY');
    if (!delegation.verificationRequirements.length) throw new Error('DELEGATION_VERIFICATION_REQUIRED');
    this.activeProjects.add(delegation.projectIdentity.projectId);
    try {
      const serialized = serializeDelegation(delegation, instruction); transitionDelegation(delegation, 'queued', ['approved-instruction']); transitionDelegation(delegation, 'preparing', ['provider-capability-checked']); await adapter.prepare({ delegation, serialized }); transitionDelegation(delegation, 'running', ['provider-started']); await this.persist(delegation);
      const providerResult = await (runProvider ?? adapter.execute)?.({ delegation, serialized, signal });
      if (!providerResult) throw new Error('DELEGATION_EXECUTOR_UNAVAILABLE');
      transitionDelegation(delegation, 'reviewing-changes', ['provider-result']); const verification = await verify({ delegation, providerResult }); transitionDelegation(delegation, 'verifying', ['change-scope-reviewed']);
      const passed = verification?.passed === true; if (passed) transitionDelegation(delegation, 'completed', ['approved-verification']); else { transitionDelegation(delegation, 'failed', ['verification-failed']); }
      delegation.execution = { providerResult, verification, completedWithEvidence: passed }; await this.persist(delegation); return delegation;
    } catch (error) { if (delegation.state !== 'failed' && delegation.state !== 'cancelled') { try { transitionDelegation(delegation, 'failed', [error.code ?? error.message]); } catch {} } delegation.execution = { error: error.code ?? error.message }; await this.persist(delegation); throw error; }
    finally { this.activeProjects.delete(delegation.projectIdentity.projectId); }
  }
}
