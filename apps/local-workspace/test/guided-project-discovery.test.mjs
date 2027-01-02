import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildAdaptiveDiscoveryQuestions, createDiscoveryScanIdentity, GuidedProjectDiscoveryStore, summarizeRepositoryInvestigation } from '../src/guided-project-discovery.mjs';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createWorkspaceServer } from '../src/server.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-guided-discovery-'));
  const repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = { id: crypto.randomUUID(), name: 'Disposable application', repositoryPath, lastScanAt: '2026-12-04T10:00:00.000Z' };
  const identity = await createProjectIdentity(project);
  const scan = { files: ['package.json', 'src/app.js', 'test/app.test.js'], totalFilesObserved: 3, technologies: { languages: [{ name: 'JavaScript' }], frameworks: ['Node.js'] }, git: { head: 'a'.repeat(40), branch: 'main', dirty: false }, scripts: ['test'] };
  const context = { files: [{ path: 'src/app.js', content: 'export function main() {}', relevance: 40, truncated: false }], relationships: [], selection: { omittedRelevant: [] } };
  const investigation = summarizeRepositoryInvestigation({ projectIdentity: identity, project, scan, scanAt: project.lastScanAt, context });
  return { root, data: path.join(root, 'data'), project, identity, scan, context, investigation };
}

test('adaptive questioning is concise for simple objectives and deeper for material complex dimensions', () => {
  assert.equal(buildAdaptiveDiscoveryQuestions('Rename the submit button to Save').length, 0);
  const questions = buildAdaptiveDiscoveryQuestions('Add role-based access, payment integration, data retention and export support');
  assert(questions.length >= 3);
  assert(questions.some(item => item.dimension === 'security'));
  assert(questions.some(item => item.dimension === 'data-and-integrations'));
});

test('investigation binds project, repository scan and bounded source evidence', async t => {
  const f = await fixture(t);
  assert.equal(f.investigation.projectId, f.project.id);
  assert.equal(f.investigation.canonicalRepositoryRoot, f.identity.repositoryRoot);
  assert.equal(f.investigation.observed.relevantFiles[0].path, 'src/app.js');
  assert.match(f.investigation.observed.relevantFiles[0].digest, /^[a-f0-9]{64}$/);
  assert.notEqual(f.investigation.scanIdentity, createDiscoveryScanIdentity({ projectIdentity: f.identity, project: f.project, scan: f.scan, scanAt: '2026-12-05T10:00:00.000Z', context: f.context }));
  assert.throws(() => createDiscoveryScanIdentity({ projectIdentity: f.identity, project: { ...f.project, id: 'other' }, scan: f.scan, scanAt: f.project.lastScanAt, context: f.context }), /DISCOVERY_SCAN_REQUIRED/);
});

test('project-bound discovery persists answers and deferred assumptions across fresh store reads', async t => {
  const f = await fixture(t), store = new GuidedProjectDiscoveryStore(f.data, f.identity);
  const questions = buildAdaptiveDiscoveryQuestions('Add role-based access and payment integration');
  const { session } = await store.begin({ intent: 'improve', objective: 'Add role-based access and payment integration', investigation: f.investigation, questions, expectedRevision: 0 });
  let snapshot = await store.read();
  for (const [index, item] of questions.entries()) {
    const result = await store.answer({ sessionId: session.sessionId, questionId: item.questionId, response: index === 0 ? 'Owners manage billing; members can view invoices.' : '', defer: index > 0, expectedRevision: snapshot.revision });
    snapshot = result.record;
  }
  const recovered = await new GuidedProjectDiscoveryStore(f.data, f.identity).read();
  const current = recovered.sessions.at(-1);
  assert.equal(current.status, 'REQUIREMENTS_REVIEW');
  assert.equal(current.responses[0].response, 'Owners manage billing; members can view invoices.');
  assert(current.responses.some(item => item.resolution === 'deferred'));
  await assert.rejects(() => new GuidedProjectDiscoveryStore(f.data, { ...f.identity, identityDigest: '0'.repeat(64) }).read(), /DISCOVERY_PROJECT_BINDING_MISMATCH/);
});

