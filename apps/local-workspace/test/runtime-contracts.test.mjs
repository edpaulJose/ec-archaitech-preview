import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  STAGE_IDS, createContextDigest, createRuntime, createScanIdentity, createClaim, createStageResult,
  registerRuntimeStage, runtimeDigest, validateStageResult,
} from '../src/runtime-contracts.mjs';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-runtime-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { id: 'runtime-project', name: 'Runtime fixture', repositoryPath: root };
}

function scan(root) { return { repositoryRoot: root, scannedAt: '2026-01-01T00:00:00.000Z', git: { dirty: false }, totalFilesObserved: 1 }; }

test('stage result binding and deterministic digest are validated', async t => {
  const project = await fixture(t), identity = await createProjectIdentity(project), scanData = scan(identity.repositoryRoot), scanIdentity = createScanIdentity({ projectIdentity: identity, scan: scanData }), contextDigest = createContextDigest({ files: [{ path: 'src/index.js' }] });
  const claim = createClaim({ id: 'c1', description: 'Observed module', provenance: 'observed', evidence: ['src/index.js:1'], confidence: 'high' });
  const result = createStageResult({ stageId: STAGE_IDS[0], status: 'completed', projectIdentity: identity, scanIdentity, contextDigest, claims: [claim] });
  assert.equal(validateStageResult(result, { projectIdentity: identity, scanIdentity, contextDigest }), result);
  assert.equal(result.resultDigest, runtimeDigest({ schema: result.schema, stageId: result.stageId, status: result.status, projectIdentity: result.projectIdentity, scanIdentity: result.scanIdentity, contextDigest, claims: result.claims, output: {}, warnings: [], missingInformation: [], execution: {} }));
});

test('rejects project, scan, context, and evidence mismatches', async t => {
  const project = await fixture(t), other = await fixture(t), identity = await createProjectIdentity(project), otherIdentity = await createProjectIdentity(other), scanIdentity = createScanIdentity({ projectIdentity: identity, scan: scan(identity.repositoryPath) }), contextDigest = createContextDigest({});
  const result = createStageResult({ stageId: STAGE_IDS[0], status: 'completed', projectIdentity: identity, scanIdentity, contextDigest, claims: [] });
  assert.throws(() => validateStageResult(result, { projectIdentity: otherIdentity, scanIdentity, contextDigest }), /RUNTIME_PROJECT_IDENTITY_MISMATCH/);
  assert.throws(() => validateStageResult(result, { projectIdentity: identity, scanIdentity: { ...scanIdentity, scanDigest: 'bad' }, contextDigest }), /RUNTIME_SCAN_IDENTITY_MISMATCH/);
  assert.throws(() => validateStageResult(result, { projectIdentity: identity, scanIdentity, contextDigest: 'bad' }), /RUNTIME_CONTEXT_DIGEST_MISMATCH/);
  const badClaim = createStageResult({ stageId: STAGE_IDS[0], status: 'completed', projectIdentity: identity, scanIdentity, contextDigest, claims: [{ id: 'bad', description: 'x', provenance: 'observed', evidence: [] }] });
  assert.throws(() => validateStageResult(badClaim, { projectIdentity: identity, scanIdentity, contextDigest }), /RUNTIME_CLAIM_EVIDENCE_REQUIRED/);
});

test('runtime executes registered stages and stops on clarification or blocked outcomes', async t => {
  const project = await fixture(t), identity = await createProjectIdentity(project), scanData = scan(identity.repositoryRoot), context = { files: [{ path: 'src/index.js' }] }, runtime = createRuntime({ sequence: ['requirement-interpretation', 'repository-investigation'] });
  registerRuntimeStage(runtime.stages, { stageId: 'requirement-interpretation', run: ({ binding }) => createStageResult({ stageId: 'requirement-interpretation', status: 'needs-clarification', ...binding, claims: [], missingInformation: ['Expected outcome'] }) });
  registerRuntimeStage(runtime.stages, { stageId: 'repository-investigation', run: ({ binding }) => createStageResult({ stageId: 'repository-investigation', status: 'completed', ...binding }) });
  const outcome = await runtime.run({ project, objective: 'Improve it', scan: scanData, context });
  assert.equal(outcome.status, 'needs-clarification'); assert.equal(outcome.blockedAt, 'requirement-interpretation'); assert.equal(outcome.results.length, 1);
});

test('runtime rejects invalid registration and handles failed stages without authorizing execution', async t => {
  const project = await fixture(t), identity = await createProjectIdentity(project), scanData = scan(identity.repositoryRoot), runtime = createRuntime({ sequence: ['requirement-interpretation'] });
  assert.throws(() => registerRuntimeStage(runtime.stages, { stageId: 'not-a-stage', run: async () => null }), /RUNTIME_STAGE_REGISTRATION_INVALID/);
  registerRuntimeStage(runtime.stages, { stageId: 'requirement-interpretation', run: ({ binding }) => createStageResult({ stageId: 'requirement-interpretation', status: 'failed', ...binding, warnings: ['provider-independent failure'] }) });
  const outcome = await runtime.run({ project, objective: 'Inspect', scan: scanData });
  assert.equal(outcome.status, 'failed'); assert.equal(outcome.results[0].status, 'failed'); assert.equal(outcome.approval, undefined); assert.equal(outcome.execution, undefined);
});
