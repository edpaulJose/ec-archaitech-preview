import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsConstants from 'node:fs';
import path from 'node:path';

const MANIFEST_VERSION = 1;
const POLICY_VERSION = 'stable-source-read-1';
const DEFAULT_MAX_FILE_SIZE = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 2;
const CATEGORIES = new Set(['javascript-source', 'jsx-source', 'typescript-source', 'tsx-source', 'package-metadata', 'typescript-configuration', 'javascript-configuration']);

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function diagnostic(code, message, relativePath = null) { return { code, message, path: relativePath }; }

function relativePathValid(value) {
  return typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) && !value.includes('\\') && !value.split('/').some(part => !part || part === '..' || part === '.');
}

function identity(stat) {
  return {
    kind: stat.isFile() ? 'regular-file' : stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'symlink' : 'special',
    dev: Number.isSafeInteger(stat.dev) ? stat.dev : String(stat.dev),
    ino: Number.isSafeInteger(stat.ino) ? stat.ino : String(stat.ino),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    mode: stat.mode & 0o777,
  };
}

function sameIdentity(a, b) {
  return a?.kind === b?.kind && String(a?.dev) === String(b?.dev) && String(a?.ino) === String(b?.ino) && a?.size === b?.size && a?.mtimeMs === b?.mtimeMs && a?.ctimeMs === b?.ctimeMs && a?.mode === b?.mode;
}

function resultBase({ projectIdentityDigest, manifestDigest, requestId, entry, status, diagnostics = [], before = null, after = null, contentSha256 = null, byteLength = 0, encoding = null, consistency = 'not-checked', bytes = null }) {
  return {
    schema: 'EC-ARCHAITECT-STABLE-READ-V1', version: 1, projectIdentityDigest, manifestDigest, readRequestId: requestId,
    path: entry?.path ?? null, category: entry?.category ?? null, status, contentSha256, byteLength, encoding, bytes,
    beforeIdentity: before, afterIdentity: after, consistency, diagnostics: diagnostics.slice().sort((a, b) => String(a.path).localeCompare(String(b.path)) || a.code.localeCompare(b.code)), readPolicyVersion: POLICY_VERSION,
  };
}

function validateManifest({ manifest, projectIdentity, manifestDigest }) {
  if (!manifest || typeof manifest !== 'object') throw new Error('STABLE_READ_MANIFEST_INVALID');
  if (manifest.version !== MANIFEST_VERSION) throw new Error('STABLE_READ_MANIFEST_VERSION_UNSUPPORTED');
  if (manifest.status !== 'COMPLETE') throw new Error('STABLE_READ_MANIFEST_INCOMPLETE');
  if (!projectIdentity?.identityDigest || !projectIdentity.repositoryRoot) throw new Error('STABLE_READ_PROJECT_IDENTITY_REQUIRED');
  if (manifest.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('STABLE_READ_PROJECT_IDENTITY_MISMATCH');
  if (manifest.repositoryRootBinding !== sha256(projectIdentity.identityDigest)) throw new Error('STABLE_READ_ROOT_BINDING_MISMATCH');
  if (manifest.discoveryPolicyVersion !== 'repository-discovery-1') throw new Error('STABLE_READ_DISCOVERY_POLICY_UNSUPPORTED');
  if (!Array.isArray(manifest.entries)) throw new Error('STABLE_READ_MANIFEST_ENTRIES_INVALID');
  const seen = new Set();
  let previous = null;
  for (const entry of manifest.entries) {
    if (!entry || !relativePathValid(entry.path) || seen.has(entry.path)) throw new Error('STABLE_READ_MANIFEST_ENTRY_INVALID');
    if (previous && previous.localeCompare(entry.path) > 0) throw new Error('STABLE_READ_MANIFEST_ORDER_INVALID');
    if (!CATEGORIES.has(entry.category) || entry.eligible !== true || entry.metadata?.kind !== 'regular-file') throw new Error('STABLE_READ_MANIFEST_ENTRY_UNSUPPORTED');
    seen.add(entry.path); previous = entry.path;
  }
  const recomputed = sha256(canonical(manifest));
  if (manifestDigest !== recomputed) throw new Error('STABLE_READ_MANIFEST_DIGEST_MISMATCH');
  return { entries: manifest.entries, digest: recomputed };
}

async function assertParentBoundary(root, filePath) {
  const relative = path.relative(root, filePath);
  if (!relativePathValid(relative.split(path.sep).join('/'))) throw new Error('STABLE_READ_PATH_INVALID');
  let current = root;
  const parts = relative.split(path.sep);
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('STABLE_READ_PARENT_INVALID');
  }
  const canonicalParent = await fs.realpath(path.dirname(filePath));
  const containment = path.relative(root, canonicalParent);
  if (containment.startsWith('..') || path.isAbsolute(containment)) throw new Error('STABLE_READ_CONTAINMENT_FAILED');
}

