import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { DeliveryFeedbackStore } from '../src/delivery-feedback-contracts.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-delivery-'));
  const repositoryRoot = path.join(root, 'repo'); await fs.mkdir(repositoryRoot, { recursive: true });
  const project = { id: 'project-delivery', name: 'Delivery fixture', repositoryPath: repositoryRoot };
  const identity = await createProjectIdentity(project); const dataDirectory = path.join(root, 'data');
  t.after(() => fs.rm(root, { recursive: true, force: true })); return { root, repositoryRoot, dataDirectory, project, identity };
}
const delivery = (overrides = {}) => ({ deliveryId: 'delivery-1', planRevision: '1', planDigest: 'a'.repeat(64), implementationSnapshot: { snapshotId: 'snapshot-1' }, verificationResults: [{ status: 'passed', evidence: ['verification:1'] }], scopeComplianceEvidence: ['scope:1'], startupInstructions: ['npm start'], knownLimitations: ['provider disabled'], unresolvedIssues: [], artifactReferences: ['artifact:1'], status: 'READY_FOR_USER_TESTING', evidence: [{ reference: 'verification:1', kind: 'verification', status: 'CURRENT' }], ...overrides });
const feedback = (overrides = {}) => ({ feedbackId: 'feedback-1', deliveryId: 'delivery-1', actorReference: 'user:test', observedBehavior: 'The page loads', expectedBehavior: 'The page loads quickly', classification: 'CLARIFICATION', evidence: [{ reference: 'test-session:1', kind: 'user-test', status: 'CURRENT' }], ...overrides });

test('delivery and feedback contracts persist, validate and recover', async t => {
  const f = await fixture(t); const store = new DeliveryFeedbackStore(f.dataDirectory, f.identity);
  const published = await store.publishDelivery(delivery());
  assert.equal(published.projectId, f.project.id); assert.equal(published.status, 'READY_FOR_USER_TESTING');
  const first = await store.appendFeedback(feedback()); assert.equal(first.idempotent, false);
  const replay = await store.appendFeedback(first.record); assert.equal(replay.idempotent, true);
  const recovered = await new DeliveryFeedbackStore(f.dataDirectory, f.identity).read();
  assert.equal(recovered.deliveries.length, 1); assert.equal(recovered.feedback.length, 1);
  assert.equal(recovered.feedback[0].proposedPlanRevision, null);
});

test('delivery contracts reject tampering, stale revisions and cross-project substitution', async t => {
  const f = await fixture(t); const store = new DeliveryFeedbackStore(f.dataDirectory, f.identity); await store.publishDelivery(delivery());
  await assert.rejects(() => store.publishDelivery(delivery({ status: 'DELIVERED' }), { expectedRevision: 0 }), /DELIVERY_REVISION_CONFLICT/);
  const file = path.join(f.dataDirectory, 'delivery-feedback', `${f.project.id}.json`); const record = JSON.parse(await fs.readFile(file, 'utf8')); record.deliveries[0].status = 'DELIVERED'; await fs.writeFile(file, JSON.stringify(record));
  await assert.rejects(() => store.read(), /DELIVERY_STORE_INTEGRITY_INVALID/);
  await fs.mkdir(path.join(f.root, 'other'), { recursive: true });
  const otherIdentity = await createProjectIdentity({ id: 'other', name: 'Other', repositoryPath: path.join(f.root, 'other') });
  await fs.mkdir(path.join(f.dataDirectory, 'delivery-feedback'), { recursive: true });
  await fs.copyFile(file, path.join(f.dataDirectory, 'delivery-feedback', 'other.json'));
  await assert.rejects(() => new DeliveryFeedbackStore(f.dataDirectory, otherIdentity).read(), /DELIVERY_PROJECT_BINDING_MISMATCH/);
});

test('delivery feedback remains contract-only and rejects unknown persisted fields', async t => {
  const f = await fixture(t); const store = new DeliveryFeedbackStore(f.dataDirectory, f.identity); await store.publishDelivery(delivery());
  const file = path.join(f.dataDirectory, 'delivery-feedback', `${f.project.id}.json`); const record = JSON.parse(await fs.readFile(file, 'utf8')); record.deliveries[0].executionAuthorization = 'granted'; await fs.writeFile(file, JSON.stringify(record));
  await assert.rejects(() => store.read(), /DELIVERY_STORE_INTEGRITY_INVALID/);
});

