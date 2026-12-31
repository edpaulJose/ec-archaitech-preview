import assert from 'node:assert/strict';
import test from 'node:test';
import { createRetrievalRequest, retrieveContext } from '../src/context-retrieval.mjs';

const identity = { projectId: 'retrieval-fixture', identityDigest: 'a'.repeat(64) };
const node = (id, type, path) => ({ nodeId: id, type, path, qualifiedName: id, projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, sourcePath: path, sourceDigest: 'b'.repeat(64), snapshotId: 'graph-1', resolution: 'RESOLVED', freshness: 'CURRENT', confidence: 'HIGH' } });
const graph = { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', projectIdentityDigest: identity.identityDigest, graphId: 'graph-1', completeness: 'CURRENT', nodes: [node('m-a', 'MODULE', 'src/a.js'), node('s-a', 'SYMBOL', 'src/a.js'), node('cfg', 'CONFIGURATION', 'package.json'), node('secret', 'FILE', '.env')], relationships: [{ relationshipId: 'e1', sourceNodeId: 'm-a', targetNodeId: 's-a', type: 'DECLARES', resolution: 'RESOLVED', projectIdentityDigest: identity.identityDigest, provenance: { projectIdentityDigest: identity.identityDigest, snapshotId: 'graph-1', freshness: 'CURRENT' } }] };

test('builds deterministic objective-specific context with provenance', () => {
  const request = createRetrievalRequest({ projectIdentity: identity, graphSnapshotId: 'graph-1', indexSnapshotId: 'index-1', objective: 'Plan authentication', objectiveType: 'PLAN', changedNodeIds: ['m-a'], byteBudget: 10_000 }); const source = [{ nodeId: 'm-a', path: 'src/a.js', content: 'export function auth() {}' }]; const first = retrieveContext({ request, projectIdentity: identity, graph, sourceEvidence: source }); const second = retrieveContext({ request, projectIdentity: identity, graph, sourceEvidence: source }); assert.equal(first.retrievalId, second.retrievalId); assert.equal(first.complete, true); assert.ok(first.selectedEvidence.some(item => item.nodeId === 'm-a')); assert.ok(first.selectedEvidence.every(item => item.provenance.projectIdentityDigest === identity.identityDigest)); assert.ok(first.estimates.tokens.kind === 'estimate');
});

test('enforces budget, mandatory evidence and secret exclusion', () => {
  const request = createRetrievalRequest({ projectIdentity: identity, graphSnapshotId: 'graph-1', indexSnapshotId: 'index-1', objective: 'Implement', objectiveType: 'IMPLEMENT', changedNodeIds: ['m-a'], byteBudget: 256 }); const result = retrieveContext({ request, projectIdentity: identity, graph, sourceEvidence: [{ nodeId: 'm-a', path: 'src/a.js', content: 'x'.repeat(1000) }, { nodeId: 'secret', path: '.env', content: 'TOKEN=secret' }] }); assert.equal(result.selectedEvidence.some(item => item.path === '.env'), false); assert.equal(result.truncated, true); assert.ok(result.diagnostics.includes('RETRIEVAL_INSUFFICIENT_CONTEXT'));
});

test('rejects cross-project and cross-snapshot requests and preserves uncertainty', () => {
  const request = createRetrievalRequest({ projectIdentity: identity, graphSnapshotId: 'graph-1', indexSnapshotId: 'index-1', objective: 'Understand', objectiveType: 'UNDERSTAND' }); assert.throws(() => retrieveContext({ request, projectIdentity: { ...identity, identityDigest: 'c'.repeat(64) }, graph }), /PROJECT_MISMATCH/); assert.throws(() => retrieveContext({ request: { ...request, graphSnapshotId: 'other' }, projectIdentity: identity, graph }), /SNAPSHOT_MISMATCH/); const partial = retrieveContext({ request, projectIdentity: identity, graph: { ...graph, completeness: 'PARTIAL' } }); assert.equal(partial.complete, false); assert.ok(partial.missingInformation.includes('GRAPH_SNAPSHOT_PARTIAL'));
});

test('supports all objective policies and tokenizer injection', () => {
  for (const objectiveType of ['UNDERSTAND', 'INVESTIGATE', 'PLAN', 'IMPLEMENT', 'VERIFY', 'CHANGE_IMPACT']) { const request = createRetrievalRequest({ projectIdentity: identity, graphSnapshotId: 'graph-1', indexSnapshotId: 'index-1', objective: 'review', objectiveType }); const result = retrieveContext({ request, projectIdentity: identity, graph, tokenizer: { identity: 'fixture-tokenizer', version: '1', count: bytes => Math.ceil(bytes / 3) } }); assert.equal(result.estimates.tokens.tokenizer, 'fixture-tokenizer'); }
});

test('rejects zero, invalid and out-of-range budgets and limits', () => {
  const base = { projectIdentity: identity, graphSnapshotId: 'graph-1', indexSnapshotId: 'index-1', objective: 'review', objectiveType: 'VERIFY' };
  for (const bad of [{ byteBudget: 0 }, { byteBudget: 1.5 }, { byteBudget: 20_000_000 }, { maxDepth: -1 }, { maxWork: 0 }]) assert.throws(() => createRetrievalRequest({ ...base, ...bad }), /RETRIEVAL_REQUEST_INVALID/);
});
