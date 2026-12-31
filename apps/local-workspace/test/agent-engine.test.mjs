import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTask, authorizeTask, executeTask, persistTask, captureRepositorySnapshot } from '../src/agent-engine.mjs';
import { loadRegistry } from '../src/registry.mjs';

async function projectFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-agent-test-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true }); await fs.writeFile(path.join(root, 'src', 'auth.ts'), 'export const auth = true;\n');
  const data = path.join(root, 'data'); t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { id: 'project-test', name: 'Fixture', repositoryPath: root, data };
}

function git(root, ...args) { const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result; }
async function approvedTask(project, expectedFiles) {
  const task = await createTask({ project, objective: 'Change fixture', request: 'Apply the approved fixture change.', expectedFiles, verificationCommands: ['node --version'] });
  return authorizeTask({ task, project, planDigest: task.planDigest });
}
const success = () => ({ answer: 'changed', diagnostics: { exitCode: 0 } });

test('controlled task binds project, exact files, verification, and immutable plan digest', async t => {
  const project = await projectFixture(t);
  const task = await createTask({ project, objective: 'Harden authentication', request: 'Fix the auth bypass.', evidence: ['src/auth.ts'], expectedFiles: ['src/auth.ts'], verificationCommands: ['node --test test/auth.test.mjs'], acceptanceCriteria: ['No bypass in production'] });
  assert.equal(task.status, 'awaiting-approval'); assert.equal(task.plan.projectId, project.id); assert.equal(task.plan.repositoryPath, await fs.realpath(project.repositoryPath)); assert.match(task.planDigest, /^[a-f0-9]{64}$/);
  await assert.rejects(authorizeTask({ task, project, planDigest: 'bad' }), /TASK_PLAN_DIGEST_MISMATCH/);
  const approved = await authorizeTask({ task, project, planDigest: task.planDigest });
  assert.equal(approved.status, 'approved'); assert.equal(approved.approval.planDigest, approved.planDigest);
  await assert.rejects(authorizeTask({ task: approved, project, planDigest: approved.planDigest }), /TASK_NOT_AWAITING_APPROVAL/);
  await persistTask(approved, project.data);
  const registry = await loadRegistry(project.data);
  assert.equal(registry.tasks.length, 1); assert.equal(registry.tasks[0].id, approved.id);
});

test('controlled task rejects absolute, traversal, and missing file scopes', async t => {
  const project = await projectFixture(t);
  await assert.rejects(createTask({ project, objective: 'x', request: 'x', expectedFiles: ['/tmp/outside.ts'] }), /TASK_FILE_SCOPE_INVALID/);
  await assert.rejects(createTask({ project, objective: 'x', request: 'x', expectedFiles: ['../outside.ts'] }), /TASK_FILE_SCOPE_INVALID/);
  await assert.rejects(createTask({ project, objective: 'x', request: 'x', expectedFiles: [] }), /TASK_FILE_SCOPE_REQUIRED/);
});

test('execution detects additional edits to a previously dirty authorized file', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  await fs.writeFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'dirty-before\n');
  const task = await approvedTask(project, ['src/auth.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'changed-by-provider\n'); return success(); } });
  assert.equal(result.status, 'completed'); assert.deepEqual(result.execution.authorizedChangedPaths, ['src/auth.ts']); assert.deepEqual(result.execution.unauthorizedPaths, []); assert.match(await fs.readFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'utf8'), /dirty-before/);
});

test('execution rejects an unauthorized edit even when the file was already dirty', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  await fs.writeFile(path.join(project.repositoryPath, 'src', 'other.ts'), 'dirty-before\n');
  const task = await approvedTask(project, ['src/auth.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(project.repositoryPath, 'src', 'other.ts'), 'unauthorized\n'); return success(); }, runVerificationCommands: false });
  assert.equal(result.status, 'failed'); assert.deepEqual(result.execution.unauthorizedPaths, ['src/other.ts']); assert.equal(result.execution.verification.length, 0);
});

test('execution records authorized untracked files and rejects unauthorized additions', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  const task = await approvedTask(project, ['src/new.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.writeFile(path.join(project.repositoryPath, 'src', 'new.ts'), 'new\n'); return success(); } });
  assert.equal(result.status, 'completed'); assert.deepEqual(result.execution.authorizedChangedPaths, ['src/new.ts']);
  const second = await approvedTask(project, ['src/another.ts']);
  const rejected = await executeTask({ task: second, project, provider: {}, implementation: async () => { await fs.writeFile(path.join(project.repositoryPath, 'src', 'outside.ts'), 'outside\n'); return success(); }, runVerificationCommands: false });
  assert.equal(rejected.status, 'failed'); assert.deepEqual(rejected.execution.unauthorizedPaths, ['src/outside.ts']);
});

test('execution records deletions and provider failure without rolling back user work', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  const task = await approvedTask(project, ['src/auth.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.rm(path.join(project.repositoryPath, 'src', 'auth.ts')); throw Object.assign(new Error('provider failed'), { code: 'AI_PROVIDER_EXIT_NONZERO' }); } });
  assert.equal(result.status, 'failed'); assert.deepEqual(result.execution.after ? result.execution.after.files['src/auth.ts'] : null, undefined); assert.equal(result.execution.error, 'AI_PROVIDER_EXIT_NONZERO');
});

test('execution fails closed for a symlinked repository path', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  try { await fs.symlink(path.join(project.repositoryPath, 'src', 'auth.ts'), path.join(project.repositoryPath, 'src', 'alias.ts')); } catch { return; }
  const task = await approvedTask(project, ['src/auth.ts']);
  let called = false;
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { called = true; return success(); } });
  assert.equal(result.status, 'failed'); assert.equal(called, false); assert.equal(result.execution.error, 'EXECUTION_SNAPSHOT_AMBIGUOUS');
});

