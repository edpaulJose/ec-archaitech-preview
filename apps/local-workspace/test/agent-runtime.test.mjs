import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { AgentRuntime, RUNTIME_STATES, allowedRuntimeTransitions } from '../src/agent-runtime.mjs';
import { AppendOnlyEventStore, createProjectIdentity, createAgentEvent } from '../src/platform-contracts.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-agent-runtime-'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-agent-data-'));
  await fs.writeFile(path.join(root, 'README.md'), 'fixture\n');
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(data, { recursive: true, force: true }); });
  return { root, data, project: { id: 'runtime-fixture', name: 'Runtime fixture', repositoryPath: root } };
}

function runChild({ data, project, runtimeId, feedback, feedbackId }) {
  const script = `import { AgentRuntime } from './apps/local-workspace/src/agent-runtime.mjs';
const [data, project, runtimeId, feedback, feedbackId] = JSON.parse(process.argv[1]);
try { const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null }); const result = await runtime.receiveFeedback({ runtimeId, project, feedback, feedbackId }); process.stdout.write(JSON.stringify({ ok: true, state: result.state, count: result.feedback?.length ?? 0 })); }
catch (error) { process.stdout.write(JSON.stringify({ ok: false, error: error.message })); process.exitCode = 1; }`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([data, project, runtimeId, feedback, feedbackId])], { cwd: path.resolve(new URL('../../..', import.meta.url).pathname), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', stderr = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject); child.once('close', code => { try { resolve({ code, ...JSON.parse(output), stderr }); } catch { reject(new Error(`CHILD_RESULT_INVALID:${stderr}`)); } });
  });
}

test('runtime coordinates request, approval, execution, independent verification and user acceptance', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const task = await runtime.startRequest({
    project, objective: 'Add a marker file so that the fixture reports a completed change.', request: 'Implement the approved marker change.',
    scan: { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } },
    context: { files: [{ path: 'README.md' }], relationships: [], selection: {} }, expectedFiles: ['change.txt'], verificationRequirements: ['Node is available'], verificationCommands: ['node --version'], acceptanceCriteria: ['change.txt exists'],
  });
  assert.equal(task.state, 'AWAITING_APPROVAL');
  assert.equal(task.history.at(-1).state, 'AWAITING_APPROVAL');
  await assert.rejects(() => runtime.approve({ runtimeId: task.runtimeId, project, planDigest: 'stale' }), /AGENT_RUNTIME_PLAN_DIGEST_MISMATCH/);
  const approved = await runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest, authorizedFileScope: ['change.txt'], verificationRequirements: ['Node is available'] });
  assert.equal(approved.state, 'APPROVED');
  const executed = await runtime.execute({ runtimeId: task.runtimeId, project, implementation: async ({ projectRoot }) => { await fs.writeFile(path.join(projectRoot, 'change.txt'), 'approved\n'); return { answer: 'changed one authorized file', diagnostics: { exitCode: 0 } }; } });
  assert.equal(executed.state, 'AWAITING_USER_TEST');
  assert.equal(executed.verification.status, 'VERIFIED');
  assert.deepEqual(executed.execution.authorizedChangedPaths, ['change.txt']);
  const accepted = await runtime.acceptUserTest({ runtimeId: task.runtimeId, evidence: ['human-tested:change.txt'] });
  assert.equal(accepted.state, 'ACCEPTED');
  assert.ok(accepted.metrics.startedAt && accepted.metrics.finishedAt);
  const recovered = await runtime.load(task.runtimeId);
  assert.equal(recovered.state, 'ACCEPTED');
  const identity = await createProjectIdentity(project);
  const events = await new AppendOnlyEventStore(data, identity).read(project.id);
  assert.ok(events.some(event => event.kind === 'lifecycle.requested'));
  assert.ok(events.some(event => event.kind === 'lifecycle.awaiting_user_test'));
  assert.ok(events.some(event => event.kind === 'lifecycle.accepted'));
});

