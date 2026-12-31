import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeChangeImpact } from '../src/change-impact.mjs';

const identity = { projectId: 'impact-fixture', identityDigest: 'a'.repeat(64) };
const n = (id, type = 'MODULE', path = `src/${id}.js`) => ({ nodeId: id, type, path, qualifiedName: id, projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, sourcePath: path, sourceDigest: 'b'.repeat(64), snapshotId: 'graph-1', freshness: 'CURRENT' } });
const e = (id, from, to, type = 'IMPORTS', resolution = 'RESOLVED') => ({ relationshipId: id, sourceNodeId: from, targetNodeId: to, type, resolution, projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, sourcePath: 'src/a.js', sourceDigest: 'b'.repeat(64), snapshotId: 'graph-1', resolution, freshness: 'CURRENT' } });
function graph(overrides = {}) { const nodes = [n('a'), n('b'), n('c'), n('cfg', 'CONFIGURATION', 'package.json'), n('test-a', 'TEST', 'tests/a.test.js')]; const relationships = [e('e1', 'a', 'b'), e('e2', 'b', 'c'), e('e3', 'test-a', 'a', 'TESTS'), e('e4', 'cfg', 'a', 'CONFIGURES'), e('e5', 'c', 'a'), e('e6', 'a', 'missing', 'IMPORTS', 'UNRESOLVED')]; return { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', projectIdentityDigest: identity.identityDigest, graphId: 'graph-1', completeness: 'CURRENT', nodes, relationships, ...overrides }; }

test('finds direct, transitive, reverse, containment, configuration and test impact', () => {
  const result = analyzeChangeImpact({ graph: graph(), projectIdentity: identity, changes: [{ nodeId: 'a', changeType: 'MODIFY' }] });
  assert.ok(result.directImpact.some(item => item.node.nodeId === 'b')); assert.ok(result.indirectImpact.some(item => item.node.nodeId === 'c')); assert.ok(result.configurationImpact.some(item => item.node.nodeId === 'cfg')); assert.ok(result.potentiallyAffectedTests.some(item => item.node.nodeId === 'test-a')); assert.ok(result.unresolvedPotential.length >= 1); assert.equal(result.complete, true);
});

test('preserves uncertainty, partial completeness and change types', () => {
  const result = analyzeChangeImpact({ graph: graph({ completeness: 'PARTIAL' }), projectIdentity: identity, changes: [{ nodeId: 'a', changeType: 'DELETE' }, { nodeId: 'new', changeType: 'ADD' }] }); assert.equal(result.complete, false); assert.ok(result.diagnostics.includes('IMPACT_GRAPH_PARTIAL')); assert.deepEqual(result.changedNodes.map(item => item.changeType), ['DELETE', 'ADD']); assert.ok(result.recommendations.every(item => item.limitations.length));
});

test('rejects cross-project, snapshot mismatch and invalid requests', () => {
  assert.throws(() => analyzeChangeImpact({ graph: graph(), projectIdentity: { ...identity, identityDigest: 'c'.repeat(64) }, changes: [{ nodeId: 'a', changeType: 'MODIFY' }] }), /PROJECT_MISMATCH/); assert.throws(() => analyzeChangeImpact({ graph: graph(), graphSnapshotId: 'other', projectIdentity: identity, changes: [{ nodeId: 'a', changeType: 'MODIFY' }] }), /SNAPSHOT_MISMATCH/); assert.throws(() => analyzeChangeImpact({ graph: graph(), projectIdentity: identity, changes: [{ nodeId: 'a', changeType: 'UNKNOWN' }] }), /CHANGE_INVALID/);
  assert.throws(() => analyzeChangeImpact({ graph: graph(), projectIdentity: identity, changes: [{ nodeId: 'a', changeType: 'MODIFY' }, { nodeId: 'a', changeType: 'DELETE' }] }), /DUPLICATE_CHANGE/); assert.throws(() => analyzeChangeImpact({ graph: graph(), projectIdentity: identity, changes: [{ nodeId: 'new', changeType: 'RENAME' }] }), /CHANGE_INVALID/); const rename = analyzeChangeImpact({ graph: graph(), projectIdentity: identity, changes: [{ nodeId: 'new', oldNodeId: 'a', newNodeId: 'new', changeType: 'RENAME' }] }); assert.equal(rename.changedNodes[0].oldNodeId, 'a');
});

test('handles cycles, multiple changes, deterministic ranking and truncation', () => {
  const first = analyzeChangeImpact({ graph: graph(), projectIdentity: identity, changes: [{ nodeId: 'a', changeType: 'MODIFY' }], maxDepth: 2 }); const second = analyzeChangeImpact({ graph: graph(), projectIdentity: identity, changes: [{ nodeId: 'a', changeType: 'MODIFY' }], maxDepth: 2 }); assert.equal(first.impactId, second.impactId); assert.ok(first.efficiency.relationshipsExamined > 0); const limited = analyzeChangeImpact({ graph: graph(), projectIdentity: identity, changes: [{ nodeId: 'a', changeType: 'MODIFY' }], maxWork: 1, maxResults: 1 }); assert.equal(limited.truncated, true); assert.ok(limited.diagnostics.includes('IMPACT_ANALYSIS_TRUNCATED'));
});
