import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { RequirementsStore } from '../src/requirements-registry.mjs';
import { refreshRepositoryUnderstanding } from '../src/profile-composition.mjs';
import { scanRepository, collectAssistantSourceContext } from '../src/scanner.mjs';
import { GuidedProjectDiscoveryStore, summarizeRepositoryInvestigation } from '../src/guided-project-discovery.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { ArchitectureDecisionStore, composeArchitectureDecision, readArchitectureContext, architectureDecisionValidity } from '../src/architecture-decisions.mjs';
import { createWorkspaceServer } from '../src/server.mjs';

async function fixture(t, id = crypto.randomUUID()) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-m10-arch-')), repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath); t.after(() => fs.rm(root, { recursive: true, force: true })); const project = { id, name: 'Architecture fixture', repositoryPath }; const data = path.join(root, 'data'), identity = await createProjectIdentity(project); const confirmed = await confirmArchitectureFixture(data, identity); return { root, data, identity, ...confirmed }; }
const alternatives = () => [{ id: 'option-a', description: 'Modular service', approach: 'Use modules', evidence: ['repository:app.js'], affectedComponents: ['api'], scores: { security: 'strong', reliability: 'moderate' } }, { id: 'option-b', description: 'Monolith', approach: 'Use one process', evidence: ['repository:app.js'], affectedComponents: ['api'], scores: { security: 'moderate', reliability: 'strong' } }];
const decision = (id = 'DEC-001', overrides = {}) => ({ decisionId: id, objective: 'Choose an architecture', requirementIds: ['REQ-001'], alternatives: alternatives(), selectedAlternativeId: 'option-a', evidence: [{ reference: 'user:objective', kind: 'objective', status: 'CURRENT' }], rationale: 'Security evidence favors option A', tradeoffs: ['More modules'], technologyDecisions: ['Node.js'], integrationDecisions: ['HTTP API'], considerations: { security: 'strong', performance: 'unknown', reliability: 'moderate', scalability: 'unknown' }, ...overrides });