test('runtime requires explicit approval, rejects invalid lifecycle use, and isolates project identity', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, objective: 'Create a marker file so that the fixture is visibly changed.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['marker.txt'], verificationCommands: ['node --version'] });
  assert.equal(task.state, 'AWAITING_APPROVAL');
  await assert.rejects(() => runtime.execute({ runtimeId: task.runtimeId, project }), /AGENT_RUNTIME_APPROVAL_REQUIRED/);
  assert.deepEqual(allowedRuntimeTransitions('AWAITING_APPROVAL'), ['APPROVED', 'REPLANNING', 'BLOCKED', 'CANCELLED']);
  assert.ok(RUNTIME_STATES.includes('AWAITING_USER_TEST'));
  const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-other-'));
  t.after(() => fs.rm(otherRoot, { recursive: true, force: true }));
  await assert.rejects(() => runtime.approve({ runtimeId: task.runtimeId, project: { ...project, id: 'other', repositoryPath: otherRoot }, planDigest: task.planDigest }), /AGENT_RUNTIME_PROJECT_BINDING_MISMATCH/);
});

test('runtime approval discovery is bounded, project-scoped, digest-verified, and supports durable rejection', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const pending = await runtime.startRequest({ project, objective: 'Review the fixture safely.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['README.md'] });
  const listed = await runtime.listPendingApprovals({ projectId: project.id, limit: 100 });
  assert.equal(listed.total, 1); assert.equal(listed.approvals[0].runtimeId, pending.runtimeId); assert.equal(listed.approvals[0].planDigest, pending.planDigest);
  const other = await runtime.listPendingApprovals({ projectId: 'other-project' }); assert.equal(other.total, 0);
  const tampered = await runtime.load(pending.runtimeId); tampered.plan.instruction.objective = 'tampered'; await runtime.persist(tampered);
  assert.equal((await runtime.listPendingApprovals({ projectId: project.id })).total, 0);
  await assert.rejects(() => runtime.approve({ runtimeId: pending.runtimeId, project, planDigest: pending.planDigest }), /AGENT_RUNTIME_PLAN_DIGEST_MISMATCH/);
  const fresh = await runtime.startRequest({ project, objective: 'Review another fixture safely.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['README.md'] });
  const rejected = await runtime.reject({ runtimeId: fresh.runtimeId, project, reason: 'not authorized for this review' });
  assert.equal(rejected.state, 'BLOCKED'); assert.equal(rejected.rejection.reason, 'not authorized for this review');
  const repeated = await runtime.reject({ runtimeId: fresh.runtimeId, project });
  assert.equal(repeated.state, 'BLOCKED'); assert.equal(repeated.rejection.reason, 'not authorized for this review');
});

test('approval decisions are serialized across runtime instances and opposite races have one winner', async t => {
  const { root, data, project } = await fixture(t);
  const first = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const second = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await first.startRequest({ project, objective: 'Add a marker to README.md so that the fixture proves the decision.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['README.md'] });
  const [approval, rejection] = await Promise.allSettled([
    first.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest }),
    second.reject({ runtimeId: task.runtimeId, project, reason: 'race' }),
  ]);
  const fulfilled = [approval, rejection].filter(item => item.status === 'fulfilled');
  assert.equal(fulfilled.length, 1, 'exactly one opposite decision may succeed');
  const rejected = [approval, rejection].find(item => item.status === 'rejected');
  assert.match(rejected?.reason?.message ?? '', /AGENT_RUNTIME_DECISION_CONFLICT|AGENT_RUNTIME_DECISION_IN_PROGRESS/);
  const persisted = await first.load(task.runtimeId);
  assert.ok(['APPROVED', 'BLOCKED'].includes(persisted.state));
  assert.equal(Boolean(persisted.approval) + Boolean(persisted.rejection), 1);
  const events = await new AppendOnlyEventStore(data, await createProjectIdentity(project)).read(project.id);
  const decisions = events.filter(event => ['lifecycle.approved', 'lifecycle.blocked'].includes(event.kind));
  assert.equal(decisions.length, 1);
});

test('duplicate decisions are idempotent across runtime instances', async t => {
  const { root, data, project } = await fixture(t);
  const first = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const second = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await first.startRequest({ project, objective: 'Add a marker to README.md so that duplicate approval is observable.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['README.md'] });
  const results = await Promise.all([first.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest }), second.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest })]);
  assert.deepEqual(results.map(item => item.state), ['APPROVED', 'APPROVED']);
  const events = await new AppendOnlyEventStore(data, await createProjectIdentity(project)).read(project.id);
  assert.equal(events.filter(event => event.kind === 'lifecycle.approved').length, 1);
});

test('decision persistence failure does not report success or emit a terminal decision event', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, objective: 'Add a marker to README.md so that persistence failure is observable.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['README.md'] });
  const persist = runtime.persist.bind(runtime); let fail = true;
  runtime.persist = async value => { if (fail) throw new Error('PERSISTENCE_INJECTED_FAILURE'); return persist(value); };
  await assert.rejects(() => runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest }), /PERSISTENCE_INJECTED_FAILURE/);
  fail = false;
  const current = await runtime.load(task.runtimeId); assert.equal(current.state, 'AWAITING_APPROVAL'); assert.equal(current.approval, null);
  const events = await new AppendOnlyEventStore(data, await createProjectIdentity(project)).read(project.id);
  assert.equal(events.filter(event => event.kind === 'lifecycle.approved').length, 1);
  const recoveredRuntime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  await recoveredRuntime.ready;
  const recovered = await recoveredRuntime.load(task.runtimeId); assert.equal(recovered.state, 'APPROVED'); assert.equal(Boolean(recovered.approval), true);
  const approved = await recoveredRuntime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest }); assert.equal(approved.state, 'APPROVED');
});

