import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import fsSync from 'node:fs';
import { spawn } from 'node:child_process';
import { assertProjectIdentity, createAgentEvent, createProvenance } from './platform-contracts.mjs';

export const SESSION_ORIGINS = Object.freeze(['managed', 'external']);
export const SESSION_STATES = Object.freeze(['discovered', 'started', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'unknown']);
export const MONITOR_EVENT_TYPES = Object.freeze(['session.discovered', 'session.started', 'agent.working', 'file.read', 'file.modified', 'command.executed', 'task.progress', 'agent.waiting', 'agent.response', 'verification.started', 'verification.completed', 'session.completed', 'session.failed', 'session.cancelled']);
const unique = values => [...new Set((values ?? []).map(String).filter(Boolean))];

function executable(command) { for (const directory of (process.env.PATH ?? '').split(path.delimiter)) { const candidate = path.join(directory, command); try { fsSync.accessSync(candidate, fsSync.constants.X_OK); return candidate; } catch {} } return null; }

export function normalizeMonitoringAdapter({ providerId, label, available = false, capabilities = {}, discover = async () => [], normalize = event => event, unsubscribe = async () => {} }) {
  if (!providerId || !label || typeof discover !== 'function' || typeof normalize !== 'function' || typeof unsubscribe !== 'function') throw new Error('MONITOR_ADAPTER_INVALID');
  return { providerId: String(providerId), label: String(label), available: Boolean(available), capabilities: { processDiscovery: false, sessionEvents: false, fileEvents: false, commandEvents: false, ideExtensionEvents: false, unsubscribe: true, ...capabilities }, discover, normalize, unsubscribe };
}
export function detectMonitoringAdapters() {
  const codex = executable('codex'), claude = executable('claude'), cursor = executable('cursor-agent') ?? executable('cursor');
  return [
    normalizeMonitoringAdapter({ providerId: 'codex-cli', label: 'OpenAI Codex', available: Boolean(codex), capabilities: { processDiscovery: false, sessionEvents: false, ideExtensionEvents: false, fileEvents: false, commandEvents: false }, discover: async () => ({ supported: false, limitation: 'Independent VS Code extension and CLI sessions are not exposed by a verified monitoring interface.' }) }),
    normalizeMonitoringAdapter({ providerId: 'claude-code', label: 'Anthropic Claude Code', available: Boolean(claude), capabilities: { processDiscovery: false, sessionEvents: false, ideExtensionEvents: false, fileEvents: false, commandEvents: false }, discover: async () => ({ supported: false, limitation: 'Hooks/session event configuration was not qualified in this environment.' }) }),
    normalizeMonitoringAdapter({ providerId: 'cursor-agent', label: 'Cursor Agent', available: Boolean(cursor), capabilities: { processDiscovery: false, sessionEvents: false, ideExtensionEvents: false, fileEvents: false, commandEvents: false }, discover: async () => ({ supported: false, limitation: 'Cursor executable or supported monitoring interface is unavailable.' }) }),
  ];
}

/**
 * Describe the verified Codex boundary without implying that an installed CLI
 * is an observable external session. App-server connections are scoped to the
 * client connection; this application does not discover or attach to the
 * private socket used by another CLI/IDE session.
 */
export function codexMonitoringAssessment() {
  const codex = executable('codex');
  return Object.freeze({
    executablePresent: Boolean(codex),
    executablePath: codex,
    cliProcessDiscovery: false,
    appServerExternalSessionDiscovery: false,
    vscodeExtensionEvents: false,
    supportedEventSubscription: false,
    limitation: 'Codex CLI/App Server exposes events to the owning client connection; no supported discovery or subscription API for an independently launched VS Code session was verified.',
    safeAlternative: 'Use an explicit future integration endpoint or provider-owned hook that grants this workspace an authenticated, project-scoped event stream; until then register only events supplied by an authorized adapter.',
  });
}

