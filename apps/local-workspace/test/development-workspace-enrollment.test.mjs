import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureDevelopmentWorkspaceSnapshot, normalizeGitHubOrigin, projectWorkspaceEnrollment,
  WORKSPACE_INVENTORY_SCHEMA } from '../src/development-workspace-enrollment.mjs';

const origin = 'github:example/enrollment';
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-workspace-enrollment-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const publishedRoot = path.join(root, 'published'), workspacePath = path.join(root, 'development');
  await fs.mkdir(publishedRoot);
  git(publishedRoot, 'init', '--quiet');
  git(publishedRoot, 'config', 'user.name', 'Fixture');
  git(publishedRoot, 'config', 'user.email', 'fixture@example.invalid');
  git(publishedRoot, 'remote', 'add', 'origin', 'https://github.com/example/enrollment.git');
  await fs.writeFile(path.join(publishedRoot, 'README.md'), 'published\n');
  git(publishedRoot, 'add', 'README.md'); git(publishedRoot, 'commit', '--quiet', '-m', 'Fixture baseline');
  git(publishedRoot, 'worktree', 'add', '--quiet', '--detach', workspacePath);
  return { root, publishedRoot, workspacePath, input: { workspacePath, publishedRoot, repositoryIdentity: origin } };
}

test('complete inventory includes tracked, untracked and ignored bytes and reconstructs in a fresh process', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.workspacePath, '.gitignore'), 'generated/\n');
  await fs.writeFile(path.join(f.workspacePath, 'untracked.txt'), 'untracked\n');
  await fs.mkdir(path.join(f.workspacePath, 'generated'));
  await fs.writeFile(path.join(f.workspacePath, 'generated', 'build.txt'), 'generated\n');
  const snapshot = await captureDevelopmentWorkspaceSnapshot(f.input);
  assert.equal(snapshot.inventoryAlgorithm, WORKSPACE_INVENTORY_SCHEMA);
  assert.equal(snapshot.entryCount, 6); // root, tracked, ignore file, untracked, generated dir/file
  const script = `import {captureDevelopmentWorkspaceSnapshot} from ${JSON.stringify(new URL('../src/development-workspace-enrollment.mjs', import.meta.url).href)}; console.log(JSON.stringify(await captureDevelopmentWorkspaceSnapshot(${JSON.stringify(f.input)})))`;
  const fresh = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
  assert.deepEqual(fresh, snapshot);
  const record = { projectId: 'fixture', projectIdentityDigest: 'a'.repeat(64), publishedRepositoryRoot: f.publishedRoot,
    repositoryIdentity: origin, ...snapshot };
  const projection = () => projectWorkspaceEnrollment({ history: [record], projectIdentity: { projectId: 'fixture', identityDigest: 'a'.repeat(64) },
    publishedRoot: f.publishedRoot, repositoryIdentity: origin });
  assert.equal((await projection()).workspaces[0].status, 'CURRENT');
  await fs.writeFile(path.join(f.workspacePath, 'generated', 'build.txt'), 'changed\n');
  assert.equal((await projection()).workspaces[0].status, 'STALE');
  assert.equal((await projectWorkspaceEnrollment({ history: [record], projectIdentity: { projectId: 'foreign', identityDigest: 'a'.repeat(64) },
    publishedRoot: f.publishedRoot, repositoryIdentity: origin })).workspaces[0].status, 'CONFLICT');
});

test('each historical workspace keeps its own CURRENT, STALE or CONFLICT validity regardless of enrollment order', async t => {
  const f = await fixture(t);
  const other = path.join(f.root, 'other-development');
  git(f.publishedRoot, 'worktree', 'add', '--quiet', '--detach', other);
  const projectIdentity = { projectId: 'fixture', identityDigest: 'a'.repeat(64) };
  const binding = { projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest,
    publishedRepositoryRoot: f.publishedRoot, repositoryIdentity: origin };
  const record = async (workspacePath, workspaceId, eventId) => ({ ...binding, workspaceId,
    decisionId: `${workspaceId}-decision`, eventId, eventSequence: workspaceId === 'a' ? 3 : 4,
    ...await captureDevelopmentWorkspaceSnapshot({ workspacePath, publishedRoot: f.publishedRoot, repositoryIdentity: origin }) });
  const a = await record(f.workspacePath, 'a', 'event-a');
  const b = await record(other, 'b', 'event-b');
  const input = history => ({ history, projectIdentity, publishedRoot: f.publishedRoot, repositoryIdentity: origin });
  const statuses = async history => (await projectWorkspaceEnrollment(input(history))).workspaces.map(item => [item.workspaceId, item.status]);
  assert.deepEqual(await statuses([a, b]), [['a', 'CURRENT'], ['b', 'CURRENT']]);
  await fs.writeFile(path.join(f.workspacePath, 'README.md'), 'changed a\n');
  assert.deepEqual(await statuses([a, b]), [['a', 'STALE'], ['b', 'CURRENT']]);
  assert.deepEqual(await statuses([b, a]), [['b', 'CURRENT'], ['a', 'STALE']]);
  await fs.writeFile(path.join(other, 'README.md'), 'changed b\n');
  assert.deepEqual(await statuses([a, b]), [['a', 'STALE'], ['b', 'STALE']]);
  await fs.writeFile(path.join(other, 'README.md'), 'published\n');
  const conflictingA = { ...a, projectIdentityDigest: 'b'.repeat(64) };
  assert.deepEqual(await statuses([conflictingA, b]), [['a', 'CONFLICT'], ['b', 'CURRENT']]);
  assert.deepEqual(await statuses([b, conflictingA]), [['b', 'CURRENT'], ['a', 'CONFLICT']]);
  const projected = await projectWorkspaceEnrollment(input([a, b]));
  assert.deepEqual(projected.history, [a, b]);
  assert.equal(projected.workspaces[0].eventId, a.eventId);
  assert.equal(projected.workspaces[1].eventId, b.eventId);
  const script = `import {projectWorkspaceEnrollment} from ${JSON.stringify(new URL('../src/development-workspace-enrollment.mjs', import.meta.url).href)}; console.log(JSON.stringify(await projectWorkspaceEnrollment(${JSON.stringify(input([a, b]))})))`;
  const fresh = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
  assert.deepEqual(fresh, projected);
});

