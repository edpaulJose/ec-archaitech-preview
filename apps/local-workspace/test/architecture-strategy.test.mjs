import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime-contracts.mjs';
import { registerRequirementInterpretationStage } from '../src/requirement-interpreter.mjs';
import { registerRootCauseAnalysisStage } from '../src/root-cause-analysis.mjs';
import { createAlternative, evaluateArchitecture, registerArchitectureEvaluationStage, registerEngineeringStrategyStage } from '../src/architecture-strategy.mjs';
async function fixture(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-architecture-')); t.after(() => fs.rm(root, { recursive: true, force: true })); return { id: 'architecture-project', name: 'Architecture fixture', repositoryPath: root }; }
const scan = root => ({ repositoryRoot: root, scannedAt: '2026-01-01T00:00:00.000Z', totalFilesObserved: 2, git: { dirty: false } });
const context = { files: [{ path: 'src/api.mjs' }, { path: 'src/service.mjs' }], relationships: [], selection: { omittedRelevant: [] } };
const alternatives = [
  { id: 'targeted', description: 'Target the existing service boundary.', approach: 'Change the service implementation while preserving the API boundary.', affectedComponents: ['src/service.mjs'], evidence: ['src/service.mjs'], advantages: ['Small change surface'], disadvantages: ['May retain legacy constraints'], complexity: 'low', scores: { 'functional-suitability': 'strong', 'architectural-compatibility': 'strong', security: 'moderate', 'regression-risk': 'strong' } },
  { id: 'rewrite', description: 'Replace the service boundary.', approach: 'Introduce a new service and migrate callers.', affectedComponents: ['src/api.mjs', 'src/service.mjs'], evidence: ['src/api.mjs', 'src/service.mjs'], advantages: ['Clean boundary'], disadvantages: ['Large migration'], complexity: 'high', scores: { 'functional-suitability': 'strong', 'architectural-compatibility': 'weak', security: 'moderate', 'regression-risk': 'weak' } },
];

test('compares multiple alternatives with explicit qualitative criteria', async t => {
  const project = await fixture(t), result = evaluateArchitecture({ objective: 'Improve service behavior so that requests succeed.', context, alternatives });
  assert.equal(result.schema, 'EC-ARCHAITECT-ARCHITECTURE-EVALUATION-V1'); assert.equal(result.alternatives.length, 2); assert.equal(result.recommendation.status, 'proposed'); assert.equal(result.recommendation.selectedAlternativeId, 'targeted');
  assert(result.evaluation.criteria.every(criteria => criteria.weight === 1)); assert(result.recommendation.humanApprovalRequired);
});

test('rejects unsupported evidence and malformed alternatives', () => {
  assert.throws(() => evaluateArchitecture({ objective: 'x', context, alternatives: [alternatives[0]] }), /ARCHITECTURE_ALTERNATIVES_REQUIRED/);
  assert.throws(() => createAlternative({ id: 'x', description: 'x', approach: 'x', scores: { security: 'certain' } }), /ARCHITECTURE_SCORE_INVALID/);
  assert.throws(() => evaluateArchitecture({ objective: 'x', context, alternatives: alternatives.map(item => ({ ...item, evidence: ['outside.mjs'] })) }), /ARCHITECTURE_EVIDENCE_REFERENCE_INVALID/);
});

test('runtime blocks architecture and strategy when prior intelligence is incomplete', async t => {
  const project = await fixture(t), runtime = createRuntime({ sequence: ['requirement-interpretation', 'root-cause-analysis', 'architecture-evaluation', 'engineering-strategy'] });
  registerRequirementInterpretationStage(runtime.stages); registerRootCauseAnalysisStage(runtime.stages); registerArchitectureEvaluationStage(runtime.stages, { alternatives }); registerEngineeringStrategyStage(runtime.stages, { verificationRequirements: ['node --test'] });
  const result = await runtime.run({ project, objective: 'Improve the app', scan: scan(await fs.realpath(project.repositoryPath)), context });
  assert.equal(result.status, 'needs-clarification'); assert.equal(result.blockedAt, 'requirement-interpretation');
});

test('runtime produces proposed architecture and strategy after C2 and C3 complete', async t => {
  const project = await fixture(t), runtime = createRuntime({ sequence: ['requirement-interpretation', 'root-cause-analysis', 'architecture-evaluation', 'engineering-strategy'] });
  registerRequirementInterpretationStage(runtime.stages); registerRootCauseAnalysisStage(runtime.stages); registerArchitectureEvaluationStage(runtime.stages, { alternatives }); registerEngineeringStrategyStage(runtime.stages, { verificationRequirements: ['node --test'] });
  const result = await runtime.run({ project, objective: 'Add authentication so that users can sign in.', scan: scan(await fs.realpath(project.repositoryPath)), context });
  assert.equal(result.status, 'completed'); const evaluation = result.results.find(item => item.stageId === 'architecture-evaluation'); const strategy = result.results.find(item => item.stageId === 'engineering-strategy');
  assert.equal(evaluation.output.recommendation.status, 'proposed'); assert.equal(strategy.output.approvalStatus, 'proposed'); assert.equal(strategy.output.implementationAuthorization, 'not-granted');
});