async function requestCodexAppServer({ method, params = {}, env = process.env, timeoutMs = 5000, command = 'codex', args = ['app-server', '--stdio'] }) {
  let child;
  try { child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...env } }); }
  catch (error) { throw new Error(`CODEX_APP_SERVER_UNAVAILABLE:${error.code ?? error.message}`); }
  let buffer = '';
  const terminate = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    child.kill('SIGTERM');
    await new Promise(resolve => {
      const killTimer = setTimeout(resolve, 250);
      child.once('exit', () => { clearTimeout(killTimer); resolve(); });
    });
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  };
  const response = new Promise((resolve, reject) => {
    let settled = false;
    let phase = 'initialize';
    let timer;
    const fail = error => { if (settled) return; settled = true; clearTimeout(timer); reject(error); };
    const succeed = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const arm = code => { clearTimeout(timer); timer = setTimeout(() => fail(new Error(code)), timeoutMs); };
    const send = request => {
      try { if (child.stdin.destroyed || child.stdin.writableEnded) throw new Error('stdin-closed'); child.stdin.write(`${JSON.stringify(request)}\n`); }
      catch (error) { fail(new Error(`CODEX_APP_SERVER_SEND:${error.message}`)); }
    };
    child.on('error', error => fail(new Error(`CODEX_APP_SERVER_UNAVAILABLE:${error.code ?? error.message}`)));
    child.stdin.on('error', error => fail(new Error(`CODEX_APP_SERVER_SEND:${error.code ?? error.message}`)));
    child.on('exit', (code, signal) => { if (!settled) fail(new Error(`CODEX_APP_SERVER_EXIT:${code ?? signal ?? 'unknown'}`)); });
    child.stdout.on('data', chunk => {
      buffer += String(chunk);
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { fail(new Error('CODEX_APP_SERVER_MALFORMED_RESPONSE')); return; }
        if (phase === 'initialize' && message.id === 1) {
          if (message.error) { fail(new Error(`CODEX_APP_SERVER_RPC:${message.error.code ?? 'unknown'}`)); return; }
          if (!message.result) { fail(new Error('CODEX_APP_SERVER_INITIALIZE_INVALID')); return; }
          phase = 'request'; arm('CODEX_APP_SERVER_REQUEST_TIMEOUT');
          send({ jsonrpc: '2.0', method: 'initialized', params: {} });
          send({ jsonrpc: '2.0', id: 2, method, params });
        } else if (phase === 'request' && message.id === 2) {
          if (message.error) fail(new Error(`CODEX_APP_SERVER_RPC:${message.error.code ?? 'unknown'}`));
          else if (!Object.prototype.hasOwnProperty.call(message, 'result')) fail(new Error('CODEX_APP_SERVER_RESPONSE_INVALID'));
          else succeed(message.result);
        }
      }
    });
    arm('CODEX_APP_SERVER_INITIALIZE_TIMEOUT');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'ec-archaitech-monitor', version: '0.1.0' }, capabilities: { experimentalApi: false } } });
  });
  try { return await response; } finally { await terminate(); }
}
/**
 * Read-only, project-filtered discovery through the supported Codex App
 * Server `thread/list` method. This does not start a turn, send input, or
 * subscribe to another client's private event stream.
 */
export async function discoverCodexAppServerSessions({ projectIdentity, env = process.env, limit = 50, timeoutMs = 5000, command = 'codex', args = ['app-server', '--stdio'] } = {}) {
  if (!projectIdentity?.repositoryRoot) throw new Error('MONITOR_PROJECT_IDENTITY_REQUIRED');
  let result;
  try { result = await requestCodexAppServer({ method: 'thread/list', params: { cwd: [projectIdentity.repositoryRoot], archived: false, limit }, env, timeoutMs, command, args }); }
  catch (error) {
    const diagnostic = error.message;
    if (/^CODEX_APP_SERVER_(UNAVAILABLE|EXIT|RPC|MALFORMED|INITIALIZE_TIMEOUT|REQUEST_TIMEOUT|INITIALIZE_INVALID|RESPONSE_INVALID)/.test(diagnostic)) return { supported: false, limitation: 'Codex App Server discovery is unavailable or unsupported in this environment.', diagnostic };
    throw error;
  }
  const threads = Array.isArray(result?.data) ? result.data : [];
  return threads.filter(thread => thread?.cwd === projectIdentity.repositoryRoot).map(thread => ({
    providerId: 'codex-app-server', sessionId: String(thread.id), origin: 'external', projectIdentity,
    source: thread.source ?? null, status: thread.status?.type ?? thread.status ?? 'unknown',
    updatedAt: thread.updatedAt ?? null, createdAt: thread.createdAt ?? null, taskId: null,
  }));
}

