import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { stableReadEvidenceReference } from './parser-integration.mjs';

const SNAPSHOT_SCHEMA = 'EC-ARCHAITECT-INDEX-SNAPSHOT-V1';
const CURRENT_SCHEMA = 'EC-ARCHAITECT-INDEX-CURRENT-V1';
const INDEX_POLICY_VERSION = 'index-consistency-1';
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function freeze(value) { if (value && typeof value === 'object') { Object.freeze(value); for (const child of Object.values(value)) freeze(child); } return value; }
function relativeSafe(value) { return typeof value === 'string' && value && !path.isAbsolute(value) && !value.includes('\\') && !value.split('/').some(part => !part || part === '.' || part === '..'); }
function storageRoot(dataDirectory, projectDigest) {
  if (typeof dataDirectory !== 'string' || !path.isAbsolute(dataDirectory) || !projectDigest || !/^[a-f0-9-]+$/i.test(projectDigest)) throw new Error('INDEX_STORAGE_INVALID');
  return path.join(dataDirectory, 'indexes', projectDigest);
}
async function resolveStorageRoot(dataDirectory, projectDigest) {
  let stat; try { stat = await fs.lstat(dataDirectory); } catch { throw new Error('INDEX_STORAGE_INVALID'); }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('INDEX_STORAGE_SYMLINK');
  const canonicalDataDirectory = await fs.realpath(dataDirectory).catch(() => { throw new Error('INDEX_STORAGE_INVALID'); });
  return storageRoot(canonicalDataDirectory, projectDigest);
}
function logicalSnapshotBody({ projectIdentityDigest, manifest, manifestDigest, entries, parserVersions }) {
  return { schema: SNAPSHOT_SCHEMA, version: 1, indexPolicyVersion: INDEX_POLICY_VERSION, indexSchemaVersion: 1, projectIdentityDigest, manifestDigest, discoveryPolicyVersion: manifest.discoveryPolicyVersion, parserVersions: [...new Set(parserVersions)].sort(), entries: entries.map(entry => ({ path: entry.path, category: entry.category, contentSha256: entry.contentSha256, byteLength: entry.byteLength, stableReadEvidenceRef: entry.stableReadEvidenceRef, parseEvidence: entry.parseEvidence })).sort((a, b) => a.path.localeCompare(b.path)) };
}
function validateEvidence({ projectIdentity, manifest, manifestDigest, stableReads, parseEvidence }) {
  if (manifest?.version !== 1 || manifest.status !== 'COMPLETE') throw new Error('INDEX_MANIFEST_INCOMPLETE');
  if (manifest.projectIdentityDigest !== projectIdentity?.identityDigest) throw new Error('INDEX_PROJECT_IDENTITY_MISMATCH');
  if (sha256(canonical(manifest)) !== manifestDigest) throw new Error('INDEX_MANIFEST_DIGEST_MISMATCH');
  if (!Array.isArray(stableReads) || !Array.isArray(parseEvidence)) throw new Error('INDEX_EVIDENCE_INVALID');
  const manifestEntries = new Map(); for (const entry of manifest.entries ?? []) { if (!relativeSafe(entry.path) || manifestEntries.has(entry.path)) throw new Error('INDEX_MANIFEST_DUPLICATE'); manifestEntries.set(entry.path, entry); }
  const reads = new Map(); for (const read of stableReads) { if (!read || reads.has(read.path)) throw new Error('INDEX_STABLE_READ_DUPLICATE'); reads.set(read.path, read); }
  const parses = new Map(); for (const parsed of parseEvidence) { if (!parsed || parses.has(parsed.path)) throw new Error('INDEX_PARSE_EVIDENCE_DUPLICATE'); parses.set(parsed.path, parsed); }
  const entries = []; const parserVersions = [];
  for (const [relative, manifestEntry] of manifestEntries) {
    const read = reads.get(relative); if (!read || read.status !== 'STABLE') throw new Error(`INDEX_STABLE_READ_REQUIRED:${relative}`);
    if (read.projectIdentityDigest !== projectIdentity.identityDigest || read.manifestDigest !== manifestDigest || read.path !== relative || read.category !== manifestEntry.category || !read.contentSha256 || read.byteLength !== read.bytes?.byteLength) throw new Error(`INDEX_STABLE_READ_BINDING_MISMATCH:${relative}`);
    const parsed = parses.get(relative); if (!parsed) throw new Error(`INDEX_PARSE_EVIDENCE_REQUIRED:${relative}`);
    if (parsed.projectIdentityDigest !== projectIdentity.identityDigest || parsed.manifestDigest !== manifestDigest || parsed.path !== relative || parsed.contentSha256 !== read.contentSha256 || parsed.byteLength !== read.byteLength || parsed.stableReadEvidenceRef !== stableReadEvidenceReference(read)) throw new Error(`INDEX_PARSE_BINDING_MISMATCH:${relative}`);
    if (parsed.status === 'PARSER_FAILURE' || parsed.status === 'READ_REJECTED') throw new Error(`INDEX_PARSE_FAILED:${relative}`);
    parserVersions.push(`${parsed.adapterId ?? 'unknown'}:${parsed.adapterVersion ?? 'unknown'}`);
    entries.push({ path: relative, category: manifestEntry.category, contentSha256: read.contentSha256, byteLength: read.byteLength, stableReadEvidenceRef: parsed.stableReadEvidenceRef, parseEvidence: clone(parsed) });
  }
  return { entries, parserVersions };
}

