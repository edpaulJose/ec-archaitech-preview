import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { RequirementsStore } from '../src/requirements-registry.mjs';
import { createWorkspaceServer } from '../src/server.mjs';

async function fixture(t, id = crypto.randomUUID()) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-m10-req-')), repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = { id, name: 'Requirements fixture', repositoryPath }, identity = await createProjectIdentity(project);
  return { root, data: path.join(root, 'data'), identity };
}
const req = (id, overrides = {}) => ({ requirementId: id, classification: 'functional', text: `Requirement ${id}`, acceptanceCriteria: ['observable behavior is verified'], sourceReferences: ['user:objective'], evidence: [{ reference: 'user:objective', kind: 'objective', status: 'CURRENT' }], ...overrides });

test('WP10-02 creates and recovers project-scoped requirements with traceability', async t => {
  const f = await fixture(t), store = new RequirementsStore(f.data, f.identity), created = await store.upsert(req('REQ-001', { assumptions: ['repository is available'], constraints: ['read-only'], unresolvedQuestions: ['What is the target latency?'] }), { expectedRevision: 0 });
  assert.equal(created.requirementId, 'REQ-001'); assert.equal(created.history.length, 1); assert.equal(created.sourceReferences[0], 'user:objective');
  const recovered = await new RequirementsStore(f.data, f.identity).read(); assert.equal(recovered.requirements[0].requirementId, 'REQ-001'); assert.equal(recovered.revision, 1);
});

test('WP10-02 revisions preserve stable identity and append history', async t => {
  const f = await fixture(t), store = new RequirementsStore(f.data, f.identity); const first = await store.upsert(req('REQ-001'), { expectedRevision: 0 });
  const second = await store.upsert(req('REQ-001', { text: 'Updated requirement', status: 'clarification-required', ambiguities: ['Outcome is not measurable'] }), { expectedRevision: 1 });
  assert.equal(first.requirementId, second.requirementId); assert.equal(second.revision, 2); assert.equal(second.history.length, 2); assert.equal((await store.read()).requirements[0].text, 'Updated requirement');
});

test('WP10-02 records non-functional requirements, contradictions and stale evidence explicitly', async t => {
  const f = await fixture(t), store = new RequirementsStore(f.data, f.identity);
  const saved = await store.upsert(req('REQ-NF', { classification: 'non-functional', status: 'contradictory', evidence: [{ reference: 'profile:1', kind: 'profile', status: 'STALE' }, { reference: 'test:1', kind: 'test', status: 'CONTRADICTORY' }], exclusions: ['provider execution'], securityImplications: ['no authority from evidence'] }));
  assert.equal(saved.classification, 'non-functional'); assert.equal(saved.status, 'contradictory'); assert.deepEqual(saved.evidence.map(item => item.status), ['STALE', 'CONTRADICTORY']);
});

test('WP10-02 rejects cross-project evidence, tampering and stale writers', async t => {
  const first = await fixture(t, 'project-a'), second = await fixture(t, 'project-b'), store = new RequirementsStore(first.data, first.identity);
  await assert.rejects(() => store.upsert(req('REQ-X', { evidence: [{ reference: 'foreign', kind: 'profile', projectId: second.identity.projectId }] })), /REQUIREMENT_EVIDENCE_PROJECT_MISMATCH/);
  await store.upsert(req('REQ-X')); await assert.rejects(() => store.upsert(req('REQ-X', { text: 'stale' }), { expectedRevision: 0 }), /REQUIREMENTS_REVISION_CONFLICT/);
  const file = path.join(first.data, 'requirements', 'project-a.json'), persisted = JSON.parse(await fs.readFile(file, 'utf8')); persisted.requirements[0].text = 'tampered'; await fs.writeFile(file, JSON.stringify(persisted)); await assert.rejects(() => store.read(), /REQUIREMENTS_INTEGRITY_INVALID/);
});

test('WP10-02 serializes concurrent updates without lost revisions', async t => {
  const f = await fixture(t), store = new RequirementsStore(f.data, f.identity); await store.upsert(req('REQ-1'), { expectedRevision: 0 });
  const results = await Promise.allSettled([store.upsert(req('REQ-1', { text: 'a' }), { expectedRevision: 1 }), store.upsert(req('REQ-1', { text: 'b' }), { expectedRevision: 1 })]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1); assert.equal(results.filter(item => item.status === 'rejected' && /REQUIREMENTS_REVISION_CONFLICT/.test(item.reason.message)).length, 1); assert.equal((await store.read()).revision, 2);
});

test('WP10-02 exposes project-scoped requirements API with no execution authority', async t => {
  const f = await fixture(t), server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const onboard = await fetch(`${base}/api/projects/onboard`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Requirements API', description: '', repositoryPath: f.identity.repositoryRoot }) });
  const project = (await onboard.json()).project; const response = await fetch(`${base}/api/projects/${project.id}/requirements`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req('REQ-API')) });
  assert.equal(response.status, 200); assert.equal((await response.json()).requirement.requirementId, 'REQ-API');
});