test('audit append failure leaves journal evidence recoverable on restart', async t => {
  const { root, data, project } = await fixture(t);
  const failingStore = (directory, identity) => {
    const store = new AppendOnlyEventStore(directory, identity);
    return { append: async event => { if (event.kind === 'lifecycle.approved') throw new Error('AUDIT_APPEND_INJECTED_FAILURE'); return store.append(event); }, read: eventProject => store.read(eventProject) };
  };
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null, eventStoreFactory: failingStore });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, objective: 'Add a marker to README.md so that audit recovery is observable.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['README.md'] });
  await assert.rejects(() => runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest }), /AUDIT_APPEND_INJECTED_FAILURE/);
  assert.equal((await runtime.load(task.runtimeId)).state, 'AWAITING_APPROVAL');
  const recoveredRuntime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null }); await recoveredRuntime.ready;
  const recovered = await recoveredRuntime.load(task.runtimeId); assert.equal(recovered.state, 'APPROVED');
  const events = await new AppendOnlyEventStore(data, await createProjectIdentity(project)).read(project.id);
  assert.equal(events.filter(event => event.payload?.decisionId).length, 1);
});

test('corrupt decision journals fail closed during runtime recovery', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, objective: 'Add a marker to README.md so that journal corruption is observable.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['README.md'] });
  await runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest });
  const journal = path.join(data, 'agent-runtime', `${task.runtimeId}.decision.json`); const record = JSON.parse(await fs.readFile(journal, 'utf8')); record.planDigest = '0'.repeat(64); await fs.writeFile(journal, JSON.stringify(record));
  const recovered = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  await assert.rejects(() => recovered.ready, /AGENT_RUNTIME_DECISION_EVIDENCE_CORRUPT/);
});

test('decision recovery rejects a validly checksummed but semantically contradictory audit event', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, objective: 'Reject contradictory decision evidence.', scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['README.md'] });
  await runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest });
  const identity = await createProjectIdentity(project);
  const eventFile = path.join(data, 'events', `${project.id}.jsonl`);
  const lines = (await fs.readFile(eventFile, 'utf8')).trimEnd().split('\n');
  const original = JSON.parse(lines.at(-1));
  lines.pop();
  await fs.writeFile(eventFile, `${lines.join('\n')}\n`);
  const contradictory = createAgentEvent({
    projectIdentity: identity, eventId: original.eventId, source: original.source, sourceType: original.sourceType,
    kind: original.kind, observedAt: original.observedAt, sequence: original.sequence, provenance: original.provenance,
    payload: { ...original.payload, decisionType: 'REJECTED', resultingState: 'BLOCKED', state: 'BLOCKED', decisionDigest: 'f'.repeat(64), planDigest: '0'.repeat(64) },
  });
  await new AppendOnlyEventStore(data, identity).append(contradictory);
  const recovered = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  await assert.rejects(() => recovered.ready, /AGENT_RUNTIME_DECISION_AUDIT_CONFLICT/);
  const persisted = JSON.parse(await fs.readFile(path.join(data, 'agent-runtime', `${task.runtimeId}.json`), 'utf8'));
  assert.equal(persisted.state, 'APPROVED');
});

