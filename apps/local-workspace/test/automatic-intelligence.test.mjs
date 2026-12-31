import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { buildCurrentIntelligence } from '../src/freshness-orchestration.mjs';
import { AgentRuntime } from '../src/agent-runtime.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-c1-root-'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-c1-data-'));
  await fs.writeFile(path.join(root, 'app.js'), 'export const value = 1;\n');
  const project = { id: 'c1-fixture', name: 'C1 fixture', repositoryPath: root };
  const identity = await createProjectIdentity(project);
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(data, { recursive: true, force: true }); });
  return { root, data, project, identity };
}

test('automatic intelligence builds one current immutable bundle from verified bytes', async t => {
  const { root, data, identity } = await fixture(t);
  const first = await buildCurrentIntelligence({ dataDirectory: data, projectIdentity: identity, repositoryRoot: root });
  assert.equal(first.status, 'CURRENT');
  assert.ok(first.manifestDigest && first.indexSnapshotId && first.graphSnapshotId);
  assert.ok(first.sourceEvidence.some(item => item.path === 'app.js' && item.content.includes('value = 1')));
  const second = await buildCurrentIntelligence({ dataDirectory: data, projectIdentity: identity, repositoryRoot: root });
  assert.equal(second.status, 'CURRENT');
  assert.equal(second.graphSnapshot.projectIdentityDigest, identity.identityDigest);
  assert.notEqual(second.indexSnapshotId, undefined);
  await fs.writeFile(path.join(root, 'app.js'), 'export const value = 2;\n');
  const changed = await buildCurrentIntelligence({ dataDirectory: data, projectIdentity: identity, repositoryRoot: root });
  assert.equal(changed.status, 'CURRENT');
  assert.notEqual(changed.indexSnapshotId, first.indexSnapshotId);
});

test('logical identities ignore operational read and publication timestamps', async t => {
  const { root, data, identity } = await fixture(t);
  const first = await buildCurrentIntelligence({ dataDirectory: data, projectIdentity: identity, repositoryRoot: root });
  const second = await buildCurrentIntelligence({ dataDirectory: data, projectIdentity: identity, repositoryRoot: root });
  assert.equal(second.manifestDigest, first.manifestDigest);
  assert.equal(second.indexSnapshotId, first.indexSnapshotId);
  assert.equal(second.graphSnapshotId, first.graphSnapshotId);
});

test('runtime consumes the automatic bundle and binds freshness to the plan', async t => {
  const { root, data, project } = await fixture(t);
  const runtime = new AgentRuntime({ dataDirectory: data, intelligenceRuntime: null });
  const task = await runtime.startRequest({ project, objective: 'Plan an improvement', scan: { repositoryRoot: root, scannedAt: new Date().toISOString(), totalFilesObserved: 1, technologies: { frameworks: [], languages: [] }, git: { dirty: false } }, expectedFiles: ['app.js'] });
  assert.equal(task.state, 'AWAITING_APPROVAL');
  assert.equal(task.freshnessBinding.status, 'CURRENT');
  assert.equal(task.freshnessBinding.required, true);
  assert.equal(task.contextBinding.files.length, 1);
  assert.equal(task.contextBinding.files[0], 'app.js');
  assert.ok(task.contextBinding.indexSnapshotId && task.contextBinding.graphSnapshotId);
});

test('automatic intelligence fails closed for a cross-project root', async t => {
  const { data, identity } = await fixture(t);
  const other = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-c1-other-'));
  t.after(() => fs.rm(other, { recursive: true, force: true }));
  const result = await buildCurrentIntelligence({ dataDirectory: data, projectIdentity: identity, repositoryRoot: other });
  assert.equal(result.status, 'FAILED');
  assert.ok(result.diagnostics.includes('FRESHNESS_MANIFEST_INCOMPLETE'));
});
