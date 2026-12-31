import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const SCHEMA = 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1';
const CURRENT_SCHEMA = 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-CURRENT-V1';
const ADAPTER_VERSION = 'json-snapshot-1';
const MAX_QUERY_WORK = 10_000;
const NODE_TYPES = new Set(['PROJECT', 'FILE', 'MODULE', 'SYMBOL', 'CONFIGURATION']);
const RELATIONSHIP_TYPES = new Set(['CONTAINS', 'IMPORTS', 'DECLARES', 'EXPORTS', 'REFERENCES']);
const RESOLUTIONS = new Set(['RESOLVED', 'INFERRED', 'AMBIGUOUS', 'UNRESOLVED']);

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
function digest(value) { return crypto.createHash('sha256').update(typeof value === 'string' || value instanceof Uint8Array ? value : canonical(value)).digest('hex'); }
function freeze(value) { if (value && typeof value === 'object') { Object.freeze(value); for (const child of Object.values(value)) freeze(child); } return value; }
function safePath(value) { return typeof value === 'string' && value && !path.isAbsolute(value) && !value.includes('\\') && !value.split('/').some(part => !part || part === '.' || part === '..'); }
function id(kind, value) { return `${kind.toLowerCase()}:${digest(value)}`; }
function provenance({ projectIdentityDigest, path: sourcePath, sourceDigest, parserEvidenceId, snapshotId, origin = 'SOURCE_SYNTAX', resolution = 'OBSERVED', confidence = 'HIGH', freshness = 'CURRENT' }) {
  return { projectIdentityDigest, sourcePath, sourceDigest, parserEvidenceId, snapshotId, origin, resolution, confidence, freshness };
}
function normalizeResolution(value) {
  const text = String(value ?? '').toUpperCase();
  if (text === 'RESOLVED' || text === 'STRUCTURAL') return 'RESOLVED';
  if (text === 'INFERRED') return 'INFERRED';
  if (text === 'AMBIGUOUS') return 'AMBIGUOUS';
  return 'UNRESOLVED';
}
function assertSnapshot(snapshot, projectIdentity) {
  if (!snapshot || snapshot.schema !== 'EC-ARCHAITECT-INDEX-SNAPSHOT-V1' || !/^[a-f0-9]{64}$/.test(snapshot.snapshotId)) throw new Error('GRAPH_INDEX_SNAPSHOT_INVALID');
  if (snapshot.projectIdentityDigest !== projectIdentity?.identityDigest) throw new Error('GRAPH_PROJECT_IDENTITY_MISMATCH');
  if (!['COMPLETE', 'PARTIAL'].includes(snapshot.completeness)) throw new Error('GRAPH_INDEX_SNAPSHOT_COMPLETENESS_INVALID');
  if (!Array.isArray(snapshot.entries)) throw new Error('GRAPH_INDEX_ENTRIES_INVALID');
}
function node({ projectIdentityDigest, type, path: nodePath = null, qualifiedName = null, evidence = null, snapshotId, attributes = {} }) {
  const identity = { projectIdentityDigest, type, path: nodePath, qualifiedName };
  return { schema: 'EC-ARCHAITECT-GRAPH-NODE-V1', version: 1, nodeId: id(type, identity), type, projectIdentityDigest, path: nodePath, qualifiedName, attributes, provenance: evidence ? provenance({ projectIdentityDigest, snapshotId, ...evidence }) : null };
}

