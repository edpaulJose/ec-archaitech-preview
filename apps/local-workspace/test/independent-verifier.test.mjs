import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { authorizeTask, captureRepositorySnapshot, createTask, executeTask, runIndependentVerification } from '../src/agent-engine.mjs';
import { verifyRequest, orderVerificationAttempts, verificationObservation } from '../src/independent-verifier.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-verifier-test-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'auth.ts'), 'export const auth = true;\n');
  const project = { id: 'verifier-project', name: 'Verifier Fixture', repositoryPath: root };
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, project };
}

function git(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

async function approved(project, expectedFiles = ['src/auth.ts'], verificationCommands = ['node --version']) {
  const task = await createTask({ project, objective: 'Verify fixture', request: 'Apply the approved fixture change.', expectedFiles, verificationCommands });
  await authorizeTask({ task, project, planDigest: task.planDigest });
  return task;
}

async function requestFor(project, task, before) {
  const taskIdentity = { schema: 'EC-ARCHAITECT-TASK-IDENTITY-V1', taskId: task.id, projectId: task.projectIdentity.projectId, projectIdentityDigest: task.projectIdentity.identityDigest, planDigest: task.planDigest };
  const after = await captureRepositorySnapshot(project.repositoryPath);
  return { schema: 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-REQUEST-V1', projectIdentity: task.projectIdentity, taskId: task.id, taskIdentityDigest: crypto.createHash('sha256').update(JSON.stringify(taskIdentity)).digest('hex'), executionId: 'execution-1', instructionDigest: task.planDigest, approvalDigest: task.approval.planDigest, approvedScope: task.plan.expectedFiles, beforeSnapshotDigest: before.snapshotDigest, beforeSnapshot: before, afterSnapshotDigest: after.snapshotDigest, repositoryRoot: before.files ? task.repositoryPath : project.repositoryPath, verificationCommands: task.plan.verificationCommands, policy: 'EC-ARCHAITECT-VERIFICATION-POLICY-V1', timeoutMs: 5000 };
}

test('controlled execution actually spawns the independent verifier process', async t => {
  const { project, root } = await fixture(t); git(root, 'init');
  const task = await approved(project);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(root, 'src/auth.ts'), 'change\n'); return { answer: 'provider claims success', diagnostics: { exitCode: 0 } }; } });
  assert.equal(result.status, 'completed'); assert.equal(result.execution.verification[0].schema, 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-RESULT-V1'); assert.equal(result.execution.verification[0].status, 'VERIFIED');
});

test('verifier independently reads resulting bytes and returns snapshot identities', async t => {
  const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); await fs.appendFile(path.join(root, 'src/auth.ts'), 'change\n');
  const result = await verifyRequest(await requestFor(project, task, before));
  assert.equal(result.status, 'VERIFIED'); assert.notEqual(result.repositoryInspection.afterSnapshotDigest, before.snapshotDigest); assert.equal(result.scope.changedPaths.includes('src/auth.ts'), true);
});