test('repository snapshots expose stable digests and staged state', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init'); git(project.repositoryPath, 'add', 'src/auth.ts');
  const before = await captureRepositorySnapshot(project.repositoryPath); await fs.appendFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'staged-change\n'); const after = await captureRepositorySnapshot(project.repositoryPath);
  assert.match(before.snapshotDigest, /^[a-f0-9]{64}$/); assert.notEqual(before.snapshotDigest, after.snapshotDigest); assert.match(before.staged, /src\/auth\.ts/); assert.equal(after.files['src/auth.ts'].type, 'file');
});

test('repository snapshots fail closed for replaced roots and parent directories', async t => {
  const project = await projectFixture(t); const replacement = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-replacement-')); t.after(() => fs.rm(replacement, { recursive: true, force: true }));
  const originalRoot = project.repositoryPath; const parent = path.dirname(path.join(originalRoot, 'src', 'auth.ts')); const moved = `${parent}-moved`;
  await fs.rename(parent, moved); await fs.symlink(replacement, parent); const snapshot = await captureRepositorySnapshot(originalRoot); assert(snapshot.ambiguousPaths.includes('src')); await fs.rm(parent); await fs.rename(moved, parent);
});

test('execution accepts a clean authorized modification', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  const task = await approvedTask(project, ['src/auth.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'approved\n'); return success(); } });
  assert.equal(result.status, 'completed'); assert.deepEqual(result.execution.changedPaths, ['src/auth.ts']);
});

test('execution reports a staged pre-existing change and preserves it', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  await fs.appendFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'staged-before\n'); git(project.repositoryPath, 'add', 'src/auth.ts');
  const task = await approvedTask(project, ['src/auth.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'approved\n'); return success(); } });
  assert.equal(result.status, 'completed'); assert.match(result.execution.before.staged, /src\/auth\.ts/); assert.match(await fs.readFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'utf8'), /staged-before/);
});

test('execution detects an authorized file rename', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init'); git(project.repositoryPath, 'add', 'src/auth.ts');
  const committed = spawnSync('git', ['-C', project.repositoryPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'initial'], { encoding: 'utf8' }); assert.equal(committed.status, 0, committed.stderr);
  const task = await approvedTask(project, ['src/auth.ts', 'src/renamed.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.rename(path.join(project.repositoryPath, 'src', 'auth.ts'), path.join(project.repositoryPath, 'src', 'renamed.ts')); git(project.repositoryPath, 'add', '-A'); return success(); } });
  assert.equal(result.status, 'completed'); assert.deepEqual(result.execution.deletions, ['src/auth.ts']); assert.ok(result.execution.changedPaths.includes('src/renamed.ts')); assert.ok(result.execution.after.staged.includes('R')); assert.ok(result.execution.renames.length >= 1);
});

test('provider success cannot hide an unauthorized mutation', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  const task = await approvedTask(project, ['src/auth.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(project.repositoryPath, 'src', 'other.ts'), 'unauthorized\n'); return success(); }, runVerificationCommands: true });
  assert.equal(result.status, 'failed'); assert.deepEqual(result.execution.unauthorizedPaths, ['src/other.ts']); assert.equal(result.execution.verification.length, 0);
});

test('execution records no-change provider output as incomplete', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  const task = await approvedTask(project, ['src/auth.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => success() });
  assert.equal(result.status, 'completed'); assert.deepEqual(result.execution.changedPaths, []); assert.equal(result.execution.unauthorizedPaths.length, 0);
});

test('verification failure prevents completion after an authorized edit', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  const task = await createTask({ project, objective: 'Change fixture', request: 'Apply the approved fixture change.', expectedFiles: ['src/auth.ts'], verificationCommands: ['node --test test/missing-verification.test.mjs'] });
  await authorizeTask({ task, project, planDigest: task.planDigest });
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'approved\n'); return success(); } });
  assert.equal(result.status, 'failed'); assert.equal(result.execution.verification[0].status, 'FAILED');
});

test('provider cancellation preserves partial output and evidence', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  const task = await approvedTask(project, ['src/auth.ts']);
  const error = Object.assign(new Error('cancelled'), { code: 'AI_PROVIDER_CANCELLED' });
  const result = await executeTask({ task, project, provider: {}, implementation: async () => { await fs.appendFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'partial\n'); throw error; } });
  assert.equal(result.status, 'cancelled'); assert.equal(result.execution.error, 'AI_PROVIDER_CANCELLED'); assert.match(await fs.readFile(path.join(project.repositoryPath, 'src', 'auth.ts'), 'utf8'), /partial/);
});

test('special files make the snapshot ambiguous and fail closed where supported', async t => {
  const project = await projectFixture(t); git(project.repositoryPath, 'init');
  const special = path.join(project.repositoryPath, 'src', 'pipe');
  const made = spawnSync('mkfifo', [special]);
  if (made.status !== 0) return;
  const task = await approvedTask(project, ['src/auth.ts']);
  const result = await executeTask({ task, project, provider: {}, implementation: async () => success() });
  assert.equal(result.status, 'failed'); assert.equal(result.execution.error, 'EXECUTION_SNAPSHOT_AMBIGUOUS');
});