export async function associateExternalSession({ project, projectIdentity, providerId, sessionId, origin = 'external', monitoringOptIn = false, repositoryRoot }) {
  if (!monitoringOptIn && origin === 'external') throw new Error('MONITOR_OPT_IN_REQUIRED');
  if (!SESSION_ORIGINS.includes(origin) || !providerId || !sessionId) throw new Error('MONITOR_SESSION_INVALID');
  const identity = await assertProjectIdentity(projectIdentity, project);
  if (repositoryRoot && repositoryRoot !== identity.repositoryRoot) throw new Error('MONITOR_PROJECT_ROOT_MISMATCH');
  const at = new Date().toISOString();
  return { schema: 'EC-ARCHAITECT-MONITORED-SESSION-V1', sessionRecordId: crypto.randomUUID(), providerId: String(providerId), sessionId: String(sessionId), origin, projectIdentity: identity, monitoringOptIn: Boolean(monitoringOptIn), state: 'discovered', discoveredAt: at, updatedAt: at, capabilities: {}, unknownTaskAssociation: true };
}

export function normalizeMonitoringEvent({ session, type, payload = {}, timestamp = new Date().toISOString(), sequence = null, provenance = 'observed', orderingConfidence = sequence == null ? 'uncertain' : 'source-local' }) {
  if (!MONITOR_EVENT_TYPES.includes(type)) throw new Error('MONITOR_EVENT_TYPE_INVALID');
  const safePayload = JSON.parse(JSON.stringify(payload, (key, value) => /token|secret|password|credential|private.?key/i.test(key) ? '[REDACTED]' : value));
  const event = createAgentEvent({ projectIdentity: session.projectIdentity, eventId: `${session.sessionRecordId}:${type}:${sequence ?? crypto.randomUUID()}`, source: session.providerId, sourceType: session.origin === 'external' ? 'external-agent' : 'managed-agent', kind: `monitor.${type}`, payload: { sessionRecordId: session.sessionRecordId, sessionId: session.sessionId, origin: session.origin, taskId: session.taskId ?? null, ...safePayload }, observedAt: timestamp, sequence, provenance: createProvenance(provenance, [`session:${session.sessionRecordId}`]) });
  return { ...event, orderingConfidence };
}

async function acquireLock(lockPath, attempts = 40) { await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 }); for (let attempt = 0; attempt < attempts; attempt += 1) { try { const handle = await fs.open(lockPath, 'wx', 0o600); return async () => { await handle.close(); await fs.rm(lockPath, { force: true }); }; } catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 10)); } } throw new Error('MONITOR_EVENT_STORE_BUSY'); }