test('valid approved changes pass independent scope inspection', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); await fs.appendFile(path.join(root, 'src/auth.ts'), 'change\n'); assert.equal((await verifyRequest(await requestFor(project, task, before))).status, 'VERIFIED'); });
test('unauthorized changes fail independent scope inspection', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); await fs.writeFile(path.join(root, 'src/outside.ts'), 'outside\n'); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'FAILED'); assert.deepEqual(result.scope.unauthorizedPaths, ['src/outside.ts']); });
test('previously dirty files are compared by content, not path presence', async t => { const { project, root } = await fixture(t); git(root, 'init'); await fs.appendFile(path.join(root, 'src/auth.ts'), 'before\n'); const task = await approved(project); const before = await captureRepositorySnapshot(root); await fs.appendFile(path.join(root, 'src/auth.ts'), 'after\n'); const result = await verifyRequest(await requestFor(project, task, before)); assert.deepEqual(result.scope.preExistingChangedPaths, ['src/auth.ts']); });
test('missing files are reported as unauthorized deletions', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project, ['src/other.ts']); const before = await captureRepositorySnapshot(root); await fs.rm(path.join(root, 'src/auth.ts')); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'FAILED'); assert.deepEqual(result.scope.deletions, ['src/auth.ts']); });
test('new untracked files are included in mutation evidence', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project, ['src/new.ts']); const before = await captureRepositorySnapshot(root); await fs.writeFile(path.join(root, 'src/new.ts'), 'new\n'); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'VERIFIED'); assert.deepEqual(result.scope.authorizedChangedPaths, ['src/new.ts']); });
test('malformed requests are rejected before filesystem access', async () => { const result = await verifyRequest({ schema: 'wrong' }); assert.equal(result.status, 'BLOCKED'); assert.equal(result.requestAccepted, false); });
test('incorrect project identity is rejected', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const request = await requestFor(project, task, before); request.projectIdentity = { ...request.projectIdentity, projectId: 'other' }; const result = await verifyRequest(request); assert.equal(result.status, 'BLOCKED'); });
test('incorrect task identity is rejected when request binding is checked', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const request = await requestFor(project, task, before); request.taskId = 'other-task'; const result = await verifyRequest(request); assert.equal(result.status, 'BLOCKED'); assert.equal(result.failure.code, 'VERIFICATION_REQUEST_TASK_MISMATCH'); });
test('approval digest mismatch is rejected', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const request = await requestFor(project, task, before); request.approvalDigest = '0'.repeat(64); const result = await verifyRequest(request); assert.equal(result.status, 'BLOCKED'); assert.equal(result.failure.code, 'VERIFICATION_REQUEST_APPROVAL_MISMATCH'); });
test('invalid repository paths are rejected', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const request = await requestFor(project, task, before); request.repositoryRoot = path.join(root, '..'); const result = await verifyRequest(request); assert.equal(result.status, 'BLOCKED'); });
test('symlink escape attempts fail closed', async t => { const { project, root } = await fixture(t); git(root, 'init'); try { await fs.symlink('/tmp', path.join(root, 'escape')); } catch { return; } const task = await approved(project); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'FAILED'); assert.equal(result.failure.code, 'VERIFICATION_AMBIGUOUS_MUTATION'); });
test('arbitrary provider-supplied commands are blocked by policy', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project, ['src/auth.ts'], ['sh -c "echo unsafe"']); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'FAILED'); assert.equal(result.commands[0].status, 'blocked'); });
test('approved verification commands execute in the repository context', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.commands[0].status, 'passed'); assert.equal(result.commands[0].exitCode, 0); });
test('failed verification commands produce FAILED', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project, ['src/auth.ts'], ['node --test test/missing.mjs']); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'FAILED'); });
test('timed-out verification produces INCONCLUSIVE', async t => { const { project, root } = await fixture(t); git(root, 'init'); await fs.writeFile(path.join(root, 'hang.test.mjs'), 'await new Promise(() => {});\n'); const task = await approved(project, ['src/auth.ts'], ['node --test hang.test.mjs']); const before = await captureRepositorySnapshot(root); const request = await requestFor(project, task, before); request.timeoutMs = 50; const result = await verifyRequest(request); assert.equal(result.status, 'INCONCLUSIVE'); assert.equal(result.commands[0].timedOut, true); });
test('verification cancellation returns CANCELLED', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const controller = new AbortController(); const pending = runIndependentVerification({ task, project, before, after: before, executionId: 'cancelled-execution', signal: controller.signal }); controller.abort(); const result = await pending; assert.equal(result.status, 'CANCELLED'); });
test('oversized command output is bounded', async t => { const { project, root } = await fixture(t); git(root, 'init'); await fs.writeFile(path.join(root, 'large.test.mjs'), `console.log('x'.repeat(50000));\n`); const task = await approved(project, ['src/auth.ts'], ['node --test large.test.mjs']); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.ok(result.commands[0].output.length <= 16384); });
test('missing evidence never produces VERIFIED', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const request = await requestFor(project, task, before); request.beforeSnapshotDigest = '0'.repeat(64); const result = await verifyRequest(request); assert.notEqual(result.status, 'VERIFIED'); });
test('provider success cannot override verifier failure', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.writeFile(path.join(root, 'src/outside.ts'), 'outside\n'); return { answer: 'success', diagnostics: { exitCode: 0 } }; } }); assert.equal(result.status, 'failed'); assert.equal(result.execution.verification.length, 0); });
test('verification command mutation is rejected', async t => { const { project, root } = await fixture(t); git(root, 'init'); await fs.writeFile(path.join(root, 'mutate.test.mjs'), `import test from 'node:test'; import fs from 'node:fs'; test('mutates', () => fs.writeFileSync('side-effect.txt', 'bad'));\n`); const task = await approved(project, ['src/auth.ts'], ['node --test mutate.test.mjs']); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'FAILED'); assert.equal(result.failure.code, 'VERIFICATION_WORKSPACE_MUTATED'); });
test('verification command Git-index mutation is rejected', async t => { const { project, root } = await fixture(t); git(root, 'init'); await fs.writeFile(path.join(root, 'index-mutate.test.mjs'), `import test from 'node:test'; import fs from 'node:fs'; import { execFileSync } from 'node:child_process'; test('stages', () => { fs.appendFileSync('src/auth.ts', 'staged\\n'); execFileSync('git', ['add', 'src/auth.ts']); });`); const task = await approved(project, ['src/auth.ts'], ['node --test index-mutate.test.mjs']); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'FAILED'); assert.equal(result.failure.code, 'VERIFICATION_WORKSPACE_MUTATED'); });
test('verification failure preserves implementation changes', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project, ['src/auth.ts'], ['node --test missing.mjs']); const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(root, 'src/auth.ts'), 'kept\n'); return { answer: 'done', diagnostics: { exitCode: 0 } }; } }); assert.equal(result.status, 'failed'); assert.match(await fs.readFile(path.join(root, 'src/auth.ts'), 'utf8'), /kept/); });
test('completion remains gated on VERIFIED status', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project, ['src/auth.ts'], ['node --test missing.mjs']); const result = await executeTask({ task, project, provider: {}, implementation: async () => ({ answer: 'done', diagnostics: { exitCode: 0 } }) }); assert.equal(result.status, 'failed'); });
test('verification evidence remains bound to execution and task identities', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const request = await requestFor(project, task, before); request.executionId = 'bound-execution'; const result = await verifyRequest(request); assert.equal(result.executionId, 'bound-execution'); assert.equal(result.taskId, task.id); });
test('successful verification reports and cleans its verifier-owned workspace', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'VERIFIED'); assert.equal(result.workspace.creation, 'passed'); assert.equal(result.cleanup.status, 'removed'); });
test('verification commands cannot modify the original repository', async t => { const { project, root } = await fixture(t); git(root, 'init'); const original = path.join(root, 'src/auth.ts'); await fs.writeFile(path.join(root, 'escape.test.mjs'), `import test from 'node:test'; import fs from 'node:fs'; test('attempts original write', () => fs.appendFileSync(${JSON.stringify(original)}, 'outside\\n'));`); const task = await approved(project, ['src/auth.ts'], ['node --test escape.test.mjs']); const before = await captureRepositorySnapshot(root); const result = await verifyRequest(await requestFor(project, task, before)); assert.equal(result.status, 'FAILED'); assert.equal(result.failure.code, 'VERIFICATION_ORIGINAL_REPOSITORY_MUTATED'); });
test('concurrent workspace creation uses distinct execution identities', async t => { const { project, root } = await fixture(t); git(root, 'init'); const task = await approved(project); const before = await captureRepositorySnapshot(root); const first = await requestFor(project, task, before); const second = { ...first, executionId: 'execution-2' }; const results = await Promise.all([verifyRequest(first), verifyRequest(second)]); assert.equal(results[0].status, 'VERIFIED'); assert.equal(results[1].status, 'VERIFIED'); assert.notEqual(results[0].workspace.identity.workspaceRoot, results[1].workspace.identity.workspaceRoot); });

