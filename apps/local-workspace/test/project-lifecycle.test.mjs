import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { ProjectLifecycleStore } from '../src/project-lifecycle.mjs';
import { createWorkspaceServer } from '../src/server.mjs';

async function fixture(t, id = crypto.randomUUID()) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-m10-lifecycle-'));
  const repository = path.join(root, 'repo'); await fs.mkdir(repository);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = { id, name: 'Lifecycle fixture', repositoryPath: repository };
  return { root, data: path.join(root, 'data'), project, identity: await createProjectIdentity(project) };
}

test('WP10-01 persists new, continue and improve intents with stable project identity', async t => {
  for (const intent of ['new', 'continue', 'improve']) {
    const f = await fixture(t), store = new ProjectLifecycleStore(f.data, f.identity);
    const result = await store.create({ intent, objective: `${intent} objective` });
    assert.equal(result.idempotent, false); assert.equal(result.record.intent.kind, intent); assert.equal(result.record.state, 'INTENT_RECEIVED');
    assert.equal((await store.create({ intent, objective: `${intent} objective` })).idempotent, true);
  }
});

test('WP10-01 validates transitions and preserves append-only history across restart', async t => {
  const f = await fixture(t), store = new ProjectLifecycleStore(f.data, f.identity);
  await store.create({ intent: 'new', objective: 'ship a safe application' });
  for (const state of ['THINKING', 'ARCHITECTING', 'PLANNING', 'AWAITING_PLAN_REVIEW']) {
    const current = await store.read(); await store.transition({ nextState: state, expectedRevision: current.revision, evidence: [`evidence:${state}`] });
  }
  const recovered = await new ProjectLifecycleStore(f.data, f.identity).read();
  assert.equal(recovered.state, 'AWAITING_PLAN_REVIEW'); assert.equal(recovered.history.length, 5); assert.equal(recovered.revision, 5);
  await assert.rejects(() => store.transition({ nextState: 'DELIVERED', expectedRevision: recovered.revision }), /LIFECYCLE_TRANSITION_INVALID/);
});

test('WP10-01 rejects stale concurrent writers without lost updates', async t => {
  const f = await fixture(t), store = new ProjectLifecycleStore(f.data, f.identity); await store.create({ intent: 'new', objective: 'concurrent' });
  const current = await store.read();
  const results = await Promise.allSettled([
    store.transition({ nextState: 'THINKING', expectedRevision: current.revision, evidence: ['a'] }),
    store.transition({ nextState: 'THINKING', expectedRevision: current.revision, evidence: ['b'] }),
  ]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(results.filter(item => item.status === 'rejected' && /LIFECYCLE_REVISION_CONFLICT/.test(item.reason.message)).length, 1);
  assert.equal((await store.read()).history.length, 2);
});

test('WP10-01 rejects tampered and cross-project persisted records', async t => {
  const first = await fixture(t, 'project-a'), second = await fixture(t, 'project-b');
  const store = new ProjectLifecycleStore(first.data, first.identity); await store.create({ intent: 'new', objective: 'integrity' });
  const file = path.join(first.data, 'project-lifecycles', 'project-a.json'); const record = JSON.parse(await fs.readFile(file, 'utf8')); record.state = 'PLANNING'; await fs.writeFile(file, JSON.stringify(record));
  await assert.rejects(() => store.read(), /LIFECYCLE_INTEGRITY_INVALID/);
  const foreignStore = new ProjectLifecycleStore(first.data, { ...second.identity, projectId: first.identity.projectId }); await assert.rejects(() => foreignStore.read(), /LIFECYCLE_PROJECT_BINDING_MISMATCH/);
});

test('WP10-01 conflicting registration cannot replace an existing intent', async t => {
  const f = await fixture(t), store = new ProjectLifecycleStore(f.data, f.identity); await store.create({ intent: 'new', objective: 'first' });
  await assert.rejects(() => store.create({ intent: 'improve', objective: 'second' }), /LIFECYCLE_CONFLICT/);
  assert.equal((await store.read()).intent.kind, 'new');
});

test('WP10-01 exposes a project-scoped lifecycle API without enabling execution', async t => {
  const f = await fixture(t), server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address(), base = `http://127.0.0.1:${address.port}`;
  const onboard = await fetch(`${base}/api/projects/onboard`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Lifecycle API', description: '', repositoryPath: f.project.repositoryPath }) });
  assert.equal(onboard.status, 201); const project = (await onboard.json()).project;
  const created = await fetch(`${base}/api/projects/${project.id}/lifecycle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'create', intent: 'new', objective: 'API objective' }) });
  assert.equal(created.status, 201); const lifecycle = (await created.json()).lifecycle;
  const transitioned = await fetch(`${base}/api/projects/${project.id}/lifecycle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'transition', nextState: 'THINKING', expectedRevision: lifecycle.revision }) });
  assert.equal(transitioned.status, 200); assert.equal((await transitioned.json()).lifecycle.state, 'THINKING');
});

test('task check summaries distinguish missing, inconclusive, stale and failed observations from acceptance', async () => {
  const { deliveryReviewState } = await import('../src/project-lifecycle.mjs');
  const check = { requested: 'npm run test', exitCode: 0 };
  const attempt = { snapshot: 'MATCHED', outcome: 'PASSED', startOrder: 'LATEST', scope: 'WITHIN_SCOPE', commands: [check] };
  const review = attempts => deliveryReviewState({ attempts, requiredCommands: [check.requested], criterionChecks: [],
    evidence: 'AVAILABLE', decision: 'APPROVED', feedbackEligible: true });
  for (const [items, expected] of [[[], 'MISSING'], [[attempt], 'PASSED'], [[attempt, attempt], 'INCONCLUSIVE'],
    [[{ ...attempt, commands: [{ ...check, exitCode: 1 }], outcome: 'FAILED' }], 'FAILED'],
    [[{ ...attempt, snapshot: 'STALE' }], 'STALE'], [[{ ...attempt, scope: 'OUT_OF_SCOPE' }], 'INCONCLUSIVE']]) {
    const state = review(items);
    assert.equal(state.checks[0].outcome, expected);
    assert.equal(state.acceptance, 'BLOCKED');
  }
});

test('recovery actions identify the distinct blocked stage and preserve owner decisions', async () => {
  const { recoveryAction } = await import('../src/project-lifecycle.mjs');
  const codes = ['PROJECT_NOT_FOUND', 'TASK_CONTEXT_REPOSITORY_STALE', 'TASK_CONTEXT_DISCOVERY_STALE',
    'TASK_CONTEXT_REQUIREMENTS_STALE', 'TASK_CONTEXT_ARCHITECTURE_STALE', 'TASK_CONTEXT_PLANNING_STALE',
    'TASK_CONTEXT_APPROVAL_REQUIRED', 'ACCEPTANCE_BLOCKED'];
  const actions = codes.map(recoveryAction);
  assert(actions.every(Boolean));
  assert.equal(new Set(actions).size, codes.length);
  assert.match(actions[6], /owner/);
  assert.match(actions[7], /evidence/);
});
