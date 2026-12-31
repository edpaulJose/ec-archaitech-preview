import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverRepositoryManifest } from '../src/repository-manifest.mjs';
import { readAndParseBatch } from '../src/parser-integration.mjs';
import { buildIndexSnapshot, cleanupIndexArtifacts, publishIndexSnapshot, readCurrentIndexSnapshot } from '../src/index-snapshot.mjs';

async function fixture(t, projectId = 'snapshot-project') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-index-root-')); const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-index-data-')); await fs.mkdir(path.join(root, 'src')); await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const value: string = "ok";\n');
  const identity = { projectId, identityDigest: projectId === 'project-two' ? 'b'.repeat(64) : projectId === 'project-one' ? 'a'.repeat(64) : 'c'.repeat(64), repositoryRoot: await fs.realpath(root) }; const manifest = await discoverRepositoryManifest({ projectIdentity: identity, repositoryRoot: root }); const pipeline = await readAndParseBatch({ manifest: manifest.manifest, manifestDigest: manifest.manifestDigest, projectIdentity: identity, readRequestId: 'index-request' }); assert.equal(pipeline.complete, true); const snapshot = buildIndexSnapshot({ projectIdentity: identity, manifest: manifest.manifest, manifestDigest: manifest.manifestDigest, stableReads: pipeline.reads.results, parseEvidence: pipeline.parsed.results, operational: { createdAt: '2026-01-01T00:00:00.000Z', requestId: 'index-request' } }); t.after(() => Promise.all([fs.rm(root, { recursive: true, force: true }), fs.rm(data, { recursive: true, force: true })])); return { root, data, identity, manifest, pipeline, snapshot };
}

test('builds deterministic project-bound immutable snapshots from complete evidence', async t => {
  const f = await fixture(t); const second = buildIndexSnapshot({ projectIdentity: f.identity, manifest: f.manifest.manifest, manifestDigest: f.manifest.manifestDigest, stableReads: f.pipeline.reads.results, parseEvidence: f.pipeline.parsed.results, operational: { createdAt: '2027-02-02T00:00:00.000Z', requestId: 'other' } }); assert.equal(second.snapshotId, f.snapshot.snapshotId); assert.equal(f.snapshot.projectIdentityDigest, f.identity.identityDigest); assert.equal(f.snapshot.completeness, 'COMPLETE'); assert.throws(() => { f.snapshot.entries.push({}); }, TypeError);
  assert.throws(() => buildIndexSnapshot({ projectIdentity: f.identity, manifest: f.manifest.manifest, manifestDigest: f.manifest.manifestDigest, stableReads: f.pipeline.reads.results.map(read => ({ ...read, status: 'INCONSISTENT' })), parseEvidence: f.pipeline.parsed.results }), /INDEX_STABLE_READ_REQUIRED/);
  assert.throws(() => buildIndexSnapshot({ projectIdentity: f.identity, manifest: f.manifest.manifest, manifestDigest: f.manifest.manifestDigest, stableReads: f.pipeline.reads.results, parseEvidence: [] }), /INDEX_PARSE_EVIDENCE_REQUIRED/);
});

test('publishes atomically and readers validate CURRENT and snapshot integrity', async t => {
  const f = await fixture(t); const published = await publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: f.snapshot }); assert.equal(published.published, true); const read = await readCurrentIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity }); assert.equal(read.status, 'CURRENT_VALID'); assert.equal(read.snapshot.snapshotId, f.snapshot.snapshotId);
  const pointer = JSON.parse(await fs.readFile(path.join(f.data, 'indexes', f.identity.identityDigest, 'CURRENT'), 'utf8')); assert.equal(pointer.snapshotId, f.snapshot.snapshotId);
  const duplicate = await publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: f.snapshot }); assert.equal(duplicate.snapshot.snapshotId, f.snapshot.snapshotId); assert.equal(duplicate.duplicate, true);
});

test('preserves previous CURRENT when candidate publication fails', async t => {
  const f = await fixture(t); await publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: f.snapshot }); await assert.rejects(() => publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: f.snapshot, hooks: { beforeCurrentPublish: async () => { throw new Error('CURRENT_RENAME_FAILED'); } } }), /CURRENT_RENAME_FAILED/); const read = await readCurrentIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity }); assert.equal(read.status, 'CURRENT_VALID'); assert.equal(read.snapshot.snapshotId, f.snapshot.snapshotId);
});

test('rejects corrupt snapshots and invalid CURRENT pointers', async t => {
  const f = await fixture(t); await publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: f.snapshot }); const root = path.join(f.data, 'indexes', f.identity.identityDigest); await fs.writeFile(path.join(root, 'CURRENT'), JSON.stringify({ schema: 'bad', snapshotId: f.snapshot.snapshotId })); assert.equal((await readCurrentIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity })).status, 'INCONSISTENT_POINTER'); await fs.writeFile(path.join(root, 'CURRENT'), JSON.stringify({ schema: 'EC-ARCHAITECT-INDEX-CURRENT-V1', version: 1, projectIdentityDigest: f.identity.identityDigest, snapshotId: f.snapshot.snapshotId })); await fs.writeFile(path.join(root, 'snapshots', `${f.snapshot.snapshotId}.json`), '{broken'); assert.equal((await readCurrentIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity })).status, 'CORRUPT_SNAPSHOT');
});

