import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { discoverRepositoryManifest } from '../src/repository-manifest.mjs';
import { evaluateFreshness, orchestrateFreshness } from '../src/freshness-orchestration.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-freshness-'));
  await fs.writeFile(path.join(root, 'app.js'), 'export const value = 1;\n');
  const project = { id: 'freshness-fixture', repositoryPath: root };
  const identity = await createProjectIdentity(project);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, project, identity };
}

test('evaluates current intelligence and detects source staleness', async t => {
  const { root, identity } = await fixture(t);
  const manifest = await discoverRepositoryManifest({ projectIdentity: identity, repositoryRoot: root });
  const snapshots = { indexSnapshot: { projectIdentityDigest: identity.identityDigest, snapshotId: 'index-1', completeness: 'COMPLETE' }, graphSnapshot: { projectIdentityDigest: identity.identityDigest, graphId: 'graph-1', indexSnapshotId: 'index-1', completeness: 'CURRENT' } };
  const current = await evaluateFreshness({ projectIdentity: identity, repositoryRoot: root, expectedManifestDigest: manifest.manifestDigest, indexSnapshot: snapshots.indexSnapshot, graphSnapshot: snapshots.graphSnapshot, indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1' });
  assert.equal(current.status, 'CURRENT');
  await fs.writeFile(path.join(root, 'app.js'), 'export const value = 200000;\n');
  const stale = await evaluateFreshness({ projectIdentity: identity, repositoryRoot: root, expectedManifestDigest: manifest.manifestDigest, ...snapshots, indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1' });
  assert.equal(stale.status, 'STALE');
  assert.ok(stale.diagnostics.includes('FRESHNESS_MANIFEST_CHANGED'));
});

test('fails closed for missing or partial evidence and supports explicit refresh', async t => {
  const { root, identity } = await fixture(t);
  const manifest = await discoverRepositoryManifest({ projectIdentity: identity, repositoryRoot: root });
  const unverified = await evaluateFreshness({ projectIdentity: identity, repositoryRoot: root, indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1' });
  assert.equal(unverified.status, 'UNVERIFIED');
  const partial = await evaluateFreshness({ projectIdentity: identity, repositoryRoot: root, expectedManifestDigest: manifest.manifestDigest, indexSnapshot: { projectIdentityDigest: identity.identityDigest, snapshotId: 'index-1', completeness: 'PARTIAL' }, graphSnapshot: { projectIdentityDigest: identity.identityDigest, graphId: 'graph-1', indexSnapshotId: 'index-1', completeness: 'CURRENT' }, indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1' });
  assert.equal(partial.status, 'PARTIAL');
  let refreshed = false;
  const current = await orchestrateFreshness({ projectIdentity: identity, repositoryRoot: root, expectedManifestDigest: 'stale', indexSnapshot: { projectIdentityDigest: identity.identityDigest, snapshotId: 'index-1', completeness: 'COMPLETE' }, graphSnapshot: { projectIdentityDigest: identity.identityDigest, graphId: 'graph-1', indexSnapshotId: 'index-1', completeness: 'CURRENT' }, indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1', refresh: async () => { refreshed = true; return { expectedManifestDigest: manifest.manifestDigest }; } });
  assert.equal(refreshed, true);
  assert.equal(current.status, 'CURRENT');
});

test('rejects incompatible project roots and mixed snapshots', async t => {
  const { root, identity } = await fixture(t);
  const other = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-other-'));
  t.after(() => fs.rm(other, { recursive: true, force: true }));
  const rootMismatch = await evaluateFreshness({ projectIdentity: identity, repositoryRoot: other });
  assert.equal(rootMismatch.status, 'INCONSISTENT');
  const manifest = await discoverRepositoryManifest({ projectIdentity: identity, repositoryRoot: root });
  const mixed = await evaluateFreshness({ projectIdentity: identity, repositoryRoot: root, expectedManifestDigest: manifest.manifestDigest, indexSnapshot: { projectIdentityDigest: identity.identityDigest, snapshotId: 'index-1', completeness: 'COMPLETE' }, graphSnapshot: { projectIdentityDigest: identity.identityDigest, graphId: 'graph-1', indexSnapshotId: 'other-index', completeness: 'CURRENT' }, indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1' });
  assert.equal(mixed.status, 'INCONSISTENT');
});

test('application-owned refresh builds and publishes disposable index/graph evidence', async t => {
  const { root, identity } = await fixture(t);
  const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-refresh-data-'));
  t.after(() => fs.rm(dataDirectory, { recursive: true, force: true }));
  const result = await orchestrateFreshness({ projectIdentity: identity, repositoryRoot: root, dataDirectory, autoRefresh: true, expectedManifestDigest: null });
  assert.equal(result.status, 'CURRENT');
  assert.ok(result.indexSnapshotId);
  assert.ok(result.graphSnapshotId);
});
