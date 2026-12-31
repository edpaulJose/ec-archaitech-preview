import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { authorizationDigest } from './authorization/authorization-repository.mjs';

const run = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SCHEMA = 'EC-ARCHAITECT-DISPOSABLE-GIT-WORKTREE-V1';

export class DisposableGitWorktreeError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function deny(code) { throw new DisposableGitWorktreeError(code); }

async function git(args, cwd, home) {
  const result = await run('/usr/bin/git', ['-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', ...args], { cwd, env: {
    HOME: home, PATH: '/usr/bin:/bin', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  }, timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true })
    .catch(() => deny('DISPOSABLE_GIT_COMMAND_FAILED'));
  return String(result.stdout).trim();
}

async function privateDirectory(directory) {
  const stat = await fs.lstat(directory).catch(() => deny('DISPOSABLE_GIT_DIRECTORY_UNAVAILABLE'));
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    deny('DISPOSABLE_GIT_DIRECTORY_INVALID');
  }
  return stat;
}

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Git metadata is created only in the disposable workspace, never in the source repository. */
export class DisposableGitWorktree {
  constructor({ workspaceStore, binding }) {
    if (!workspaceStore || !binding?.projectId || !binding?.repositoryRoot) deny('DISPOSABLE_GIT_CONFIGURATION_INVALID');
    this.workspaceStore = workspaceStore;
    this.binding = binding;
  }

  async prepare({ grant }) {
    if (process.platform !== 'darwin') deny('DISPOSABLE_GIT_PLATFORM_NOT_QUALIFIED');
    const intent = grant?.intent;
    if (grant?.status !== 'ISSUED' || !ID.test(grant.grantId) ||
        intent?.project?.projectId !== this.binding.projectId ||
        intent.project.projectIdentityDigest !== this.binding.projectIdentityDigest ||
        intent.repository.canonicalRoot !== this.binding.repositoryRoot ||
        intent.repository.repositoryIdentity !== this.binding.repositoryIdentity ||
        !SHA.test(intent.repository.baselineHead)) deny('DISPOSABLE_GIT_GRANT_MISMATCH');
    const workspace = await this.workspaceStore.read(intent.workspace.workspaceId);
    if (workspace.status !== 'ACTIVE' || workspace.projectId !== this.binding.projectId ||
        workspace.projectIdentityDigest !== this.binding.projectIdentityDigest ||
        workspace.workspaceRoot !== intent.workspace.canonicalRoot ||
        workspace.policyDigest !== intent.workspace.policyDigest ||
        authorizationDigest(workspace) !== intent.workspace.workspaceIdentityDigest) {
      deny('DISPOSABLE_GIT_WORKSPACE_MISMATCH');
    }
    const source = await fs.realpath(this.binding.repositoryRoot)
      .catch(() => deny('DISPOSABLE_GIT_SOURCE_UNAVAILABLE'));
    if (source !== this.binding.repositoryRoot) deny('DISPOSABLE_GIT_SOURCE_MISMATCH');
    const workspaceRoot = await fs.realpath(workspace.workspaceRoot)
      .catch(() => deny('DISPOSABLE_GIT_WORKSPACE_UNAVAILABLE'));
    if (workspaceRoot !== workspace.workspaceRoot) deny('DISPOSABLE_GIT_WORKSPACE_MISMATCH');
    const stat = await privateDirectory(workspaceRoot);
    if (`${stat.dev}:${stat.ino}` !== intent.workspace.rootInstanceId) {
      deny('DISPOSABLE_GIT_WORKSPACE_MISMATCH');
    }
    const contents = await fs.readdir(workspaceRoot);
    if (contents.length !== 0) deny('DISPOSABLE_GIT_WORKSPACE_NOT_EMPTY');
    const home = path.join(workspaceRoot, '.git-home');
    await fs.mkdir(home, { mode: 0o700 });
    const actualRoot = await git(['rev-parse', '--show-toplevel'], source, home);
    const head = await git(['rev-parse', 'HEAD'], source, home);
    const tree = await git(['rev-parse', 'HEAD^{tree}'], source, home);
    const dirty = await git(['status', '--porcelain=v1', '--untracked-files=all'], source, home);
    if (actualRoot !== source || head !== intent.repository.baselineHead || dirty ||
        authorizationDigest({ head, tree }) !== intent.repository.sourceSnapshotDigest) {
      deny('DISPOSABLE_GIT_SOURCE_CHANGED');
    }
    const mirror = path.join(workspaceRoot, '.mirror');
    const worktree = path.join(workspaceRoot, 'worktree');
    await git(['clone', '--no-local', '--no-hardlinks',
      '--no-checkout', '--', source, mirror], workspaceRoot, home);
    await git(['worktree', 'add', '--detach', '--', worktree, head], mirror, home);
    const observedHead = await git(['rev-parse', 'HEAD'], worktree, home);
    const observedTree = await git(['rev-parse', 'HEAD^{tree}'], worktree, home);
    const observedRoot = await git(['rev-parse', '--show-toplevel'], worktree, home);
    const observedDirty = await git(['status', '--porcelain=v1', '--untracked-files=all'], worktree, home);
    if (observedHead !== head || observedTree !== tree || observedRoot !== worktree || observedDirty) {
      deny('DISPOSABLE_GIT_PREPARATION_INVALID');
    }
    const record = { schema: SCHEMA, preparationId: randomUUID(), projectId: this.binding.projectId,
      projectIdentityDigest: this.binding.projectIdentityDigest, repositoryIdentity: this.binding.repositoryIdentity,
      sourceRepositoryRoot: source, sourceHead: head, sourceTree: tree, sourceSnapshotDigest: intent.repository.sourceSnapshotDigest,
      workspaceId: workspace.workspaceId, workspaceIdentityDigest: intent.workspace.workspaceIdentityDigest,
      worktreeRoot: worktree, grantId: grant.grantId, planId: intent.plan.planId,
      planRevision: intent.plan.revision, planDigest: intent.plan.planDigest,
      taskId: intent.request.taskId, policyDigest: workspace.policyDigest,
      cleanupReceiptId: intent.workspace.cleanupReceiptId, preparedAt: new Date().toISOString(),
      executionAuthorization: 'not-granted', providerExecution: 'disabled' };
    const receipt = { ...record, integrityDigest: authorizationDigest(record) };
    const receiptFile = path.join(path.dirname(workspaceRoot), `${workspace.workspaceId}.git-preparation.json`);
    const handle = await fs.open(receiptFile, 'wx', 0o600)
      .catch(error => error.code === 'EEXIST' ? deny('DISPOSABLE_GIT_ALREADY_PREPARED') : Promise.reject(error));
    try {
      await handle.writeFile(JSON.stringify(receipt) + '\n');
      await handle.sync();
    } finally { await handle.close(); }
    await syncDirectory(path.dirname(receiptFile));
    return receipt;
  }

