import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverRepositoryManifest } from '../src/repository-manifest.mjs';
import { readAndParseBatch } from '../src/parser-integration.mjs';
import { buildIndexSnapshot } from '../src/index-snapshot.mjs';
import { buildKnowledgeGraph, createGraphQuery, publishGraphSnapshot, readCurrentGraphSnapshot, cleanupGraphArtifacts } from '../src/knowledge-graph.mjs';

async function fixture(t, projectId = 'graph-project') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-graph-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'a.js'), 'import missing from "./missing.js"; export function run() { return missing; }\n');
  await fs.writeFile(path.join(root, 'src', 'b.ts'), 'export const value: number = 1;\n');
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"graph-fixture"}\n');
  const identity = { projectId, identityDigest: projectId === 'other' ? 'b'.repeat(64) : 'a'.repeat(64), repositoryRoot: await fs.realpath(root) };
  const discovered = await discoverRepositoryManifest({ projectIdentity: identity, repositoryRoot: root });
  const pipeline = await readAndParseBatch({ manifest: discovered.manifest, manifestDigest: discovered.manifestDigest, projectIdentity: identity, readRequestId: 'graph-read' });
  const index = buildIndexSnapshot({ projectIdentity: identity, manifest: discovered.manifest, manifestDigest: discovered.manifestDigest, stableReads: pipeline.reads.results, parseEvidence: pipeline.parsed.results, operational: { createdAt: '2026-01-01T00:00:00.000Z' } });
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-graph-data-'));
  t.after(() => Promise.all([fs.rm(root, { recursive: true, force: true }), fs.rm(data, { recursive: true, force: true })]));
  return { root, data, identity, index };
}

test('builds deterministic, project-bound graph from validated index evidence', async t => {
  const f = await fixture(t); const graph = buildKnowledgeGraph({ projectIdentity: f.identity, indexSnapshot: f.index });
  const second = buildKnowledgeGraph({ projectIdentity: f.identity, indexSnapshot: { ...f.index, operational: { createdAt: '2030-01-01T00:00:00.000Z' } } });
  assert.equal(graph.graphId, second.graphId);
  assert.equal(graph.projectIdentityDigest, f.identity.identityDigest);
  assert.ok(graph.nodes.some(node => node.type === 'PROJECT'));
  assert.ok(graph.nodes.some(node => node.type === 'FILE'));
  assert.ok(graph.nodes.some(node => node.type === 'SYMBOL'));
  assert.ok(graph.relationships.some(edge => edge.type === 'IMPORTS' && edge.resolution === 'UNRESOLVED'));
  assert.ok(graph.relationships.every(edge => edge.provenance.projectIdentityDigest === f.identity.identityDigest));
  assert.deepEqual(graph.nodes.map(node => node.nodeId), [...graph.nodes].map(node => node.nodeId).sort());
});

test('rejects cross-project and invalid evidence', async t => {
  const f = await fixture(t);
  assert.throws(() => buildKnowledgeGraph({ projectIdentity: { ...f.identity, identityDigest: 'c'.repeat(64) }, indexSnapshot: f.index }), /GRAPH_PROJECT_IDENTITY_MISMATCH/);
  const bad = { ...f.index, entries: f.index.entries.map(entry => ({ ...entry, parseEvidence: { ...entry.parseEvidence, contentSha256: '0'.repeat(64) } })) };
  assert.throws(() => buildKnowledgeGraph({ projectIdentity: f.identity, indexSnapshot: bad }), /GRAPH_EVIDENCE_BINDING_MISMATCH/);
  const invalid = { ...f.index, completeness: 'COMPLETE', entries: f.index.entries.map(entry => ({ ...entry, parseEvidence: { ...entry.parseEvidence, status: 'PARSER_FAILURE' } })) };
  assert.throws(() => buildKnowledgeGraph({ projectIdentity: f.identity, indexSnapshot: invalid }), /GRAPH_PARSE_EVIDENCE_INVALID/);
});

test('queries are bounded, deterministic and expose uncertainty', async t => {
  const f = await fixture(t); const graph = buildKnowledgeGraph({ projectIdentity: f.identity, indexSnapshot: f.index }); const query = createGraphQuery(graph, { maxDepth: 1, maxResults: 2, maxWork: 20 });
  const files = query.findByType('FILE'); assert.equal(files.projectIdentityDigest, f.identity.identityDigest); assert.ok(files.nodes.length <= 2);
  const unresolved = graph.relationships.find(edge => edge.resolution === 'UNRESOLVED'); assert.ok(unresolved);
  const deps = query.directDependencies(unresolved.sourceNodeId); assert.ok(Array.isArray(deps.unresolvedRelationships));
  assert.equal(query.directDependencies(unresolved.sourceNodeId, { resolution: 'RESOLVED' }).relationships.some(edge => edge.relationshipId === unresolved.relationshipId), false);
  const missing = query.getNode('symbol:missing'); assert.deepEqual(missing.diagnostics, ['GRAPH_NODE_NOT_FOUND']);
  const traversal = query.traverse(unresolved.sourceNodeId, 'outgoing', { includeUnresolved: true, maxDepth: 50 }); assert.ok('truncated' in traversal); assert.ok(traversal.traversalDepth <= 1);
  const limited = createGraphQuery(graph, { maxDepth: 8, maxResults: 1, maxWork: 1 }).traverse(unresolved.sourceNodeId, 'outgoing', { includeUnresolved: true }); assert.equal(limited.truncated, true); assert.ok(limited.diagnostics.includes('GRAPH_QUERY_TRUNCATED'));
});

test('publishes atomically and preserves project isolation', async t => {
  const f = await fixture(t); const graph = buildKnowledgeGraph({ projectIdentity: f.identity, indexSnapshot: f.index }); const result = await publishGraphSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, graph }); assert.equal(result.published, true);
  const read = await readCurrentGraphSnapshot({ dataDirectory: f.data, projectIdentity: f.identity }); assert.equal(read.status, 'CURRENT_VALID'); assert.equal(read.graph.graphId, graph.graphId);
  const duplicate = await publishGraphSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, graph }); assert.equal(duplicate.duplicate, true);
  const other = { ...f.identity, projectId: 'other', identityDigest: 'b'.repeat(64) }; assert.equal((await readCurrentGraphSnapshot({ dataDirectory: f.data, projectIdentity: other })).status, 'NO_GRAPH');
  await fs.writeFile(path.join(f.data, 'graphs', f.identity.identityDigest, 'CURRENT'), '{bad'); assert.equal((await readCurrentGraphSnapshot({ dataDirectory: f.data, projectIdentity: f.identity })).status, 'INCONSISTENT_GRAPH_POINTER');
  await publishGraphSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, graph }); const cleaned = await cleanupGraphArtifacts({ dataDirectory: f.data, projectIdentity: f.identity, retain: 1 }); assert.equal(cleaned.status, 'CLEANED');
  const linkParent = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-graph-link-')); const link = path.join(linkParent, 'data-link'); await fs.symlink(f.data, link); await assert.rejects(() => publishGraphSnapshot({ dataDirectory: link, projectIdentity: f.identity, graph }), /GRAPH_STORAGE_SYMLINK/); await fs.rm(linkParent, { recursive: true, force: true });
});
