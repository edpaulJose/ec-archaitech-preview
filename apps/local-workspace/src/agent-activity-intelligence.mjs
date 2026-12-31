import crypto from 'node:crypto';

export const EXECUTION_ACTIVITY_TYPES = Object.freeze([
  'agent.discovered', 'agent.registered', 'agent.available', 'agent.unavailable',
  'session.discovered', 'session.started', 'session.resumed', 'session.active',
  'agent.processing', 'agent.waiting', 'agent.reviewing', 'agent.verifying',
  'agent.completed', 'agent.failed', 'agent.cancelled', 'turn.started', 'turn.completed',
  'message', 'tool.activity', 'command.executed', 'file.modified', 'change.review',
  'verification.started', 'verification.completed', 'error', 'cancellation', 'unknown',
]);

const ACTIVE_STATES = new Set(['starting', 'running', 'waiting', 'reviewing', 'verifying']);
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);
const list = value => Array.isArray(value) ? value : [];
const text = value => value == null ? null : String(value);
const iso = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function mapActivityType(kind = '') {
  const value = String(kind).replace(/^monitor\./, '').replace(/^agent\./, 'agent.');
  if (EXECUTION_ACTIVITY_TYPES.includes(value)) return value;
  if (value.endsWith('session.started')) return 'session.started';
  if (value.endsWith('session.active')) return 'session.active';
  if (value.endsWith('session.discovered')) return 'session.discovered';
  if (value.endsWith('session.resumed')) return 'session.resumed';
  if (value.endsWith('session.completed')) return 'agent.completed';
  if (value.endsWith('session.failed')) return 'agent.failed';
  if (value.endsWith('session.cancelled')) return 'agent.cancelled';
  if (value.endsWith('agent.working') || value.endsWith('agent.processing')) return 'agent.processing';
  if (value.endsWith('agent.waiting')) return 'agent.waiting';
  if (value.includes('verification')) return value.includes('started') ? 'verification.started' : 'verification.completed';
  if (value.includes('file.modified') || value.includes('file.changed')) return 'file.modified';
  if (value.includes('command')) return 'command.executed';
  if (value.includes('error') || value.includes('failed')) return 'error';
  if (value.includes('cancel')) return 'cancellation';
  if (value.includes('message') || value.includes('response')) return 'message';
  return 'unknown';
}
function stateFor(type) {
  if (['session.discovered', 'agent.discovered', 'agent.registered'].includes(type)) return 'discovered';
  if (['session.started', 'session.resumed'].includes(type)) return 'starting';
  if (type === 'agent.available') return 'idle';
  if (type === 'agent.unavailable') return 'unknown';
  if (['session.active', 'agent.processing', 'turn.started', 'tool.activity', 'command.executed'].includes(type)) return 'running';
  if (type === 'agent.waiting') return 'waiting';
  if (type === 'agent.reviewing' || type === 'change.review') return 'reviewing';
  if (type === 'agent.verifying' || type.startsWith('verification.')) return 'verifying';
  if (type === 'agent.completed' || type === 'turn.completed') return 'completed';
  if (type === 'agent.failed' || type === 'error') return 'failed';
  if (type === 'agent.cancelled' || type === 'cancellation') return 'cancelled';
  return 'unknown';
}

export function normalizeExecutionEvent(event, { providerId = null } = {}) {
  const payload = event?.payload ?? {};
  const type = mapActivityType(event?.kind ?? event?.type);
  const sessionId = payload.sessionRecordId ?? payload.sessionId ?? null;
  const taskId = payload.taskId ?? null;
  const files = list(payload.files ?? (payload.path ? [payload.path] : [])).map(String).sort();
  return {
    eventId: text(event?.eventId) ?? `synthetic:${digest(event)}`,
    providerEventId: text(payload.providerEventId ?? event?.providerEventId ?? event?.eventId),
    type,
    originalType: text(event?.kind ?? event?.type) ?? 'unknown',
    projectId: text(event?.projectId),
    projectIdentityDigest: text(event?.projectIdentityDigest),
    agentIdentityDigest: text(event?.agentIdentityDigest),
    sessionIdentityDigest: text(event?.sessionIdentityDigest),
    sessionId: text(sessionId),
    taskId: text(taskId),
    provider: text(event?.source ?? providerId),
    origin: event?.sourceType === 'external-agent' ? 'external' : event?.sourceType === 'managed-agent' ? 'managed' : 'unknown',
    activityState: stateFor(type),
    observedAt: text(event?.observedAt) ?? null,
    sequence: event?.sequence ?? null,
    ordering: event?.ordering ?? 'uncertain',
    files,
    payload,
    provenance: { kind: event?.provenance?.kind ?? 'unverified', evidence: list(event?.provenance?.evidence).map(String).sort(), eventId: text(event?.eventId) },
  };
}

function sortEvents(events) {
  return [...events].sort((a, b) => (iso(a.observedAt) ?? '').localeCompare(iso(b.observedAt) ?? '') || String(a.eventId).localeCompare(String(b.eventId)));
}