test('WP10-03 persists alternatives, rationale, traceability and recovery', async t => { const f = await fixture(t), store = new ArchitectureDecisionStore(f.data, f.identity), saved = await store.upsert(decision('DEC-001', { evidence: f.evidence }), { expectedRevision: 0 }); assert.equal(saved.alternatives.length, 2); assert.equal(saved.authority, 'recommendation-only'); const recovered = await new ArchitectureDecisionStore(f.data, f.identity).read(); assert.equal(recovered.decisions[0].requirementIds[0], 'REQ-001'); });
test('WP10-03 revisions and supersession preserve decision history', async t => { const f = await fixture(t), store = new ArchitectureDecisionStore(f.data, f.identity); const first = await store.upsert(decision('DEC-001', { evidence: f.evidence }), { expectedRevision: 0 }); const second = await store.upsert(decision('DEC-001', { evidence: f.evidence, rationale: 'Revised trade-off', supersedes: 'DEC-000' }), { expectedRevision: 1 }); assert.equal(first.decisionId, second.decisionId); assert.equal(second.revision, 2); assert.equal(second.history.length, 2); });
test('WP10-03 preserves stale and contradictory evidence explicitly', async t => { const f = await fixture(t), store = new ArchitectureDecisionStore(f.data, f.identity); const stale = composeArchitectureDecision(decision('DEC-STALE', { alternatives: alternatives().map(item => ({ ...item, evidence: ['user:objective'] })), evidence: [{ reference: 'profile:1', kind: 'profile', status: 'STALE' }] }), f.identity); assert.equal(stale.status, 'stale'); const conflict = composeArchitectureDecision(decision('DEC-CONFLICT', { alternatives: alternatives().map(item => ({ ...item, evidence: ['user:objective'] })), evidence: [{ reference: 'a', kind: 'graph', status: 'CONTRADICTORY' }] }), f.identity); assert.equal(conflict.status, 'contradictory'); });
test('WP10-03 rejects cross-project evidence, tampering and stale writers', async t => { const f = await fixture(t, 'project-a'), foreign = await fixture(t, 'project-b'), store = new ArchitectureDecisionStore(f.data, f.identity); await assert.rejects(() => store.upsert(decision('DEC-X', { evidence: [{ reference: 'foreign', kind: 'graph', status: 'CURRENT', projectId: foreign.identity.projectId }] })), /ARCHITECTURE_EVIDENCE_PROJECT_MISMATCH/); await store.upsert(decision('DEC-X', { evidence: f.evidence }), { expectedRevision: 0 }); await assert.rejects(() => store.upsert(decision('DEC-X', { evidence: f.evidence, rationale: 'stale' }), { expectedRevision: 0 }), /ARCHITECTURE_REVISION_CONFLICT/); const file = path.join(f.data, 'architecture-decisions', 'project-a.json'), persisted = JSON.parse(await fs.readFile(file, 'utf8')); persisted.decisions[0].rationale = 'tampered'; await fs.writeFile(file, JSON.stringify(persisted)); await assert.rejects(() => store.read(), /ARCHITECTURE_REGISTRY_INTEGRITY_INVALID/); });
test('WP10-03 serializes concurrent decision updates', async t => { const f = await fixture(t), store = new ArchitectureDecisionStore(f.data, f.identity); await store.upsert(decision('DEC-001', { evidence: f.evidence }), { expectedRevision: 0 }); const results = await Promise.allSettled([store.upsert(decision('DEC-001', { evidence: f.evidence, rationale: 'a' }), { expectedRevision: 1 }), store.upsert(decision('DEC-001', { evidence: f.evidence, rationale: 'b' }), { expectedRevision: 1 })]); assert.equal(results.filter(item => item.status === 'fulfilled').length, 1); assert.equal(results.filter(item => item.status === 'rejected' && /ARCHITECTURE_REVISION_CONFLICT/.test(item.reason.message)).length, 1); });
test('WP10-03 exposes project-scoped architecture decisions API', async t => { const f = await fixture(t), server = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'disabled' } }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve))); const base = `http://127.0.0.1:${server.address().port}`; const onboard = await fetch(`${base}/api/projects/onboard`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Architecture API', description: '', repositoryPath: f.identity.repositoryRoot }) }); const project = (await onboard.json()).project; const apiIdentity = await createProjectIdentity(project); const confirmed = await confirmArchitectureFixture(f.data, apiIdentity); const response = await fetch(`${base}/api/projects/${project.id}/architecture-decisions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(decision('DEC-API', { evidence: confirmed.evidence })) }); assert.equal(response.status, 200); assert.equal((await response.json()).decision.decisionId, 'DEC-API'); });

// A disposable confirmation uses the same atomic requirements/discovery contract
// as the local human workflow; repository observations come from the real parser pipeline.
async function confirmArchitectureFixture(data, identity, requirementId = 'REQ-001') {
  const repo = identity.repositoryRoot;
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'architecture-fixture', scripts: { test: 'node --test' } }));
  await fs.writeFile(path.join(repo, 'app.js'), 'export const application = "fixture";\n');
  for (const args of [['init'], ['add', 'package.json', 'app.js'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Disposable baseline']]) {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); if (args.includes('commit') && result.status === 1 && result.stdout.includes('nothing to commit')) continue; assert.equal(result.status, 0, result.stderr);
  }
  assert.equal((await refreshRepositoryUnderstanding({ dataDirectory: data, projectIdentity: identity })).status, 'CURRENT');
  const scan = await scanRepository(repo), scanAt = new Date().toISOString();
  const context = await collectAssistantSourceContext(repo, scan, { question: 'Choose an application architecture' });
  const investigation = summarizeRepositoryInvestigation({ projectIdentity: identity, project: { id: identity.projectId, repositoryPath: repo }, scan, scanAt, context });
  const discovery = new GuidedProjectDiscoveryStore(data, identity), requirements = new RequirementsStore(data, identity);
  const begun = await discovery.begin({ objective: 'Choose an application architecture', intent: 'improve', investigation, questions: [], expectedRevision: 0 });
  const current = await requirements.read();
  const evidence = [{ reference: 'user:objective', kind: 'user-objective', digest: begun.session.objectiveDigest, status: 'CURRENT' },
    { reference: 'repository:app.js', kind: 'repository-source', digest: crypto.createHash('sha256').update(await fs.readFile(path.join(repo, 'app.js'))).digest('hex'), status: 'CURRENT' }];
  const published = await requirements.reviseWithDiscovery({ sessionId: begun.session.sessionId,
    expectedRevision: current.revision, expectedDigest: current.integrityDigest,
    expectedDiscoveryRevision: begun.record.revision, expectedDiscoveryDigest: begun.record.integrityDigest,
    requirements: [requirementId, `${requirementId}-QUALITY`].map((id, index) => ({ requirementId: id,
      classification: index ? 'non-functional' : 'functional', text: index ? 'Preserve existing behavior' : 'Provide governed planning',
      status: 'proposed', acceptanceCriteria: ['Plan is reviewable'], sourceReferences: ['user:objective', 'repository:app.js'], evidence, unresolvedQuestions: [] })) });
  await requirements.confirmLocalWithDiscovery({ sessionId: begun.session.sessionId,
    expectedRevision: published.registry.revision, expectedDiscoveryRevision: published.discovery.revision });
  return { evidence, sessionId: begun.session.sessionId };
}

test('qualified ADR rejects unknown requirements, invented observations and caller freshness claims', async t => {
  const f = await fixture(t), store = new ArchitectureDecisionStore(f.data, f.identity);
  for (const status of ['CURRENT', 'UNVERIFIED']) {
    await assert.rejects(store.upsert(decision('invalid', { requirementIds: ['DOES-NOT-EXIST'], evidence: [{ reference: 'context:imaginary.js', kind: 'repository-source', status }] })), /ARCHITECTURE_REQUIREMENT_REFERENCE_INVALID/);
    await assert.rejects(store.upsert(decision('invalid', { evidence: [{ reference: 'repository:imaginary.js', kind: 'repository-source', digest: '0'.repeat(64), status }] })), /ARCHITECTURE_EVIDENCE_REFERENCE_INVALID|ARCHITECTURE_REPOSITORY_EVIDENCE_REQUIRED/);
  }
  await assert.rejects(store.upsert(decision('invalid', { evidence: f.evidence.map(item => ({ ...item, digest: '0'.repeat(64) })) })), /ARCHITECTURE_EVIDENCE_REFERENCE_INVALID/);
  assert.equal((await store.read()).revision, 0);
});

test('qualified ADR retry is idempotent and changed source invalidates without rewriting history', async t => {
  const f = await fixture(t), store = new ArchitectureDecisionStore(f.data, f.identity);
  const context = await readArchitectureContext(f.data, f.identity);
  const input = decision('bound', { evidence: f.evidence, expectedContextDigest: context.contextDigest });
  const first = await store.upsert(input, { expectedRevision: 0 });
  assert.deepEqual(await store.upsert(input, { expectedRevision: 0 }), first);
  assert.equal((await store.read()).revision, 1);
  assert.equal((await architectureDecisionValidity(f.data, f.identity, first)).status, 'CURRENT');
  await fs.writeFile(path.join(f.identity.repositoryRoot, 'app.js'), 'export const application = "changed";\n');
  assert.equal((await architectureDecisionValidity(f.data, f.identity, first)).status, 'STALE');
  await assert.rejects(store.upsert(input, { expectedRevision: 1 }), /ARCHITECTURE_REPOSITORY_NOT_CURRENT/);
  assert.deepEqual((await store.read()).decisions[0], first);
  assert.equal((await architectureDecisionValidity(f.data, f.identity, { ...first, planningBinding: null })).status, 'UNQUALIFIED');
});

test('interrupted ADR publication exposes no partial revision and a supported retry recovers', async t => {
  const f = await fixture(t), store = new ArchitectureDecisionStore(f.data, f.identity);
  const first = await store.upsert(decision('durable', { evidence: f.evidence }), { expectedRevision: 0 });
  const rename = fs.rename.bind(fs);
  const mocked = t.mock.method(fs, 'rename', async (from, to) => {
    if (to.endsWith(`${f.identity.projectId}.json`) && to.includes('architecture-decisions')) throw Object.assign(Error('injected interruption before publication'), { code: 'EIO' });
    return rename(from, to);
  });
  await assert.rejects(store.upsert(decision('durable', { evidence: f.evidence, rationale: 'Interrupted revision' }), { expectedRevision: 1 }), /injected interruption/);
  mocked.mock.restore();
  const recovered = await new ArchitectureDecisionStore(f.data, f.identity).read();
  assert.equal(recovered.revision, 1); assert.deepEqual(recovered.decisions[0], first);
  const retry = await store.upsert(decision('durable', { evidence: f.evidence, rationale: 'Interrupted revision' }), { expectedRevision: 1 });
  assert.equal(retry.revision, 2); assert.equal((await store.read()).revision, 2);
});

test('an unresolved comparison survives restart without implicitly selecting the first alternative', async t => {
  const f = await fixture(t);
  const store = new ArchitectureDecisionStore(f.data, f.identity);
  const input = decision('DEC-OPEN', { evidence: f.evidence, selectedAlternativeId: undefined, rationale: 'Awaiting compatibility information' });
  const saved = await store.upsert(input);
  assert.equal(saved.recommendation.selectedAlternativeId, null);
  assert.equal(saved.recommendation.status, 'unresolved');
  const recovered = await new ArchitectureDecisionStore(f.data, f.identity).read();
  assert.deepEqual(recovered.decisions[0].recommendation.rejectedAlternatives, []);
  assert.equal(recovered.decisions[0].authority, 'recommendation-only');
});
