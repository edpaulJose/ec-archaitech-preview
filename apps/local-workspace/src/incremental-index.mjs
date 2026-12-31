import { readAndParseBatch } from './parser-integration.mjs';
import { stableReadEvidenceReference } from './parser-integration.mjs';
import { buildIndexSnapshot, publishIndexSnapshot } from './index-snapshot.mjs';

const POLICY_VERSION = 'incremental-index-1';
const INDEX_SCHEMA_VERSION = 1;
const INDEX_POLICY_VERSION = 'index-consistency-1';
const DEFAULT_PARSER_VERSIONS = new Set(['tree-sitter:0.21.1', 'static-json:1']);

function maps(entries = []) { return new Map(entries.map(entry => [entry.path, entry])); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function sourceCategory(category) { return String(category).endsWith('-source'); }

export function classifyIncrementalChanges({ previousSnapshot, previousManifest, newManifest, newManifestDigest, newStableReads = [], renameEvidence = [], parserVersions = DEFAULT_PARSER_VERSIONS, indexSchemaVersion = INDEX_SCHEMA_VERSION, indexPolicyVersion = INDEX_POLICY_VERSION } = {}) {
  if (!previousSnapshot || previousSnapshot.completeness !== 'COMPLETE') return { changes: [], fallback: true, fallbackReason: 'PREVIOUS_SNAPSHOT_UNAVAILABLE_OR_INCOMPLETE' };
  if (!previousManifest || previousManifest.status !== 'COMPLETE' || newManifest?.status !== 'COMPLETE') return { changes: [], fallback: true, fallbackReason: 'MANIFEST_INCOMPLETE' };
  if (previousSnapshot.projectIdentityDigest !== newManifest.projectIdentityDigest) return { changes: [], fallback: true, fallbackReason: 'PROJECT_IDENTITY_CHANGED' };
  if (previousSnapshot.indexSchemaVersion !== indexSchemaVersion || previousSnapshot.indexPolicyVersion !== indexPolicyVersion || [...(previousSnapshot.entries ?? [])].some(entry => !parserVersions.has(`${entry.parseEvidence?.adapterId ?? ''}:${entry.parseEvidence?.adapterVersion ?? ''}`))) return { changes: [], fallback: true, fallbackReason: 'INCOMPATIBLE_POLICY_OR_PARSER' };
  const oldEntries = maps(previousManifest.entries); const nextEntries = maps(newManifest.entries); const oldSnapshotEntries = maps(previousSnapshot.entries); const reads = maps(newStableReads); const changes = [];
  for (const [relative, entry] of nextEntries) {
    const old = oldEntries.get(relative); const prior = oldSnapshotEntries.get(relative); const read = reads.get(relative);
    if (!old || !prior) { changes.push({ path: relative, type: 'ADDED', reason: 'NO_PREVIOUS_EVIDENCE' }); continue; }
    if (!read || read.status !== 'STABLE') { changes.push({ path: relative, type: 'UNKNOWN', reason: 'CURRENT_STABLE_READ_UNAVAILABLE' }); continue; }
    if (read.contentSha256 === prior.contentSha256 && read.byteLength === prior.byteLength && entry.category === old.category) changes.push({ path: relative, type: 'UNCHANGED', reason: 'CONTENT_DIGEST_MATCH' });
    else changes.push({ path: relative, type: 'MODIFIED', reason: 'CONTENT_DIGEST_CHANGED' });
  }
  for (const [relative] of oldEntries) if (!nextEntries.has(relative)) changes.push({ path: relative, type: 'DELETED', reason: 'ABSENT_FROM_NEW_MANIFEST' });
  if (changes.some(change => change.type === 'ADDED') && changes.some(change => change.type === 'DELETED') && renameEvidence.length === 0) return { changes: changes.sort((a, b) => a.path.localeCompare(b.path)), fallback: true, fallbackReason: 'RENAME_EVIDENCE_AMBIGUOUS' };
  const byPath = new Map(changes.map(change => [change.path, change]));
  for (const rename of renameEvidence) {
    const from = byPath.get(rename.from); const to = byPath.get(rename.to); const prior = oldSnapshotEntries.get(rename.from); const read = reads.get(rename.to);
    if (!from || !to || from.type !== 'DELETED' || to.type !== 'ADDED' || !prior || !read || read.status !== 'STABLE' || read.contentSha256 !== prior.contentSha256 || rename.contentSha256 !== prior.contentSha256) return { changes: changes.sort((a, b) => a.path.localeCompare(b.path)), fallback: true, fallbackReason: 'RENAME_EVIDENCE_AMBIGUOUS' };
    from.type = 'RENAMED'; from.to = rename.to; to.type = 'RENAMED'; to.from = rename.from; from.reason = 'EXPLICIT_DIGEST_BOUND_RENAME'; to.reason = 'EXPLICIT_DIGEST_BOUND_RENAME';
  }
  const dependencyRelevant = changes.some(change => change.type !== 'UNCHANGED' && change.type !== 'DELETED' && sourceCategory(nextEntries.get(change.path)?.category));
  if (changes.some(change => change.type === 'UNKNOWN')) return { changes: changes.sort((a, b) => a.path.localeCompare(b.path)), fallback: true, fallbackReason: 'CURRENT_EVIDENCE_UNKNOWN' };
  if (dependencyRelevant) return { changes: changes.sort((a, b) => a.path.localeCompare(b.path)), fallback: true, fallbackReason: 'DEPENDENCY_CLOSURE_UNCERTAIN' };
  return { changes: changes.sort((a, b) => a.path.localeCompare(b.path)), fallback: false, fallbackReason: null };
}

function reuseEvidence(previousSnapshot, path, read, manifestDigest) {
  const prior = previousSnapshot.entries.find(entry => entry.path === path); if (!prior) return null;
  return { ...clone(prior.parseEvidence), manifestDigest, stableReadEvidenceRef: stableReadEvidenceReference(read), contentSha256: read.contentSha256, byteLength: read.byteLength };
}

export async function incrementalIndex({ dataDirectory, projectIdentity, previousSnapshot, previousManifest, newManifest, newManifestDigest, newStableReads = [], newParseEvidence = [], renameEvidence = [], readAndParse = readAndParseBatch, publish = publishIndexSnapshot, operational = {}, parserVersions = DEFAULT_PARSER_VERSIONS, indexSchemaVersion = INDEX_SCHEMA_VERSION, indexPolicyVersion = INDEX_POLICY_VERSION } = {}) {
  if (!projectIdentity?.identityDigest || !newManifestDigest) throw new Error('INCREMENTAL_INDEX_INPUT_INVALID');
  const compatible = previousSnapshot?.indexSchemaVersion === indexSchemaVersion && previousSnapshot?.indexPolicyVersion === indexPolicyVersion && [...(previousSnapshot?.entries ?? [])].every(entry => parserVersions.has(`${entry.parseEvidence?.adapterId ?? ''}:${entry.parseEvidence?.adapterVersion ?? ''}`));
  if (previousSnapshot?.manifestDigest === newManifestDigest && previousSnapshot.projectIdentityDigest === projectIdentity.identityDigest && compatible && newStableReads.length === 0) return { schema: 'EC-ARCHAITECT-INCREMENTAL-INDEX-RESULT-V1', version: 1, policyVersion: POLICY_VERSION, mode: 'NOOP', fallback: false, fallbackReason: null, changes: [], reused: previousSnapshot.entries.length, reprocessed: 0, snapshot: previousSnapshot };
  const classification = classifyIncrementalChanges({ previousSnapshot, previousManifest, newManifest, newManifestDigest, newStableReads, renameEvidence, parserVersions, indexSchemaVersion, indexPolicyVersion });
  if (classification.fallback) {
    const full = await readAndParse({ manifest: newManifest, manifestDigest: newManifestDigest, projectIdentity, readRequestId: operational.requestId ?? 'incremental-fallback' });
    if (!full.complete) return { schema: 'EC-ARCHAITECT-INCREMENTAL-INDEX-RESULT-V1', version: 1, policyVersion: POLICY_VERSION, mode: 'FULL_FALLBACK', fallback: true, fallbackReason: classification.fallbackReason, changes: classification.changes, reused: 0, reprocessed: full.reads.stableReads, snapshot: null, complete: false };
    const snapshot = buildIndexSnapshot({ projectIdentity, manifest: newManifest, manifestDigest: newManifestDigest, stableReads: full.reads.results, parseEvidence: full.parsed.results, operational }); const publication = await publish({ dataDirectory, projectIdentity, snapshot });
    return { schema: 'EC-ARCHAITECT-INCREMENTAL-INDEX-RESULT-V1', version: 1, policyVersion: POLICY_VERSION, mode: 'FULL_FALLBACK', fallback: true, fallbackReason: classification.fallbackReason, changes: classification.changes, reused: 0, reprocessed: full.reads.stableReads, snapshot, publication, complete: true };
  }
  const reads = maps(newStableReads); const parsed = maps(newParseEvidence); const entries = [];
  for (const entry of newManifest.entries) {
    const change = classification.changes.find(item => item.path === entry.path); const read = reads.get(entry.path);
    if (change?.type === 'UNCHANGED' || change?.type === 'RENAMED') { const reused = reuseEvidence(previousSnapshot, change.type === 'RENAMED' ? change.from : entry.path, read, newManifestDigest); if (!reused) throw new Error('INCREMENTAL_REUSE_EVIDENCE_MISSING'); entries.push(reused); }
    else { const next = parsed.get(entry.path); if (!next) throw new Error(`INCREMENTAL_PARSE_EVIDENCE_MISSING:${entry.path}`); entries.push(next); }
  }
  const snapshot = buildIndexSnapshot({ projectIdentity, manifest: newManifest, manifestDigest: newManifestDigest, stableReads: newStableReads, parseEvidence: entries, operational: { ...operational, previousSnapshotId: previousSnapshot?.snapshotId ?? null } }); const publication = await publish({ dataDirectory, projectIdentity, snapshot });
  return { schema: 'EC-ARCHAITECT-INCREMENTAL-INDEX-RESULT-V1', version: 1, policyVersion: POLICY_VERSION, mode: 'INCREMENTAL', fallback: false, fallbackReason: null, changes: classification.changes, reused: entries.length - parsed.size, reprocessed: parsed.size, snapshot, publication, complete: true };
}

export const incrementalIndexPolicy = Object.freeze({ version: POLICY_VERSION, reuseRequiresStableDigest: true, ambiguousDependencyFallback: true });
