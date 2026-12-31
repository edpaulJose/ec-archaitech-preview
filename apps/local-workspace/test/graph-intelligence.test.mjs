import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeGraph, findDependencyPaths } from '../src/graph-intelligence.mjs';

const identity = { projectId: 'p', identityDigest: 'a'.repeat(64) };
const node = (id, type = 'MODULE', name = id) => ({ nodeId: id, type, qualifiedName: name, projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, sourcePath: `${id}.js`, sourceDigest: 'b'.repeat(64), snapshotId: 'snap', resolution: 'RESOLVED', freshness: 'CURRENT' } });
const edge = (id, from, to, type = 'IMPORTS', resolution = 'RESOLVED') => ({ relationshipId: id, sourceNodeId: from, targetNodeId: to, type, resolution, projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, sourcePath: `${from}.js`, sourceDigest: 'b'.repeat(64), snapshotId: 'snap', resolution, freshness: 'CURRENT' } });
function graph(overrides = {}) { const nodes = ['a', 'b', 'c', 'd', 'x'].map(id => node(id, id === 'a' ? 'FILE' : 'MODULE', id === 'b' ? 'AuthService' : id)); const relationships = [edge('e1', 'a', 'b'), edge('e2', 'b', 'c'), edge('e3', 'a', 'd'), edge('e4', 'c', 'a'), edge('e5', 'a', 'x', 'REFERENCES', 'AMBIGUOUS'), edge('e6', 'd', 'x', 'IMPORTS', 'UNRESOLVED')]; return { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', projectIdentityDigest: identity.identityDigest, graphId: 'snap', completeness: 'CURRENT', nodes, relationships, ...overrides }; }

test('analyzes direct/transitive and reverse dependencies with cycles', () => {
  const result = analyzeGraph({ graph: graph(), projectIdentity: identity, roots: ['a'], objective: 'AuthService', maxDepth: 4 });
  assert.deepEqual(result.dependencies.map(n => n.nodeId), ['b', 'c', 'd']); assert.deepEqual(result.dependents.map(n => n.nodeId), ['b', 'c']);
  assert.ok(result.paths.some(path => path.targetNodeId === 'c' && path.length === 2)); assert.equal(result.structuralMetrics.unresolvedRelationshipCount, 1); assert.equal(result.complete, true);
  assert.equal(result.relevance[0].node.nodeId, 'b'); assert.equal(result.relevance[0].explanation.exactTokenMatches, 1);
});

test('preserves unresolved and ambiguous evidence without promotion', () => {
  const result = analyzeGraph({ graph: graph({ completeness: 'PARTIAL' }), projectIdentity: identity, roots: ['a'], includeUnresolved: true });
  assert.equal(result.complete, false); assert.ok(result.unresolvedRelationships.some(e => e.relationshipId === 'e6')); assert.ok(result.ambiguousRelationships.some(e => e.relationshipId === 'e5')); assert.ok(result.diagnostics.includes('GRAPH_ANALYSIS_PARTIAL_EVIDENCE'));
});

test('rejects cross-project and missing roots and reports bounded truncation', () => {
  assert.throws(() => analyzeGraph({ graph: graph(), projectIdentity: { ...identity, identityDigest: 'c'.repeat(64) } }), /PROJECT_MISMATCH/);
  assert.throws(() => analyzeGraph({ graph: graph(), graphSnapshotId: 'other-snapshot', projectIdentity: identity }), /SNAPSHOT_MISMATCH/);
  assert.throws(() => analyzeGraph({ graph: { ...graph(), relationships: [{ ...graph().relationships[0], projectIdentityDigest: 'c'.repeat(64) }] }, projectIdentity: identity }), /EVIDENCE_PROJECT_MISMATCH/);
  const result = analyzeGraph({ graph: graph(), projectIdentity: identity, roots: ['missing', 'a'], maxDepth: 50, maxWork: 1, maxResults: 1 }); assert.ok(result.diagnostics.some(d => d.startsWith('GRAPH_NODE_NOT_FOUND'))); assert.equal(result.truncated, true); assert.ok(result.diagnostics.includes('GRAPH_ANALYSIS_TRUNCATED'));
});

test('path results are deterministic and bounded', () => {
  const first = findDependencyPaths({ graph: graph(), projectIdentity: identity, roots: ['a'], maxDepth: 3 }); const second = findDependencyPaths({ graph: graph(), projectIdentity: identity, roots: ['a'], maxDepth: 3 }); assert.deepEqual(first, second); assert.ok(first.every(item => item.length <= 3));
});
