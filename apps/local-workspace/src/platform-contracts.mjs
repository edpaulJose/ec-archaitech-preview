import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const PROVENANCE = Object.freeze(['observed', 'inferred', 'assumption', 'unverified']);
export const EVENT_SOURCE_TYPES = Object.freeze(['managed-agent', 'external-agent', 'provider', 'filesystem', 'runtime', 'user', 'system']);
export const AGENT_STATES = Object.freeze(['discovered', 'registered', 'ready', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'unknown']);
export const SESSION_STATES = Object.freeze(['discovered', 'started', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'unknown']);
export const LIFECYCLE_STATES = Object.freeze([
  'proposed', 'awaiting-approval', 'approved', 'ready', 'implementing',
  'reviewing-changes', 'verifying', 'completed', 'failed', 'blocked', 'cancelled',
]);

const TRANSITIONS = Object.freeze({
  proposed: ['awaiting-approval', 'blocked', 'cancelled'],
  'awaiting-approval': ['approved', 'blocked', 'cancelled'],
  approved: ['ready', 'implementing', 'blocked', 'cancelled'],
  ready: ['implementing', 'blocked', 'cancelled'],
  implementing: ['reviewing-changes', 'failed', 'cancelled'],
  'reviewing-changes': ['verifying', 'failed', 'blocked'],
  verifying: ['completed', 'failed', 'blocked'],
  failed: ['ready', 'cancelled'],
  blocked: ['proposed', 'cancelled'],
  completed: [],
  cancelled: [],
});

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const canonicalJson = value => JSON.stringify(canonicalize(value));
const identity = (schema, fields) => { const body = { schema, ...fields }; return { ...body, identityDigest: sha256(canonicalJson(body)) }; };

export function createWorkspaceIdentity({ workspaceId, projectIdentity }) {
  if (!workspaceId || !projectIdentity?.identityDigest) throw new Error('WORKSPACE_IDENTITY_INVALID');
  return identity('EC-ARCHAITECT-WORKSPACE-IDENTITY-V1', { workspaceId: String(workspaceId), projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest });
}
export function createAgentIdentity({ agentId, providerId, origin = 'managed', projectIdentity }) {
  if (!agentId || !providerId || !['managed', 'external'].includes(origin) || !projectIdentity?.identityDigest) throw new Error('AGENT_IDENTITY_INVALID');
  return identity('EC-ARCHAITECT-AGENT-IDENTITY-V1', { agentId: String(agentId), providerId: String(providerId), origin, projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest });
}

export function createSessionIdentity({ sessionId, agentIdentity, workspaceIdentity = null }) {
  if (!sessionId || !agentIdentity?.identityDigest) throw new Error('SESSION_IDENTITY_INVALID');
  if (workspaceIdentity && workspaceIdentity.projectIdentityDigest !== agentIdentity.projectIdentityDigest) throw new Error('SESSION_PROJECT_BINDING_MISMATCH');
  return identity('EC-ARCHAITECT-SESSION-IDENTITY-V1', { sessionId: String(sessionId), agentIdentityDigest: agentIdentity.identityDigest, workspaceIdentityDigest: workspaceIdentity?.identityDigest ?? null, projectId: agentIdentity.projectId, projectIdentityDigest: agentIdentity.projectIdentityDigest });
}

export function createTaskIdentity({ taskId, projectIdentity, planDigest = null }) {
  if (!taskId || !projectIdentity?.identityDigest) throw new Error('TASK_IDENTITY_INVALID');
  return identity('EC-ARCHAITECT-TASK-IDENTITY-V1', { taskId: String(taskId), projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, planDigest: planDigest == null ? null : String(planDigest) });
}

export async function createProjectIdentity(project) {
  if (!project?.id || !project?.repositoryPath) throw new Error('PROJECT_IDENTITY_INVALID');
  let repositoryRoot;
  try { repositoryRoot = await fs.realpath(project.repositoryPath); } catch { throw new Error('PROJECT_ROOT_UNAVAILABLE'); }
  const stat = await fs.stat(repositoryRoot);
  if (!stat.isDirectory()) throw new Error('PROJECT_ROOT_UNAVAILABLE');
  const identity = {
    schema: 'EC-ARCHAITECT-PROJECT-IDENTITY-V1',
    projectId: String(project.id),
    repositoryRoot,
  };
  return { ...identity, identityDigest: sha256(canonicalJson(identity)) };
}