export function buildIndexSnapshot({ projectIdentity, manifest, manifestDigest, stableReads, parseEvidence, operational = {} } = {}) {
  const validated = validateEvidence({ projectIdentity, manifest, manifestDigest, stableReads, parseEvidence });
  const body = logicalSnapshotBody({ projectIdentityDigest: projectIdentity.identityDigest, manifest, manifestDigest, entries: validated.entries, parserVersions: validated.parserVersions });
  const snapshotId = sha256(canonical(body));
  const completeness = validated.entries.every(entry => entry.parseEvidence.status === 'PARSED') ? 'COMPLETE' : 'PARTIAL';
  return freeze({ ...body, snapshotId, completeness, freshness: completeness === 'COMPLETE' ? 'current-at-index' : 'partial-at-index', operational: { createdAt: operational.createdAt ?? new Date().toISOString(), requestId: operational.requestId ?? null } });
}

function assertSnapshot(snapshot) {
  if (!snapshot || snapshot.schema !== SNAPSHOT_SCHEMA || snapshot.version !== 1 || !/^[a-f0-9]{64}$/.test(snapshot.snapshotId)) throw new Error('INDEX_SNAPSHOT_INVALID');
  const { snapshotId, completeness, freshness, operational, ...body } = snapshot;
  if (sha256(canonical(body)) !== snapshotId) throw new Error('INDEX_SNAPSHOT_DIGEST_MISMATCH');
  if (!['COMPLETE', 'PARTIAL'].includes(completeness) || !freshness || !operational) throw new Error('INDEX_SNAPSHOT_METADATA_INVALID');
  return snapshot;
}

async function ensureStorage(root) { await fs.mkdir(path.join(root, 'snapshots'), { recursive: true, mode: 0o700 }); try { await fs.chmod(root, 0o700); } catch {} }
async function acquireLock(root, hooks = {}) {
  const lockPath = path.join(root, 'PUBLISH.lock'); await ensureStorage(root); const token = `${process.pid}-${crypto.randomUUID()}`;
  try { const handle = await fs.open(lockPath, 'wx', 0o600); await handle.writeFile(token, 'utf8'); await handle.sync(); return async () => { await handle.close(); await fs.rm(lockPath, { force: true }); }; } catch (error) { if (error.code === 'EEXIST') throw new Error('INDEX_PUBLICATION_BUSY'); throw error; }
}
async function writeDurable(file, text) { const handle = await fs.open(file, 'wx', 0o600); try { await handle.writeFile(text, 'utf8'); await handle.sync(); } finally { await handle.close(); } }
async function readJson(file) { const stat = await fs.stat(file); if (stat.size > MAX_SNAPSHOT_BYTES) throw new Error('INDEX_SNAPSHOT_TOO_LARGE'); return JSON.parse(await fs.readFile(file, 'utf8')); }