test('runtime preserves provider failure and rejects unauthorized scope at the vertical boundary', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const createApproved = async (name) => {
    const task = await runtime.startRequest({ project, objective: `Create ${name} so that the fixture records a bounded result.`, scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: [name], verificationCommands: ['node --version'] });
    return runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest, authorizedFileScope: [name], verificationRequirements: ['Node is available'] });
  };
  const cancelled = await createApproved('cancelled.txt');
  const cancelledResult = await runtime.execute({ runtimeId: cancelled.runtimeId, project, implementation: async () => { const error = new Error('cancelled'); error.code = 'AI_PROVIDER_CANCELLED'; throw error; } });
  assert.equal(cancelledResult.state, 'CANCELLED');
  const concurrent = await createApproved('concurrent.txt');
  let providerCalls = 0;
  const implementation = async ({ projectRoot }) => { providerCalls += 1; await new Promise(resolve => setTimeout(resolve, 80)); await fs.writeFile(path.join(projectRoot, 'concurrent.txt'), 'one execution\n'); return { answer: 'changed', diagnostics: { exitCode: 0 } }; };
  const concurrentResults = await Promise.allSettled([runtime.execute({ runtimeId: concurrent.runtimeId, project, implementation }), runtime.execute({ runtimeId: concurrent.runtimeId, project, implementation })]);
  assert.equal(providerCalls, 1);
  assert.equal(concurrentResults.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(concurrentResults.filter(result => result.status === 'rejected')[0].reason.message, 'AGENT_RUNTIME_EXECUTION_IN_PROGRESS');
  const unauthorized = await createApproved('authorized.txt');
  const failed = await runtime.execute({ runtimeId: unauthorized.runtimeId, project, implementation: async ({ projectRoot }) => { await fs.writeFile(path.join(projectRoot, 'not-authorized.txt'), 'blocked\n'); return { answer: 'unexpected', diagnostics: { exitCode: 0 } }; } });
  assert.equal(failed.state, 'FAILED');
  assert.ok(failed.execution.unauthorizedPaths.includes('not-authorized.txt'));
  const replanned = await runtime.replan({ runtimeId: unauthorized.runtimeId, project, scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['authorized.txt', 'repaired.txt'], verificationCommands: ['node --version'] });
  assert.equal(replanned.state, 'AWAITING_APPROVAL');
  assert.notEqual(replanned.planDigest, unauthorized.planDigest);
  await assert.rejects(() => runtime.execute({ runtimeId: unauthorized.runtimeId, project }), /AGENT_RUNTIME_APPROVAL_REQUIRED/);
});

test('adaptive reasoning invokes architecture and strategy only when requested', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const alternatives = [
    { id: 'A', description: 'Direct change', approach: 'Change the existing module.', evidence: ['README.md'] },
    { id: 'B', description: 'Wrapper', approach: 'Add a compatibility wrapper.', evidence: ['README.md'] },
  ];
  const task = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }], relationships: [], selection: {} }, objective: 'Evaluate architecture options so that the selected design has a documented trade-off.', architectureRequired: true, alternatives, expectedFiles: ['README.md'], verificationCommands: ['node --version'] });
  assert.equal(task.state, 'AWAITING_APPROVAL');
  assert.equal(task.plan.reasoning.resultCount, 6);
});

test('active cancellation is requested durably and terminates the controlled execution', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }] }, objective: 'Create a cancellation marker so that termination is recorded.', expectedFiles: ['cancel-marker.txt'], verificationCommands: ['node --version'] });
  await runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest, authorizedFileScope: ['cancel-marker.txt'], verificationRequirements: ['Node available'] });
  const execution = runtime.execute({ runtimeId: task.runtimeId, project, implementation: async ({ signal }) => await new Promise((resolve, reject) => { signal.addEventListener('abort', () => { const error = new Error('cancelled'); error.code = 'AI_PROVIDER_CANCELLED'; reject(error); }, { once: true }); }) });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if ((await runtime.load(task.runtimeId))?.state === 'EXECUTING') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await runtime.load(task.runtimeId)).state, 'EXECUTING');
  const requested = await runtime.cancel({ runtimeId: task.runtimeId, reason: 'user-cancelled' });
  assert.equal(requested.cancellation.status, 'REQUESTED');
  const result = await execution;
  assert.equal(result.state, 'CANCELLED');
  assert.equal((await runtime.load(task.runtimeId)).state, 'CANCELLED');
});

