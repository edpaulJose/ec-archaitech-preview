import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverRepositoryManifest } from '../src/repository-manifest.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-manifest-'));
  const real = await fs.realpath(root);
  const projectIdentity = { projectId: 'manifest-fixture', identityDigest: 'manifest-project-digest', repositoryRoot: real };
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, projectIdentity };
}

test('discovers eligible source/config files deterministically without reading contents', async t => {
  const { root, projectIdentity } = await fixture(t);
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src/app.ts'), 'secret source must not be read');
  await fs.writeFile(path.join(root, 'src/view.tsx'), 'tsx');
  await fs.writeFile(path.join(root, 'package.json'), '{}');
  await fs.writeFile(path.join(root, 'tsconfig.json'), '{}');
  await fs.writeFile(path.join(root, 'notes.md'), 'excluded');
  const first = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root });
  const second = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root });
  assert.equal(first.status, 'COMPLETE');
  assert.deepEqual(second.manifest, first.manifest);
  assert.deepEqual(first.manifest.entries.map(entry => [entry.path, entry.category]), [
    ['package.json', 'package-metadata'], ['src/app.ts', 'typescript-source'], ['src/view.tsx', 'tsx-source'], ['tsconfig.json', 'typescript-configuration'],
  ]);
  assert.ok(!JSON.stringify(first).includes('secret source'));
  assert.ok(!Object.values(first.manifest.entries[0]).includes('sha256'));
});

test('applies built-in and nested gitignore exclusions without executing files', async t => {
  const { root, projectIdentity } = await fixture(t);
  await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(root, 'generated', 'nested'), { recursive: true });
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, '.gitignore'), 'generated/\n!generated/keep.ts\n');
  await fs.writeFile(path.join(root, 'src', '.gitignore'), 'ignored.ts\n');
  await fs.writeFile(path.join(root, 'src', 'ignored.ts'), 'x');
  await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'ignored.ts'), 'x');
  await fs.writeFile(path.join(root, 'generated', 'nested', 'ignored.ts'), 'x');
  await fs.writeFile(path.join(root, 'generated', 'keep.ts'), 'x');
  await fs.writeFile(path.join(root, 'src.ts'), 'x');
  const result = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root });
  assert.equal(result.status, 'COMPLETE');
  assert.deepEqual(result.manifest.entries.map(entry => entry.path), ['generated/keep.ts', 'src.ts']);
  assert.ok(result.exclusions.some(item => item.path === 'src/ignored.ts' && item.code === 'EXCLUDED_BY_POLICY'));
  assert.ok(result.exclusions.some(item => item.path === 'node_modules' && item.code === 'EXCLUDED_BY_POLICY'));
});

test('fails closed for identity mismatch and path escape', async t => {
  const { root, projectIdentity } = await fixture(t);
  const mismatch = await discoverRepositoryManifest({ projectIdentity: { ...projectIdentity, repositoryRoot: `${projectIdentity.repositoryRoot}-other` }, repositoryRoot: root });
  assert.equal(mismatch.status, 'FAILED');
  assert.equal(mismatch.diagnostics[0].code, 'PROJECT_IDENTITY_MISMATCH');
  const external = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-external-'));
  t.after(() => fs.rm(external, { recursive: true, force: true }));
  const denied = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: external });
  assert.equal(denied.status, 'FAILED');
  assert.equal(denied.diagnostics[0].code, 'PROJECT_IDENTITY_MISMATCH');
});

test('excludes symlinks and special files without traversing them', async t => {
  const { root, projectIdentity } = await fixture(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'escape.ts'), 'outside');
  await fs.symlink(path.join(outside, 'escape.ts'), path.join(root, 'link.ts'));
  await fs.symlink(outside, path.join(root, 'linked-directory'));
  const result = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root });
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.manifest.entries.length, 0);
  assert.ok(result.exclusions.some(item => item.path === 'link.ts' && item.code === 'SYMLINK_EXCLUDED'));
  assert.ok(result.exclusions.some(item => item.path === 'linked-directory' && item.code === 'SYMLINK_EXCLUDED'));
});

test('records bounded traversal and excludes unsupported files', async t => {
  const { root, projectIdentity } = await fixture(t);
  await fs.mkdir(path.join(root, 'deep', 'one', 'two'), { recursive: true });
  await fs.writeFile(path.join(root, 'deep', 'one', 'two', 'value.ts'), 'x');
  await fs.writeFile(path.join(root, 'image.png'), 'not source');
  const result = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root, maxDepth: 1 });
  assert.equal(result.status, 'PARTIAL');
  assert.ok(result.diagnostics.some(item => item.code === 'DISCOVERY_DEPTH_LIMIT'));
  assert.ok(result.exclusions.some(item => item.path === 'image.png' && item.code === 'UNSUPPORTED_FILE_EXCLUDED'));
});