export async function publishIndexSnapshot({ dataDirectory, projectIdentity, snapshot, hooks = {} } = {}) {
  assertSnapshot(snapshot); const root = await resolveStorageRoot(dataDirectory, projectIdentity?.identityDigest); if (!snapshot.projectIdentityDigest || snapshot.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('INDEX_PROJECT_IDENTITY_MISMATCH');
  const release = await acquireLock(root, hooks); const snapshotPath = path.join(root, 'snapshots', `${snapshot.snapshotId}.json`); const currentPath = path.join(root, 'CURRENT'); const tempSnapshot = path.join(root, 'snapshots', `.tmp-${process.pid}-${crypto.randomUUID()}.json`); const tempCurrent = path.join(root, `.CURRENT.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    await ensureStorage(root);
    let duplicate = false;
    try { const existing = await readJson(snapshotPath); assertSnapshot(existing); duplicate = true; } catch (error) { if (error?.code !== 'ENOENT' && !String(error.message).includes('ENOENT')) throw error; await writeDurable(tempSnapshot, `${JSON.stringify(snapshot)}\n`); await fs.rename(tempSnapshot, snapshotPath); }
    if (hooks.afterSnapshotWrite) await hooks.afterSnapshotWrite({ snapshot, snapshotPath });
    const verified = await readJson(snapshotPath); assertSnapshot(verified);
    const current = { schema: CURRENT_SCHEMA, version: 1, projectIdentityDigest: projectIdentity.identityDigest, snapshotId: snapshot.snapshotId };
    if (hooks.beforeCurrentPublish) await hooks.beforeCurrentPublish({ current, currentPath });
    await writeDurable(tempCurrent, `${JSON.stringify(current)}\n`); await fs.rename(tempCurrent, currentPath);
    return { published: true, duplicate, snapshot: verified };
  } finally { await fs.rm(tempSnapshot, { force: true }).catch(() => {}); await fs.rm(tempCurrent, { force: true }).catch(() => {}); await release(); }
}

export async function readCurrentIndexSnapshot({ dataDirectory, projectIdentity } = {}) {
  const root = await resolveStorageRoot(dataDirectory, projectIdentity?.identityDigest); const currentPath = path.join(root, 'CURRENT'); let current;
  try { current = await readJson(currentPath); } catch (error) { if (error?.code === 'ENOENT') return { status: 'NO_SNAPSHOT', snapshot: null, diagnostics: ['INDEX_CURRENT_MISSING'] }; return { status: 'CORRUPT_POINTER', snapshot: null, diagnostics: ['INDEX_CURRENT_INVALID'] }; }
  if (current.schema !== CURRENT_SCHEMA || current.projectIdentityDigest !== projectIdentity.identityDigest || !/^[a-f0-9]{64}$/.test(current.snapshotId)) return { status: 'INCONSISTENT_POINTER', snapshot: null, diagnostics: ['INDEX_CURRENT_BINDING_INVALID'] };
  try { const snapshot = await readJson(path.join(root, 'snapshots', `${current.snapshotId}.json`)); assertSnapshot(snapshot); if (snapshot.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('INDEX_PROJECT_IDENTITY_MISMATCH'); return { status: snapshot.completeness === 'COMPLETE' ? 'CURRENT_VALID' : 'CURRENT_PARTIAL', snapshot, diagnostics: [] }; } catch { return { status: 'CORRUPT_SNAPSHOT', snapshot: null, diagnostics: ['INDEX_SNAPSHOT_INVALID'] }; }
}

export async function cleanupIndexArtifacts({ dataDirectory, projectIdentity, retain = 2 } = {}) {
  if (!Number.isSafeInteger(retain) || retain < 1) throw new Error('INDEX_RETENTION_INVALID'); const root = await resolveStorageRoot(dataDirectory, projectIdentity?.identityDigest); const current = await readCurrentIndexSnapshot({ dataDirectory, projectIdentity }); if (!['CURRENT_VALID', 'CURRENT_PARTIAL'].includes(current.status)) return { removed: [], preserved: [], failures: [], status: current.status };
  const directory = path.join(root, 'snapshots'); const names = await fs.readdir(directory); const valid = []; for (const name of names.filter(name => name.endsWith('.json') && !name.startsWith('.tmp-'))) { try { const snapshot = await readJson(path.join(directory, name)); assertSnapshot(snapshot); valid.push(snapshot); } catch {} }
  valid.sort((a, b) => String(b.operational.createdAt).localeCompare(String(a.operational.createdAt))); const keep = new Set([current.snapshot.snapshotId, ...valid.slice(0, retain).map(s => s.snapshotId)]); const owned = new Set(valid.map(s => `${s.snapshotId}.json`)); const removed = []; const failures = [];
  for (const name of owned) { const id = name.slice(0, -5); if (keep.has(id)) continue; try { await fs.rm(path.join(directory, name), { force: true }); removed.push(name); } catch (error) { failures.push({ path: name, code: error.code ?? 'CLEANUP_FAILED' }); } }
  return { removed, preserved: [...keep].sort(), failures, status: 'CLEANED' };
}

export const indexSnapshotPolicy = Object.freeze({ schema: SNAPSHOT_SCHEMA, currentSchema: CURRENT_SCHEMA, policyVersion: INDEX_POLICY_VERSION, maxSnapshotBytes: MAX_SNAPSHOT_BYTES });