test('discovery rejects stale writers, requires requirement binding before confirmation, and detects tampering', async t => {
  const f = await fixture(t), store = new GuidedProjectDiscoveryStore(f.data, f.identity);
  const { session } = await store.begin({ intent: 'continue', objective: 'Rename the submit button to Save', investigation: f.investigation, questions: [], expectedRevision: 0 });
  await assert.rejects(() => store.setRequirements({ sessionId: session.sessionId, requirementIds: ['R-1'], requirementsRevision: 1, expectedRevision: 0 }), /DISCOVERY_REVISION_CONFLICT/);
  const reviewed = await store.setRequirements({ sessionId: session.sessionId, requirementIds: ['R-1'], requirementsRevision: 1, expectedRevision: 1 });
  await assert.rejects(() => store.confirm({ sessionId: session.sessionId, requirementsRevision: 2, scanIdentity: f.investigation.scanIdentity, expectedRevision: reviewed.record.revision }), /DISCOVERY_CONFIRMATION_INVALID/);
  const confirmed = await store.confirm({ sessionId: session.sessionId, requirementsRevision: 1, scanIdentity: f.investigation.scanIdentity, expectedRevision: reviewed.record.revision });
  assert.equal(confirmed.session.status, 'CONFIRMED');
  const file = path.join(f.data, 'guided-discovery', `${f.project.id}.json`), record = JSON.parse(await fs.readFile(file, 'utf8'));
  record.sessions[0].objective = 'tampered'; await fs.writeFile(file, JSON.stringify(record));
  await assert.rejects(() => store.read(), /DISCOVERY_INTEGRITY_INVALID/);
});

test('concurrent discovery updates accept one writer for the same revision', async t => {
  const f = await fixture(t), store = new GuidedProjectDiscoveryStore(f.data, f.identity), questions = buildAdaptiveDiscoveryQuestions('Improve the app');
  const { session } = await store.begin({ intent: 'improve', objective: 'Improve the app', investigation: f.investigation, questions, expectedRevision: 0 });
  const results = await Promise.allSettled(['A', 'B'].map(response => store.answer({ sessionId: session.sessionId, questionId: questions[0].questionId, response, expectedRevision: 1 })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected' && result.reason.code === 'DISCOVERY_REVISION_CONFLICT').length, 1);
});

test('HTTP guided flow confirms traceable requirements before creating a separate proposed plan', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.project.repositoryPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(f.project.repositoryPath, 'src', 'payment.js'), 'export function chargeInvoice() { return null; }\n');
  await fs.writeFile(path.join(f.project.repositoryPath, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  let server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let base = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body) => { const response = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const onboard = await post('/api/projects/onboard', { name: 'Disposable guided product', repositoryPath: f.project.repositoryPath });
  assert.equal(onboard.status, 201); const project = onboard.body.project, prefix = `/api/projects/${project.id}`;
  const blocked = await post(`${prefix}/engineering/plan/register`, { objective: 'Add payment and role access', expectedScanAt: project.lastScanAt, expectedRevision: 0 });
  assert.equal(blocked.status, 409);
  let current = await fetch(`${base}${prefix}/guided-discovery`).then(response => response.json());
  const started = await post(`${prefix}/guided-discovery`, { intent: 'improve', objective: 'Add payment integration and role-based access', expectedRevision: current.discovery.revision });
  assert.equal(started.status, 201); let session = started.body.session; current = started.body.discovery;
  assert(session.investigation.observed.relevantFiles.some(file => file.path === 'src/payment.js'));
  assert(session.questions.length >= 3);
  for (const [index, item] of session.questions.entries()) {
    const answered = await post(`${prefix}/guided-discovery/${session.sessionId}/answer`, { questionId: item.questionId, response: index === 0 ? 'Owners may charge; members may view invoices.' : '', defer: index > 0, expectedRevision: current.revision });
    assert.equal(answered.status, 200); current = answered.body.discovery; session = answered.body.session;
  }
  const currentRequirements = await fetch(`${base}${prefix}/requirements`).then(response => response.json());
  const drafted = await post(`${prefix}/guided-discovery/${session.sessionId}/requirements`, { expectedRevision: current.revision, expectedRequirementsRevision: currentRequirements.requirements.revision });
  assert.equal(drafted.status, 200, JSON.stringify(drafted.body)); current = drafted.body.discovery; session = drafted.body.session;
  assert.equal(drafted.body.requirements.requirements.length, 2);
  assert(drafted.body.requirements.requirements.every(item => item.status === 'proposed' && item.evidence.length));
  assert(session.assumptions.length >= 1);
  const confirmed = await post(`${prefix}/guided-discovery/${session.sessionId}/confirm`, { requirementsRevision: session.requirementsRevision, expectedRevision: current.revision });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body)); assert.equal(confirmed.body.session.status, 'CONFIRMED');
  assert.equal(confirmed.body.planApproval, 'NOT_APPROVED'); assert.equal(confirmed.body.executionAuthorization, 'NOT_GRANTED');
  const registered = await post(`${prefix}/engineering/plan/register`, { objective: session.objective, expectedScanAt: project.lastScanAt, expectedRevision: 0, discoverySessionId: session.sessionId, confirmedRequirementsRevision: confirmed.body.session.confirmedRequirementsRevision });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  assert.deepEqual(registered.body.plan.requirementIds, session.requirementIds);
  assert.equal(registered.body.plan.planStatus, 'proposed'); assert.equal(registered.body.plan.executionAuthorization, 'not-granted');
  assert(registered.body.plan.verificationRequirements.includes('npm run test'));
  let recoveredWorkspace = await fetch(`${base}${prefix}/workspace`).then(response => response.json());
  assert.equal(recoveredWorkspace.workspace.planning.discovery.record.sessions.at(-1).status, 'CONFIRMED');
  assert.equal(recoveredWorkspace.workspace.planning.plans.record.plans.length, 1);
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  recoveredWorkspace = await fetch(`${base}${prefix}/workspace`).then(response => response.json());
  assert.equal(recoveredWorkspace.workspace.planning.discovery.record.sessions.at(-1).sessionId, session.sessionId);
  assert.equal(recoveredWorkspace.workspace.planning.plans.record.plans[0].planDigest, registered.body.plan.planDigest);
});

