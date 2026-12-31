import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  approveEngineeringInstruction, createDecisionRecord, decomposeEngineeringTasks, generateEngineeringPlan,
  reviseEngineeringInstruction, serializeInstructionForProvider,
} from '../src/engineering-intelligence.mjs';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-intelligence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { id: 'project-intelligence', name: 'Fixture', repositoryPath: root };
}

const scan = { totalFilesObserved: 4, technologies: { frameworks: ['Node.js'], languages: [{ name: 'JavaScript' }] }, git: { dirty: false } };
const context = { files: [{ path: 'src/server.mjs' }, { path: 'src/repository.mjs' }], relationships: [{ from: 'src/server.mjs', to: 'src/repository.mjs', kind: 'source-import', provenance: 'observed' }], selection: { omittedRelevant: ['src/auth.mjs'] } };

test('generates project-bound evidence-backed instructions with bounded-context reporting', async t => {
  const project = await fixture(t), plan = await generateEngineeringPlan({ project, objective: 'Improve repository error handling', scan, context, expectedFiles: ['src/server.mjs'], verificationRequirements: ['node --test test/server.test.mjs'] });
  assert.equal(plan.schema, 'EC-ARCHAITECT-ENGINEERING-PLAN-V1'); assert.match(plan.instruction.instructionDigest, /^[a-f0-9]{64}$/);
  assert.equal(plan.instruction.projectIdentity.projectId, project.id); assert.deepEqual(plan.evidence.omittedRelevantFiles, ['src/auth.mjs']);
  assert.equal(plan.instruction.approvalStatus, 'proposed'); assert.equal(plan.instruction.unverifiedAssumptions.length, 1);
});

test('task decomposition validates dependencies and rejects cycles', () => {
  const tasks = decomposeEngineeringTasks({ objective: 'x', tasks: [{ id: 'a', objective: 'a', dependencies: [] }, { id: 'b', objective: 'b', dependencies: ['a'] }] });
  assert.deepEqual(tasks[1].dependencies, ['a']);
  assert.throws(() => decomposeEngineeringTasks({ objective: 'x', tasks: [{ id: 'a', objective: 'a', dependencies: ['b'] }, { id: 'b', objective: 'b', dependencies: ['a'] }] }), /ENGINEERING_TASK_DEPENDENCY_CYCLE/);
});

test('approval binds identity, task, revision, digest, scope and verification', async t => {
  const project = await fixture(t), identity = await createProjectIdentity(project), plan = await generateEngineeringPlan({ project, objective: 'x', scan, context });
  const approved = approveEngineeringInstruction(plan.instruction, { projectIdentity: identity, taskId: plan.instruction.taskId, instructionDigest: plan.instruction.instructionDigest, authorizedFileScope: ['src/server.mjs'], verificationRequirements: ['node --test'] });
  assert.equal(approved.approval.status, 'approved'); assert.equal(approved.approval.instructionDigest, approved.instructionDigest);
  const revised = reviseEngineeringInstruction(approved, { objective: 'changed' }); assert.equal(revised.approval, null); assert.equal(revised.approvalStatus, 'proposed'); assert.notEqual(revised.instructionDigest, approved.instructionDigest);
  assert.throws(() => approveEngineeringInstruction(revised, { projectIdentity: identity, taskId: revised.taskId, instructionDigest: approved.instructionDigest }), /ENGINEERING_INSTRUCTION_DIGEST_MISMATCH/);
});

test('provider serialization is derived from canonical instruction and remains provider-neutral', async t => {
  const project = await fixture(t), plan = await generateEngineeringPlan({ project, objective: 'x', scan, context });
  for (const provider of ['codex-cli', 'claude-code', 'cursor-agent']) { const serialized = serializeInstructionForProvider(plan.instruction, provider); assert.equal(serialized.instructionDigest, plan.instruction.instructionDigest); assert.equal(serialized.providerId, provider); }
  assert.throws(() => serializeInstructionForProvider(plan.instruction, 'unknown'), /ENGINEERING_PROVIDER_UNSUPPORTED/);
});

test('decision records remain proposed until human approval', async t => {
  const project = await fixture(t), identity = await createProjectIdentity(project), decision = createDecisionRecord({ projectIdentity: identity, context: { affectedComponents: ['src/server.mjs'] }, problem: 'Choose a transport', alternatives: ['HTTP', 'IPC'], selectedApproach: 'HTTP', rationale: 'Existing server contract.' });
  assert.equal(decision.approvalStatus, 'proposed'); assert.match(decision.digest, /^[a-f0-9]{64}$/);
});