export function buildKnowledgeGraph({ projectIdentity, indexSnapshot } = {}) {
  assertSnapshot(indexSnapshot, projectIdentity);
  const projectIdentityDigest = projectIdentity.identityDigest;
  const freshness = indexSnapshot.completeness === 'COMPLETE' ? 'CURRENT' : 'PARTIAL';
  const nodes = new Map(); const relationships = new Map();
  const addNode = value => { if (!nodes.has(value.nodeId)) nodes.set(value.nodeId, value); return value; };
  const project = addNode(node({ projectIdentityDigest, type: 'PROJECT', qualifiedName: projectIdentity.projectId, snapshotId: indexSnapshot.snapshotId, attributes: { projectId: projectIdentity.projectId } }));
  const files = new Map(); const parserNodes = new Map();
  for (const entry of indexSnapshot.entries) {
    const evidence = entry.parseEvidence;
    if (!evidence || !['PARSED', 'PARTIAL'].includes(evidence.status)) throw new Error(`GRAPH_PARSE_EVIDENCE_INVALID:${entry.path}`);
    if (evidence.projectIdentityDigest !== projectIdentityDigest || evidence.contentSha256 !== entry.contentSha256 || evidence.stableReadEvidenceRef !== entry.stableReadEvidenceRef) throw new Error(`GRAPH_EVIDENCE_BINDING_MISMATCH:${entry.path}`);
    const sourceEvidence = { path: entry.path, sourceDigest: entry.contentSha256, parserEvidenceId: entry.stableReadEvidenceRef, origin: entry.category.includes('configuration') || entry.category === 'package-metadata' ? 'CONFIGURATION' : 'SOURCE_SYNTAX', resolution: 'RESOLVED', confidence: evidence.status === 'PARSED' ? 'HIGH' : 'MEDIUM', freshness };
    const fileType = entry.category.includes('configuration') || entry.category === 'package-metadata' ? 'CONFIGURATION' : 'FILE';
    const file = addNode(node({ projectIdentityDigest, type: fileType, path: entry.path, qualifiedName: entry.path, snapshotId: indexSnapshot.snapshotId, evidence: sourceEvidence, attributes: { category: entry.category, byteLength: entry.byteLength, contentSha256: entry.contentSha256 } }));
    files.set(entry.path, file); addRelationship(relationships, project, file, 'CONTAINS', sourceEvidence, indexSnapshot.snapshotId);
    if (fileType === 'FILE') {
      const module = addNode(node({ projectIdentityDigest, type: 'MODULE', path: entry.path, qualifiedName: entry.path, snapshotId: indexSnapshot.snapshotId, evidence: sourceEvidence }));
      addRelationship(relationships, file, module, 'CONTAINS', sourceEvidence, indexSnapshot.snapshotId);
    }
    for (const raw of evidence.nodes ?? []) {
      const symbol = addNode(node({ projectIdentityDigest, type: 'SYMBOL', path: entry.path, qualifiedName: raw.qualifiedName ?? raw.name ?? raw.id, snapshotId: indexSnapshot.snapshotId, evidence: sourceEvidence, attributes: { parserNodeId: raw.id, kind: raw.kind, name: raw.name ?? null, location: raw.location ?? null, parserAttributes: raw.attributes ?? {} } }));
      parserNodes.set(`${entry.path}:${raw.id}`, symbol);
      const module = [...nodes.values()].find(item => item.type === 'MODULE' && item.path === entry.path);
      if (module) addRelationship(relationships, module, symbol, 'DECLARES', sourceEvidence, indexSnapshot.snapshotId);
    }
    for (const raw of evidence.relationships ?? []) {
      const source = parserNodes.get(`${entry.path}:${raw.sourceNodeId}`);
      if (!source) continue;
      let target = parserNodes.get(`${entry.path}:${raw.target}`);
      const resolution = normalizeResolution(raw.resolution);
      const relationType = String(raw.kind ?? '').toLowerCase() === 'contains' ? 'CONTAINS' : String(raw.kind ?? '').toLowerCase() === 'imports' ? 'IMPORTS' : String(raw.kind ?? '').toUpperCase();
      if (!RELATIONSHIP_TYPES.has(relationType)) continue;
      if (!target) {
        const unresolvedName = String(raw.target ?? '');
        target = addNode(node({ projectIdentityDigest, type: 'MODULE', path: null, qualifiedName: `unresolved:${entry.path}:${unresolvedName}`, snapshotId: indexSnapshot.snapshotId, evidence: { ...sourceEvidence, resolution: resolution === 'RESOLVED' ? 'UNRESOLVED' : resolution, confidence: 'LOW' }, attributes: { unresolvedEndpoint: unresolvedName } }));
      }
      addRelationship(relationships, source, target, relationType, { ...sourceEvidence, resolution: target.attributes?.unresolvedEndpoint ? 'UNRESOLVED' : resolution, confidence: target.attributes?.unresolvedEndpoint ? 'LOW' : sourceEvidence.confidence }, indexSnapshot.snapshotId, raw.location);
    }
  }
  const logical = { schema: SCHEMA, version: 1, projectIdentityDigest, projectId: projectIdentity.projectId, indexSnapshotId: indexSnapshot.snapshotId, indexSnapshotDigest: indexSnapshot.snapshotId, graphSchemaVersion: 1, nodes: [...nodes.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)), relationships: [...relationships.values()].sort((a, b) => a.relationshipId.localeCompare(b.relationshipId)), completeness: freshness, diagnostics: indexSnapshot.completeness === 'PARTIAL' ? ['GRAPH_SOURCE_SNAPSHOT_PARTIAL'] : [] };
  const graphId = digest(logical);
  return freeze({ ...logical, graphId, operational: { createdAt: new Date().toISOString() } });
}

