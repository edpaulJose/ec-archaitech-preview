import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { authorizationDigest } from './authorization/authorization-repository.mjs';

const run = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const MAX_FILE = 64 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export class DisposableChangeVerificationError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function deny(code) { throw new DisposableChangeVerificationError(code); }
function safeRelative(value) {
  return typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) &&
    !value.includes('\\') && !value.includes('\0') &&
    value.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git');
}

async function git(root, args) {
  try {
    const { stdout } = await run('/usr/bin/git', [
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
      '-c', 'submodule.recurse=false', ...args,
    ], { cwd: root, env: { PATH: '/usr/bin:/bin', LANG: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch { deny('DISPOSABLE_CHANGE_GIT_UNAVAILABLE'); }
}

async function observed(root, relative) {
  const file = path.join(root, relative);
  const entry = await fs.lstat(file);
  if (entry.isSymbolicLink()) {
    const target = await fs.readlink(file);
    return { kind: 'symlink', mode: entry.mode & 0o777, sha256: sha256(Buffer.from(target)),
      linkTarget: target };
  }
  if (!entry.isFile() || entry.size > MAX_FILE || entry.nlink !== 1) {
    deny('DISPOSABLE_CHANGE_OBJECT_INVALID');
  }
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE ||
        before.dev !== entry.dev || before.ino !== entry.ino) {
      deny('DISPOSABLE_CHANGE_OBJECT_CHANGED');
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (bytes.length !== before.size || after.dev !== before.dev ||
        after.ino !== before.ino || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || after.mode !== before.mode) {
      deny('DISPOSABLE_CHANGE_OBJECT_CHANGED');
    }
    return { kind: 'file', mode: before.mode & 0o777, sha256: sha256(bytes) };
  } finally { await handle.close(); }
}

async function walk(root, parent = '', entries = new Map()) {
  for (const dirent of await fs.readdir(path.join(root, parent), { withFileTypes: true })) {
    const relative = parent ? `${parent}/${dirent.name}` : dirent.name;
    if (relative === '.git') continue;
    if (!safeRelative(relative)) deny('DISPOSABLE_CHANGE_PATH_INVALID');
    if (dirent.isDirectory()) {
      const stat = await fs.lstat(path.join(root, relative));
      if (!stat.isDirectory()) deny('DISPOSABLE_CHANGE_DIRECTORY_CHANGED');
      await walk(root, relative, entries);
    } else {
      entries.set(relative, await observed(root, relative));
    }
  }
  return entries;
}

/** Read only. Neither provider output nor the disposable worktree index is used as change evidence. */
export async function verifyDisposableChanges({ receipt, approvedWritePaths = [] }) {
  if (process.platform !== 'darwin') deny('DISPOSABLE_CHANGE_PLATFORM_UNQUALIFIED');
  if (!receipt || !SHA.test(receipt.sourceHead) || !SHA.test(receipt.sourceTree) ||
      !path.isAbsolute(receipt.worktreeRoot ?? '') ||
      !path.isAbsolute(receipt.sourceRepositoryRoot ?? '') ||
      !Array.isArray(approvedWritePaths) || !approvedWritePaths.every(safeRelative) ||
      new Set(approvedWritePaths).size !== approvedWritePaths.length) {
    deny('DISPOSABLE_CHANGE_BINDING_INVALID');
  }
  const { integrityDigest, workspaceStatus, recoveryStatus, ...record } = receipt;
  if (integrityDigest !== authorizationDigest(record) ||
      receipt.sourceSnapshotDigest !== authorizationDigest({ head: receipt.sourceHead,
        tree: receipt.sourceTree })) deny('DISPOSABLE_CHANGE_RECEIPT_INVALID');
  const sourceRoot = await fs.realpath(receipt.sourceRepositoryRoot);
  const worktreeRoot = await fs.realpath(receipt.worktreeRoot);
  if (sourceRoot !== receipt.sourceRepositoryRoot || worktreeRoot !== receipt.worktreeRoot ||
      sourceRoot === worktreeRoot || worktreeRoot !== path.join(path.dirname(worktreeRoot), 'worktree')) {
    deny('DISPOSABLE_CHANGE_ROOT_MISMATCH');
  }
  const gitPointer = await fs.lstat(path.join(worktreeRoot, '.git'));
  if (!gitPointer.isFile() || gitPointer.isSymbolicLink() || gitPointer.size > 4096) {
    deny('DISPOSABLE_CHANGE_GIT_METADATA_INVALID');
  }
  const pointer = await fs.readFile(path.join(worktreeRoot, '.git'), 'utf8');
  const expectedGitDirectory = path.join(path.dirname(worktreeRoot), '.mirror', '.git', 'worktrees',
    path.basename(worktreeRoot));
  if (pointer.trim() !== `gitdir: ${expectedGitDirectory}` ||
      await fs.realpath(expectedGitDirectory) !== expectedGitDirectory) {
    deny('DISPOSABLE_CHANGE_GIT_METADATA_INVALID');
  }
  const sourceHead = String(await git(sourceRoot, ['rev-parse', 'HEAD'])).trim();
  const sourceTree = String(await git(sourceRoot, ['rev-parse', 'HEAD^{tree}'])).trim();
  const sourceStatus = await git(sourceRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const worktreeHead = String(await git(worktreeRoot, ['rev-parse', 'HEAD'])).trim();
  const worktreeTree = String(await git(worktreeRoot, ['rev-parse', 'HEAD^{tree}'])).trim();
  if (sourceHead !== receipt.sourceHead || sourceTree !== receipt.sourceTree ||
      sourceStatus.length || worktreeHead !== receipt.sourceHead ||
      worktreeTree !== receipt.sourceTree) deny('DISPOSABLE_CHANGE_BASELINE_CHANGED');

  const tree = await git(worktreeRoot, ['ls-tree', '-rz', '--full-tree', 'HEAD']);
  const baseline = new Map();
  for (const line of tree.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\t(.+)$/s.exec(line);
    if (!match || !safeRelative(match[3]) || baseline.has(match[3])) {
      deny('DISPOSABLE_CHANGE_BASELINE_INVALID');
    }
    const bytes = await git(worktreeRoot, ['cat-file', 'blob', match[2]]);
    baseline.set(match[3], { kind: match[1] === '120000' ? 'symlink' : 'file',
      executable: match[1] === '100755', sha256: sha256(bytes) });
  }
  const actual = await walk(worktreeRoot);
  const changed = [];
  for (const name of [...new Set([...baseline.keys(), ...actual.keys()])].sort()) {
    const before = baseline.get(name), after = actual.get(name);
    const same = before && after && before.kind === after.kind &&
      before.sha256 === after.sha256 &&
      (before.kind === 'symlink' || before.executable === Boolean(after.mode & 0o111));
    if (same) continue;
    changed.push({ path: name, change: !before ? 'ADDED' : !after ? 'DELETED' :
      before.kind !== after.kind ? 'TYPE_CHANGED' : 'MODIFIED',
    before: before ?? null, after: after ?? null });
  }
  const changedSymlink = [...baseline.values(), ...actual.values()].some(item => item.kind === 'symlink');
  const outsideScope = changed.filter(item => !approvedWritePaths.includes(item.path)).map(item => item.path);
  const added = changed.filter(item => item.change === 'ADDED');
  const deleted = changed.filter(item => item.change === 'DELETED');
  const renames = [];
  for (const source of deleted) {
    const matches = added.filter(target => target.after.kind === source.before.kind &&
      target.after.sha256 === source.before.sha256);
    if (matches.length === 1) renames.push({ from: source.path, to: matches[0].path });
  }
  return Object.freeze({ schema: 'EC-ARCHAITECT-DISPOSABLE-CHANGE-VERIFICATION-V1',
    preparationId: receipt.preparationId, workspaceId: receipt.workspaceId,
    grantId: receipt.grantId, sourceHead: receipt.sourceHead,
    changed, renames, outsideScope, changedSymlink,
    gitMetadataStatus: 'POINTER_HEAD_AND_TREE_VERIFIED_OTHER_METADATA_NOT_VERIFIED',
    status: outsideScope.length || changedSymlink ? 'REJECTED' : 'CURRENT',
    independentlyObserved: true });
}

// Protected manifests are inventories of regular files only. Compare full modes
// (including non-executable permission changes), independent of Git's index.
export function compareSealedFiles(before, after, scope) {
  const manifest = files => {
    if (!Array.isArray(files) || files.length > 50000) deny('SEALED_FILES_INVALID');
    const entries = new Map();
    for (const entry of files) {
      if (!entry || !safeRelative(entry.path) || /[\x00-\x1f\x7f]/.test(entry.path) ||
          entry.path.normalize('NFC') !== entry.path || entry.path.split('/').some(name => name.toLowerCase() === '.git') ||
          entries.has(entry.path) || Object.keys(entry).sort().join(',') !== 'mode,path,sha256' ||
          !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777 ||
          typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) deny('SEALED_FILES_INVALID');
      entries.set(entry.path, entry);
    }
    for (const name of entries.keys()) {
      let parent = path.posix.dirname(name);
      while (parent !== '.') {
        if (entries.has(parent)) deny('SEALED_FILES_INVALID');
        parent = path.posix.dirname(parent);
      }
    }
    return entries;
  };
  const initial = manifest(before), final = manifest(after);
  if (!Array.isArray(scope) || !scope.length || !scope.every(safeRelative) ||
      new Set(scope).size !== scope.length) deny('SEALED_SCOPE_INVALID');
  const authorized = new Set(scope);
  const changes = [];
  for (const name of [...new Set([...initial.keys(), ...final.keys()])].sort()) {
    const from = initial.get(name), to = final.get(name);
    if (from && to && from.mode === to.mode && from.sha256 === to.sha256) continue;
    if (!authorized.has(name)) deny('SEALED_CHANGE_OUTSIDE_SCOPE');
    changes.push({ path: name, before: from ?? null, after: to ?? null });
  }
  return changes;
}