export class ConcurrentMonitoringEventStore {
  constructor(dataDirectory, projectIdentity) { this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; }
  #file() { return path.join(this.dataDirectory, 'monitor-events', `${this.projectIdentity.projectId}.jsonl`); }
  async read() { let text; try { text = await fs.readFile(this.#file(), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } return text.split('\n').filter(Boolean).map((line, index) => { try { return JSON.parse(line); } catch { throw new Error(`MONITOR_EVENT_LOG_CORRUPT:${index + 1}`); } }); }
  async append(event) { if (event.projectId !== this.projectIdentity.projectId || event.projectIdentityDigest !== this.projectIdentity.identityDigest) throw new Error('MONITOR_PROJECT_BINDING_MISMATCH'); const file = this.#file(), release = await acquireLock(`${file}.lock`); try { const existing = await this.read(); const duplicate = existing.find(item => item.eventId === event.eventId); if (duplicate) return { appended: false, duplicate: true, event: duplicate }; await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const handle = await fs.open(file, 'a', 0o600); try { await handle.write(`${JSON.stringify(event)}\n`, null, 'utf8'); await handle.sync(); } finally { await handle.close(); } return { appended: true, duplicate: false, event }; } finally { await release(); } }
}

export class ExternalMonitoringRuntime {
  constructor({ dataDirectory, adapters = [] } = {}) { this.dataDirectory = dataDirectory; this.adapters = new Map(adapters.map(adapter => [adapter.providerId, adapter])); this.sessions = new Map(); this.stopped = new Set(); }
  registerAdapter(adapter) { if (this.adapters.has(adapter.providerId)) throw new Error('MONITOR_ADAPTER_DUPLICATE'); this.adapters.set(adapter.providerId, adapter); return adapter; }
  async registerSession(options) { const adapter = this.adapters.get(options.providerId); if (!adapter) throw new Error('MONITOR_PROVIDER_UNSUPPORTED'); const session = await associateExternalSession(options); session.capabilities = adapter.capabilities; this.sessions.set(session.sessionRecordId, session); await new ConcurrentMonitoringEventStore(this.dataDirectory, session.projectIdentity).append(normalizeMonitoringEvent({ session, type: 'session.discovered', payload: { monitoringCapabilities: adapter.capabilities } })); return session; }
  async ingest(sessionRecordId, event) { const session = this.sessions.get(sessionRecordId); if (!session || this.stopped.has(sessionRecordId)) throw new Error('MONITOR_SESSION_NOT_ACTIVE'); const adapter = this.adapters.get(session.providerId); const candidate = adapter.normalize({ ...event, session }); const normalized = candidate?.kind ? candidate : normalizeMonitoringEvent({ session, ...candidate }); const result = await new ConcurrentMonitoringEventStore(this.dataDirectory, session.projectIdentity).append(normalized); session.updatedAt = normalized.observedAt; if (normalized.kind.endsWith('session.completed')) session.state = 'completed'; if (normalized.kind.endsWith('session.failed')) session.state = 'failed'; if (normalized.kind.endsWith('session.cancelled')) session.state = 'cancelled'; if (normalized.kind.endsWith('session.started')) session.state = 'started'; return result; }
  async stop(sessionRecordId) { const session = this.sessions.get(sessionRecordId); if (!session) throw new Error('MONITOR_SESSION_NOT_FOUND'); this.stopped.add(sessionRecordId); session.state = 'cancelled'; session.updatedAt = new Date().toISOString(); const adapter = this.adapters.get(session.providerId); await adapter.unsubscribe(session); return session; }
  async recover(projectIdentity) {
    const events = await new ConcurrentMonitoringEventStore(this.dataDirectory, projectIdentity).read();
    const recovered = new Map();
    for (const event of events) {
      const recordId = event.payload?.sessionRecordId;
      if (!recordId) continue;
      let session = recovered.get(recordId);
      if (!session) {
        session = { schema: 'EC-ARCHAITECT-MONITORED-SESSION-V1', sessionRecordId: recordId, providerId: event.source, sessionId: event.payload.sessionId, origin: event.payload.origin, projectIdentity, monitoringOptIn: true, state: 'unknown', discoveredAt: event.observedAt, updatedAt: event.observedAt, capabilities: {}, unknownTaskAssociation: event.payload.taskId == null };
        recovered.set(recordId, session);
      }
      session.updatedAt = event.observedAt;
      if (event.kind.endsWith('session.discovered')) session.state = 'discovered';
      if (event.kind.endsWith('session.started')) session.state = 'started';
      if (event.kind.endsWith('session.completed')) session.state = 'completed';
      if (event.kind.endsWith('session.failed')) session.state = 'failed';
      if (event.kind.endsWith('session.cancelled')) session.state = 'cancelled';
    }
    for (const [id, session] of recovered) this.sessions.set(id, session);
    return [...recovered.values()];
  }
}
