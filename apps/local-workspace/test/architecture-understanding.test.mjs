import assert from 'node:assert/strict';
import test from 'node:test';
import { understandArchitecture } from '../src/architecture-understanding.mjs';

const identity = { projectId: 'architecture-fixture', identityDigest: 'a'.repeat(64) };
const n = (id, type, path, confidence = 'HIGH') => ({ nodeId: id, type, path, qualifiedName: id, projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, sourcePath: path, sourceDigest: 'b'.repeat(64), snapshotId: 'graph-1', confidence, freshness: 'CURRENT' } });
const e = (id, sourceNodeId, targetNodeId, type = 'IMPORTS', resolution = 'RESOLVED') => ({ relationshipId: id, sourceNodeId, targetNodeId, type, resolution, projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, sourcePath: 'src/a.js', sourceDigest: 'b'.repeat(64), snapshotId: 'graph-1', resolution, freshness: 'CURRENT' } });
function fixture(overrides = {}) { const nodes = [n('m-a', 'MODULE', 'src/a/index.js'), n('m-b', 'MODULE', 'src/b/service.ts'), n('m-c', 'MODULE', 'src/c/app.tsx'), n('cfg', 'CONFIGURATION', 'package.json'), n('s', 'SYMBOL', 'src/b/service.ts')]; const relationships = [e('e1', 'm-a', 'm-b'), e('e2', 'm-b', 'm-c'), e('e3', 'm-c', 'm-a'), e('e4', 'm-a', 'm-missing', 'IMPORTS', 'UNRESOLVED'), e('e5', 'm-a', 's', 'REFERENCES', 'AMBIGUOUS'), e('e6', 'm-b', 's', 'DECLARES')]; return { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', projectIdentityDigest: identity.identityDigest, graphId: 'graph-1', completeness: 'CURRENT', nodes, relationships, ...overrides }; }

test('identifies components, entry points, configuration and cycles deterministically', () => {
  const first = understandArchitecture({ graph: fixture(), projectIdentity: identity }); const second = understandArchitecture({ graph: fixture(), projectIdentity: identity });
  assert.equal(first.overviewId, second.overviewId); assert.ok(first.components.length >= 1); assert.ok(first.entryPoints.length >= 1); assert.ok(first.observations.some(item => item.type === 'MODULE_BOUNDARY')); assert.equal(first.configurationBoundaries.length, 1); assert.ok(first.structuralCoupling.length >= 1); assert.ok(first.unresolvedArchitecture.length >= 2); assert.equal(first.completeness, true);
});

test('preserves partial evidence and rejects cross-project or snapshot mismatch', () => {
  const partial = understandArchitecture({ graph: fixture({ completeness: 'PARTIAL' }), projectIdentity: identity }); assert.equal(partial.completeness, false); assert.deepEqual(partial.missingEvidence, ['GRAPH_SNAPSHOT_PARTIAL']);
  assert.throws(() => understandArchitecture({ graph: fixture(), graphSnapshotId: 'other', projectIdentity: identity }), /SNAPSHOT_MISMATCH/); assert.throws(() => understandArchitecture({ graph: fixture(), projectIdentity: { ...identity, identityDigest: 'c'.repeat(64) } }), /PROJECT_MISMATCH/);
});

test('bounds observations and relationship examination with explicit diagnostics', () => {
  const result = understandArchitecture({ graph: fixture(), projectIdentity: identity, maxObservations: 1, maxRelationships: 2 }); assert.equal(result.truncated, true); assert.ok(result.diagnostics.includes('ARCHITECTURE_RELATIONSHIPS_TRUNCATED')); assert.ok(result.diagnostics.includes('ARCHITECTURE_OBSERVATIONS_TRUNCATED')); assert.equal(result.completeness, false); assert.equal(result.efficiency.graphRelationshipsExamined, 2);
});

test('rejects mixed-project evidence and does not invent business responsibility', () => {
  const mixed = fixture({ relationships: [ { ...fixture().relationships[0], projectIdentityDigest: 'd'.repeat(64) } ] }); assert.throws(() => understandArchitecture({ graph: mixed, projectIdentity: identity }), /EVIDENCE_PROJECT_MISMATCH/);
  const result = understandArchitecture({ graph: fixture(), projectIdentity: identity }); assert.ok(result.observations.every(item => item.limitations.length > 0));
});