test('discovers ordinary mjs sources and tests alongside all previously supported types', async t => {
  const { root, projectIdentity } = await fixture(t);
  const entries = [['src/library.mjs', 'javascript-source'], ['test/library.test.mjs', 'javascript-source'], ['src/app.js', 'javascript-source'], ['src/view.jsx', 'jsx-source'], ['src/model.ts', 'typescript-source'], ['src/view.tsx', 'tsx-source']];
  for (const [file] of entries) { await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true }); await fs.writeFile(path.join(root, file), 'export const value = 1;\n'); }
  const first = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root });
  assert.equal(first.status, 'COMPLETE');
  assert.deepEqual(first.manifest.entries.map(entry => [entry.path, entry.category]), entries.sort(([a], [b]) => a.localeCompare(b)));
  assert.deepEqual((await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root })).manifest, first.manifest);
});

test('mjs discovery preserves excluded directories, secrets and symlink boundaries', async t => {
  const { root, projectIdentity } = await fixture(t);
  for (const directory of ['node_modules', 'dist', '.git', 'private', 'src']) { await fs.mkdir(path.join(root, directory)); await fs.writeFile(path.join(root, directory, 'module.mjs'), 'export const hidden = 1;\n'); }
  await fs.writeFile(path.join(root, '.gitignore'), 'private/\n');
  await fs.writeFile(path.join(root, '.env.mjs'), 'not a source observation');
  await fs.symlink(path.join(root, 'private/module.mjs'), path.join(root, 'link.mjs'));
  const result = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root });
  assert.equal(result.status, 'PARTIAL', 'symlinks preserve the existing fail-closed incomplete-manifest policy');
  assert.deepEqual(result.manifest.entries.map(entry => entry.path), ['src/module.mjs']);
  for (const directory of ['node_modules', 'dist', '.git', 'private']) assert(result.exclusions.some(item => item.path === directory && item.code === 'EXCLUDED_BY_POLICY'), directory);
  assert(result.exclusions.some(item => item.path === '.env.mjs'));
  assert(result.exclusions.some(item => item.path === 'link.mjs' && item.code === 'SYMLINK_EXCLUDED'));
});

test('mjs bytes pass existing parse index graph publication and source-change freshness checks', async t => {
  const { createProjectIdentity } = await import('../src/platform-contracts.mjs');
  const { buildCurrentIntelligence, evaluateFreshness } = await import('../src/freshness-orchestration.mjs');
  const { root } = await fixture(t), data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-mjs-pipeline-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src')); await fs.mkdir(path.join(root, 'test'));
  await fs.writeFile(path.join(root, 'src/library.mjs'), 'export function formatName(name) { return name; }\n');
  await fs.writeFile(path.join(root, 'test/library.test.mjs'), 'import { formatName } from "../src/library.mjs"; export const example = formatName("Ada");\n');
  const identity = await createProjectIdentity({ id: 'mjs-pipeline', repositoryPath: root });
  const first = await buildCurrentIntelligence({ dataDirectory: data, projectIdentity: identity, repositoryRoot: root });
  assert.equal(first.status, 'CURRENT');
  for (const file of ['src/library.mjs', 'test/library.test.mjs']) {
    assert(first.sourceContentDigests[file], file); assert(first.sourceEvidence.some(item => item.path === file), file);
    assert(first.graphSnapshot.nodes.some(node => node.path === file), file);
  }
  assert(first.indexSnapshotId && first.graphSnapshotId);
  await fs.writeFile(path.join(root, 'src/library.mjs'), 'export function formatName(name) { return name.trim(); }\n');
  const stale = await evaluateFreshness({ projectIdentity: identity, repositoryRoot: root, expectedManifestDigest: first.manifestDigest, indexSnapshot: first.indexSnapshot, indexSnapshotId: first.indexSnapshotId, graphSnapshot: first.graphSnapshot, graphSnapshotId: first.graphSnapshotId, sourceContentDigests: first.sourceContentDigests });
  assert.equal(stale.status, 'STALE');
  const refreshed = await buildCurrentIntelligence({ dataDirectory: data, projectIdentity: identity, repositoryRoot: root });
  assert.equal(refreshed.status, 'CURRENT'); assert.notEqual(refreshed.sourceContentDigests['src/library.mjs'], first.sourceContentDigests['src/library.mjs']);
  assert.notEqual(refreshed.indexSnapshotId, first.indexSnapshotId);
});
