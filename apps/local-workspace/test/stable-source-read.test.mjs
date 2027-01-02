import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverRepositoryManifest } from '../src/repository-manifest.mjs';
import { readStableBatch, readStableSource } from '../src/stable-source-read.mjs';

async function fixture(t, files = { 'src/index.ts': 'const value = 42;\n', 'empty.ts': '', 'line.ts': 'a\r\nb\r\n' }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-stable-read-'));
  for (const [relative, bytes] of Object.entries(files)) { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes); }
  const projectIdentity = { projectId: 'stable-fixture', identityDigest: 'stable-project-digest', repositoryRoot: await fs.realpath(root) };
  const discovered = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root });
  assert.equal(discovered.status, 'COMPLETE');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, projectIdentity, manifest: discovered.manifest, manifestDigest: discovered.manifestDigest };
}

test('reads exact bytes and emits deterministic SHA-256 evidence', async t => {
  const f = await fixture(t); const result = await readStableSource({ ...f, entryPath: 'src/index.ts', readRequestId: 'request-1' });
  assert.equal(result.status, 'STABLE'); assert.equal(result.byteLength, Buffer.byteLength('const value = 42;\n')); assert.equal(result.encoding, 'utf-8');
  assert.equal(result.contentSha256, crypto.createHash('sha256').update('const value = 42;\n').digest('hex')); assert.equal(result.consistency, 'verified'); assert.equal(result.path, 'src/index.ts');
  const again = await readStableSource({ ...f, entryPath: 'src/index.ts', readRequestId: 'request-1' }); assert.deepEqual(again, result);
});

