import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const MAX_ENTRIES = 50_000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
export const WORKSPACE_INVENTORY_SCHEMA = 'EC-ARCHAITECT-WORKSPACE-INVENTORY-V1';
export const WORKSPACE_ENROLLMENT_SCHEMA = 'EC-ARCHAITECT-DEVELOPMENT-WORKSPACE-ENROLLMENT-V1';
const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = code => { const error = new Error(code); error.code = code; throw error; };
const sortPaths = (a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
const secretName = name => /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|\.ssh|\.aws|\.git-credentials|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|credentials(?:\..+)?|secrets?(?:\..+)?|.*\.(?:pem|p12|pfx|key|kdbx))$/i.test(name);

async function git(root, ...args) {
  try {
    const { stdout } = await runFile('git', args, { cwd: root, shell: false, timeout: 10_000, maxBuffer: 8192,
      windowsHide: true, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    const value = stdout.trim();
    if (!value || value.includes('\n') || value.includes('\r')) fail('WORKSPACE_GIT_INVALID');
    return value;
  } catch { fail('WORKSPACE_GIT_INVALID'); }
}

export function normalizeGitHubOrigin(value) {
  let owner, repository;
  const ssh = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(value);
  if (ssh) [, owner, repository] = ssh;
  else {
    let url;
    try { url = new URL(value); } catch { fail('WORKSPACE_ORIGIN_INVALID'); }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || url.search || url.hash) fail('WORKSPACE_ORIGIN_INVALID');
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url.pathname);
    if (!match) fail('WORKSPACE_ORIGIN_INVALID');
    [, owner, repository] = match;
  }
  return `github:${owner}/${repository}`.toLowerCase();
}

async function openedFileDigest(file, stat) {
  if (stat.size > MAX_FILE_BYTES) fail('WORKSPACE_INVENTORY_LIMIT');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size ||
        opened.mtimeMs !== stat.mtimeMs || (opened.mode & 0o7777) !== (stat.mode & 0o7777)) fail('WORKSPACE_INVENTORY_STALE');
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.alloc(1024 * 1024);
    let position = 0;
    while (position < stat.size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - position), position);
      if (!bytesRead) fail('WORKSPACE_INVENTORY_STALE');
      hash.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat();
    const linked = await fs.lstat(file);
    if (linked.dev !== opened.dev || linked.ino !== opened.ino || linked.nlink !== 1 ||
        after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) fail('WORKSPACE_INVENTORY_STALE');
    return hash.digest('hex');
  } finally { await handle.close(); }
}

async function inventoryPass(root) {
  const entries = [];
  let totalBytes = 0;
  async function visit(directory, relative = '') {
    const before = await fs.lstat(directory);
    if (!before.isDirectory() || before.isSymbolicLink()) fail('WORKSPACE_DIRECTORY_INVALID');
    if (entries.length >= MAX_ENTRIES) fail('WORKSPACE_INVENTORY_LIMIT');
    entries.push({ path: relative || '.', type: 'directory', mode: before.mode & 0o7777, size: before.size });
    const names = await fs.readdir(directory, { encoding: 'buffer' });
    for (const rawName of names) {
      let name;
      try { name = new TextDecoder('utf-8', { fatal: true }).decode(rawName); }
      catch { fail('WORKSPACE_FILENAME_INVALID'); }
      if (!Buffer.from(name, 'utf8').equals(rawName)) fail('WORKSPACE_FILENAME_INVALID');
      if (name === '.git') {
        if (!relative) continue; // Git control metadata is bound separately.
        fail('WORKSPACE_GIT_METADATA_CONFLICT');
      }
      if (secretName(name)) fail('WORKSPACE_SECRET_PRESENT');
      const childRelative = relative ? `${relative}/${name}` : name;
      if (entries.length >= MAX_ENTRIES) fail('WORKSPACE_INVENTORY_LIMIT');
      const full = path.join(directory, name), st = await fs.lstat(full);
      if (st.isDirectory()) await visit(full, childRelative);
      else if (st.isFile()) {
        totalBytes += st.size;
        if (totalBytes > MAX_TOTAL_BYTES) fail('WORKSPACE_INVENTORY_LIMIT');
        entries.push({ path: childRelative, type: 'file', mode: st.mode & 0o7777, size: st.size, sha256: await openedFileDigest(full, st) });
      } else if (st.isSymbolicLink()) {
        const target = await fs.readlink(full);
        const resolved = path.resolve(directory, target);
        const actual = await fs.realpath(full).catch(() => fail('WORKSPACE_SYMLINK_ESCAPE'));
        if (resolved === root || !resolved.startsWith(root + path.sep) ||
            actual === root || !actual.startsWith(root + path.sep) ||
            resolved.split(path.sep).includes('.git') || actual.split(path.sep).includes('.git')) fail('WORKSPACE_SYMLINK_ESCAPE');
        entries.push({ path: childRelative, type: 'symlink', mode: st.mode & 0o7777, size: st.size, target });
      } else fail('WORKSPACE_SPECIAL_FILE');
    }
    const after = await fs.lstat(directory);
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail('WORKSPACE_INVENTORY_STALE');
  }
  await visit(root);
  entries.sort(sortPaths);
  const record = { schema: WORKSPACE_INVENTORY_SCHEMA, encoding: 'UTF-8', serialization: 'canonical-json-no-newline', ordering: 'bytewise-utf8-relative-path', entries };
  return { algorithm: WORKSPACE_INVENTORY_SCHEMA, entryCount: entries.length,
    inventoryDigest: sha256(Buffer.from(JSON.stringify(canonicalize(record)), 'utf8')), entries };
}

