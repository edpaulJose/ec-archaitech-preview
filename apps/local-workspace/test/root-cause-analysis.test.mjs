import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime-contracts.mjs';
import { registerRequirementInterpretationStage } from '../src/requirement-interpreter.mjs';
import { createRootCauseFinding, investigateRootCause, registerRootCauseAnalysisStage } from '../src/root-cause-analysis.mjs';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-root-cause-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { id: 'root-cause-project', name: 'Root cause fixture', repositoryPath: root };
}
const scan = root => ({ repositoryRoot: root, scannedAt: '2026-01-01T00:00:00.000Z', totalFilesObserved: 3, git: { dirty: false } });
const context = { files: [{ path: 'src/auth/session.mjs' }, { path: 'src/api/login.mjs' }, { path: 'test/auth.test.mjs' }], relationships: [], selection: { omittedRelevant: ['src/config.mjs'] } };

test('produces an honest plausible hypothesis from observed evidence', async t => {
  const project = await fixture(t), identity = await createProjectIdentity(project), binding = { projectIdentity: identity, scanIdentity: { scanDigest: 'scan' }, contextDigest: 'context' };
  const result = await investigateRootCause({ binding, objective: 'Investigate login failure', context, requirements: { functionalRequirements: ['Users can sign in'] } });
  assert.equal(result.status, 'completed'); assert.equal(result.output.findings[0].status, 'plausible'); assert.deepEqual(result.output.findings[0].supportingEvidence.sort(), ['src/api/login.mjs', 'src/auth/session.mjs', 'test/auth.test.mjs']);
  assert(result.output.findings[0].missingInformation.length > 0); assert(result.output.coverage.omittedRelevantFiles.includes('src/config.mjs'));
});

test('returns insufficient context rather than fabricating a cause', async t => {
  const project = await fixture(t), identity = await createProjectIdentity(project), result = await investigateRootCause({ binding: { projectIdentity: identity, scanIdentity: { scanDigest: 'scan' }, contextDigest: 'context' }, objective: 'Investigate failure', context: { files: [], selection: {} } });
  assert.equal(result.status, 'insufficient-context'); assert.equal(result.output.findings.length, 0); assert(result.missingInformation.length > 0);
});

test('rejects unsupported confirmed findings and invalid evidence references', () => {
  assert.throws(() => createRootCauseFinding({ id: 'confirmed', problemStatement: 'x', proposedCause: 'y', provenance: 'inferred', supportingEvidence: ['a', 'b'], recommendedVerification: ['test'], status: 'confirmed' }), /ROOT_CAUSE_CONFIRMATION_UNSUPPORTED/);
});

test('preserves provider counterevidence and rejects malformed or ungrounded output', async t => {
  const project = await fixture(t), identity = await createProjectIdentity(project), binding = { projectIdentity: identity, scanIdentity: { scanDigest: 'scan' }, contextDigest: 'context' };
  const provider = { analyzeRootCause: async () => ({ findings: [{ findingId: 'p1', problemStatement: 'x', proposedCause: 'Observed cause', provenance: 'inferred', supportingEvidence: ['src/auth/session.mjs'], counterevidence: ['src/api/login.mjs'], confidence: 'medium', status: 'plausible', recommendedVerification: ['run auth test'] }] }) };
  const result = await investigateRootCause({ binding, objective: 'Investigate login failure', context, intelligenceProvider: provider });
  assert.deepEqual(result.output.findings[0].counterevidence, ['src/api/login.mjs']);
  await assert.rejects(() => investigateRootCause({ binding, objective: 'Investigate login failure', context, intelligenceProvider: { analyzeRootCause: async () => ({ malformed: true }) } }), /ROOT_CAUSE_PROVIDER_RESPONSE_INVALID/);
  await assert.rejects(() => investigateRootCause({ binding, objective: 'Investigate login failure', context, intelligenceProvider: { analyzeRootCause: async () => ({ findings: [{ problemStatement: 'x', proposedCause: 'x', supportingEvidence: ['outside.mjs'], status: 'plausible' }] }) } }), /ROOT_CAUSE_EVIDENCE_REFERENCE_INVALID/);
});

test('runtime integration consumes C2 output and never authorizes execution', async t => {
  const project = await fixture(t), runtime = createRuntime({ sequence: ['requirement-interpretation', 'root-cause-analysis'] });
  registerRequirementInterpretationStage(runtime.stages); registerRootCauseAnalysisStage(runtime.stages);
  const result = await runtime.run({ project, objective: 'Investigate login failure so that users can sign in.', scan: scan(await fs.realpath(project.repositoryPath)), context });
  assert.equal(result.status, 'completed'); assert.equal(result.results[1].stageId, 'root-cause-analysis'); assert.equal(result.execution, undefined); assert.equal(result.approval, undefined);
});