export async function assertProjectIdentity(identity, project) {
  const expected = await createProjectIdentity(project);
  if (!identity || identity.projectId !== expected.projectId || identity.repositoryRoot !== expected.repositoryRoot || identity.identityDigest !== expected.identityDigest) {
    throw new Error('PROJECT_IDENTITY_MISMATCH');
  }
  return expected;
}

export function createProvenance(kind, evidence = []) {
  if (!PROVENANCE.includes(kind)) throw new Error('PROVENANCE_INVALID');
  if (!Array.isArray(evidence)) throw new Error('PROVENANCE_EVIDENCE_INVALID');
  return { kind, evidence: evidence.map(String).filter(Boolean).sort() };
}

export function createAgentEvent({ projectIdentity, workspaceIdentity = null, agentIdentity = null, sessionIdentity = null, taskIdentity = null, eventId, source, sourceType = 'provider', kind, payload = {}, observedAt = new Date().toISOString(), sequence = null, provenance = createProvenance('observed') }) {
  if (!projectIdentity?.identityDigest) throw new Error('PROJECT_IDENTITY_REQUIRED');
  if (!eventId || !source || !kind) throw new Error('EVENT_IDENTITY_REQUIRED');
  if (!EVENT_SOURCE_TYPES.includes(sourceType)) throw new Error('EVENT_SOURCE_INVALID');
  if (!PROVENANCE.includes(provenance.kind)) throw new Error('PROVENANCE_INVALID');
  for (const bound of [workspaceIdentity, agentIdentity, sessionIdentity, taskIdentity]) if (bound && bound.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('EVENT_PROJECT_BINDING_MISMATCH');
  const event = {
    schema: 'EC-ARCHAITECT-AGENT-EVENT-V1', eventId: String(eventId), projectId: projectIdentity.projectId,
    projectIdentityDigest: projectIdentity.identityDigest, workspaceIdentityDigest: workspaceIdentity?.identityDigest ?? null, agentIdentityDigest: agentIdentity?.identityDigest ?? null, sessionIdentityDigest: sessionIdentity?.identityDigest ?? null, taskIdentityDigest: taskIdentity?.identityDigest ?? null, source: String(source), sourceType, kind: String(kind),
    observedAt: String(observedAt), sequence, payload, provenance,
    ordering: sequence === null ? 'uncertain' : 'source-local',
  };
  event.eventDigest = sha256(canonicalJson(event));
  return event;
}

export function allowedLifecycleTransitions(from) { return [...(TRANSITIONS[from] ?? [])]; }

const AGENT_TRANSITIONS = { discovered: ['registered', 'cancelled'], registered: ['ready', 'failed', 'cancelled'], ready: ['running', 'cancelled'], running: ['waiting', 'completed', 'failed', 'cancelled'], waiting: ['running', 'completed', 'failed', 'cancelled'], completed: [], failed: ['ready', 'cancelled'], cancelled: [] };
const SESSION_TRANSITIONS = { discovered: ['started', 'cancelled'], started: ['running', 'waiting', 'completed', 'failed', 'cancelled'], running: ['waiting', 'completed', 'failed', 'cancelled'], waiting: ['running', 'completed', 'failed', 'cancelled'], completed: [], failed: ['started', 'cancelled'], cancelled: [] };
export function allowedAgentTransitions(from) { return [...(AGENT_TRANSITIONS[from] ?? [])]; }
export function allowedSessionTransitions(from) { return [...(SESSION_TRANSITIONS[from] ?? [])]; }
export function transitionAgent(agent, nextState) { return transitionObservedLifecycle(agent, nextState, AGENT_STATES, AGENT_TRANSITIONS, 'AGENT'); }
export function transitionSession(session, nextState) { return transitionObservedLifecycle(session, nextState, SESSION_STATES, SESSION_TRANSITIONS, 'SESSION'); }
function transitionObservedLifecycle(record, nextState, states, transitions, label) { if (!record || !states.includes(record.status ?? record.state)) throw new Error(`${label}_STATE_INVALID`); const current = record.status ?? record.state; if (!states.includes(nextState) || !transitions[current]?.includes(nextState)) throw new Error(`${label}_TRANSITION_INVALID`); if ('status' in record) record.status = nextState; else record.state = nextState; record.updatedAt = new Date().toISOString(); return record; }

export function transitionTask(task, nextState, { evidence = [] } = {}) {
  if (!task || !LIFECYCLE_STATES.includes(task.status)) throw new Error('TASK_STATE_INVALID');
  if (!LIFECYCLE_STATES.includes(nextState) || !TRANSITIONS[task.status]?.includes(nextState)) throw new Error('TASK_TRANSITION_INVALID');
  const evidenceList = Array.isArray(evidence) ? evidence.map(String).filter(Boolean) : [];
  if (['approved', 'reviewing-changes', 'verifying', 'completed'].includes(nextState) && evidenceList.length === 0) throw new Error('TASK_TRANSITION_EVIDENCE_REQUIRED');
  const at = new Date().toISOString();
  task.status = nextState;
  task.updatedAt = at;
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ state: nextState, at, evidence: evidenceList });
  return task;
}

