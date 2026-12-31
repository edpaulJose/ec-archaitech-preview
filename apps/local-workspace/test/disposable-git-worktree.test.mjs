import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { authorizationDigest } from '../src/authorization/authorization-repository.mjs';
import { DisposableExecutionWorkspaceStore, createWorkspacePolicy } from '../src/disposable-execution-workspace.mjs';
import { DisposableGitWorktree } from '../src/disposable-git-worktree.mjs';
import { verifyDisposableChanges } from '../src/disposable-change-verification.mjs';

const git = (repo, ...args) => execFileSync('/usr/bin/git', ['-C', repo, ...args],
  { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();

async function gitMetadata(root) {
  const entries = [];
  async function walk(directory, prefix = '') {
    for (const item of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = path.join(prefix, item.name);
      if (item.isDirectory()) await walk(path.join(directory, item.name), relative);
      else if (item.isFile()) entries.push([relative,
        createHash('sha256').update(await readFile(path.join(directory, item.name))).digest('hex')]);
      else entries.push([relative, item.isSymbolicLink() ? 'SYMLINK' : 'SPECIAL']);
    }
  }
  await walk(root);
  return entries;
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ec-disposable-worktree-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const data = path.join(root, 'data');
  await mkdir(source, { mode: 0o700 });
  await mkdir(data, { mode: 0o700 });
  execFileSync('/usr/bin/git', ['init', '--quiet', source]);
  await writeFile(path.join(source, 'README.md'), 'Disposable source\n');
  git(source, 'add', 'README.md');
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--quiet', '-m', 'fixture');
  const head = git(source, 'rev-parse', 'HEAD');
  const tree = git(source, 'rev-parse', 'HEAD^{tree}');
  const binding = { projectId: 'project-one', projectIdentityDigest: 'a'.repeat(64),
    repositoryRoot: source, repositoryIdentity: 'fixture:project-one' };
  const store = new DisposableExecutionWorkspaceStore(data, { ...binding, identityDigest: binding.projectIdentityDigest });
  const policy = createWorkspacePolicy({ projectIdentity: {
    ...binding, identityDigest: binding.projectIdentityDigest,
  } });
  const workspace = await store.create({ policy, workspaceId: 'workspace-one' });
  const workspaceStat = await stat(workspace.workspaceRoot);
  const grant = { grantId: 'grant-one', status: 'ISSUED', intent: {
    project: { projectId: binding.projectId, projectIdentityDigest: binding.projectIdentityDigest },
    repository: { canonicalRoot: source, repositoryIdentity: binding.repositoryIdentity,
      baselineHead: head, sourceSnapshotDigest: authorizationDigest({ head, tree }) },
    workspace: { workspaceId: workspace.workspaceId, canonicalRoot: workspace.workspaceRoot,
      workspaceIdentityDigest: authorizationDigest(workspace), rootInstanceId: `${workspaceStat.dev}:${workspaceStat.ino}`,
      policyDigest: workspace.policyDigest, cleanupReceiptId: 'cleanup-one' },
    plan: { planId: 'plan-one', revision: 1, planDigest: 'b'.repeat(64) },
    request: { taskId: 'task-one' },
  } };
  return { root, source, data, store, workspace, binding, grant, head, tree,
    preparer: new DisposableGitWorktree({ workspaceStore: store, binding }) };
}

test('prepares a detached disposable worktree without touching source metadata',
  { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const sourceEntries = await gitMetadata(path.join(f.source, '.git'));
  const receipt = await f.preparer.prepare({ grant: f.grant });
  assert.equal(receipt.sourceHead, f.head);
  assert.equal(receipt.sourceTree, f.tree);
  assert.equal(git(receipt.worktreeRoot, 'rev-parse', 'HEAD'), f.head);
  assert.equal(await readFile(path.join(receipt.worktreeRoot, 'README.md'), 'utf8'), 'Disposable source\n');
  assert.deepEqual(await gitMetadata(path.join(f.source, '.git')), sourceEntries);
  assert.equal((await f.preparer.read('workspace-one')).recoveryStatus, 'PREPARED_UNDISPATCHED');
  await assert.rejects(f.preparer.prepare({ grant: f.grant }), /DISPOSABLE_GIT_WORKSPACE_NOT_EMPTY/);
  await f.preparer.cleanup('workspace-one');
  assert.equal((await f.preparer.read('workspace-one')).workspaceStatus, 'CLEANED');
});

test('workspace, source, plan and project substitution fail closed',
  { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.preparer.prepare({ grant: { ...f.grant, intent: { ...f.grant.intent,
    project: { ...f.grant.intent.project, projectId: 'project-two' } } } }), /DISPOSABLE_GIT_GRANT_MISMATCH/);
  await assert.rejects(f.preparer.prepare({ grant: { ...f.grant, intent: { ...f.grant.intent,
    workspace: { ...f.grant.intent.workspace, workspaceIdentityDigest: 'f'.repeat(64) } } } }),
  /DISPOSABLE_GIT_WORKSPACE_MISMATCH/);
  await assert.rejects(f.preparer.prepare({ grant: { ...f.grant, intent: { ...f.grant.intent,
    repository: { ...f.grant.intent.repository, baselineHead: 'f'.repeat(40) } } } }),
  /DISPOSABLE_GIT_SOURCE_CHANGED/);
  const g = await fixture(t);
  await writeFile(path.join(g.source, 'uncommitted.txt'), 'not part of approved source');
  await assert.rejects(g.preparer.prepare({ grant: g.grant }), /DISPOSABLE_GIT_SOURCE_CHANGED/);
  assert.equal(git(g.source, 'status', '--porcelain=v1', '--untracked-files=all'), '?? uncommitted.txt');
});

test('preparation receipt survives a fresh instance and detects modified bytes',
  { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  await f.preparer.prepare({ grant: f.grant });
  const reopened = new DisposableGitWorktree({ workspaceStore:
    new DisposableExecutionWorkspaceStore(f.data, { ...f.binding, identityDigest: f.binding.projectIdentityDigest }),
    binding: f.binding });
  assert.equal((await reopened.read('workspace-one')).sourceHead, f.head);
  const receiptFile = path.join(path.dirname(f.workspace.workspaceRoot), 'workspace-one.git-preparation.json');
  const text = await readFile(receiptFile, 'utf8');
  await writeFile(receiptFile, text.replace('task-one', 'task-two'));
  await assert.rejects(reopened.read('workspace-one'), /DISPOSABLE_GIT_RECEIPT_INVALID/);
  await unlink(receiptFile);
  await symlink(path.join(f.source, 'README.md'), receiptFile);
  await assert.rejects(reopened.read('workspace-one'), /DISPOSABLE_GIT_RECEIPT_UNAVAILABLE/);
});

test('independent change verification observes actual bytes, deletion, addition and scope',
  { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const receipt = await f.preparer.prepare({ grant: f.grant });
  const clean = await verifyDisposableChanges({ receipt, approvedWritePaths: ['README.md'] });
  assert.equal(clean.status, 'CURRENT');
  assert.deepEqual(clean.changed, []);
  await writeFile(path.join(receipt.worktreeRoot, 'README.md'), 'Changed in disposable worktree\n');
  const modified = await verifyDisposableChanges({ receipt, approvedWritePaths: ['README.md'] });
  assert.equal(modified.status, 'CURRENT');
  assert.deepEqual(modified.changed.map(item => [item.path, item.change]), [['README.md', 'MODIFIED']]);
  assert.notEqual(modified.changed[0].before.sha256, modified.changed[0].after.sha256);
  await writeFile(path.join(receipt.worktreeRoot, 'unapproved.txt'), 'Outside scope');
  const rejected = await verifyDisposableChanges({ receipt, approvedWritePaths: ['README.md'] });
  assert.equal(rejected.status, 'REJECTED');
  assert.deepEqual(rejected.outsideScope, ['unapproved.txt']);
  await unlink(path.join(receipt.worktreeRoot, 'README.md'));
  const deletion = await verifyDisposableChanges({ receipt,
    approvedWritePaths: ['README.md', 'unapproved.txt'] });
  assert.ok(deletion.changed.some(item => item.path === 'README.md' && item.change === 'DELETED'));
  assert.equal(git(f.source, 'status', '--porcelain=v1', '--untracked-files=all'), '');
});

test('independent change verification rejects symlink and source substitution',
  { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const receipt = await f.preparer.prepare({ grant: f.grant });
  await symlink('/etc/passwd', path.join(receipt.worktreeRoot, 'link'));
  const result = await verifyDisposableChanges({ receipt, approvedWritePaths: ['link'] });
  assert.equal(result.status, 'REJECTED');
  assert.equal(result.changedSymlink, true);
  await writeFile(path.join(f.source, 'unexpected.txt'), 'Source changed');
  await assert.rejects(verifyDisposableChanges({ receipt, approvedWritePaths: ['link'] }),
    /DISPOSABLE_CHANGE_BASELINE_CHANGED/);
});

test('independent change verification identifies exact-content renames and requires both paths in scope',
  { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const receipt = await f.preparer.prepare({ grant: f.grant });
  await rename(path.join(receipt.worktreeRoot, 'README.md'),
    path.join(receipt.worktreeRoot, 'RENAMED.md'));
  const limited = await verifyDisposableChanges({ receipt, approvedWritePaths: ['RENAMED.md'] });
  assert.equal(limited.status, 'REJECTED');
  assert.deepEqual(limited.outsideScope, ['README.md']);
  assert.deepEqual(limited.renames, [{ from: 'README.md', to: 'RENAMED.md' }]);
  const complete = await verifyDisposableChanges({ receipt,
    approvedWritePaths: ['README.md', 'RENAMED.md'] });
  assert.equal(complete.status, 'CURRENT');
});