test('isolation-required requests fail closed and do not execute compatibility commands', async t => {
  const { project, root } = await fixture(t); git(root, 'init');
  await fs.writeFile(path.join(root, 'marker.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(root, 'executed'))}, 'unexpected');`);
  const task = await approved(project, ['src/auth.ts'], ['node --test marker.mjs']);
  const before = await captureRepositorySnapshot(root); const request = await requestFor(project, task, before);
  request.isolation = { planId: 'plan-fixture', planRevision: 1, planDigest: task.planDigest, qualified: true };
  const result = await verifyRequest(request);
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.failure.code, 'OFFLINE_BACKEND_NOT_QUALIFIED'); assert.equal(result.trustedProofEligible, false);
  await assert.rejects(fs.access(path.join(root, 'executed')), { code: 'ENOENT' });
  request.isolation.planDigest = '0'.repeat(64); assert.equal((await verifyRequest(request)).failure.code, 'OFFLINE_PLAN_BINDING_INVALID');
  request.isolation.planDigest = task.planDigest; await fs.appendFile(path.join(root, 'src/auth.ts'), 'stale\n'); assert.equal((await verifyRequest(request)).failure.code, 'VERIFICATION_RESULT_DIGEST_MISMATCH');
});

test('review cannot manufacture evidence or create an operation root', async () => {
  const { inspectTaskAttempts } = await import('../src/independent-verifier.mjs');
  assert.deepEqual(await inspectTaskAttempts({}), { status: 'UNAVAILABLE', attempts: [] });
  await assert.rejects(inspectTaskAttempts({ operationId: 'a'.repeat(64) }), /UNAVAILABLE/);
  const directory = path.join(os.tmpdir(), crypto.randomUUID());
  await assert.rejects(inspectTaskAttempts({ directory }), { code: 'ENOENT' });
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
});

const early = '2026-09-02T10:30:02.123Z';
const late = '2026-09-02T10:30:02.124Z';
function observation(time, outcome) {
  return verificationObservation({
    state: 'FINISHED', binding: { scope: time === undefined ? {} : { verifierStartedAt: time } },
    result: { executionObserved: true, observedOutcome: outcome, commands: [] }
  });
}

test('start chronology is independent of receipt names, source match and command success', () => {
  for (const [first, last] of [['FAILED', 'PASSED'], ['PASSED', 'FAILED']]) {
    const older = { ...observation(early, first), operationId: 'a', snapshot: 'MATCHED' };
    const newer = { ...observation(late, last), operationId: 'z', snapshot: 'STALE' };
    for (const input of [[older, newer], [newer, older]]) {
      const ordered = orderVerificationAttempts(input);
      assert.deepEqual(ordered.map(item => item.outcome), [last, first]);
      assert.equal(ordered[0].startOrder, 'LATEST');
      assert.equal(ordered[0].snapshot, 'STALE');
      assert.equal(ordered[1].startOrder, 'DATED');
      assert(ordered.every(item => item.trustedProofEligible === false));
    }
  }
});

test('tied starts, legacy, partial, missing and conflicting evidence never imply a single latest start', () => {
  const known = observation(late, 'PASSED');
  const legacy = observation(undefined, 'FAILED');
  assert(!Object.hasOwn(legacy, 'startedAt'));
  assert.deepEqual(orderVerificationAttempts([legacy]), [legacy]);
  const tied = [known, observation(late, 'FAILED')];
  assert.deepEqual(orderVerificationAttempts(tied).map(item => item.startOrder), ['TIED', 'TIED']);
  for (const item of [legacy, { snapshot: 'CONFLICT' }, { outcome: 'UNAVAILABLE' }]) {
    assert(!orderVerificationAttempts([known, item]).some(a => a.startOrder === 'LATEST'));
  }
  assert.equal(orderVerificationAttempts([known], false)[0].startOrder, 'DATED');
  for (const value of [null, 100, '2026-02-30T00:00:00.000Z', 'yesterday', '2026-01-01']) {
    assert.throws(() => observation(value, 'PASSED'), /REVIEW_START_INVALID/);
  }
});

test('unfinished publication, recovery, interruption and cancellation do not become successful checks', () => {
  for (const [state, expected] of [['PREPARED', 'INCOMPLETE'], ['RECOVERY_REQUIRED', 'INCOMPLETE'],
    ['INTERRUPTED', 'INTERRUPTED'], ['FINISHED', 'CANCELLED']]) {
    const item = verificationObservation({ state, binding: { scope: { verifierStartedAt: late } },
      result: state === 'FINISHED' ? { status: 'CANCELLED', commands: [] } : null });
    assert.equal(item.outcome, expected);
    assert.equal(item.startedAt, late);
    assert.equal(item.trustedProofEligible, false);
  }
});

test('concurrent prepared receipts survive fresh-process inspection and reject modified chronology', async t => {
  const { createOfflineBinding, inspectOfflineOperation } = await import('../src/execution-containment.mjs');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'verifier-starts-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const identity = { identityDigest: hash('identity'), repositoryRoot: dir, projectId: 'fixture' };
  const planDigest = hash('plan');
  const imageId = 'sha256:067b2d425f1204b5a898ae3d3145f7524c1425a4096a62b0f67dd4344a494440';
  const request = {
    projectIdentity: identity, taskId: 'task', instructionDigest: planDigest, approvalDigest: planDigest,
    isolation: { planId: 'plan', planRevision: 1, planDigest }, timeoutMs: 3000,
    taskIdentityDigest: hash({ schema: 'EC-ARCHAITECT-TASK-IDENTITY-V1', taskId: 'task', projectId: 'fixture',
      projectIdentityDigest: identity.identityDigest, planDigest }),
    beforeSnapshotDigest: hash('before'), afterSnapshotDigest: hash('after')
  };
  const ids = ['one', 'two'];
  const receipts = await Promise.all(ids.map(async executionId => {
    const binding = createOfflineBinding({ ...request, executionId }, { snapshotDigest: request.afterSnapshotDigest },
      { unauthorizedPaths: [], ambiguousMutations: [], verifierStartedAt: early },
      [{ executable: '/usr/local/bin/node', argv: ['--version'] }],
      { imageId, image: 'node@' + imageId, launcherSha256: hash('cli'), runtimeVersion: 'fixture', platform: 'linux/arm64' });
    const id = hash([identity.identityDigest, executionId]);
    const body = { schema: 'EC-ARCHAITECT-OFFLINE-OPERATION-V1', id, binding, state: 'PREPARED', resources: [], result: null };
    const file = path.join(dir, id + '.json');
    await fs.writeFile(file, JSON.stringify({ ...body, integrityDigest: hash(body) }), { mode: 0o600 });
    return { file, body };
  }));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { inspectOfflineOperation } from '${new URL('../src/execution-containment.mjs', import.meta.url)}';
    import { verificationObservation, orderVerificationAttempts } from '${new URL('../src/independent-verifier.mjs', import.meta.url)}';
    const records = await Promise.all(['one', 'two'].map(id => inspectOfflineOperation(process.argv[1], JSON.parse(process.argv[2]), id)));
    console.log(JSON.stringify(orderVerificationAttempts(records.map(verificationObservation))));
  `, dir, JSON.stringify(identity)], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout).map(a => [a.startedAt, a.startOrder]), [[early, 'TIED'], [early, 'TIED']]);
  const { body, file } = receipts[0];
  body.binding.scope.verifierStartedAt = late;
  await fs.writeFile(file, JSON.stringify({ ...body, integrityDigest: hash(body) }));
  await assert.rejects(inspectOfflineOperation(dir, identity, 'one'), /RECEIPT_INVALID/);
  await fs.writeFile(file, '{"schema":');
  await assert.rejects(inspectOfflineOperation(dir, identity, 'one'));
});
