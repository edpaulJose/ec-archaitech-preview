import fs from 'node:fs/promises';
import { discoverRepositoryManifest } from './repository-manifest.mjs';
import { readAndParseBatch, parseVerifiedBatch } from './parser-integration.mjs';
import { readStableBatch } from './stable-source-read.mjs';
import { buildIndexSnapshot, publishIndexSnapshot, readCurrentIndexSnapshot } from './index-snapshot.mjs';
import { buildKnowledgeGraph, publishGraphSnapshot, readCurrentGraphSnapshot } from './knowledge-graph.mjs';
import { incrementalIndex, classifyIncrementalChanges } from './incremental-index.mjs';
import crypto from 'node:crypto';

export const FRESHNESS_SCHEMA = 'EC-ARCHAITECT-FRESHNESS-EVALUATION-V1';
export const FRESHNESS_POLICY_VERSION = 'freshness-orchestration-1';
export const FRESHNESS_STATES = Object.freeze(['CURRENT', 'STALE', 'PARTIAL', 'UNVERIFIED', 'INCONSISTENT', 'FAILED']);
function canonical(value) { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function sha256(value) { return crypto.createHash('sha256').update(canonical(value)).digest('hex'); }
function snapshotIdentity({ projectIdentityDigest, manifestDigest, indexSnapshotId, graphSnapshotId, sourceContentDigests }) { const normalized = Object.fromEntries(Object.entries(sourceContentDigests ?? {}).sort(([a], [b]) => a.localeCompare(b))); const body = { projectIdentityDigest, manifestDigest, indexSnapshotId, graphSnapshotId, sourceContentDigests: normalized }; return { scanId: `scan-${sha256(body).slice(0, 24)}`, scanIdentityDigest: sha256(body), repositorySnapshotId: sha256({ projectIdentityDigest, manifestDigest, sourceContentDigests: normalized }), sourceContentDigestIdentity: sha256(normalized), sourceContentDigestSchema: 'EC-ARCHAITECT-SOURCE-DIGEST-MAP-V1', sourceContentDigestCount: Object.keys(normalized).length, sourceContentDigests: normalized }; }

const digestPattern = /^[a-f0-9]{64}$/;
export function validateFreshnessSnapshot(snapshot, { requireCurrent = false } = {}) {
  if (!snapshot || snapshot.sourceContentDigestSchema !== 'EC-ARCHAITECT-SOURCE-DIGEST-MAP-V1' || !Number.isSafeInteger(snapshot.sourceContentDigestCount) || !snapshot.sourceContentDigests || Array.isArray(snapshot.sourceContentDigests) || typeof snapshot.sourceContentDigests !== 'object') throw new Error('FRESHNESS_DIGEST_MAP_INVALID');
  const entries = Object.entries(snapshot.sourceContentDigests);
  if (entries.length !== snapshot.sourceContentDigestCount || entries.some(([relative, digest]) => !relative || relative.startsWith('/') || relative.includes('\\') || relative.split('/').some(part => !part || part === '..' || part === '.') || !digestPattern.test(digest))) throw new Error('FRESHNESS_DIGEST_MAP_INVALID');
  const normalized = Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
  if (snapshot.sourceContentDigestIdentity !== sha256(normalized)) throw new Error('FRESHNESS_DIGEST_MAP_MISMATCH');
  const identity = snapshotIdentity(snapshot);
  if (snapshot.scanId !== identity.scanId || snapshot.scanIdentityDigest !== identity.scanIdentityDigest || snapshot.repositorySnapshotId !== identity.repositorySnapshotId) throw new Error('FRESHNESS_SCAN_IDENTITY_MISMATCH');
  if (!snapshot.projectIdentityDigest || !snapshot.repositoryRoot || !snapshot.manifestDigest || (requireCurrent && snapshot.status !== 'CURRENT')) throw new Error('FRESHNESS_SNAPSHOT_INCOMPLETE');
  if (!snapshot.evaluatedAt || Number.isNaN(Date.parse(snapshot.evaluatedAt))) throw new Error('FRESHNESS_TIMESTAMP_INVALID');
  return true;
}

export function compareFreshnessSnapshots(original, current) {
  try { validateFreshnessSnapshot(original, { requireCurrent: false }); validateFreshnessSnapshot(current, { requireCurrent: true }); } catch (error) { return { outcome: 'INCONSISTENT', diagnostics: [error.message], changed: [], missing: [], added: [], original, current }; }
  if (original.projectIdentityDigest !== current.projectIdentityDigest || original.repositoryRoot !== current.repositoryRoot) return { outcome: 'INCONSISTENT', diagnostics: ['FRESHNESS_PROJECT_BINDING_MISMATCH'], changed: [], missing: [], added: [], original, current };
  const oldMap = original.sourceContentDigests; const newMap = current.sourceContentDigests; const oldPaths = new Set(Object.keys(oldMap)); const newPaths = new Set(Object.keys(newMap));
  const changed = [...oldPaths].filter(path => newPaths.has(path) && oldMap[path] !== newMap[path]).sort(); const missing = [...oldPaths].filter(path => !newPaths.has(path)).sort(); const added = [...newPaths].filter(path => !oldPaths.has(path)).sort();
  const deletedByDigest = new Map(); for (const path of missing) { const digest = oldMap[path]; const list = deletedByDigest.get(digest) ?? []; list.push(path); deletedByDigest.set(digest, list); }
  const addedByDigest = new Map(); for (const path of added) { const digest = newMap[path]; const list = addedByDigest.get(digest) ?? []; list.push(path); addedByDigest.set(digest, list); }
  const renamed = []; for (const [digest, oldCandidates] of deletedByDigest) { const newCandidates = addedByDigest.get(digest) ?? []; if (oldCandidates.length === 1 && newCandidates.length === 1) renamed.push({ from: oldCandidates[0], to: newCandidates[0], contentSha256: digest }); }
  renamed.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const diagnostics = [];
  if (original.manifestDigest !== current.manifestDigest) diagnostics.push('FRESHNESS_MANIFEST_CHANGED');
  if (original.repositorySnapshotId !== current.repositorySnapshotId) diagnostics.push('FRESHNESS_REPOSITORY_SNAPSHOT_CHANGED');
  if (original.indexSnapshotId !== current.indexSnapshotId) diagnostics.push('FRESHNESS_INDEX_CHANGED');
  if (original.graphSnapshotId !== current.graphSnapshotId) diagnostics.push('FRESHNESS_GRAPH_CHANGED');
  if (original.parserPolicyVersion !== current.parserPolicyVersion) diagnostics.push('FRESHNESS_PARSER_POLICY_CHANGED');
  if (original.graphSchemaVersion !== current.graphSchemaVersion) diagnostics.push('FRESHNESS_GRAPH_SCHEMA_CHANGED');
  if (original.retrievalPolicyVersion !== current.retrievalPolicyVersion) diagnostics.push('FRESHNESS_RETRIEVAL_POLICY_CHANGED');
  if (changed.length || missing.length || added.length) diagnostics.push('FRESHNESS_SOURCE_DIGEST_CHANGED');
  const stale = diagnostics.length > 0;
  return { outcome: stale ? 'STALE' : 'CURRENT', diagnostics, changed, missing, added, renamed, original, current };
}

function result({ projectIdentity, repositoryRoot, manifestDigest = null, indexSnapshotId = null, graphSnapshotId = null, parserPolicyVersion = null, graphSchemaVersion = null, retrievalPolicyVersion = null, status, diagnostics = [], evaluatedAt, sourceStatus = null, reducedConfidence = status !== 'CURRENT', sourceContentDigests = {} }) {
  const identity = snapshotIdentity({ projectIdentityDigest: projectIdentity?.identityDigest ?? null, manifestDigest, indexSnapshotId, graphSnapshotId, sourceContentDigests });
  return Object.freeze({ schema: FRESHNESS_SCHEMA, version: 1, policyVersion: FRESHNESS_POLICY_VERSION, projectIdentityDigest: projectIdentity?.identityDigest ?? null, repositoryRoot: repositoryRoot ?? projectIdentity?.repositoryRoot ?? null, scanId: identity.scanId, scanIdentityDigest: identity.scanIdentityDigest, repositorySnapshotId: identity.repositorySnapshotId, sourceContentDigestSchema: identity.sourceContentDigestSchema, sourceContentDigestIdentity: identity.sourceContentDigestIdentity, sourceContentDigestCount: identity.sourceContentDigestCount, sourceContentDigests: identity.sourceContentDigests, manifestDigest, indexSnapshotId, graphSnapshotId, parserPolicyVersion, graphSchemaVersion, retrievalPolicyVersion, evaluatedAt, status, reducedConfidence, diagnostics: [...new Set(diagnostics)].sort(), sourceStatus });
}

function snapshotCompatible(snapshot, projectIdentity, expectedId, kind) {
  if (!snapshot) return { status: 'UNVERIFIED', diagnostics: [`${kind}_SNAPSHOT_MISSING`] };
  if (snapshot.projectIdentityDigest !== projectIdentity.identityDigest) return { status: 'INCONSISTENT', diagnostics: [`${kind}_PROJECT_IDENTITY_MISMATCH`] };
  if (expectedId && (snapshot.snapshotId ?? snapshot.graphId) !== expectedId) return { status: 'INCONSISTENT', diagnostics: [`${kind}_SNAPSHOT_ID_MISMATCH`] };
  if (snapshot.completeness === 'PARTIAL' || snapshot.status === 'PARTIAL') return { status: 'PARTIAL', diagnostics: [`${kind}_SNAPSHOT_PARTIAL`] };
  return { status: 'CURRENT', diagnostics: [] };
}

export async function evaluateFreshness({ projectIdentity, repositoryRoot = projectIdentity?.repositoryRoot, authorizedRepositoryRoot = null, expectedManifestDigest = null, expectedSourceDigests = {}, currentSourceDigests = {}, indexSnapshot = null, indexSnapshotId = null, graphSnapshot = null, graphSnapshotId = null, parserPolicyVersion = null, graphSchemaVersion = null, retrievalPolicyVersion = null, discover = discoverRepositoryManifest, now = () => new Date().toISOString() } = {}) {
  const evaluatedAt = now();
  if (!projectIdentity?.identityDigest || !projectIdentity?.repositoryRoot) return result({ projectIdentity, repositoryRoot, status: 'FAILED', diagnostics: ['FRESHNESS_PROJECT_IDENTITY_INVALID'], evaluatedAt });
  let canonicalRoot;
  try { canonicalRoot = await fs.realpath(repositoryRoot); } catch { return result({ projectIdentity, repositoryRoot, status: 'FAILED', diagnostics: ['FRESHNESS_ROOT_UNAVAILABLE'], evaluatedAt }); }
  if (canonicalRoot !== projectIdentity.repositoryRoot) return result({ projectIdentity, repositoryRoot: canonicalRoot, status: 'INCONSISTENT', diagnostics: ['FRESHNESS_ROOT_IDENTITY_MISMATCH'], evaluatedAt });
  let manifest;
  try { manifest = await discover({ projectIdentity, repositoryRoot: canonicalRoot, authorizedRepositoryRoot: authorizedRepositoryRoot ?? projectIdentity.repositoryRoot }); } catch (error) { return result({ projectIdentity, repositoryRoot: canonicalRoot, status: 'FAILED', diagnostics: [error.code ?? 'FRESHNESS_DISCOVERY_FAILED'], evaluatedAt }); }
  if (!manifest || manifest.status === 'FAILED' || !manifest.manifestDigest) return result({ projectIdentity, repositoryRoot, status: 'FAILED', diagnostics: ['FRESHNESS_MANIFEST_UNAVAILABLE'], evaluatedAt, sourceStatus: manifest?.status ?? null });
  if (manifest.status !== 'COMPLETE') return result({ projectIdentity, repositoryRoot, manifestDigest: manifest.manifestDigest, indexSnapshotId, graphSnapshotId, parserPolicyVersion, graphSchemaVersion, retrievalPolicyVersion, status: 'PARTIAL', diagnostics: ['FRESHNESS_MANIFEST_PARTIAL', ...(manifest.diagnostics ?? []).map(item => item.code ?? item)], evaluatedAt, sourceStatus: manifest.status });
  if (!expectedManifestDigest) return result({ projectIdentity, repositoryRoot, manifestDigest: manifest.manifestDigest, indexSnapshotId, graphSnapshotId, parserPolicyVersion, graphSchemaVersion, retrievalPolicyVersion, status: 'UNVERIFIED', diagnostics: ['FRESHNESS_EXPECTED_MANIFEST_MISSING'], evaluatedAt, sourceStatus: manifest.status });
  if (manifest.manifestDigest !== expectedManifestDigest) return result({ projectIdentity, repositoryRoot, manifestDigest: manifest.manifestDigest, indexSnapshotId, graphSnapshotId, parserPolicyVersion, graphSchemaVersion, retrievalPolicyVersion, status: 'STALE', diagnostics: ['FRESHNESS_MANIFEST_CHANGED'], evaluatedAt, sourceStatus: manifest.status });
  const expectedPaths = Object.keys(expectedSourceDigests).sort();
  if (expectedPaths.length) {
    const missing = expectedPaths.filter(relative => !currentSourceDigests[relative]);
    const changed = expectedPaths.filter(relative => currentSourceDigests[relative] && currentSourceDigests[relative] !== expectedSourceDigests[relative]);
    if (changed.length) return result({ projectIdentity, repositoryRoot, manifestDigest: manifest.manifestDigest, indexSnapshotId, graphSnapshotId, parserPolicyVersion, graphSchemaVersion, retrievalPolicyVersion, status: 'STALE', diagnostics: ['FRESHNESS_SOURCE_DIGEST_CHANGED'], evaluatedAt, sourceStatus: manifest.status, sourceContentDigests: currentSourceDigests });
    if (missing.length) return result({ projectIdentity, repositoryRoot, manifestDigest: manifest.manifestDigest, indexSnapshotId, graphSnapshotId, parserPolicyVersion, graphSchemaVersion, retrievalPolicyVersion, status: 'UNVERIFIED', diagnostics: ['FRESHNESS_SOURCE_DIGEST_UNAVAILABLE'], evaluatedAt, sourceStatus: manifest.status, sourceContentDigests: currentSourceDigests });
  }
  const index = snapshotCompatible(indexSnapshot, projectIdentity, indexSnapshotId, 'INDEX');
  const graph = snapshotCompatible(graphSnapshot, projectIdentity, graphSnapshotId, 'GRAPH');
  const diagnostics = [...index.diagnostics, ...graph.diagnostics];
  let status = index.status === 'INCONSISTENT' || graph.status === 'INCONSISTENT' ? 'INCONSISTENT' : index.status === 'PARTIAL' || graph.status === 'PARTIAL' ? 'PARTIAL' : index.status === 'UNVERIFIED' || graph.status === 'UNVERIFIED' ? 'UNVERIFIED' : 'CURRENT';
  if (indexSnapshot && graphSnapshot && graphSnapshot.indexSnapshotId && graphSnapshot.indexSnapshotId !== (indexSnapshot.snapshotId ?? indexSnapshotId)) { status = 'INCONSISTENT'; diagnostics.push('FRESHNESS_INDEX_GRAPH_MISMATCH'); }
  if (parserPolicyVersion && indexSnapshot?.parserPolicyVersion && indexSnapshot.parserPolicyVersion !== parserPolicyVersion) { status = 'STALE'; diagnostics.push('FRESHNESS_PARSER_POLICY_CHANGED'); }
  if (graphSchemaVersion && graphSnapshot?.graphSchemaVersion && graphSnapshot.graphSchemaVersion !== graphSchemaVersion) { status = 'STALE'; diagnostics.push('FRESHNESS_GRAPH_SCHEMA_CHANGED'); }
  if (retrievalPolicyVersion && retrievalPolicyVersion !== 'context-retrieval-1') { status = 'STALE'; diagnostics.push('FRESHNESS_RETRIEVAL_POLICY_CHANGED'); }
  return result({ projectIdentity, repositoryRoot, manifestDigest: manifest.manifestDigest, indexSnapshotId: indexSnapshot?.snapshotId ?? indexSnapshotId, graphSnapshotId: graphSnapshot?.graphId ?? graphSnapshotId, parserPolicyVersion, graphSchemaVersion, retrievalPolicyVersion, status, diagnostics, evaluatedAt, sourceStatus: manifest.status, sourceContentDigests: currentSourceDigests });
}

export async function orchestrateFreshness({ refresh = null, ...input } = {}) {
  let evaluation = await evaluateFreshness(input);
  if (evaluation.status === 'CURRENT') return evaluation;
  const refreshOperation = refresh ?? (input.autoRefresh ? refreshProjectIntelligence : null);
  if (typeof refreshOperation !== 'function') return evaluation;
  const refreshed = await refreshOperation({ ...input, evaluation });
  if (!refreshed || typeof refreshed !== 'object') return evaluation;
  evaluation = await evaluateFreshness({ ...input, ...refreshed });
  return evaluation;
}

export async function refreshProjectIntelligence({ dataDirectory, projectIdentity, repositoryRoot = projectIdentity?.repositoryRoot, authorizedRepositoryRoot = null, signal, previousSnapshot = null, previousManifest = null, evaluation = null, readHooks = {}, discoveryHooks = {} } = {}) {
  if (!dataDirectory || !projectIdentity?.identityDigest) return { diagnostics: ['FRESHNESS_REFRESH_INPUT_INVALID'] };
  let manifest;
  try { manifest = await discoverRepositoryManifest({ projectIdentity, repositoryRoot, authorizedRepositoryRoot: authorizedRepositoryRoot ?? projectIdentity.repositoryRoot, hooks: discoveryHooks }); } catch (error) { return { status: 'FAILED', manifestDigest: null, diagnostics: [error.code ?? error.message ?? 'FRESHNESS_MANIFEST_READ_FAILED'] }; }
  if (manifest.status !== 'COMPLETE') return { expectedManifestDigest: manifest.manifestDigest ?? null, diagnostics: ['FRESHNESS_REFRESH_MANIFEST_INCOMPLETE'], refreshStatus: 'PARTIAL' };
  const requestId = `freshness-${Date.now()}`;
  let indexSnapshot;
  let publication;
  let batch;
  if (previousSnapshot && previousManifest) {
    const reads = await readStableBatch({ manifest: manifest.manifest, manifestDigest: manifest.manifestDigest, projectIdentity, readRequestId: requestId, signal, concurrency: 8, hooks: readHooks });
    if (!reads.complete) return { expectedManifestDigest: manifest.manifestDigest, diagnostics: ['FRESHNESS_REFRESH_READ_INCOMPLETE'], refreshStatus: 'PARTIAL' };
    const classification = classifyIncrementalChanges({ previousSnapshot, previousManifest, newManifest: manifest.manifest, newManifestDigest: manifest.manifestDigest, newStableReads: reads.results });
    if (classification.fallback) {
      batch = await readAndParseBatch({ manifest: manifest.manifest, manifestDigest: manifest.manifestDigest, projectIdentity, readRequestId: requestId, signal, readConcurrency: 8, parseConcurrency: 8, readHooks });
      if (!batch.complete) return { expectedManifestDigest: manifest.manifestDigest, diagnostics: ['FRESHNESS_REFRESH_READ_PARSE_INCOMPLETE'], refreshStatus: 'PARTIAL' };
    } else {
      const changedPaths = new Set(classification.changes.filter(change => !['UNCHANGED', 'DELETED'].includes(change.type)).map(change => change.path));
      const parseInput = reads.results.filter(read => changedPaths.has(read.path));
      const parsed = await parseVerifiedBatch({ stableReads: parseInput, projectIdentity, manifestDigest: manifest.manifestDigest, concurrency: 8, signal });
      batch = { reads, parsed: { ...parsed, complete: parseInput.length === 0 || parsed.complete }, complete: parseInput.length === 0 || parsed.complete };
    }
    const incremental = await incrementalIndex({ dataDirectory, projectIdentity, previousSnapshot, previousManifest, newManifest: manifest.manifest, newManifestDigest: manifest.manifestDigest, newStableReads: batch.reads.results, newParseEvidence: batch.parsed.results, operational: { requestId } });
    indexSnapshot = incremental.snapshot;
    publication = incremental.publication;
  } else {
    batch = await readAndParseBatch({ manifest: manifest.manifest, manifestDigest: manifest.manifestDigest, projectIdentity, readRequestId: requestId, signal, readConcurrency: 8, parseConcurrency: 8, readHooks });
    if (!batch.complete) return { expectedManifestDigest: manifest.manifestDigest, diagnostics: ['FRESHNESS_REFRESH_READ_PARSE_INCOMPLETE'], refreshStatus: 'PARTIAL' };
    indexSnapshot = buildIndexSnapshot({ projectIdentity, manifest: manifest.manifest, manifestDigest: manifest.manifestDigest, stableReads: batch.reads.results, parseEvidence: batch.parsed.results, operational: { requestId } });
    publication = await publishIndexSnapshot({ dataDirectory, projectIdentity, snapshot: indexSnapshot });
  }
  if (!indexSnapshot || !publication) return { expectedManifestDigest: manifest.manifestDigest, diagnostics: ['FRESHNESS_REFRESH_INDEX_PUBLICATION_INCOMPLETE'], refreshStatus: 'PARTIAL' };
  const graphSnapshot = buildKnowledgeGraph({ projectIdentity, indexSnapshot });
  await publishGraphSnapshot({ dataDirectory, projectIdentity, graph: graphSnapshot });
  // Keep the verified bytes in the request-local result. Published index and
  // graph snapshots intentionally contain identities and parser evidence, not
  // source contents; retaining these bytes here lets the runtime build context
  // from the exact read that produced the current graph without reopening files.
  const contentByPath = new Map(batch.reads.results.filter(read => read?.status === 'STABLE' && read.bytes instanceof Uint8Array).map(read => [read.path, Buffer.from(read.bytes).toString('utf8')]));
  const sourceEvidence = graphSnapshot.nodes.filter(node => node.path && contentByPath.has(node.path)).map(node => ({ nodeId: node.nodeId, path: node.path, content: contentByPath.get(node.path), evidenceId: node.provenance?.parserEvidenceId ?? null, provenance: node.provenance }));
  const sourceContentDigests = Object.fromEntries(batch.reads.results.filter(read => read?.status === 'STABLE' && read.path && read.contentSha256).map(read => [read.path, read.contentSha256]).sort(([a], [b]) => a.localeCompare(b)));
  const identities = snapshotIdentity({ projectIdentityDigest: projectIdentity.identityDigest, manifestDigest: manifest.manifestDigest, indexSnapshotId: indexSnapshot.snapshotId, graphSnapshotId: graphSnapshot.graphId, sourceContentDigests });
  return { expectedManifestDigest: manifest.manifestDigest, indexSnapshot, indexSnapshotId: indexSnapshot.snapshotId, graphSnapshot, graphSnapshotId: graphSnapshot.graphId, sourceEvidence, sourceContentDigests, ...identities, refreshStatus: 'CURRENT', publication };
}

/**
 * Build the complete, request-scoped intelligence bundle. This is the single
 * automatic entry point used by the runtime: discovery, stable reads, parsing,
 * index publication and graph publication are performed once, then the same
 * immutable identities and verified bytes are handed to retrieval.
 */
export async function buildCurrentIntelligence({ dataDirectory, projectIdentity, repositoryRoot = projectIdentity?.repositoryRoot, authorizedRepositoryRoot = null, signal, readHooks = {}, discoveryHooks = {} } = {}) {
  if (!dataDirectory || !projectIdentity?.identityDigest) return { status: 'FAILED', diagnostics: ['FRESHNESS_REFRESH_INPUT_INVALID'] };
  const prior = await readCurrentIndexSnapshot({ dataDirectory, projectIdentity }).catch(() => ({ snapshot: null }));
  const priorGraph = await readCurrentGraphSnapshot({ dataDirectory, projectIdentity }).catch(() => ({ graph: null }));
  let manifest;
  try { manifest = await discoverRepositoryManifest({ projectIdentity, repositoryRoot, authorizedRepositoryRoot: authorizedRepositoryRoot ?? projectIdentity.repositoryRoot, hooks: discoveryHooks }); } catch (error) { return { status: 'FAILED', manifestDigest: null, diagnostics: [error.code ?? error.message ?? 'FRESHNESS_MANIFEST_READ_FAILED'] }; }
  if (manifest.status !== 'COMPLETE') return { status: manifest.status === 'PARTIAL' ? 'PARTIAL' : 'FAILED', manifestDigest: manifest.manifestDigest ?? null, diagnostics: ['FRESHNESS_MANIFEST_INCOMPLETE'] };
  // The previous manifest is reconstructed from the immutable index entries.
  // Its entries are only used for digest-based change classification; the new
  // manifest remains authoritative for all published evidence.
  const previousManifest = prior.snapshot ? { ...manifest.manifest, entries: prior.snapshot.entries.map(entry => ({ path: entry.path, category: entry.category, extension: null, eligible: true, metadata: {} })), status: 'COMPLETE' } : null;
  let refreshed;
  try {
    refreshed = await refreshProjectIntelligence({ dataDirectory, projectIdentity, repositoryRoot, authorizedRepositoryRoot, signal, previousSnapshot: prior.snapshot, previousManifest, readHooks, discoveryHooks });
  } catch (error) {
    // A graph publication can fail after an index CURRENT replacement. Restore
    // the last known-good pointers so a failed refresh never leaves a mixed
    // index/graph pair visible to readers.
    if (prior.snapshot) await publishIndexSnapshot({ dataDirectory, projectIdentity, snapshot: prior.snapshot }).catch(() => {});
    if (priorGraph.graph) await publishGraphSnapshot({ dataDirectory, projectIdentity, graph: priorGraph.graph }).catch(() => {});
    return { status: 'FAILED', manifestDigest: manifest.manifestDigest, diagnostics: [error.code ?? error.message ?? 'FRESHNESS_REFRESH_FAILED'], preservedSnapshotId: prior.snapshot?.snapshotId ?? null };
  }
  if (refreshed.refreshStatus !== 'CURRENT' || !refreshed.indexSnapshot || !refreshed.graphSnapshot) return { status: 'PARTIAL', manifestDigest: manifest.manifestDigest, diagnostics: refreshed.diagnostics ?? ['FRESHNESS_REFRESH_INCOMPLETE'], preservedSnapshotId: prior.snapshot?.snapshotId ?? null };
  const evaluation = await evaluateFreshness({ projectIdentity, repositoryRoot, expectedManifestDigest: refreshed.expectedManifestDigest, expectedSourceDigests: refreshed.sourceContentDigests, currentSourceDigests: refreshed.sourceContentDigests, indexSnapshot: refreshed.indexSnapshot, indexSnapshotId: refreshed.indexSnapshotId, graphSnapshot: refreshed.graphSnapshot, graphSnapshotId: refreshed.graphSnapshotId, parserPolicyVersion: 'verified-parser-input-1', graphSchemaVersion: 1, retrievalPolicyVersion: 'context-retrieval-1' });
  return { ...refreshed, ...evaluation, status: evaluation.status, freshness: evaluation };
}

export const freshnessPolicy = Object.freeze({ schema: FRESHNESS_SCHEMA, version: 1, policyVersion: FRESHNESS_POLICY_VERSION, states: [...FRESHNESS_STATES], unknownState: 'UNVERIFIED', partialState: 'PARTIAL', failureMode: 'FAIL_CLOSED' });