test('review feedback survives restart and binds retries to the original task and observations', async t => {
  const f = await fixture(t);
  const store = new DeliveryFeedbackStore(f.dataDirectory, f.identity);
  const review = { projectId: f.project.id, profileDigest: 'c'.repeat(64), planId: 'plan', planRevision: 1, planDigest: 'a'.repeat(64),
    taskId: 'validation', requirementIds: ['r1'], reviewDigest: 'b'.repeat(64), attempts: [], feedbackEligible: true, decision: 'APPROVED' };
  const input = { profileDigest: 'c'.repeat(64), requestId: '180e1b10-c5cb-4f04-8d5c-e682f6052500', reviewDigest: review.reviewDigest,
    requirementId: 'r1', observedBehavior: 'Blank name accepted', expectedBehavior: 'Reject a blank name' };
  const save = value => store.recordReviewFeedback(value, 'local-test', async () => review);
  const results = await Promise.all([save(input), save(input)]);
  assert.deepEqual(results.map(r => r.idempotent).sort(), [false, true]);
  await assert.rejects(save({ ...input, expectedBehavior: 'Different correction' }), /REPLAY_CONFLICT/);
  await assert.rejects(save({ ...input, requirementId: 'foreign' }), /BINDING_INVALID/);
  await assert.rejects(save({ ...input, requestId: '180e1b10-c5cb-4f04-8d5c-e682f6052501', reviewDigest: 'd'.repeat(64) }), /REVIEW_STALE/);
  review.feedbackEligible = false;
  await assert.rejects(save({ ...input, requestId: '180e1b10-c5cb-4f04-8d5c-e682f6052502' }), /REVIEW_STALE/);
  const recovered = await new DeliveryFeedbackStore(f.dataDirectory, f.identity).read();
  assert.equal(recovered.feedback.length, 1);
  assert.equal(recovered.feedback[0].evidence.find(item => item.kind === 'plan').digest, review.planDigest);
  assert.equal(recovered.deliveries.length, 0);
});