export function normalizeProviderCapabilities(provider = {}) {
  return {
    providerId: String(provider.providerId ?? provider.id ?? 'unknown'),
    displayName: String(provider.displayName ?? provider.label ?? provider.id ?? 'Unknown provider'),
    supports: Object.freeze({
      discovery: Boolean(provider.supports?.discovery), authentication: Boolean(provider.supports?.authentication),
      modelSelection: Boolean(provider.supports?.modelSelection), sessions: Boolean(provider.supports?.sessions),
      streaming: Boolean(provider.supports?.streaming), toolActivity: Boolean(provider.supports?.toolActivity),
      fileActivity: Boolean(provider.supports?.fileActivity), cancellation: Boolean(provider.supports?.cancellation),
      managedWrites: Boolean(provider.supports?.managedWrites), externalMonitoring: Boolean(provider.supports?.externalMonitoring),
    }),
  };
}

export function createRelationship({ projectIdentity, from, to, kind, provenance, evidence = [] }) {
  if (!projectIdentity?.identityDigest || !from || !to || !kind) throw new Error('RELATIONSHIP_INVALID');
  if (!PROVENANCE.includes(provenance)) throw new Error('RELATIONSHIP_PROVENANCE_INVALID');
  return { schema: 'EC-ARCHAITECT-RELATIONSHIP-V1', projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, from: String(from), to: String(to), kind: String(kind), provenance, evidence: evidence.map(String).sort() };
}

export class AppendOnlyEventStore {
  constructor(dataDirectory, projectIdentity = null) { this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; }

  #file(projectId) { return path.join(this.dataDirectory, 'events', `${projectId}.jsonl`); }

  async #lock(file) { const lock = `${file}.lock`; await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); for (let attempt = 0; attempt < 50; attempt += 1) { try { const handle = await fs.open(lock, 'wx', 0o600); return async () => { await handle.close(); await fs.rm(lock, { force: true }); }; } catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 10)); } } throw new Error('EVENT_STORE_BUSY'); }

  async append(event) {
    if (!event?.eventId || !event.projectId) throw new Error('EVENT_INVALID');
    if (this.projectIdentity && (event.projectId !== this.projectIdentity.projectId || event.projectIdentityDigest !== this.projectIdentity.identityDigest)) throw new Error('EVENT_PROJECT_BINDING_MISMATCH');
    const file = this.#file(event.projectId), release = await this.#lock(file);
    try {
      const existing = await this.read(event.projectId);
      if (existing.some(item => item.eventId === event.eventId)) return { appended: false, duplicate: true, event: existing.find(item => item.eventId === event.eventId) };
      const handle = await fs.open(file, 'a', 0o600);
      try { await handle.write(`${JSON.stringify(event)}\n`, null, 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      try { await fs.chmod(file, 0o600); } catch {}
      return { appended: true, duplicate: false, event };
    } finally { await release(); }
  }

  async read(projectId) {
    const file = this.#file(projectId);
    let text;
    try { text = await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const lines = text.split('\n').filter(Boolean);
    return lines.map((line, index) => { let event; try { event = JSON.parse(line); } catch { throw new Error(`EVENT_LOG_CORRUPT:${index + 1}`); } if (event.eventDigest && sha256(canonicalJson(Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'eventDigest')))) !== event.eventDigest) throw new Error(`EVENT_LOG_TAMPERED:${index + 1}`); if (this.projectIdentity && (event.projectId !== this.projectIdentity.projectId || event.projectIdentityDigest !== this.projectIdentity.identityDigest)) throw new Error('EVENT_PROJECT_BINDING_MISMATCH'); return event; });
  }
}