export async function captureDevelopmentWorkspaceSnapshot({ workspacePath, publishedRoot, repositoryIdentity }) {
  if (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath) || typeof publishedRoot !== 'string' || !path.isAbsolute(publishedRoot)) fail('WORKSPACE_PATH_INVALID');
  const [workspace, canonicalRoot] = await Promise.all([fs.realpath(workspacePath), fs.realpath(publishedRoot)]);
  if (workspace !== workspacePath || canonicalRoot !== publishedRoot || workspace === canonicalRoot ||
      (await fs.lstat(workspacePath)).isSymbolicLink()) fail('WORKSPACE_PATH_INVALID');
  const common = await fs.realpath(path.resolve(workspace, await git(workspace, 'rev-parse', '--git-common-dir')));
  const publishedCommon = await fs.realpath(path.resolve(canonicalRoot, await git(canonicalRoot, 'rev-parse', '--git-common-dir')));
  const origin = normalizeGitHubOrigin(await git(workspace, 'remote', 'get-url', 'origin'));
  const publishedOrigin = normalizeGitHubOrigin(await git(canonicalRoot, 'remote', 'get-url', 'origin'));
  if (common !== publishedCommon || origin !== publishedOrigin || origin !== repositoryIdentity.toLowerCase()) fail('WORKSPACE_REPOSITORY_CONFLICT');
  const readGit = async () => ({ head: await git(workspace, 'rev-parse', 'HEAD'),
    branch: (await git(workspace, 'symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => 'DETACHED')),
    baselineCommit: await git(canonicalRoot, 'rev-parse', 'HEAD') });
  const firstGit = await readGit();
  const rootStat = await fs.lstat(workspace);
  const first = await inventoryPass(workspace);
  const second = await inventoryPass(workspace);
  const lastGit = await readGit();
  const lastStat = await fs.lstat(workspace);
  if (rootStat.dev !== lastStat.dev || rootStat.ino !== lastStat.ino ||
      await fs.realpath(workspace) !== workspace ||
      common !== await fs.realpath(path.resolve(workspace, await git(workspace, 'rev-parse', '--git-common-dir'))) ||
      common !== await fs.realpath(path.resolve(canonicalRoot, await git(canonicalRoot, 'rev-parse', '--git-common-dir'))) ||
      origin !== normalizeGitHubOrigin(await git(workspace, 'remote', 'get-url', 'origin')) ||
      origin !== normalizeGitHubOrigin(await git(canonicalRoot, 'remote', 'get-url', 'origin'))) fail('WORKSPACE_REPOSITORY_CONFLICT');
  if (JSON.stringify(first) !== JSON.stringify(second) || JSON.stringify(firstGit) !== JSON.stringify(lastGit)) fail('WORKSPACE_INVENTORY_STALE');
  return Object.freeze({ workspaceRealpath: workspace, gitCommonDirectory: common, origin,
    baselineCommit: firstGit.baselineCommit, currentCommit: firstGit.head,
    branch: firstGit.branch === 'DETACHED' ? null : firstGit.branch, detached: firstGit.branch === 'DETACHED',
    inventoryAlgorithm: first.algorithm, inventoryDigest: first.inventoryDigest, entryCount: first.entryCount });
}

export async function projectWorkspaceEnrollment({ history = [], projectIdentity, publishedRoot, repositoryIdentity }) {
  const workspaces = [];
  for (const record of history) {
    const binding = { workspaceId: record.workspaceId, decisionId: record.decisionId, eventId: record.eventId,
      eventSequence: record.eventSequence };
    if (record.projectId !== projectIdentity.projectId || record.projectIdentityDigest !== projectIdentity.identityDigest ||
        record.publishedRepositoryRoot !== publishedRoot || record.repositoryIdentity !== repositoryIdentity) {
      workspaces.push({ ...binding, status: 'CONFLICT' });
      continue;
    }
    try {
      const current = await captureDevelopmentWorkspaceSnapshot({ workspacePath: record.workspaceRealpath, publishedRoot, repositoryIdentity });
      const identityKeys = ['workspaceRealpath', 'gitCommonDirectory', 'origin'];
      const snapshotKeys = ['baselineCommit', 'currentCommit', 'branch', 'detached', 'inventoryAlgorithm', 'inventoryDigest', 'entryCount'];
      const status = identityKeys.some(key => current[key] !== record[key]) ? 'CONFLICT' :
        snapshotKeys.some(key => current[key] !== record[key]) ? 'STALE' : 'CURRENT';
      workspaces.push({ ...binding, status, current });
    } catch (error) {
      workspaces.push({ ...binding,
        status: error.code === 'WORKSPACE_REPOSITORY_CONFLICT' || error.code === 'WORKSPACE_PATH_INVALID' ? 'CONFLICT' : 'STALE',
        diagnostics: [error.code ?? 'WORKSPACE_INVENTORY_UNAVAILABLE'] });
    }
  }
  return { history, workspaces, executionAuthorization: 'not-granted' };
}