function addRelationship(map, source, target, type, evidence, snapshotId, location = null) {
  const resolution = RESOLUTIONS.has(evidence.resolution) ? evidence.resolution : 'UNRESOLVED';
  const body = { projectIdentityDigest: source.projectIdentityDigest, sourceNodeId: source.nodeId, targetNodeId: target.nodeId, type, resolution, sourcePath: evidence.sourcePath, sourceDigest: evidence.sourceDigest, location };
  const relationshipId = id('relationship', body);
  if (!map.has(relationshipId)) map.set(relationshipId, { schema: 'EC-ARCHAITECT-GRAPH-RELATIONSHIP-V1', version: 1, relationshipId, projectIdentityDigest: source.projectIdentityDigest, sourceNodeId: source.nodeId, targetNodeId: target.nodeId, type, resolution, location, provenance: { projectIdentityDigest: source.projectIdentityDigest, ...evidence, snapshotId } });
}

export function createGraphQuery(graph, { maxDepth = 8, maxResults = 500, maxWork = MAX_QUERY_WORK } = {}) {
  if (!graph || graph.schema !== SCHEMA) throw new Error('GRAPH_QUERY_GRAPH_INVALID');
  const limits = { maxDepth: bounded(maxDepth, 0, 100), maxResults: bounded(maxResults, 1, 10_000), maxWork: bounded(maxWork, 1, MAX_QUERY_WORK) };
  const nodes = new Map(graph.nodes.map(item => [item.nodeId, item]));
  const relationships = graph.relationships.slice();
  const envelope = (parameters, selected, diagnostics = [], truncated = false, depth = 0, work = selected.length) => ({ schema: 'EC-ARCHAITECT-INDEX-QUERY-RESULT-V1', projectIdentityDigest: graph.projectIdentityDigest, indexSnapshotDigest: graph.indexSnapshotDigest, query: parameters, nodes: selected.filter(item => item.type !== undefined), relationships: selected.filter(item => item.relationshipId), traversalDepth: depth, truncated, unresolvedRelationships: relationships.filter(item => item.resolution !== 'RESOLVED').map(item => item.relationshipId).sort(), freshness: { status: graph.completeness, partial: graph.completeness !== 'CURRENT' }, diagnostics: [...diagnostics, ...(truncated ? ['GRAPH_QUERY_TRUNCATED'] : [])], work });
  const byType = type => envelope({ type }, [...nodes.values()].filter(item => item.type === type).slice(0, limits.maxResults), [], nodes.size > limits.maxResults);
  const getNode = nodeId => envelope({ nodeId }, nodes.has(nodeId) ? [nodes.get(nodeId)] : [], nodes.has(nodeId) ? [] : ['GRAPH_NODE_NOT_FOUND']);
  const dependencies = (nodeId, direction = 'outgoing', options = {}) => traverse(nodeId, direction, options);
  const traverse = (start, direction, options = {}) => {
    if (!nodes.has(start)) return envelope({ start, direction, ...options }, [], ['GRAPH_NODE_NOT_FOUND']);
    const maxDepthValue = bounded(options.maxDepth ?? limits.maxDepth, 0, limits.maxDepth); const type = options.relationshipType ? String(options.relationshipType).toUpperCase() : null; const resolution = options.resolution ? String(options.resolution).toUpperCase() : null; const freshness = options.freshness ? String(options.freshness).toUpperCase() : null; const includeUnresolved = options.includeUnresolved === true;
    const seen = new Set([start]); const queue = [[start, 0]]; const selectedNodes = []; const selectedRelationships = []; let work = 0; let truncated = false;
    while (queue.length) { const [current, depth] = queue.shift(); if (depth >= maxDepthValue) continue; for (const relation of relationships) { work++; if (work > limits.maxWork) { truncated = true; break; } if (type && relation.type !== type) continue; if (resolution && relation.resolution !== resolution) continue; if (freshness && String(relation.provenance?.freshness ?? '').toUpperCase() !== freshness) continue; if (!includeUnresolved && relation.resolution !== 'RESOLVED') continue; const matches = direction === 'incoming' ? relation.targetNodeId === current : relation.sourceNodeId === current; if (!matches) continue; selectedRelationships.push(relation); const next = direction === 'incoming' ? relation.sourceNodeId : relation.targetNodeId; if (!seen.has(next)) { seen.add(next); if (selectedNodes.length < limits.maxResults) { selectedNodes.push(nodes.get(next)); queue.push([next, depth + 1]); } else truncated = true; } } if (truncated) break; }
    return envelope({ start, direction, ...options }, [...selectedNodes.filter(Boolean), ...selectedRelationships], [], truncated, maxDepthValue, work);
  };
  return Object.freeze({ getNode, findByType: byType, findByQualifiedName: name => envelope({ qualifiedName: name }, [...nodes.values()].filter(item => item.qualifiedName === name).slice(0, limits.maxResults), [], false), directDependencies: (idValue, options) => dependencies(idValue, 'outgoing', options), directDependents: (idValue, options) => dependencies(idValue, 'incoming', options), traverse, provenance: nodeId => { const item = nodes.get(nodeId); return envelope({ nodeId, provenance: true }, item?.provenance ? [item] : [], item ? [] : ['GRAPH_NODE_NOT_FOUND']); }, limits });
}
function bounded(value, min, max) { return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : min; }

