import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareAgentIntelligence } from '../src/agent-intelligence-integration.mjs';

const identity = { projectId: 'integration-fixture', identityDigest: 'a'.repeat(64) };
const graph = { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', projectIdentityDigest: identity.identityDigest, graphId: 'graph-1', completeness: 'CURRENT', nodes: [{ nodeId: 'm', type: 'MODULE', path: 'src/app.js', qualifiedName: 'app', projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, snapshotId: 'graph-1', freshness: 'CURRENT', confidence: 'HIGH' } }], relationships: [] };

test('prepares project-bound intelligence context for runtime reasoning', () => {
  const result = prepareAgentIntelligence({ projectIdentity: identity, graph, indexSnapshotId: 'index-1', objective: 'Plan an app change', objectiveType: 'PLAN', sourceEvidence: [{ nodeId: 'm', path: 'src/app.js', content: 'export const app = true;' }] });
  assert.equal(result.projectIdentityDigest, identity.identityDigest); assert.equal(result.context.intelligence.retrievalId, result.retrieval.retrievalId); assert.equal(result.context.intelligence.architectureId, result.architecture.overviewId); assert.equal(result.context.files[0].path, 'src/app.js'); assert.equal(result.retrieval.complete, true);
});

test('preserves advisory boundaries and rejects incompatible artifacts', () => {
  assert.throws(() => prepareAgentIntelligence({ projectIdentity: { ...identity, identityDigest: 'c'.repeat(64) }, graph, indexSnapshotId: 'index-1', objective: 'x' }), /PROJECT/);
  assert.throws(() => prepareAgentIntelligence({ projectIdentity: identity, graph, indexSnapshotId: 'index-1', objective: 'x', objectiveType: 'UNKNOWN' }), /INPUT_INVALID/);
});
