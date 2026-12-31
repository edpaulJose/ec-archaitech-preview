import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExecutionIntelligence, correlateExecutionToTask, normalizeExecutionEvent } from '../src/agent-activity-intelligence.mjs';
const event = (eventId, kind, observedAt, extra = {}) => ({ eventId, kind, observedAt, projectId: 'p1', projectIdentityDigest: 'pd1', agentIdentityDigest: extra.agentIdentityDigest ?? 'ad1', sessionIdentityDigest: extra.sessionIdentityDigest ?? 'sd1', source: extra.source ?? 'codex', sourceType: extra.sourceType ?? 'managed-agent', payload: { sessionId: 'session-1', ...extra.payload }, provenance: { kind: extra.provenance ?? 'observed', evidence: [eventId] }, ordering: extra.ordering ?? 'uncertain' });

test('normalizes known and unknown provider events without discarding originals', () => {
  const known = normalizeExecutionEvent(event('e1', 'monitor.agent.working', '2026-01-01T00:00:01Z'));
  const unknown = normalizeExecutionEvent(event('e2', 'provider.future_event', '2026-01-01T00:00:02Z'));
  assert.equal(known.type, 'agent.processing');
  assert.equal(known.activityState, 'running');
  assert.equal(normalizeExecutionEvent(event('e-start', 'monitor.session.started', '2026-01-01T00:00:00Z')).type, 'session.started');
  assert.equal(normalizeExecutionEvent(event('e-ready', 'agent.available', '2026-01-01T00:00:00Z')).activityState, 'idle');
  assert.equal(normalizeExecutionEvent(event('e-verify', 'agent.verifying', '2026-01-01T00:00:00Z')).activityState, 'verifying');
  assert.equal(unknown.type, 'unknown');
  assert.equal(unknown.originalType, 'provider.future_event');
  assert.equal(unknown.provenance.kind, 'observed');
});

test('aggregates managed and external sessions, preserves uncertainty, and deduplicates history', () => {
  const events = [
    event('e2', 'monitor.agent.working', '2026-01-01T00:00:02Z', { payload: { taskId: 'task-1', path: 'src/a.ts' } }),
    event('e1', 'monitor.session.started', '2026-01-01T00:00:01Z'),
    event('e2', 'monitor.agent.working', '2026-01-01T00:00:02Z'),
    event('e3', 'monitor.agent.waiting', '2026-01-01T00:00:03Z', { sourceType: 'external-agent', source: 'cursor-agent', agentIdentityDigest: 'external-agent-1', sessionIdentityDigest: 'external-session-1', payload: { sessionRecordId: 'external-record' } }),
  ];
  const execution = buildExecutionIntelligence(events, { offset: 0, limit: 10 });
  assert.equal(execution.totalEvents, 3);
  assert.equal(execution.history[0].eventId, 'e1');
  assert.equal(execution.sessions.find(session => session.sessionId === 'session-1').active, true);
  assert.equal(execution.sessions.find(session => session.sessionId === 'external-record').origin, 'external');
  assert.equal(execution.sessions.find(session => session.sessionId === 'external-record').recoveryStatus, 'active');
  assert.equal(execution.agents.find(agent => agent.agentId === 'ad1').active, true);
  assert.equal(execution.freshness.stale, false);
});

test('does not infer task completion from provider success and exposes failures/cancellation', () => {
  const execution = buildExecutionIntelligence([
    event('failure', 'monitor.session.failed', '2026-01-01T00:00:01Z', { payload: { sessionId: 'failed-session', taskId: 'task-2' } }),
    event('cancel', 'monitor.session.cancelled', '2026-01-01T00:00:02Z', { payload: { sessionId: 'cancelled-session', taskId: 'task-3' } }),
    event('unknown', 'provider.success', '2026-01-01T00:00:03Z', { payload: { sessionId: 'unknown-session', taskId: 'task-4' } }),
  ]);
  assert.equal(execution.failures.length, 1);
  assert.equal(execution.cancellations.length, 1);
  assert.equal(execution.sessions.find(session => session.taskIds.includes('task-2')).lifecycleStatus, 'failed');
  assert.equal(execution.sessions.find(session => session.taskIds.includes('task-3')).lifecycleStatus, 'cancelled');
  assert.equal(execution.history.find(item => item.taskId === 'task-4').type, 'unknown');
});

test('correlates only explicit task identifiers and preserves file evidence', () => {
  const execution = buildExecutionIntelligence([
    event('e1', 'monitor.file.modified', '2026-01-01T00:00:01Z', { payload: { taskId: 'task-1', files: ['src/a.ts', 'src/b.ts'] } }),
    event('e2', 'monitor.agent.working', '2026-01-01T00:00:02Z'),
  ]);
  const correlation = correlateExecutionToTask(execution, 'task-1');
  assert.deepEqual(correlation.eventIds, ['e1']);
  assert.deepEqual(correlation.files, ['src/a.ts', 'src/b.ts']);
  assert.equal(correlation.confidence, 'observed');
  const absent = correlateExecutionToTask(execution, 'task-missing');
  assert.equal(absent.confidence, 'unverified');
});