export async function publishGraphSnapshot({ dataDirectory, projectIdentity, graph, hooks = {} } = {}) {
  validateGraph(graph, projectIdentity); const root = await graphStorageRoot(dataDirectory, projectIdentity.identityDigest); await fs.mkdir(path.join(root, 'snapshots'), { recursive: true, mode: 0o700 }); const lock = path.join(root, 'PUBLISH.lock');
  let handle; try { handle = await fs.open(lock, 'wx', 0o600); await handle.writeFile(`${process.pid}\n`); await handle.sync(); } catch (error) { throw error.code === 'EEXIST' ? new Error('GRAPH_PUBLICATION_BUSY') : error; }
  const snapshotPath = path.join(root, 'snapshots', `${graph.graphId}.json`); const temp = path.join(root, `.graph-${process.pid}-${crypto.randomUUID()}.tmp`); const currentTemp = path.join(root, `.CURRENT-${process.pid}-${crypto.randomUUID()}.tmp`); const currentPath = path.join(root, 'CURRENT');
  try { let duplicate = false; try { await fs.stat(snapshotPath); duplicate = true; } catch { await writeExclusive(temp, `${JSON.stringify(graph)}\n`); await fs.rename(temp, snapshotPath); } await hooks.afterSnapshotWrite?.({ graph, snapshotPath }); validateGraph(JSON.parse(await fs.readFile(snapshotPath, 'utf8')), projectIdentity); await hooks.beforeCurrentPublish?.({ graph, currentPath }); await writeExclusive(currentTemp, `${JSON.stringify({ schema: CURRENT_SCHEMA, version: 1, projectIdentityDigest: projectIdentity.identityDigest, graphId: graph.graphId })}\n`); await fs.rename(currentTemp, currentPath); return { published: true, duplicate, graph }; } finally { await fs.rm(temp, { force: true }).catch(() => {}); await fs.rm(currentTemp, { force: true }).catch(() => {}); await handle?.close(); await fs.rm(lock, { force: true }).catch(() => {}); }
}
async function writeExclusive(file, value) { const h = await fs.open(file, 'wx', 0o600); try { await h.writeFile(value, 'utf8'); await h.sync(); } finally { await h.close(); } }
async function graphStorageRoot(dataDirectory, projectDigest) { if (!path.isAbsolute(dataDirectory) || !/^[a-f0-9]{64}$/i.test(projectDigest)) throw new Error('GRAPH_STORAGE_INVALID'); const stat = await fs.lstat(dataDirectory).catch(() => null); if (stat?.isSymbolicLink()) throw new Error('GRAPH_STORAGE_SYMLINK'); const canonical = await fs.realpath(dataDirectory).catch(() => dataDirectory); return path.join(canonical, 'graphs', projectDigest); }
function graphRoot(dataDirectory, projectDigest) { if (!path.isAbsolute(dataDirectory) || !/^[a-f0-9]{64}$/i.test(projectDigest)) throw new Error('GRAPH_STORAGE_INVALID'); return path.join(dataDirectory, 'graphs', projectDigest); }
function validateGraph(graph, identity) { if (!graph || graph.schema !== SCHEMA || graph.projectIdentityDigest !== identity?.identityDigest || !/^[a-f0-9]{64}$/.test(graph.graphId) || !Array.isArray(graph.nodes) || !Array.isArray(graph.relationships)) throw new Error('GRAPH_INVALID'); const { graphId, operational, ...logical } = graph; if (digest(logical) !== graphId) throw new Error('GRAPH_DIGEST_MISMATCH'); const ids = new Set(graph.nodes.map(item => item.nodeId)); for (const relation of graph.relationships) { if (!ids.has(relation.sourceNodeId) || !ids.has(relation.targetNodeId)) throw new Error('GRAPH_RELATIONSHIP_ENDPOINT_INVALID'); if (!RELATIONSHIP_TYPES.has(relation.type) || !RESOLUTIONS.has(relation.resolution)) throw new Error('GRAPH_RELATIONSHIP_INVALID'); } }
export async function readCurrentGraphSnapshot({ dataDirectory, projectIdentity } = {}) { const root = await graphStorageRoot(dataDirectory, projectIdentity?.identityDigest); let current; try { current = JSON.parse(await fs.readFile(path.join(root, 'CURRENT'), 'utf8')); } catch (error) { if (error?.code === 'ENOENT') return { status: 'NO_GRAPH', graph: null, diagnostics: ['GRAPH_CURRENT_MISSING'] }; return { status: 'INCONSISTENT_GRAPH_POINTER', graph: null, diagnostics: ['GRAPH_CURRENT_INVALID'] }; } if (current.schema !== CURRENT_SCHEMA || current.projectIdentityDigest !== projectIdentity.identityDigest || !/^[a-f0-9]{64}$/.test(current.graphId)) return { status: 'INCONSISTENT_GRAPH_POINTER', graph: null, diagnostics: ['GRAPH_CURRENT_INVALID'] }; try { const graph = JSON.parse(await fs.readFile(path.join(root, 'snapshots', `${current.graphId}.json`), 'utf8')); validateGraph(graph, projectIdentity); return { status: graph.completeness === 'CURRENT' ? 'CURRENT_VALID' : 'CURRENT_PARTIAL', graph, diagnostics: [] }; } catch { return { status: 'CORRUPT_GRAPH', graph: null, diagnostics: ['GRAPH_SNAPSHOT_INVALID'] }; } }