test('provider activity persists the canonical processId binding', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }] }, objective: 'Record provider activity.', expectedFiles: ['activity.txt'], verificationCommands: ['node --version'] });
  await runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest, authorizedFileScope: ['activity.txt'], verificationRequirements: ['Node available'] });
  const execution = runtime.execute({ runtimeId: task.runtimeId, project, implementation: async ({ onProcessStart, onProcessActivity, signal }) => { await onProcessStart?.({ pid: 1234, processStartedAt: 'now', processStartIdentity: 'identity' }); await onProcessActivity?.({ pid: 1234, processStartedAt: 'now', processStartIdentity: 'identity', executionId: 'execution', activity: 'provider-output-observed' }); return await new Promise((resolve, reject) => { signal.addEventListener('abort', () => { const error = new Error('cancelled'); error.code = 'AI_PROVIDER_CANCELLED'; reject(error); }, { once: true }); }); } });
  for (let attempt = 0; attempt < 50; attempt += 1) { if ((await runtime.load(task.runtimeId))?.execution?.status === 'active') break; await new Promise(resolve => setTimeout(resolve, 5)); }
  const active = await runtime.load(task.runtimeId); assert.equal(active.execution.processId, 1234); assert.equal(active.execution.activity, 'provider-output-observed');
  await runtime.cancel({ runtimeId: task.runtimeId, reason: 'test-cancel' }); await execution;
});

test('feedback preserves verified work and requires a new approval digest', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }] }, objective: 'Create a verified marker so that the user can test it.', expectedFiles: ['verified.txt'], verificationCommands: ['node --version'] });
  await runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest, authorizedFileScope: ['verified.txt'], verificationRequirements: ['Node available'] });
  const verified = await runtime.execute({ runtimeId: task.runtimeId, project, implementation: async ({ projectRoot }) => { await fs.writeFile(path.join(projectRoot, 'verified.txt'), 'verified\n'); return { answer: 'done', diagnostics: { exitCode: 0 } }; } });
  assert.equal(verified.state, 'AWAITING_USER_TEST');
  const feedback = await runtime.receiveFeedback({ runtimeId: task.runtimeId, feedback: 'Also add a second marker for the follow-up requirement.' });
  assert.equal(feedback.state, 'FEEDBACK_RECEIVED');
  const duplicateFeedback = await runtime.receiveFeedback({ runtimeId: task.runtimeId, feedback: 'Also add a second marker for the follow-up requirement.' });
  assert.equal(duplicateFeedback.feedback.length, 1);
  assert.equal(duplicateFeedback.history.filter(item => item.state === 'FEEDBACK_RECEIVED').length, 1);
  await assert.rejects(() => runtime.receiveFeedback({ runtimeId: task.runtimeId, feedback: 'Conflicting feedback.' }), /AGENT_RUNTIME_FEEDBACK_CONFLICT/);
  assert.equal(duplicateFeedback.feedback[0].projectIdentityDigest, task.projectIdentity.identityDigest);
  const revised = await runtime.replan({ runtimeId: task.runtimeId, project, scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['verified.txt', 'follow-up.txt'], verificationCommands: ['node --version'] });
  assert.equal(revised.state, 'AWAITING_APPROVAL');
  assert.equal(revised.approval, null);
  assert.equal(revised.priorPlans.length, 1);
  assert.equal(revised.priorPlans[0].verification.status, 'VERIFIED');
  assert.notEqual(revised.planDigest, task.planDigest);
});