export function buildExecutionIntelligence(events = [], { offset = 0, limit = 50 } = {}) {
  const seen = new Set();
  const normalized = sortEvents(events.map(event => normalizeExecutionEvent(event)).filter(event => { if (seen.has(event.eventId)) return false; seen.add(event.eventId); return true; }));
  const agents = new Map();
  const sessions = new Map();
  for (const event of normalized) {
    const agentKey = event.agentIdentityDigest ?? `${event.origin}:${event.provider ?? 'unknown'}`;
    const agent = agents.get(agentKey) ?? { agentId: event.agentIdentityDigest, provider: event.provider, origin: event.origin, availability: 'unknown', activityStatus: 'unknown', active: false, taskIds: new Set(), sessionIds: new Set(), lastObservedActivity: null, monitoringStatus: event.origin === 'external' ? 'observed' : 'managed', provenance: event.provenance };
    agent.activityStatus = event.activityState;
    agent.active = ACTIVE_STATES.has(event.activityState);
    if (event.type === 'agent.available') agent.availability = 'available';
    if (event.type === 'agent.unavailable') agent.availability = 'unavailable';
    if (event.taskId) agent.taskIds.add(event.taskId);
    if (event.sessionId) agent.sessionIds.add(event.sessionId);
    agent.lastObservedActivity = event.observedAt; agent.provenance = event.provenance;
    agents.set(agentKey, agent);
    if (event.sessionId) {
      const session = sessions.get(event.sessionId) ?? { sessionId: event.sessionId, sessionIdentityDigest: event.sessionIdentityDigest, projectId: event.projectId, projectIdentityDigest: event.projectIdentityDigest, agentIdentityDigest: event.agentIdentityDigest, provider: event.provider, origin: event.origin, lifecycleStatus: 'discovered', activityStatus: 'unknown', active: false, startTime: null, lastObservedActivity: null, endTime: null, taskIds: new Set(), files: new Set(), eventCount: 0, monitoringStatus: event.origin === 'external' ? 'observed' : 'managed', recoveryStatus: 'recovered-from-events', provenance: event.provenance };
      session.eventCount += 1; session.lastObservedActivity = event.observedAt; session.provenance = event.provenance;
      if (event.taskId) session.taskIds.add(event.taskId); event.files.forEach(file => session.files.add(file));
      session.activityStatus = event.activityState;
      if (event.type === 'session.discovered') session.lifecycleStatus = 'discovered';
      else if (event.type === 'session.started' || event.type === 'session.resumed') { session.lifecycleStatus = 'started'; session.startTime ??= event.observedAt; }
      else if (event.type === 'agent.completed') { session.lifecycleStatus = 'completed'; session.endTime = event.observedAt; }
      else if (event.type === 'agent.failed' || event.type === 'error') { session.lifecycleStatus = 'failed'; session.endTime = event.observedAt; }
      else if (event.type === 'agent.cancelled' || event.type === 'cancellation') { session.lifecycleStatus = 'cancelled'; session.endTime = event.observedAt; }
      session.active = ACTIVE_STATES.has(session.activityStatus);
      if (!TERMINAL_STATES.has(session.lifecycleStatus)) session.recoveryStatus = session.active ? 'active' : 'interrupted-or-unknown';
      sessions.set(event.sessionId, session);
    }
  }
  const finalize = value => ({ ...value, taskIds: [...value.taskIds].sort(), sessionIds: value.sessionIds ? [...value.sessionIds].sort() : undefined, files: value.files ? [...value.files].sort() : undefined });
  const agentList = [...agents.values()].map(finalize).sort((a, b) => String(a.agentId ?? a.provider).localeCompare(String(b.agentId ?? b.provider)));
  const sessionList = [...sessions.values()].map(finalize).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  const history = normalized.slice(Math.max(0, Number(offset) || 0), Math.max(0, Number(offset) || 0) + Math.min(100, Math.max(1, Number(limit) || 50)));
  return { schema: 'EC-ARCHAITECT-EXECUTION-INTELLIGENCE-V1', version: 1, agents: agentList, sessions: sessionList, history, totalEvents: normalized.length, failures: normalized.filter(event => ['failed', 'error'].includes(event.activityState)), cancellations: normalized.filter(event => event.activityState === 'cancelled'), freshness: { sourceEventCount: normalized.length, lastObservedActivity: normalized.at(-1)?.observedAt ?? null, stale: false, sourceDigest: digest(normalized) } };
}

export function correlateExecutionToTask(execution, taskId) {
  const id = String(taskId);
  const events = execution.history.filter(event => event.taskId === id);
  const explicit = events.filter(event => event.provenance.kind === 'observed');
  return { taskId: id, eventIds: events.map(event => event.eventId), sessionIds: [...new Set(events.map(event => event.sessionId).filter(Boolean))].sort(), files: [...new Set(events.flatMap(event => event.files))].sort(), confidence: explicit.length ? 'observed' : 'unverified', provenance: { kind: explicit.length ? 'observed' : 'unverified', evidence: events.map(event => event.eventId).sort() } };
}