function detectEncoding(bytes) {
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return 'utf-8'; } catch { return 'binary'; }
}

async function readEntry({ entry, projectIdentity, manifestDigest, readRequestId, maxFileSize, signal, hooks = {} }) {
  const root = await fs.realpath(projectIdentity.repositoryRoot);
  const filePath = path.join(root, ...entry.path.split('/'));
  let before = null;
  let handle = null;
  try {
    if (signal?.aborted) throw Object.assign(new Error('ABORT_ERR'), { code: 'ABORT_ERR' });
    await assertParentBoundary(root, filePath);
    const initial = await fs.lstat(filePath);
    if (initial.isSymbolicLink() || !initial.isFile() || initial.nlink !== 1) throw new Error('STABLE_READ_FILE_NOT_REGULAR');
    before = identity(initial);
    if (before.size !== entry.metadata.size || before.mode !== entry.metadata.mode) throw new Error('STABLE_READ_MANIFEST_METADATA_MISMATCH');
    if (before.size > maxFileSize) throw new Error('STABLE_READ_FILE_TOO_LARGE');
    const flags = fsConstants.constants.O_RDONLY | fsConstants.constants.O_NONBLOCK | (fsConstants.constants.O_NOFOLLOW ?? 0);
    handle = await fs.open(filePath, flags);
    if (hooks.afterOpen) await hooks.afterOpen({ entry, filePath, handle });
    const descriptor = await handle.stat();
    if (descriptor.nlink !== 1) throw new Error('STABLE_READ_INCONSISTENT');
    const opened = identity(descriptor);
    if (!sameIdentity(before, opened)) throw new Error('STABLE_READ_IDENTITY_CHANGED_BEFORE_READ');
    const bytes = await handle.readFile();
    if (signal?.aborted) throw Object.assign(new Error('ABORT_ERR'), { code: 'ABORT_ERR' });
    if (hooks.beforeAfterStat) await hooks.beforeAfterStat({ entry, filePath, handle, bytes });
    const afterHandle = identity(await handle.stat());
    await assertParentBoundary(root, filePath);
    const afterPathStat = await fs.lstat(filePath);
    const after = identity(afterPathStat);
    if (afterPathStat.nlink !== 1 || afterPathStat.isSymbolicLink() || !sameIdentity(before, afterHandle) || !sameIdentity(before, after)) throw new Error('STABLE_READ_INCONSISTENT');
    if (bytes.length !== after.size) throw new Error('STABLE_READ_LENGTH_MISMATCH');
    return resultBase({ projectIdentityDigest: projectIdentity.identityDigest, manifestDigest, requestId: readRequestId, entry, status: 'STABLE', before, after, consistency: 'verified', contentSha256: sha256(bytes), byteLength: bytes.length, encoding: detectEncoding(bytes), bytes: new Uint8Array(bytes) });
  } catch (error) {
    const code = error?.code === 'ABORT_ERR' ? 'STABLE_READ_CANCELLED' : error?.code === 'ENOENT' ? 'STABLE_READ_MISSING' : error?.code === 'EACCES' ? 'STABLE_READ_PERMISSION_DENIED' : error?.message?.startsWith('STABLE_READ_') ? error.message : 'STABLE_READ_FAILED';
    const status = code === 'STABLE_READ_CANCELLED' ? 'FAILED' : code === 'STABLE_READ_MISSING' ? 'MISSING' : code === 'STABLE_READ_FILE_TOO_LARGE' || code === 'STABLE_READ_FILE_NOT_REGULAR' ? 'REJECTED' : code === 'STABLE_READ_PERMISSION_DENIED' ? 'UNREADABLE' : code === 'STABLE_READ_INCONSISTENT' || code.includes('IDENTITY_CHANGED') || code.includes('LENGTH_MISMATCH') ? 'INCONSISTENT' : 'FAILED';
    return resultBase({ projectIdentityDigest: projectIdentity.identityDigest, manifestDigest, requestId: readRequestId, entry, status, before, after: null, consistency: status === 'INCONSISTENT' ? 'failed' : 'not-established', diagnostics: [diagnostic(code, 'Stable source evidence was not established.', entry.path)] });
  } finally { if (handle) await handle.close().catch(() => {}); }
}