test('isolates projects and coordinates concurrent publication', async t => {
  const first = await fixture(t, 'project-one'); const second = await fixture(t, 'project-two'); const [a, b] = await Promise.all([publishIndexSnapshot({ dataDirectory: first.data, projectIdentity: first.identity, snapshot: first.snapshot }), publishIndexSnapshot({ dataDirectory: second.data, projectIdentity: second.identity, snapshot: second.snapshot })]); assert.equal(a.snapshot.projectIdentityDigest, first.identity.identityDigest); assert.equal(b.snapshot.projectIdentityDigest, second.identity.identityDigest); assert.equal((await readCurrentIndexSnapshot({ dataDirectory: first.data, projectIdentity: second.identity })).status, 'NO_SNAPSHOT');
  const sameRoot = await fixture(t, 'same-project'); const results = await Promise.allSettled([publishIndexSnapshot({ dataDirectory: sameRoot.data, projectIdentity: sameRoot.identity, snapshot: sameRoot.snapshot }), publishIndexSnapshot({ dataDirectory: sameRoot.data, projectIdentity: sameRoot.identity, snapshot: sameRoot.snapshot })]); assert.ok(results.some(item => item.status === 'fulfilled')); assert.ok(results.some(item => item.status === 'fulfilled' || item.reason?.message === 'INDEX_PUBLICATION_BUSY'));
});

test('cleanup preserves CURRENT and is idempotent', async t => {
  const f = await fixture(t); await publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: f.snapshot }); const result = await cleanupIndexArtifacts({ dataDirectory: f.data, projectIdentity: f.identity, retain: 1 }); assert.equal(result.status, 'CLEANED'); assert.ok(result.preserved.includes(f.snapshot.snapshotId)); const again = await cleanupIndexArtifacts({ dataDirectory: f.data, projectIdentity: f.identity, retain: 1 }); assert.equal(again.status, 'CLEANED'); assert.ok(again.preserved.includes(f.snapshot.snapshotId));
});

test('cleanup never deletes unowned artifacts and rejects symlinked data roots', async t => {
  const f = await fixture(t); await publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: f.snapshot }); const snapshotDir = path.join(f.data, 'indexes', f.identity.identityDigest, 'snapshots'); const unowned = path.join(snapshotDir, 'unowned.json'); const temporary = path.join(snapshotDir, '.tmp-unowned.json'); await fs.writeFile(unowned, '{not an index}'); await fs.writeFile(temporary, 'unowned'); await cleanupIndexArtifacts({ dataDirectory: f.data, projectIdentity: f.identity, retain: 1 }); assert.equal(await fs.readFile(unowned, 'utf8'), '{not an index}'); assert.equal(await fs.readFile(temporary, 'utf8'), 'unowned');
  const linkParent = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-index-link-')); const link = path.join(linkParent, 'data-link'); await fs.symlink(f.data, link); await assert.rejects(() => publishIndexSnapshot({ dataDirectory: link, projectIdentity: f.identity, snapshot: f.snapshot }), /INDEX_STORAGE_SYMLINK/); await fs.rm(linkParent, { recursive: true, force: true });
});

test('concurrent readers observe only complete old or new snapshots', async t => {
  const f = await fixture(t); await publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: f.snapshot }); let entered; const gate = new Promise(resolve => { entered = resolve; }); let release; const hold = new Promise(resolve => { release = resolve; }); const changedEvidence = f.pipeline.parsed.results.map(item => ({ ...item, nodes: [...item.nodes, { id: 'synthetic-node', kind: 'fixture', path: item.path }] })); const nextSnapshot = buildIndexSnapshot({ projectIdentity: f.identity, manifest: f.manifest.manifest, manifestDigest: f.manifest.manifestDigest, stableReads: f.pipeline.reads.results, parseEvidence: changedEvidence, operational: { createdAt: '2026-01-02T00:00:00.000Z' } }); const publication = publishIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, snapshot: nextSnapshot, hooks: { beforeCurrentPublish: async () => { entered(); await hold; } } }); await gate; const reads = await Promise.all(Array.from({ length: 20 }, () => readCurrentIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity }))); assert.equal(reads.every(result => result.status === 'CURRENT_VALID'), true); assert.equal(reads.every(result => result.snapshot.snapshotId === f.snapshot.snapshotId), true); release(); await publication; const final = await readCurrentIndexSnapshot({ dataDirectory: f.data, projectIdentity: f.identity }); assert.equal(final.snapshot.snapshotId, nextSnapshot.snapshotId);
});
