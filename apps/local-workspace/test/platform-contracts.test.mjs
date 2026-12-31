import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_STATES, AppendOnlyEventStore, allowedAgentTransitions, allowedLifecycleTransitions, allowedSessionTransitions, assertProjectIdentity, createAgentEvent,
  createAgentIdentity, createProjectIdentity, createProvenance, createRelationship, createSessionIdentity, createTaskIdentity, createWorkspaceIdentity, normalizeProviderCapabilities, transitionAgent, transitionSession, transitionTask,
} from '../src/platform-contracts.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-contracts-'));
  const data = path.join(root, 'data'); await fs.mkdir(data);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, data, project: { id: 'p-one', name: 'One', repositoryPath: root } };
}

test('project identity binds canonical root and rejects cross-project use', async t => {
  const { root, project } = await fixture(t), identity = await createProjectIdentity(project);
  assert.equal(identity.projectId, 'p-one'); assert.match(identity.identityDigest, /^[a-f0-9]{64}$/);
  await assert.doesNotReject(assertProjectIdentity(identity, project));
  await assert.rejects(assertProjectIdentity(identity, { ...project, id: 'p-two' }), /PROJECT_IDENTITY_MISMATCH/);
});

test('workspace, agent, session, task, and event identities remain distinct and project-bound', async t => {
  const { project } = await fixture(t), projectIdentity = await createProjectIdentity(project), workspace = createWorkspaceIdentity({ workspaceId: 'w1', projectIdentity }), agent = createAgentIdentity({ agentId: 'a1', providerId: 'codex', origin: 'external', projectIdentity }), session = createSessionIdentity({ sessionId: 's1', agentIdentity: agent, workspaceIdentity: workspace }), task = createTaskIdentity({ taskId: 't1', projectIdentity, planDigest: 'plan-1' }), event = createAgentEvent({ projectIdentity, workspaceIdentity: workspace, agentIdentity: agent, sessionIdentity: session, taskIdentity: task, eventId: 'e-identities', source: 'codex', sourceType: 'external-agent', kind: 'agent.working' });
  assert.notEqual(workspace.identityDigest, agent.identityDigest); assert.notEqual(agent.identityDigest, session.identityDigest); assert.notEqual(session.identityDigest, task.identityDigest);
  assert.equal(event.sourceType, 'external-agent'); assert.equal(event.taskIdentityDigest, task.identityDigest); assert.match(event.eventDigest, /^[a-f0-9]{64}$/);
  assert.throws(() => createSessionIdentity({ sessionId: 's2', agentIdentity: agent, workspaceIdentity: { ...workspace, projectIdentityDigest: 'wrong' } }), /SESSION_PROJECT_BINDING_MISMATCH/);
});

test('events require project identity, preserve provenance, and reject cross-project persistence', async t => {
  const { data, project } = await fixture(t), identity = await createProjectIdentity(project);
  const event = createAgentEvent({ projectIdentity: identity, eventId: 'e1', source: 'filesystem', kind: 'file.changed', provenance: createProvenance('inferred', ['git-status']) });
  assert.equal(event.provenance.kind, 'inferred'); assert.equal(event.ordering, 'uncertain');
  const store = new AppendOnlyEventStore(data, identity); assert.deepEqual((await store.append(event)).appended, true);
  assert.equal((await store.append(event)).duplicate, true); assert.equal((await new AppendOnlyEventStore(data, identity).read(project.id)).length, 1);
  await assert.rejects(() => store.append({ ...event, projectId: 'p-two', eventId: 'e2' }), /EVENT_PROJECT_BINDING_MISMATCH/);
});

test('append-only persistence serializes concurrent writers and detects tampering', async t => {
  const { data, project } = await fixture(t), identity = await createProjectIdentity(project), store = new AppendOnlyEventStore(data, identity);
  const events = Array.from({ length: 6 }, (_, index) => createAgentEvent({ projectIdentity: identity, eventId: `concurrent-${index}`, source: 'runtime', kind: 'runtime.progress', sequence: index }));
  const results = await Promise.all(events.map(event => store.append(event))); assert.equal(results.filter(result => result.appended).length, 6);
  const duplicate = await store.append(events[0]); assert.equal(duplicate.duplicate, true);
  const file = path.join(data, 'events', `${project.id}.jsonl`); const text = await fs.readFile(file, 'utf8'); const lines = text.trimEnd().split('\n'); lines[0] = lines[0].replace('runtime.progress', 'runtime.tampered'); await fs.writeFile(file, `${lines.join('\n')}\n`);
  await assert.rejects(() => store.read(project.id), /EVENT_LOG_TAMPERED/);
});

test('lifecycle transitions are explicit and evidence-bound', async t => {
  const { project } = await fixture(t); const task = { status: 'proposed', history: [] };
  assert.deepEqual(allowedLifecycleTransitions('proposed'), ['awaiting-approval', 'blocked', 'cancelled']);
  transitionTask(task, 'awaiting-approval'); transitionTask(task, 'approved', { evidence: ['human-approval'] });
  transitionTask(task, 'ready'); transitionTask(task, 'implementing'); transitionTask(task, 'reviewing-changes', { evidence: ['provider-result'] });
  transitionTask(task, 'verifying', { evidence: ['git-diff'] }); transitionTask(task, 'completed', { evidence: ['verification-pass'] });
  assert.equal(task.status, 'completed'); assert.equal(task.history.at(-1).evidence[0], 'verification-pass');
  assert.throws(() => transitionTask(task, 'failed'), /TASK_TRANSITION_INVALID/);
  const blocked = { status: 'proposed', history: [] }; assert.throws(() => transitionTask(blocked, 'approved'), /TASK_TRANSITION_INVALID/);
});

test('agent and session lifecycle transitions reject invalid terminal changes', async t => {
  assert.equal(AGENT_STATES.includes('running'), true); assert.deepEqual(allowedAgentTransitions('discovered'), ['registered', 'cancelled']); assert.deepEqual(allowedSessionTransitions('running'), ['waiting', 'completed', 'failed', 'cancelled']);
  const agent = { status: 'discovered' }; transitionAgent(agent, 'registered'); transitionAgent(agent, 'ready'); transitionAgent(agent, 'running'); transitionAgent(agent, 'completed'); assert.throws(() => transitionAgent(agent, 'running'), /AGENT_TRANSITION_INVALID/);
  const session = { state: 'discovered' }; transitionSession(session, 'started'); transitionSession(session, 'running'); transitionSession(session, 'cancelled'); assert.throws(() => transitionSession(session, 'completed'), /SESSION_TRANSITION_INVALID/);
});

test('provider capabilities and graph relationships retain explicit provenance', async t => {
  const { project } = await fixture(t), identity = await createProjectIdentity(project);
  const provider = normalizeProviderCapabilities({ id: 'codex', label: 'Codex', supports: { streaming: true, managedWrites: false, externalMonitoring: true } });
  assert.equal(provider.supports.streaming, true); assert.equal(provider.supports.managedWrites, false);
  const edge = createRelationship({ projectIdentity: identity, from: 'src/a', to: 'src/b', kind: 'source-import', provenance: 'observed', evidence: ['src/a:1'] });
  assert.equal(edge.projectIdentityDigest, identity.identityDigest); assert.equal(edge.provenance, 'observed');
});
