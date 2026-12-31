import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime-contracts.mjs';
import { registerRequirementInterpretationStage, interpretObjective } from '../src/requirement-interpreter.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-requirements-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { id: 'requirements-project', name: 'Requirements fixture', repositoryPath: root };
}
const scan = root => ({ repositoryRoot: root, scannedAt: '2026-01-01T00:00:00.000Z', totalFilesObserved: 2, git: { dirty: false } });
const context = { files: [{ path: 'src/auth.mjs' }, { path: 'test/auth.test.mjs' }], relationships: [], selection: { omittedRelevant: [] } };

test('preserves the original objective and classifies explicit requirements', () => {
  const originalObjective = 'Add login recovery so that users can regain access. It must be secure and must not expose credentials.';
  const result = interpretObjective({ objective: originalObjective, context, scan: {} });
  assert.equal(result.originalObjective, originalObjective); assert.equal(result.expectedOutcome, 'users can regain access');
  assert(result.functionalRequirements.some(item => item.includes('Add login recovery'))); assert(result.nonFunctionalRequirements.includes('security'));
  assert(result.explicitExclusions.some(item => item.includes('must not expose'))); assert.equal(result.interpretationConfidence, 'high');
});

test('returns clarification for vague or outcome-free objectives without inventing requirements', () => {
  const result = interpretObjective({ objective: 'Improve the app', context, scan: {} });
  assert.equal(result.expectedOutcome, ''); assert.equal(result.functionalRequirements.length, 0); assert.equal(result.interpretationConfidence, 'low');
  assert(result.clarifications.length >= 2); assert(result.missingInformation.includes('A measurable or observable expected outcome.'));
});

test('reports missing repository context explicitly', () => {
  const result = interpretObjective({ objective: 'Add a feature', context: { files: [], selection: {} }, scan: null });
  assert(result.missingInformation.includes('A repository scan or bounded source context.'));
});

test('runtime stage is project and scan bound and preserves provider failure', async t => {
  const project = await fixture(t), runtime = createRuntime({ sequence: ['requirement-interpretation'] });
  registerRequirementInterpretationStage(runtime.stages);
  const result = await runtime.run({ project, objective: 'Improve the app', scan: scan(await fs.realpath(project.repositoryPath)), context });
  assert.equal(result.status, 'needs-clarification'); assert.equal(result.results[0].output.originalObjective, 'Improve the app');
  const providerRuntime = createRuntime({ sequence: ['requirement-interpretation'] });
  registerRequirementInterpretationStage(providerRuntime.stages, { intelligenceProvider: { interpret: async () => { throw new Error('PROVIDER_DOWN'); } } });
  const failed = await providerRuntime.run({ project, objective: 'Add login so that users can sign in.', scan: scan(await fs.realpath(project.repositoryPath)), context });
  assert.equal(failed.status, 'failed'); assert.equal(failed.results[0].status, 'failed');
});

test('provider suggestions never become canonical requirements', async t => {
  const project = await fixture(t), runtime = createRuntime({ sequence: ['requirement-interpretation'] });
  registerRequirementInterpretationStage(runtime.stages, { intelligenceProvider: { interpret: async () => ({ invented: 'requirement' }) } });
  const result = await runtime.run({ project, objective: 'Add login so that users can sign in.', scan: scan(await fs.realpath(project.repositoryPath)), context });
  assert.equal(result.status, 'completed'); assert.equal(result.results[0].output.providerSuggestion.canonical, false); assert(!result.results[0].output.functionalRequirements.includes('invented requirement'));
});