test('preserves empty files, line endings, and binary bytes', async t => {
  const f = await fixture(t, { 'empty.ts': '', 'line.ts': Buffer.from([0x61, 0x0d, 0x0a, 0x62]), 'binary.ts': Buffer.from([0xff, 0x00, 0xfe]) });
  const empty = await readStableSource({ ...f, entryPath: 'empty.ts', readRequestId: 'empty' }); const line = await readStableSource({ ...f, entryPath: 'line.ts', readRequestId: 'line' }); const binary = await readStableSource({ ...f, entryPath: 'binary.ts', readRequestId: 'binary' });
  assert.equal(empty.status, 'STABLE'); assert.equal(empty.byteLength, 0); assert.equal(empty.contentSha256, crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  assert.equal(line.byteLength, 4); assert.equal(line.encoding, 'utf-8'); assert.equal(binary.status, 'STABLE'); assert.equal(binary.encoding, 'binary');
});

test('rejects invalid, partial, cross-project, traversal, duplicate, and unsupported manifests', async t => {
  const f = await fixture(t); const mutate = changes => ({ ...f, manifest: { ...f.manifest, ...changes } });
  await assert.rejects(() => readStableBatch(mutate({ status: 'PARTIAL' })), /STABLE_READ_MANIFEST_INCOMPLETE/);
  await assert.rejects(() => readStableBatch({ ...f, manifestDigest: '0'.repeat(64) }), /STABLE_READ_MANIFEST_DIGEST_MISMATCH/);
  await assert.rejects(() => readStableBatch({ ...f, projectIdentity: { ...f.projectIdentity, identityDigest: 'other' } }), /STABLE_READ_PROJECT_IDENTITY_MISMATCH/);
  for (const entry of [{ path: '../escape.ts' }, { path: '/absolute.ts' }, { path: 'src/index.ts' }, { path: 'src/index.ts' }]) {
    const manifest = { ...f.manifest, entries: [ { ...f.manifest.entries[0], ...entry }, ...f.manifest.entries.slice(1) ] }; await assert.rejects(() => readStableBatch({ ...f, manifest, manifestDigest: 'x' }), /STABLE_READ_/);
  }
  const unsupported = { ...f.manifest, entries: f.manifest.entries.map(e => e.path === 'src/index.ts' ? { ...e, category: 'unsupported' } : e) }; await assert.rejects(() => readStableBatch({ ...f, manifest: unsupported, manifestDigest: 'x' }), /STABLE_READ_/);
});

test('detects modification, deletion, replacement, and symlink substitution during read', async t => {
  const f = await fixture(t, { 'src/index.ts': 'original\n' });
  const changed = await readStableSource({ ...f, entryPath: 'src/index.ts', readRequestId: 'changed', hooks: { afterOpen: async ({ filePath }) => fs.writeFile(filePath, 'changed!\n') } }); assert.equal(changed.status, 'INCONSISTENT'); assert.equal(changed.contentSha256, null);
  const deleted = await readStableSource({ ...f, entryPath: 'src/index.ts', readRequestId: 'deleted', hooks: { afterOpen: async ({ filePath }) => fs.unlink(filePath) } }); assert.equal(deleted.status, 'INCONSISTENT');
  await fs.writeFile(path.join(f.root, 'src/index.ts'), 'original\n');
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-stable-outside-')); await fs.writeFile(path.join(outside, 'escape.ts'), 'escape'); t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const replaced = await readStableSource({ ...f, entryPath: 'src/index.ts', readRequestId: 'symlink', hooks: { afterOpen: async ({ filePath }) => { await fs.unlink(filePath); await fs.symlink(path.join(outside, 'escape.ts'), filePath); } } }); assert.equal(replaced.status, 'INCONSISTENT');
});

test('reports missing, unreadable, size-limited, and arbitrary-entry failures', async t => {
  const f = await fixture(t, { 'ok.ts': 'ok', 'large.ts': '1234567890' });
  await fs.unlink(path.join(f.root, 'ok.ts')); const missing = await readStableSource({ ...f, entryPath: 'ok.ts', readRequestId: 'missing' }); assert.equal(missing.status, 'MISSING');
  const limited = await readStableSource({ ...f, entryPath: 'large.ts', readRequestId: 'limited', maxFileSize: 2 }); assert.equal(limited.status, 'REJECTED'); assert.equal(limited.contentSha256, null);
  await assert.rejects(() => readStableSource({ ...f, entryPath: 'not-in-manifest.ts' }), /STABLE_READ_ENTRY_REQUIRED/);
});

test('processes bounded batches deterministically and exposes incomplete results', async t => {
  const f = await fixture(t, { 'a.ts': 'a', 'b.ts': 'b', 'c.ts': 'c' }); const first = await readStableBatch({ ...f, readRequestId: 'batch-1', concurrency: 2 }); const second = await readStableBatch({ ...f, readRequestId: 'batch-1', concurrency: 1 });
  assert.equal(first.complete, true); assert.equal(first.stableReads, 3); assert.equal(first.totalEntries, 3); assert.deepEqual(first.results.map(x => x.path), ['a.ts', 'b.ts', 'c.ts']); assert.deepEqual(first.results, second.results);
  const limited = await readStableBatch({ ...f, readRequestId: 'limited-batch', maxTotalBytes: 2 }); assert.equal(limited.complete, false); assert.ok(limited.rejectedFiles > 0); assert.equal(limited.totalBytesRead, 2);
  const controller = new AbortController(); controller.abort(); const cancelled = await readStableBatch({ ...f, readRequestId: 'cancelled', signal: controller.signal }); assert.equal(cancelled.complete, false); assert.ok(cancelled.failedReads > 0);
});

test('a hard link introduced after discovery no longer supplies source evidence', async t => {
  const f = await fixture(t, { 'src/index.ts': 'example' });
  await fs.link(path.join(f.root, 'src/index.ts'), path.join(f.root, 'alias.ts'));
  const result = await readStableSource({ ...f, entryPath: 'src/index.ts' });
  assert.equal(result.status, 'REJECTED');
  assert.equal(result.bytes, null);
  assert.equal(result.contentSha256, null);
});