export async function readStableSource({ manifest, manifestDigest, projectIdentity, entryPath = null, readRequestId = crypto.randomUUID(), maxFileSize = DEFAULT_MAX_FILE_SIZE, signal, hooks = {} } = {}) {
  const validated = validateManifest({ manifest, projectIdentity, manifestDigest });
  if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) throw new Error('STABLE_READ_POLICY_INVALID');
  const entry = entryPath ? validated.entries.find(item => item.path === entryPath) : validated.entries.length === 1 ? validated.entries[0] : null;
  if (!entry) throw new Error('STABLE_READ_ENTRY_REQUIRED');
  return readEntry({ entry, projectIdentity, manifestDigest: validated.digest, readRequestId, maxFileSize, signal, hooks });
}

export async function readStableBatch({ manifest, manifestDigest, projectIdentity, readRequestId = crypto.randomUUID(), maxFileSize = DEFAULT_MAX_FILE_SIZE, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES, concurrency = DEFAULT_CONCURRENCY, signal, hooks = {} } = {}) {
  const validated = validateManifest({ manifest, projectIdentity, manifestDigest });
  if (![maxTotalBytes, concurrency].every(Number.isSafeInteger) || maxTotalBytes <= 0 || concurrency <= 0) throw new Error('STABLE_READ_POLICY_INVALID');
  const results = Array(validated.entries.length); let next = 0; let totalBytes = 0;
  async function worker() {
    while (true) {
      const index = next++; if (index >= validated.entries.length) return;
      const entry = validated.entries[index];
      if (signal?.aborted) { results[index] = resultBase({ projectIdentityDigest: projectIdentity.identityDigest, manifestDigest: validated.digest, requestId: readRequestId, entry, status: 'FAILED', consistency: 'not-established', diagnostics: [diagnostic('STABLE_READ_CANCELLED', 'Batch read was cancelled.', entry.path)] }); continue; }
      if (totalBytes + entry.metadata.size > maxTotalBytes) { results[index] = resultBase({ projectIdentityDigest: projectIdentity.identityDigest, manifestDigest: validated.digest, requestId: readRequestId, entry, status: 'REJECTED', consistency: 'not-established', diagnostics: [diagnostic('STABLE_READ_TOTAL_SIZE_LIMIT', 'Batch byte limit would be exceeded.', entry.path)] }); continue; }
      totalBytes += entry.metadata.size;
      results[index] = await readEntry({ entry, projectIdentity, manifestDigest: validated.digest, readRequestId, maxFileSize, signal, hooks });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, validated.entries.length) }, worker));
  const stable = results.filter(item => item.status === 'STABLE');
  const counts = Object.fromEntries(['STABLE', 'INCONSISTENT', 'MISSING', 'UNREADABLE', 'REJECTED', 'UNSUPPORTED', 'FAILED'].map(status => [status.toLowerCase(), results.filter(item => item.status === status).length]));
  return { schema: 'EC-ARCHAITECT-STABLE-READ-BATCH-V1', version: 1, projectIdentityDigest: projectIdentity.identityDigest, manifestDigest: validated.digest, readRequestId, readPolicyVersion: POLICY_VERSION, results, totalEntries: results.length, stableReads: stable.length, inconsistentReads: counts.inconsistent, missingFiles: counts.missing, rejectedFiles: counts.rejected, failedReads: results.length - stable.length - counts.rejected, totalBytesRead: stable.reduce((sum, item) => sum + item.byteLength, 0), complete: stable.length === results.length, counts };
}

export const stableReadPolicy = Object.freeze({ version: POLICY_VERSION, maxFileSize: DEFAULT_MAX_FILE_SIZE, maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES, defaultConcurrency: DEFAULT_CONCURRENCY });