test('changed HEAD, branch, tracked and untracked content invalidate the snapshot', async t => {
  const f = await fixture(t);
  const original = await captureDevelopmentWorkspaceSnapshot(f.input);
  await fs.writeFile(path.join(f.workspacePath, 'README.md'), 'changed\n');
  assert.notEqual((await captureDevelopmentWorkspaceSnapshot(f.input)).inventoryDigest, original.inventoryDigest);
  git(f.workspacePath, 'checkout', '--quiet', '--', 'README.md');
  git(f.workspacePath, 'switch', '--quiet', '-c', 'fixture-branch');
  assert.equal((await captureDevelopmentWorkspaceSnapshot(f.input)).branch, 'fixture-branch');
  await fs.writeFile(path.join(f.workspacePath, 'new.txt'), 'new\n');
  assert.notEqual((await captureDevelopmentWorkspaceSnapshot(f.input)).inventoryDigest, original.inventoryDigest);
  git(f.workspacePath, 'add', 'new.txt'); git(f.workspacePath, 'commit', '--quiet', '-m', 'Next');
  assert.notEqual((await captureDevelopmentWorkspaceSnapshot(f.input)).currentCommit, original.currentCommit);
});

test('secret-bearing files, escaping links, special files and symlinked roots fail closed', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.workspacePath, '.env'), 'TOKEN=x\n');
  await assert.rejects(captureDevelopmentWorkspaceSnapshot(f.input), /WORKSPACE_SECRET_PRESENT/);
  await fs.rm(path.join(f.workspacePath, '.env'));
  await fs.symlink(f.publishedRoot, path.join(f.workspacePath, 'outside'));
  await assert.rejects(captureDevelopmentWorkspaceSnapshot(f.input), /WORKSPACE_SYMLINK_ESCAPE/);
  await fs.rm(path.join(f.workspacePath, 'outside'));
  const alias = path.join(f.root, 'alias'); await fs.symlink(f.workspacePath, alias);
  await assert.rejects(captureDevelopmentWorkspaceSnapshot({ ...f.input, workspacePath: alias }), /WORKSPACE_PATH_INVALID/);
  const fifo = path.join(f.workspacePath, 'pipe');
  execFileSync('mkfifo', [fifo]);
  await assert.rejects(captureDevelopmentWorkspaceSnapshot(f.input), /WORKSPACE_SPECIAL_FILE/);
});

test('origin and Git common-directory substitution are rejected', async t => {
  const f = await fixture(t);
  assert.equal(normalizeGitHubOrigin('git@github.com:Example/Enrollment.git'), origin);
  git(f.workspacePath, 'remote', 'set-url', 'origin', 'https://github.com/other/repository.git');
  await assert.rejects(captureDevelopmentWorkspaceSnapshot(f.input), /WORKSPACE_REPOSITORY_CONFLICT/);
  git(f.workspacePath, 'remote', 'set-url', 'origin', 'https://github.com/example/enrollment.git');
  const foreign = path.join(f.root, 'foreign'); await fs.mkdir(foreign); git(foreign, 'init', '--quiet');
  git(foreign, 'remote', 'add', 'origin', 'https://github.com/example/enrollment.git');
  await assert.rejects(captureDevelopmentWorkspaceSnapshot({ ...f.input, workspacePath: foreign }), /WORKSPACE_REPOSITORY_CONFLICT/);
});

test('hard-linked content is rejected before hashing or enrollment', async t => {
  const f = await fixture(t);
  await fs.link(path.join(f.workspacePath, 'README.md'), path.join(f.workspacePath, 'alias.txt'));
  await assert.rejects(captureDevelopmentWorkspaceSnapshot(f.input), /WORKSPACE_INVENTORY_STALE/);
});
