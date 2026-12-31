import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRuntime } from '../src/agent-runtime.mjs';
import { createProjectIdentity } from '../src/platform-contracts.mjs';

test('runtime requires current intelligence when a boundary explicitly requires it', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-fresh-runtime-'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-fresh-data-'));
  await fs.writeFile(path.join(root, 'app.js'), 'export const app = true;\n');
  const project = { id: 'fresh-runtime-fixture', repositoryPath: root };
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(data, { recursive: true, force: true }); });
  const runtime = new AgentRuntime({ dataDirectory: data, freshnessEvaluator: async () => ({ status: 'STALE', diagnostics: ['FRESHNESS_MANIFEST_CHANGED'] }) });
  await assert.rejects(() => runtime.startRequest({ project, objective: 'Plan a bounded change.', scan: { repositoryRoot: root, scannedAt: new Date().toISOString() }, intelligenceArtifacts: { graph: { graphId: 'g', projectIdentityDigest: 'x', nodes: [], relationships: [] }, indexSnapshotId: 'i', sourceEvidence: [], freshness: { requireCurrent: true } } }), /AGENT_RUNTIME_INTELLIGENCE_NOT_CURRENT:STALE/);
});

test('approval and execution revalidate bound freshness and invalidate stale approval', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-fresh-boundary-'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-fresh-boundary-data-'));
  await fs.writeFile(path.join(root, 'app.js'), 'export const app = true;\n');
  const project = { id: 'fresh-boundary-fixture', repositoryPath: root };
  const identity = await createProjectIdentity(project);
  const graph = { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', graphId: 'graph-boundary', projectIdentityDigest: identity.identityDigest, completeness: 'CURRENT', nodes: [], relationships: [] };
  let checks = 0;
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: { run: async () => ({ status: 'completed', results: [] }) }, freshnessEvaluator: async () => { checks += 1; return { status: checks === 1 ? 'CURRENT' : 'STALE', manifestDigest: `digest-${checks}`, diagnostics: checks === 1 ? [] : ['FRESHNESS_MANIFEST_CHANGED'] }; } });
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(data, { recursive: true, force: true }); });
  const task = await runtime.startRequest({ project, objective: 'Plan a bounded change.', scan: { repositoryRoot: root, scannedAt: new Date().toISOString() }, intelligenceArtifacts: { graph, indexSnapshotId: 'index-boundary', objectiveType: 'PLAN', sourceEvidence: [], freshness: { requireCurrent: true } } });
  await assert.rejects(() => runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest }), /AGENT_RUNTIME_FRESHNESS_INVALID:STALE/);
  const blocked = await runtime.load(task.runtimeId);
  assert.equal(blocked.state, 'BLOCKED');
  assert.equal(blocked.approval, null);
  assert.ok(checks >= 2);
});

test('pre-execution freshness prevents provider dispatch after source change', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-fresh-execute-'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-fresh-execute-data-'));
  await fs.writeFile(path.join(root, 'app.js'), 'export const app = true;\n');
  const project = { id: 'fresh-execute-fixture', repositoryPath: root };
  const identity = await createProjectIdentity(project);
  const graph = { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', graphId: 'graph-execute', projectIdentityDigest: identity.identityDigest, completeness: 'CURRENT', nodes: [], relationships: [] };
  let checks = 0; let providerCalls = 0;
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: { run: async () => ({ status: 'completed', results: [] }) }, freshnessEvaluator: async () => { checks += 1; return { status: checks < 3 ? 'CURRENT' : 'STALE', manifestDigest: `digest-${checks}`, diagnostics: checks < 3 ? [] : ['FRESHNESS_SOURCE_DIGEST_CHANGED'] }; } });
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(data, { recursive: true, force: true }); });
  const task = await runtime.startRequest({ project, objective: 'Implement a bounded change.', scan: { repositoryRoot: root, scannedAt: new Date().toISOString() }, intelligenceArtifacts: { graph, indexSnapshotId: 'index-execute', objectiveType: 'IMPLEMENT', sourceEvidence: [], freshness: { requireCurrent: true } }, expectedFiles: ['change.js'] });
  const approved = await runtime.approve({ runtimeId: task.runtimeId, project, planDigest: task.planDigest, authorizedFileScope: ['change.js'] });
  await assert.rejects(() => runtime.execute({ runtimeId: approved.runtimeId, project, implementation: async () => { providerCalls += 1; } }), /AGENT_RUNTIME_FRESHNESS_INVALID:STALE/);
  assert.equal(providerCalls, 0);
  assert.equal((await runtime.load(task.runtimeId)).state, 'BLOCKED');
});