  async read(workspaceId) {
    if (!ID.test(workspaceId)) deny('DISPOSABLE_GIT_WORKSPACE_MISMATCH');
    const workspace = await this.workspaceStore.read(workspaceId);
    const file = path.join(path.dirname(workspace.workspaceRoot), `${workspaceId}.git-preparation.json`);
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => deny('DISPOSABLE_GIT_RECEIPT_UNAVAILABLE'));
    let bytes;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
          (stat.mode & 0o077) !== 0 || stat.size > 64 * 1024) deny('DISPOSABLE_GIT_RECEIPT_INVALID');
      bytes = await handle.readFile();
      if (bytes.length !== stat.size) deny('DISPOSABLE_GIT_RECEIPT_INVALID');
    } finally { await handle.close(); }
    let receipt;
    try { receipt = JSON.parse(bytes.toString('utf8')); } catch { deny('DISPOSABLE_GIT_RECEIPT_INVALID'); }
    const { integrityDigest, ...record } = receipt;
    if (receipt.schema !== SCHEMA || receipt.workspaceId !== workspaceId ||
        receipt.projectId !== this.binding.projectId ||
        receipt.projectIdentityDigest !== workspace.projectIdentityDigest ||
        receipt.repositoryIdentity !== this.binding.repositoryIdentity ||
        receipt.policyDigest !== workspace.policyDigest ||
        (workspace.status === 'ACTIVE' && receipt.workspaceIdentityDigest !== authorizationDigest(workspace)) ||
        receipt.worktreeRoot !== path.join(workspace.workspaceRoot, 'worktree') ||
        integrityDigest !== authorizationDigest(record)) deny('DISPOSABLE_GIT_RECEIPT_INVALID');
    return { ...receipt, workspaceStatus: workspace.status,
      recoveryStatus: workspace.status === 'ACTIVE' ? 'PREPARED_UNDISPATCHED' : workspace.status };
  }

  async cleanup(workspaceId) {
    await this.read(workspaceId);
    return this.workspaceStore.cleanup(workspaceId);
  }
}
