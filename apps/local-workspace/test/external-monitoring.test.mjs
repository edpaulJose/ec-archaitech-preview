import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { associateExternalSession, codexMonitoringAssessment, ConcurrentMonitoringEventStore, detectMonitoringAdapters, discoverCodexAppServerSessions, ExternalMonitoringRuntime, normalizeMonitoringAdapter, normalizeMonitoringEvent } from '../src/external-monitoring.mjs';

async function fixture(t, id = 'monitor-project') { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-monitor-')); const data = path.join(root, 'data'); t.after(() => fs.rm(root, { recursive: true, force: true })); return { root, data, project: { id, name: id, repositoryPath: root } }; }

async function protocolFixture(t, mode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-codex-protocol-'));
  const script = `import fs from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.env.PID_FILE) await fs.writeFile(process.env.PID_FILE, String(process.pid));
if (process.env.MODE === 'init-timeout') setInterval(() => {}, 1000);
else {
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (process.env.TRACE) appendFileSync(process.env.TRACE, line + '\\n');
    if (request.id === 1) {
      if (process.env.MODE === 'malformed') process.stdout.write('not-json\\n');
      else { process.stdout.write(JSON.stringify({ id: 1, result: { ready: true } }) + '\\n'); if (process.env.MODE === 'request-timeout') continue; }
    }
    if (request.id === 2) {
      if (process.env.MODE === 'request-timeout') continue;
      if (process.env.MODE === 'exit') process.exit(0);
      else if (process.env.MODE === 'unsupported') process.stdout.write(JSON.stringify({ id: 2, error: { code: -32601 } }) + '\\n');
      else {
        const data = process.env.MODE === 'empty' ? [] : [{ id: 'wanted', cwd: request.params.cwd[0] }, { id: 'other', cwd: '/outside' }];
        process.stdout.write(JSON.stringify({ id: 2, result: { data } }) + '\\n');
      }
    }
  }
}`;
  const file = path.join(root, 'server.mjs'); await fs.writeFile(file, script); t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { command: process.execPath, args: [file], env: { MODE: mode } };
}

async function discoverFixture(t, projectIdentity, mode, options = {}) {
  const server = await protocolFixture(t, mode);
  return discoverCodexAppServerSessions({ projectIdentity, ...server, timeoutMs: 500, ...options });
}

test('provider discovery is conservative about unsupported IDE monitoring', async () => { const adapters = detectMonitoringAdapters(); assert.equal(adapters.length, 3); const codex = adapters.find(adapter => adapter.providerId === 'codex-cli'); assert.equal(codex.capabilities.ideExtensionEvents, false); assert.equal(codex.capabilities.processDiscovery, false); assert.equal((await codex.discover()).supported, false); assert(adapters.every(adapter => typeof adapter.available === 'boolean')); });
test('Codex assessment does not confuse an installed CLI with external-session observability', () => { const assessment = codexMonitoringAssessment(); assert.equal(typeof assessment.executablePresent, 'boolean'); assert.equal(assessment.cliProcessDiscovery, false); assert.equal(assessment.appServerExternalSessionDiscovery, false); assert.equal(assessment.vscodeExtensionEvents, false); assert.match(assessment.limitation, /no supported discovery/); });
test('Codex App Server discovery is read-only and project-filtered', async t => {
  const f = await fixture(t);
  const identity = await createProjectIdentity(f.project);
  const trace = path.join(f.root, 'requests.jsonl');
  const server = await protocolFixture(t, 'empty');
  const sessions = await discoverCodexAppServerSessions({
    projectIdentity: identity, ...server, env: { ...server.env, TRACE: trace },
  });
  assert.deepEqual(sessions, []);
  const requests = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(requests.map(request => request.method), ['initialize', 'initialized', 'thread/list']);
  assert.deepEqual(requests[2].params, { cwd: [identity.repositoryRoot], archived: false, limit: 50 });
});

test('App Server protocol fixture initializes, lists, and filters project threads', async t => {
  const f = await fixture(t);
  const identity = await createProjectIdentity(f.project);
  const sessions = await discoverFixture(t, identity, 'success');
  assert.deepEqual(sessions.map(session => session.sessionId), ['wanted']);
  assert.deepEqual(sessions[0].projectIdentity, identity);
  assert.equal(sessions[0].origin, 'external');
  assert.equal(sessions[0].taskId, null);
});

test('App Server malformed responses fail as unsupported diagnostics', async t => { const f = await fixture(t), identity = await createProjectIdentity(f.project), result = await discoverFixture(t, identity, 'malformed'); assert.equal(result.supported, false); assert.equal(result.diagnostic, 'CODEX_APP_SERVER_MALFORMED_RESPONSE'); });
test('App Server early termination fails instead of becoming a successful empty result', async t => { const f = await fixture(t), identity = await createProjectIdentity(f.project), result = await discoverFixture(t, identity, 'exit'); assert.equal(result.supported, false); assert.match(result.diagnostic, /^CODEX_APP_SERVER_EXIT:/); });
test('App Server initialization and request timeouts are classified separately', async t => { const f = await fixture(t), identity = await createProjectIdentity(f.project), init = await discoverFixture(t, identity, 'init-timeout'), request = await discoverFixture(t, identity, 'request-timeout'); assert.equal(init.diagnostic, 'CODEX_APP_SERVER_INITIALIZE_TIMEOUT'); assert.equal(request.diagnostic, 'CODEX_APP_SERVER_REQUEST_TIMEOUT'); });
test('missing Codex executable reports unavailable instead of empty discovery', async t => {
  const f = await fixture(t);
  const projectIdentity = await createProjectIdentity(f.project);
  const unavailable = await discoverCodexAppServerSessions({ projectIdentity, command: path.join(f.root, 'missing-codex') });
  assert.equal(unavailable.supported, false);
  assert.equal(unavailable.diagnostic, 'CODEX_APP_SERVER_UNAVAILABLE:ENOENT');
});

test('unsupported App Server reports the protocol error', async t => {
  const f = await fixture(t);
  const unsupported = await discoverFixture(t, await createProjectIdentity(f.project), 'unsupported');
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.diagnostic, 'CODEX_APP_SERVER_RPC:-32601');
});