export async function cleanupGraphArtifacts({ dataDirectory, projectIdentity, retain = 2 } = {}) {
  if (!Number.isSafeInteger(retain) || retain < 1) throw new Error('GRAPH_RETENTION_INVALID');
  const root = await graphStorageRoot(dataDirectory, projectIdentity?.identityDigest); const current = await readCurrentGraphSnapshot({ dataDirectory, projectIdentity });
  if (!['CURRENT_VALID', 'CURRENT_PARTIAL'].includes(current.status)) return { status: current.status, removed: [], preserved: [], failures: [] };
  const directory = path.join(root, 'snapshots'); const names = await fs.readdir(directory).catch(() => []); const valid = [];
  for (const name of names.filter(item => /^[a-f0-9]{64}\.json$/.test(item))) { try { const graph = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8')); validateGraph(graph, projectIdentity); valid.push(graph); } catch {} }
  valid.sort((a, b) => String(b.operational?.createdAt).localeCompare(String(a.operational?.createdAt))); const keep = new Set([current.graph.graphId, ...valid.slice(0, retain).map(item => item.graphId)]); const removed = []; const failures = [];
  for (const graph of valid) { if (keep.has(graph.graphId)) continue; try { await fs.rm(path.join(directory, `${graph.graphId}.json`)); removed.push(`${graph.graphId}.json`); } catch (error) { failures.push({ path: `${graph.graphId}.json`, code: error.code ?? 'GRAPH_CLEANUP_FAILED' }); } }
  return { status: 'CLEANED', removed, preserved: [...keep].sort(), failures };
}

export const graphSchema = Object.freeze({ schema: SCHEMA, currentSchema: CURRENT_SCHEMA, adapterVersion: ADAPTER_VERSION, nodeTypes: [...NODE_TYPES].sort(), relationshipTypes: [...RELATIONSHIP_TYPES].sort(), resolutions: [...RESOLUTIONS].sort(), maxQueryWork: MAX_QUERY_WORK });
export const GraphModelV1 = Object.freeze({ schema: SCHEMA, nodeTypes: graphSchema.nodeTypes, relationshipTypes: graphSchema.relationshipTypes, resolutions: graphSchema.resolutions });
export const GraphQueryV1 = Object.freeze({ create: createGraphQuery });
export const GraphRepositoryV1 = Object.freeze({ publish: publishGraphSnapshot, readCurrent: readCurrentGraphSnapshot, cleanup: cleanupGraphArtifacts });
export const JsonSnapshotAdapterV1 = Object.freeze({ adapterVersion: ADAPTER_VERSION, publish: publishGraphSnapshot, readCurrent: readCurrentGraphSnapshot, cleanup: cleanupGraphArtifacts });
