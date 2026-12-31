import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { refreshRepositoryUnderstanding } from '../src/profile-composition.mjs';
import { scanRepository, collectAssistantSourceContext } from '../src/scanner.mjs';
import { GuidedProjectDiscoveryStore, summarizeRepositoryInvestigation } from '../src/guided-project-discovery.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { ProjectLifecycleStore } from '../src/project-lifecycle.mjs';
import { RequirementsStore } from '../src/requirements-registry.mjs';
import { ArchitectureDecisionStore } from '../src/architecture-decisions.mjs';
import { EngineeringPlanStore } from '../src/engineering-plan-approval.mjs';
import { DeliveryFeedbackStore } from '../src/delivery-feedback-contracts.mjs';
import { buildProjectWorkspace } from '../src/workspace-read-models.mjs';

async function fixture(t, id, intent) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-wp10-06-')); const repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath); const project = { id, name: id, repositoryPath }; const identity = await createProjectIdentity(project); const data = path.join(root, 'data'); t.after(() => fs.rm(root, { recursive: true, force: true })); return { root, data, project, identity, intent }; }
const plan = { objective: 'Bounded plan', requirementIds: ['REQ-1'], architectureDecisionIds: ['DEC-1'], tasks: [{ id: 'TASK-1', objective: 'Verify plan', dependencies: [], acceptanceCriteria: ['Independent verification passes'], verificationRequirements: ['node --check app.mjs'], requiredApproval: true }], authorizedImplementationScope: { files: ['app.mjs'], tasks: ['TASK-1'], verificationCommands: ['node --check app.mjs'] }, explicitExclusions: ['provider execution', 'Developer execution', 'deployment'], permittedRoutineActions: ['bounded local tests'], risks: ['stale evidence'], assumptions: ['fixture'], deliveryCriteria: ['independent verification'] };

async function qualifyScenario(t, id, intent) {
  const f = await fixture(t, id, intent); const lifecycle = new ProjectLifecycleStore(f.data, f.identity); await lifecycle.create({ intent, objective: `${intent} objective` }); let current = await lifecycle.transition({ nextState: 'THINKING', expectedRevision: 1 }); current = await lifecycle.transition({ nextState: 'ARCHITECTING', expectedRevision: current.revision }); current = await lifecycle.transition({ nextState: 'PLANNING', expectedRevision: current.revision });
  const confirmed = await confirmArchitectureFixture(f.data, f.identity, 'REQ-1');
  const architecture = new ArchitectureDecisionStore(f.data, f.identity); await architecture.upsert({ decisionId: 'DEC-1', objective: 'Select bounded architecture', requirementIds: ['REQ-1'], alternatives: [{ id: 'a', description: 'Existing capability', approach: 'Reuse', evidence: ['repository:app.js'], affectedComponents: ['workspace'] }, { id: 'b', description: 'New capability', approach: 'Extend', evidence: ['repository:app.js'], affectedComponents: ['workspace'] }], selectedAlternativeId: 'a', evidence: confirmed.evidence, rationale: 'Evidence supports reuse', tradeoffs: ['bounded scope'], technologyDecisions: ['Node.js'], integrationDecisions: ['local stores'], considerations: { security: 'read-only', performance: 'bounded', reliability: 'durable', scalability: 'unknown' } });
  const plans = new EngineeringPlanStore(f.data, f.identity); const saved = await plans.publish(plan, { expectedRevision: 0 }); current = await lifecycle.transition({ nextState: 'AWAITING_PLAN_REVIEW', expectedRevision: current.revision, evidence: [saved.planDigest] });
  const workspace = await buildProjectWorkspace({ dataDirectory: f.data, project: f.project }); assert.equal(current.state, 'AWAITING_PLAN_REVIEW'); assert.equal(workspace.lifecycle.record.state, 'AWAITING_PLAN_REVIEW'); assert.equal(workspace.requirements.record.requirements[0].requirementId, 'REQ-1'); assert.equal(workspace.architectureDecisions.record.decisions[0].decisionId, 'DEC-1'); assert.equal(workspace.engineeringPlans.record.plans[0].planDigest, saved.planDigest); assert.equal(saved.executionAuthorization, 'not-granted'); return { ...f, plans, saved, workspace };
}

test('qualifies new, continuation and improvement planning scenarios with isolation', async t => {
  const scenarios = await Promise.all([qualifyScenario(t, 'new-project', 'new'), qualifyScenario(t, 'continue-project', 'continue'), qualifyScenario(t, 'improve-project', 'improve')]);
  assert.deepEqual(scenarios.map(item => item.workspace.lifecycle.record.intent.kind).sort(), ['continue', 'improve', 'new']);
  const foreign = await new ProjectLifecycleStore(scenarios[0].data, scenarios[1].identity).read(); assert.equal(foreign, null);
});

test('qualifies contract-only delivery and feedback evidence with replay and restart', async t => {
  const f = await qualifyScenario(t, 'feedback-project', 'improve'); const store = new DeliveryFeedbackStore(f.data, f.identity); const delivery = await store.publishDelivery({ deliveryId: 'delivery-1', planRevision: String(f.saved.planRevision), planDigest: f.saved.planDigest, implementationSnapshot: { snapshotId: 'fixture' }, verificationResults: [{ status: 'passed', evidence: ['verify:1'] }], scopeComplianceEvidence: ['scope:1'], startupInstructions: ['not executed'], knownLimitations: ['delivery deferred'], unresolvedIssues: [], artifactReferences: ['fixture'], status: 'READY_FOR_USER_TESTING', evidence: [{ reference: 'verify:1', kind: 'verification', status: 'CURRENT' }] }); const feedback = await store.appendFeedback({ feedbackId: 'feedback-1', deliveryId: delivery.deliveryId, actorReference: 'user:test', observedBehavior: 'Observed fixture', expectedBehavior: 'Expected fixture', classification: 'DEFECT', evidence: [{ reference: 'test:1', kind: 'user-test', status: 'CURRENT' }], proposedPlanRevision: String(f.saved.planRevision + 1) }); assert.equal(feedback.record.projectId, f.project.id); assert.equal((await new DeliveryFeedbackStore(f.data, f.identity).read()).feedback.length, 1); assert.equal(delivery.status, 'READY_FOR_USER_TESTING');
});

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