test('concurrent feedback submissions serialize across separate runtime processes', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }] }, objective: 'Prepare a feedback concurrency fixture.', expectedFiles: ['feedback.txt'] });
  const persisted = await runtime.load(task.runtimeId); persisted.state = 'AWAITING_USER_TEST'; persisted.history.push({ state: 'AWAITING_USER_TEST', at: new Date().toISOString(), evidence: ['fixture'] }); persisted.execution = { executionId: 'execution-1' }; persisted.verification = { status: 'VERIFIED', evidence: ['verification-1'] }; persisted.userTest = { resultId: 'user-test-1', status: 'PASSED', evidence: ['fixture'] }; await runtime.persist(persisted);
  const results = await Promise.all([
    runChild({ data, project, runtimeId: task.runtimeId, feedback: 'Feedback A', feedbackId: 'feedback-a' }),
    runChild({ data, project, runtimeId: task.runtimeId, feedback: 'Feedback B', feedbackId: 'feedback-b' }),
  ]);
  assert.equal(results.filter(result => result.ok).length, 1, JSON.stringify(results)); assert.equal(results.filter(result => result.error === 'AGENT_RUNTIME_FEEDBACK_CONFLICT').length, 1, JSON.stringify(results));
  const final = await runtime.load(task.runtimeId); assert.equal(final.feedback.length, 1); assert.equal(final.feedback[0].priorPlanDigest, task.planDigest); assert.equal(final.feedback[0].priorExecutionId, 'execution-1'); assert.deepEqual(final.feedback[0].userTestResult.evidence, ['fixture']);
});

test('replan operation IDs are idempotent and stale feedback cannot overwrite a newer plan', async t => {
  const { root, data, project } = await fixture(t); const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }] }, objective: 'Prepare an idempotent replan fixture.', expectedFiles: ['replan.txt'] });
  const persisted = await runtime.load(task.runtimeId); persisted.state = 'AWAITING_USER_TEST'; persisted.history.push({ state: 'AWAITING_USER_TEST', at: new Date().toISOString(), evidence: ['fixture'] }); persisted.execution = { executionId: 'execution-2' }; persisted.verification = { status: 'VERIFIED', evidence: ['verification-2'] }; persisted.userTest = { resultId: 'user-test-2', status: 'PASSED', evidence: ['fixture'] }; await runtime.persist(persisted);
  await runtime.receiveFeedback({ runtimeId: task.runtimeId, project, feedback: 'Replan this safely.', feedbackId: 'feedback-replan' });
  const [first, second] = await Promise.all([
    runtime.replan({ runtimeId: task.runtimeId, project, scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['replan-a.txt'], operationId: 'replan-operation-1' }),
    runtime.replan({ runtimeId: task.runtimeId, project, scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['replan-a.txt'], operationId: 'replan-operation-1' }),
  ]);
  assert.equal(first.state, 'AWAITING_APPROVAL'); assert.equal(second.state, 'AWAITING_APPROVAL'); const final = await runtime.load(task.runtimeId); assert.equal(final.priorPlans.length, 1); assert.equal(final.replanOperations.length, 1); assert.equal(final.priorPlans[0].feedbackId, 'feedback-replan'); assert.notEqual(final.priorPlans[0].previousPlanDigest, final.priorPlans[0].newPlanDigest);
  final.state = 'FEEDBACK_RECEIVED'; final.feedback[0].priorPlanDigest = 'stale-plan'; await runtime.persist(final); await assert.rejects(() => runtime.replan({ runtimeId: task.runtimeId, project, scan, context: { files: [{ path: 'README.md' }] }, expectedFiles: ['replan-b.txt'] }), /AGENT_RUNTIME_FEEDBACK_STALE/);
});

