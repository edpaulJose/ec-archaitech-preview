import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTaskDependencies, analyzeTaskImpact } from '../src/task-dependency-intelligence.mjs';
test('builds typed relationships and deterministic dependency diagnostics', () => {
  const graph = analyzeTaskDependencies({ projectId: 'p1', tasks: [
    { id: 'root', projectId: 'p1', status: 'completed', affectedComponents: ['api'] },
    { id: 'child', projectId: 'p1', status: 'ready', dependencies: ['root'], parentTaskId: 'root', relatedTasks: ['root'], affectedComponents: ['api', 'db'] },
  ] });
  assert.equal(graph.valid, true);
  assert(graph.edges.some(edge => edge.kind === 'depends-on'));
  assert(graph.edges.some(edge => edge.kind === 'parent-child'));
  assert(graph.edges.some(edge => edge.kind === 'relates-to' && edge.provenance.kind === 'inferred'));
  assert.equal(graph.readiness.find(item => item.taskId === 'child').state, 'ready');
  assert.equal(graph.sequence[0].taskId, 'child');
  assert.equal(graph.sequence[0].authorizationGranted, false);
});

test('propagates blockers and distinguishes approval, verification, failure and completion', () => {
  const graph = analyzeTaskDependencies({ projectId: 'p1', tasks: [
    { id: 'blocked', projectId: 'p1', status: 'blocked' },
    { id: 'waiting', projectId: 'p1', status: 'ready', dependencies: ['blocked'] },
    { id: 'blocked-by-relation', projectId: 'p1', status: 'ready', blockingRelationships: ['blocked'] },
    { id: 'approval', projectId: 'p1', status: 'awaiting-approval' },
    { id: 'verify', projectId: 'p1', status: 'verifying' },
    { id: 'failed', projectId: 'p1', status: 'failed' },
    { id: 'done', projectId: 'p1', status: 'completed' },
  ] });
  const state = id => graph.readiness.find(item => item.taskId === id).state;
  assert.equal(state('blocked'), 'blocked');
  assert.equal(state('waiting'), 'waiting-prerequisites');
  assert.equal(state('blocked-by-relation'), 'waiting-prerequisites');
  assert.equal(state('approval'), 'awaiting-approval');
  assert.equal(state('verify'), 'awaiting-verification');
  assert.equal(state('failed'), 'failed');
  assert.equal(state('done'), 'completed');
});

test('rejects cross-project relationships and cycles without repair', () => {
  const graph = analyzeTaskDependencies({ projectId: 'p1', tasks: [
    { id: 'a', projectId: 'p1', status: 'ready', dependencies: ['b'] },
    { id: 'b', projectId: 'p1', status: 'ready', dependencies: ['a'] },
    { id: 'foreign', projectId: 'p2', status: 'ready' },
    { id: 'c', projectId: 'p1', status: 'ready', dependencies: ['foreign'] },
  ] });
  assert(graph.diagnostics.some(item => item.code === 'CROSS_PROJECT_TASK'));
  assert(graph.diagnostics.some(item => item.code === 'TASK_DEPENDENCY_CYCLE'));
  assert(graph.diagnostics.some(item => item.code === 'MISSING_TASK_REFERENCE' && item.details.reference === 'foreign'));
  assert.equal(graph.valid, false);
});

test('returns direct and transitive impact with explicit regression verification', () => {
  const graph = analyzeTaskDependencies({ projectId: 'p1', tasks: [
    { id: 'a', projectId: 'p1', status: 'completed', affectedComponents: ['api'] },
    { id: 'b', projectId: 'p1', status: 'ready', dependencies: ['a'], affectedComponents: ['service'] },
    { id: 'c', projectId: 'p1', status: 'ready', dependencies: ['b'] },
  ] });
  const impact = analyzeTaskImpact({ graph, taskId: 'a' });
  assert.deepEqual(impact.roots, ['a']);
  assert.deepEqual(impact.directDependents, ['b']);
  assert.deepEqual(impact.transitiveDependents, ['b', 'c']);
  assert.equal(impact.regressionVerificationRequired, true);
  assert.equal(impact.provenance.kind, 'observed');
});

test('component impact matches component roots and remains project-scoped', () => {
  const graph = analyzeTaskDependencies({ projectId: 'p1', tasks: [
    { id: 'api', projectId: 'p1', status: 'ready', affectedComponents: ['api'] },
    { id: 'foreign-api', projectId: 'p2', status: 'ready', affectedComponents: ['api'] },
  ] });
  const impact = analyzeTaskImpact({ graph, component: 'api' });
  assert.deepEqual(impact.roots, ['api']);
  assert.deepEqual(impact.affectedComponents, ['api']);
});