test('App Server child process is cleaned up after discovery', async t => { const f = await fixture(t), identity = await createProjectIdentity(f.project), pidFile = path.join(f.root, 'pid'), result = await discoverFixture(t, identity, 'success', { env: { PID_FILE: pidFile } }); assert.equal(result.length, 1); const pid = Number(await fs.readFile(pidFile, 'utf8')); await assert.rejects(Promise.resolve().then(() => process.kill(pid, 0)), { code: 'ESRCH' }); });
test('external sessions require opt-in and bind canonical project roots', async t => { const f = await fixture(t), identity = await createProjectIdentity(f.project); await assert.rejects(() => associateExternalSession({ project: f.project, projectIdentity: identity, providerId: 'codex-cli', sessionId: 's1' }), /MONITOR_OPT_IN_REQUIRED/); const session = await associateExternalSession({ project: f.project, projectIdentity: identity, providerId: 'codex-cli', sessionId: 's1', monitoringOptIn: true, repositoryRoot: identity.repositoryRoot }); assert.equal(session.origin, 'external'); assert.equal(session.unknownTaskAssociation, true); });
test('normalizes events with provenance, ordering uncertainty and redaction', async t => { const f = await fixture(t), identity = await createProjectIdentity(f.project), session = await associateExternalSession({ project: f.project, projectIdentity: identity, providerId: 'claude-code', sessionId: 's1', monitoringOptIn: true }); const event = normalizeMonitoringEvent({ session, type: 'agent.response', payload: { text: 'ok', apiToken: 'secret-value' } }); assert.equal(event.projectId, identity.projectId); assert.equal(event.ordering, 'uncertain'); assert.equal(event.payload.apiToken, '[REDACTED]'); });
test('event store deduplicates, isolates projects and serializes concurrent appends', async t => { const f = await fixture(t), other = await fixture(t, 'other'), identity = await createProjectIdentity(f.project), otherIdentity = await createProjectIdentity(other.project), adapter = normalizeMonitoringAdapter({ providerId: 'mock', label: 'Mock', available: true }), runtime = new ExternalMonitoringRuntime({ dataDirectory: f.data, adapters: [adapter] }), session = await runtime.registerSession({ project: f.project, projectIdentity: identity, providerId: 'mock', sessionId: 's1', monitoringOptIn: true }); const first = normalizeMonitoringEvent({ session, type: 'session.started', sequence: 1 }); const store = new ConcurrentMonitoringEventStore(f.data, identity); const results = await Promise.all([store.append(first), store.append(first)]); assert.equal(results.filter(result => result.appended).length, 1); await assert.rejects(() => new ConcurrentMonitoringEventStore(f.data, otherIdentity).append({ ...first, projectId: otherIdentity.projectId }), /MONITOR_PROJECT_BINDING_MISMATCH/); assert.equal((await store.read()).length, 2); });
test('stopping monitoring only unsubscribes observation and does not control the agent', async t => { const f = await fixture(t), identity = await createProjectIdentity(f.project), adapter = normalizeMonitoringAdapter({ providerId: 'mock', label: 'Mock', available: true }), runtime = new ExternalMonitoringRuntime({ dataDirectory: f.data, adapters: [adapter] }), session = await runtime.registerSession({ project: f.project, projectIdentity: identity, providerId: 'mock', sessionId: 's1', monitoringOptIn: true }); await runtime.ingest(session.sessionRecordId, { type: 'session.started', payload: {} }); const stopped = await runtime.stop(session.sessionRecordId); assert.equal(stopped.state, 'cancelled'); assert.equal(stopped.taskId, undefined); });
test('recovers sessions from append-only events and preserves unknown ordering', async t => { const f = await fixture(t), identity = await createProjectIdentity(f.project), adapter = normalizeMonitoringAdapter({ providerId: 'mock', label: 'Mock', available: true }), runtime = new ExternalMonitoringRuntime({ dataDirectory: f.data, adapters: [adapter] }), session = await runtime.registerSession({ project: f.project, projectIdentity: identity, providerId: 'mock', sessionId: 's1', monitoringOptIn: true }); await runtime.ingest(session.sessionRecordId, { type: 'session.started', sequence: 2, timestamp: '2026-01-01T00:00:02.000Z', payload: {} }); await runtime.ingest(session.sessionRecordId, { type: 'agent.working', sequence: 1, timestamp: '2026-01-01T00:00:01.000Z', payload: {} }); const recovered = new ExternalMonitoringRuntime({ dataDirectory: f.data, adapters: [adapter] }); const sessions = await recovered.recover(identity); assert.equal(sessions.length, 1); assert.equal(sessions[0].state, 'started'); const events = await new ConcurrentMonitoringEventStore(f.data, identity).read(); assert.equal(events[2].ordering, 'source-local'); });