test('terminated mutation owner leaves recoverable state and does not duplicate feedback', async t => {
  const { root, data, project } = await fixture(t); const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }] }, objective: 'Prepare a recovery fixture.', expectedFiles: ['recovery.txt'] }); const persisted = await runtime.load(task.runtimeId); persisted.state = 'AWAITING_USER_TEST'; persisted.history.push({ state: 'AWAITING_USER_TEST', at: new Date().toISOString(), evidence: ['fixture'] }); persisted.execution = { executionId: 'execution-3' }; persisted.verification = { status: 'VERIFIED', evidence: ['verification-3'] }; persisted.userTest = { resultId: 'user-test-3', status: 'PASSED', evidence: ['fixture'] }; await runtime.persist(persisted);
  const lock = path.join(data, 'agent-runtime', `${task.runtimeId}.mutation.lock`); await fs.mkdir(path.dirname(lock), { recursive: true }); await fs.writeFile(lock, JSON.stringify({ ownerToken: 'dead-owner', pid: 999999, processStartIdentity: 'dead-process' }));
  const recovered = await runtime.receiveFeedback({ runtimeId: task.runtimeId, project, feedback: 'Recovered feedback.', feedbackId: 'feedback-recovered' }); assert.equal(recovered.feedback.length, 1); const duplicate = await runtime.receiveFeedback({ runtimeId: task.runtimeId, project, feedback: 'Recovered feedback.', feedbackId: 'feedback-recovered' }); assert.equal(duplicate.feedback.length, 1);
});

test('restart recovery reconciles pending feedback and interrupted replans deterministically', async t => {
  const { root, data, project } = await fixture(t); const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const feedbackTask = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }] }, objective: 'Prepare feedback recovery.', expectedFiles: ['feedback-recovery.txt'] }); const feedbackState = await runtime.load(feedbackTask.runtimeId); feedbackState.pendingFeedback = { feedbackId: 'pending-feedback', runtimeId: feedbackTask.runtimeId, feedback: 'Recovered after restart.', receivedAt: new Date().toISOString(), projectIdentityDigest: feedbackState.projectIdentity.identityDigest, taskId: feedbackState.taskIdentity.taskId, priorPlanDigest: feedbackState.planDigest, feedbackDigest: 'pending' }; feedbackState.state = 'AWAITING_USER_TEST'; await runtime.persist(feedbackState);
  const replanningTask = await runtime.startRequest({ project, scan, context: { files: [{ path: 'README.md' }] }, objective: 'Prepare replan recovery.', expectedFiles: ['replan-recovery.txt'] }); const replanState = await runtime.load(replanningTask.runtimeId); replanState.state = 'REPLANNING'; replanState.pendingReplan = { operationId: 'interrupted-replan', previousPlanDigest: replanState.planDigest, startedAt: new Date().toISOString() }; await runtime.persist(replanState);
  const restarted = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null, freshnessEvaluator: async () => null }); await restarted.ready;
  assert.equal((await restarted.load(feedbackTask.runtimeId)).state, 'FEEDBACK_RECEIVED'); assert.equal((await restarted.load(feedbackTask.runtimeId)).feedback[0].feedbackId, 'pending-feedback'); assert.equal((await restarted.load(replanningTask.runtimeId)).state, 'BLOCKED'); assert.equal((await restarted.load(replanningTask.runtimeId)).recovery.reason, 'REPLAN_INTERRUPTED');
});

test('verification retry uses a fresh request and retains prior evidence as non-reusable', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data });
  const scan = { repositoryRoot: root, scannedAt: '2026-11-21T00:00:00.000Z', totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } };
  const task = await runtime.startRequest({ project, objective: 'Create retry-marker.txt so that verification recovery is independently testable.', scan, context: { files: [{ path: 'README.md' }], relationships: [], selection: {} }, expectedFiles: ['retry-marker.txt'], verificationCommands: ['node -e "process.exit(1)"'] });
  await runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest, authorizedFileScope: ['retry-marker.txt'], verificationRequirements: ['bounded'] });
  const failed = await runtime.execute({ runtimeId: task.runtimeId, project, implementation: async ({ projectRoot }) => { await fs.writeFile(path.join(projectRoot, 'retry-marker.txt'), 'retry\n'); return { answer: 'changed', diagnostics: { exitCode: 0 } }; } });
  assert.equal(failed.state, 'FAILED');
  const oldRequestId = failed.execution.verification[0].executionId;
  const retried = await runtime.retryVerification({ runtimeId: task.runtimeId, project, verificationCommands: ['node --version'] });
  assert.equal(retried.state, 'AWAITING_USER_TEST');
  assert.equal(retried.verification.status, 'VERIFIED');
  assert.notEqual(retried.verification.requestId, oldRequestId);
  assert.equal(retried.verificationHistory.at(-1).reusable, false);
  assert.equal(retried.verificationHistory.at(-1).requestId, oldRequestId);
});