test('notification and validation discovery asks focused decisions without inventing outcomes or error conventions', () => {
  const notifications=buildAdaptiveDiscoveryQuestions('Add account change notifications');
  assert(notifications.some(q=>q.dimension==='notification-behavior'&&/trigger/.test(q.text)));
  assert(notifications.some(q=>q.dimension==='verification'));
  assert.equal(new Set(notifications.map(q=>q.questionId)).size,notifications.length);
  const input=buildAdaptiveDiscoveryQuestions('Trim whitespace and reject blank input names');assert(input.some(q=>q.dimension==='input-validation'));
  assert(!input.some(q=>q.text.includes('Name must not be empty')));
});

test('improvement discovery persists project-specific feedback provenance and rejects substituted links', async t => {
  const f = await fixture(t);
  const { DeliveryFeedbackStore } = await import('../src/delivery-feedback-contracts.mjs');
  const feedback = new DeliveryFeedbackStore(f.data, f.identity);
  const requestId = crypto.randomUUID();
  const input = { requestId, profileDigest: 'a'.repeat(64), reviewDigest: 'b'.repeat(64), requirementId: 'r1',
    classification: 'CLARIFICATION', observedBehavior: 'Label unclear', expectedBehavior: 'Label states unit' };
  const saved = await feedback.recordReviewFeedback(input, 'local', async () => ({
    projectId: f.project.id, requirementIds: ['r1'], taskId: 'task', planId: 'plan', planRevision: 1,
    planDigest: 'c'.repeat(64), attempts: [], decision: 'APPROVED', feedbackEligible: true,
    profileDigest: input.profileDigest, reviewDigest: input.reviewDigest }));
  const store = new GuidedProjectDiscoveryStore(f.data, f.identity);
  const args = { intent: 'improve', objective: 'Clarify units', investigation: f.investigation,
    questions: [], expectedRevision: 0, feedbackId: requestId };
  await assert.rejects(store.begin({ ...args, feedbackId: crypto.randomUUID() }), /DISCOVERY_SESSION_INVALID/);
  await assert.rejects(store.begin({ ...args, intent: 'new' }), /DISCOVERY_SESSION_INVALID/);
  const started = await store.begin(args);
  assert.equal(started.session.correction.feedbackDigest, saved.record.feedbackDigest);
  assert.equal((await store.begin(args)).idempotent, true);
  const reopened = await new GuidedProjectDiscoveryStore(f.data, f.identity).read();
  assert.deepEqual(reopened.sessions[0].correction, started.session.correction);
  assert.equal(reopened.sessions[0].status, 'REQUIREMENTS_REVIEW');
});

test('clarification covers equivalent event language without treating unrelated reports as alerts', () => {
  const dimensions = text => buildAdaptiveDiscoveryQuestions(text).map(q => q.dimension);
  const targets = ['Show notifications for order status changes', 'Show an in-app inbox for order status changes',
    'Display alerts for inventory arriving at warehouses', 'Notify subscribers about each new invoice'];
  for (const text of targets) assert.deepEqual(dimensions(text), dimensions(targets[0]));
  assert(!dimensions('Notify the buyer in-app when an order ships').includes('notification-behavior'));
  assert(!dimensions('Export a monthly report of settled invoices').includes('notification-behavior'));
  assert(dimensions('Reject invalid input on the transfer form').includes('input-validation'));
});

test('correction criteria preserve prior criteria without leaking provenance or repeating evidence', async () => {
  const { correctionCriteria } = await import('../src/guided-project-discovery.mjs');
  const changed = correctionCriteria({ text: 'Show an alert.', acceptanceCriteria: ['One per event.'] },
    { objective: 'Show the unread count.\nObserved: incorrect count\nFollow up on feedback private-id',
      questions: [{ resolution: 'answered', response: 'One per event' }, { resolution: 'deferred', response: 'Q' }] });
  assert.deepEqual(changed.acceptanceCriteria, ['One per event.', 'Show the unread count.']);
  assert.equal(changed.text, 'Show an alert.\nShow the unread count.');
});