test('an interrupted writer releases ownership and cannot publish a partial request', { timeout: 10000 }, async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const f = await fixture(t);
  const moduleUrl = new URL('../src/delivery-feedback-contracts.mjs', import.meta.url);
  const input = { profileDigest: 'c'.repeat(64), requestId: '180e1b10-c5cb-4f04-8d5c-e682f6052500', reviewDigest: 'a'.repeat(64),
    requirementId: 'r1', observedBehavior: 'Missing check', expectedBehavior: 'Verify input' };
  const worker = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DeliveryFeedbackStore } from ${JSON.stringify(moduleUrl.href)};
    const store = new DeliveryFeedbackStore(...JSON.parse(process.argv[1]));
    await store.recordReviewFeedback(JSON.parse(process.argv[2]), 'fixture', async () => {
      process.send('locked');
      await new Promise(() => setInterval(() => {}, 1000));
    });`, JSON.stringify([f.dataDirectory, f.identity]), JSON.stringify(input)], { stdio: ['ignore','ignore','inherit','ipc'] });
  t.after(() => worker.kill());
  assert.deepEqual(await once(worker, 'message'), ['locked', undefined]);
  const exit = once(worker, 'exit');
  worker.kill('SIGKILL'); await exit;
  const store = new DeliveryFeedbackStore(f.dataDirectory, f.identity);
  assert.equal((await store.read()).revision, 0);
  await store.publishDelivery(delivery());
  assert.equal((await store.read()).revision, 1);
  const lock = path.join(f.dataDirectory, 'delivery-feedback', f.project.id + '.json.lock');
  await fs.writeFile(lock, 'legacy writer');
  await assert.rejects(store.publishDelivery(delivery()), /DELIVERY_STORE_BUSY/);
  assert.equal(await fs.readFile(lock, 'utf8'), 'legacy writer');
});

test('redelivery retains old versions and rejects concurrent replacement', async t => {
  const f = await fixture(t);
  const store = new DeliveryFeedbackStore(f.dataDirectory, f.identity);
  const initial = await store.publishDelivery(delivery());
  const attempts = await Promise.allSettled([1, 2].map(i =>
    store.publishDelivery(delivery({ planRevision: String(i + 1) }), { expectedRevision: 1 })));
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
  const state = await new DeliveryFeedbackStore(f.dataDirectory, f.identity).read();
  assert.deepEqual(state.deliveries[0], initial);
  assert.deepEqual(state.deliveries.map(item => item.deliveryRevision), [1, 2]);
});

test('manual observations survive restart without authority and reject stale or conflicting writes', async t => {
  const f = await fixture(t);
  const store = new DeliveryFeedbackStore(f.dataDirectory, f.identity);
  const input = { requestId: crypto.randomUUID(), profileDigest: 'a'.repeat(64),
    reviewDigest: 'b'.repeat(64), outcome: 'PASSED', observedBehavior: 'Started the app and saw the greeting' };
  const read = async () => ({ projectId: f.project.id, planId: 'plan', planRevision: 1, planDigest: 'd'.repeat(64),
    taskId: 'check', decision: 'APPROVED', feedbackEligible: true, profileDigest: input.profileDigest, reviewDigest: input.reviewDigest });
  const save = overrides => store.recordUserTest({ ...input, ...overrides }, 'local', read);
  await assert.rejects(save({ approval: true }), /FIELDS_INVALID/);
  await assert.rejects(save({ profileDigest: 'c'.repeat(64) }), /REVIEW_STALE/);
  const saved = await save({});
  assert.equal(saved.record.assurance, 'USER_REPORTED');
  assert.deepEqual((await save({})).record, saved.record);
  await assert.rejects(save({ outcome: 'FAILED' }), /REPLAY_CONFLICT/);
  const state = await new DeliveryFeedbackStore(f.dataDirectory, f.identity).read();
  assert.deepEqual(state.userTests, [saved.record]);
  assert.deepEqual(state.deliveries, []);
});

test('reassessment is exclusive, recoverable and rechecked before durable publication', async t => {
  const f = await fixture(t);
  const store = new DeliveryFeedbackStore(f.dataDirectory, f.identity);
  const original = { profileDigest: 'c'.repeat(64), reviewDigest: 'b'.repeat(64), requirementId: 'r1',
    requestId: '180e1b10-c5cb-4f04-8d5c-e682f6052500', observedBehavior: 'Duplicate alerts', expectedBehavior: 'One alert per event' };
  const review = { ...original, projectId: f.project.id, planId: 'orders', planRevision: 2,
    planDigest: 'a'.repeat(64), taskId: 'events', requirementIds: ['r1'], attempts: [], decision: 'APPROVED', feedbackEligible: true };
  const write = (input, load = async () => review) => store.recordReviewFeedback(input, 'local', load);
  const first = await write(original);
  const next = { ...original, requestId: original.requestId.replace(/0$/, '1'), reassesses: original.requestId,
    observedBehavior: 'Still happens after a retry', profileDigest: 'd'.repeat(64) };
  review.profileDigest = next.profileDigest;
  review.feedback = [{ requestId: original.requestId, current: false, followUps: [], requirementId: 'r1',
    feedbackDigest: first.record.feedbackDigest }];
  let reads = 0;
  await assert.rejects(write(next, async () => ++reads === 1 ? review : { ...review, profileDigest: null }), /FEEDBACK_REVIEW_STALE/);
  assert.equal((await store.read()).feedback.length, 1);
  await assert.rejects(write(next, async () => { if (++reads === 4) throw Error('interrupted'); return review; }), /interrupted/);
  assert.equal((await store.read()).feedback.length, 1);
  const results = await Promise.all([write(next), write(next)]);
  assert.deepEqual(results.map(r => r.idempotent).sort(), [false, true]);
  await assert.rejects(write({ ...next, requestId: next.requestId.replace(/1$/, '2') }), /FEEDBACK_REPLAY_CONFLICT/);
  await assert.rejects(write({ ...next, expectedBehavior: 'Conflicting request' }), /FEEDBACK_REPLAY_CONFLICT/);
  const saved = await new DeliveryFeedbackStore(f.dataDirectory, f.identity).read();
  assert.equal(saved.feedback.length, 2);
  assert.deepEqual(saved.feedback[0], first.record);
  assert.equal(saved.feedback[1].evidence.find(item => item.kind === 'reassesses').digest, first.record.feedbackDigest);
});
