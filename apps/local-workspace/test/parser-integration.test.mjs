import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverRepositoryManifest } from '../src/repository-manifest.mjs';
import { readStableBatch, readStableSource } from '../src/stable-source-read.mjs';
import { createVerifiedParserInput, parseVerifiedBatch, parseVerifiedSource, readAndParseBatch } from '../src/parser-integration.mjs';

async function fixture(t, files = { 'src/a.js': 'export function run() { return 1; }\n', 'src/model.ts': 'export interface Model { id: string }\n', 'src/Card.jsx': 'export const Card = () => <div />;\n', 'src/Card.tsx': 'export const Card = () => <div />;\n', 'package.json': '{"name":"fixture"}' }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-parser-integration-'));
  for (const [relative, contents] of Object.entries(files)) { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, contents); }
  const projectIdentity = { projectId: 'parser-fixture', identityDigest: 'parser-project-digest', repositoryRoot: await fs.realpath(root) };
  const discovered = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: root }); assert.equal(discovered.status, 'COMPLETE'); t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, projectIdentity, manifest: discovered.manifest, manifestDigest: discovered.manifestDigest };
}

test('constructs verified parser input only from stable exact bytes', async t => {
  const f = await fixture(t); const read = await readStableSource({ ...f, entryPath: 'src/a.js', readRequestId: 'read-1' }); const input = createVerifiedParserInput({ stableRead: read, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest, entryPath: 'src/a.js' });
  assert.equal(input.schema, 'EC-ARCHAITECT-VERIFIED-PARSER-INPUT-V1'); assert.equal(input.contentSha256, read.contentSha256); assert.deepEqual(input.bytes, read.bytes);
  assert.throws(() => createVerifiedParserInput({ stableRead: { ...read, status: 'INCONSISTENT' }, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest }), /STABLE_READ_REQUIRED/);
  assert.throws(() => createVerifiedParserInput({ stableRead: { ...read, contentSha256: '0'.repeat(64) }, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest }), /DIGEST_MISMATCH/);
  assert.throws(() => createVerifiedParserInput({ stableRead: read, projectIdentity: { ...f.projectIdentity, identityDigest: 'other' }, manifestDigest: f.manifestDigest }), /PROJECT_MISMATCH/);
});

test('parses JavaScript, TypeScript, JSX, TSX and JSON from verified bytes', async t => {
  const f = await fixture(t); const reads = await readStableBatch({ ...f, readRequestId: 'batch' }); const byPath = Object.fromEntries(await Promise.all(reads.results.map(async read => [read.path, await parseVerifiedSource({ stableRead: read, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest })])));
  assert.equal(byPath['src/a.js'].status, 'PARSED'); assert.equal(byPath['src/model.ts'].status, 'PARSED'); assert.equal(byPath['src/Card.jsx'].status, 'PARSED'); assert.equal(byPath['src/Card.tsx'].status, 'PARSED'); assert.equal(byPath['package.json'].status, 'PARSED');
  assert.equal(byPath['src/a.js'].contentSha256, reads.results.find(r => r.path === 'src/a.js').contentSha256); assert.equal(byPath['src/a.js'].origin, 'syntax'); assert.equal(byPath['src/a.js'].confidence, 'high');
});

test('does not reopen source files and preserves verified bytes after filesystem changes', async t => {
  const f = await fixture(t); const read = await readStableSource({ ...f, entryPath: 'src/a.js', readRequestId: 'stable' }); await fs.writeFile(path.join(f.root, 'src/a.js'), 'export function changed() { return 2; }\n'); const result = await parseVerifiedSource({ stableRead: read, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest });
  assert.equal(result.status, 'PARSED'); assert.ok(result.nodes.some(node => node.name === 'run')); assert.ok(!result.nodes.some(node => node.name === 'changed'));
});

test('rejects read failures, provider content, path/digest/length tampering and unsupported categories', async t => {
  const f = await fixture(t); const read = await readStableSource({ ...f, entryPath: 'src/a.js', readRequestId: 'reject' });
  for (const bad of [{ status: 'MISSING' }, { status: 'FAILED' }, { bytes: new Uint8Array([1]), byteLength: 1 }, { path: '../escape.js' }, { category: 'unsupported' }]) { const candidate = { ...read, ...bad }; const result = await parseVerifiedSource({ stableRead: candidate, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest }); assert.notEqual(result.status, 'PARSED'); }
  const provider = await parseVerifiedSource({ stableRead: { ...read, bytes: undefined }, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest }); assert.equal(provider.status, 'READ_REJECTED');
});

test('preserves malformed, unsupported and parser infrastructure outcomes', async t => {
  const f = await fixture(t, { 'broken.js': 'export function broken( {', 'readme.md': '# no parser' }); const malformedRead = await readStableSource({ ...f, entryPath: 'broken.js', readRequestId: 'malformed' }); const malformed = await parseVerifiedSource({ stableRead: malformedRead, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest }); assert.equal(malformed.status, 'PARTIAL'); assert.ok(malformed.diagnostics.length > 0);
  const unsupported = { ...malformedRead, path: 'readme.md', category: 'javascript-source', contentSha256: malformedRead.contentSha256 }; const unsupportedResult = await parseVerifiedSource({ stableRead: unsupported, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest }); assert.equal(unsupportedResult.status, 'UNSUPPORTED_LANGUAGE');
  const infrastructure = await parseVerifiedSource({ stableRead: malformedRead, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest, parser: async () => { throw new Error('adapter unavailable'); } }); assert.equal(infrastructure.status, 'PARSER_FAILURE');
  const mismatched = await parseVerifiedSource({ stableRead: malformedRead, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest, parser: async input => ({ version: 1, adapterId: 'fake', adapterVersion: '1', projectIdentityDigest: input.projectIdentityDigest, path: input.path, sourceType: 'javascript', inputDigest: '0'.repeat(64), status: 'PARSED', nodes: [], relationships: [], diagnostics: [] }) }); assert.equal(mismatched.status, 'PARSER_FAILURE'); assert.equal(mismatched.diagnostics[0].code, 'PARSER_DIGEST_MISMATCH');
});

test('batch parsing is deterministic, bounded and reports read/parser failures separately', async t => {
  const f = await fixture(t); const reads = await readStableBatch({ ...f, readRequestId: 'batch' }); const first = await parseVerifiedBatch({ stableReads: reads.results, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest, concurrency: 2 }); const second = await parseVerifiedBatch({ stableReads: reads.results, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest, concurrency: 1 });
  assert.equal(first.complete, true); assert.deepEqual(first.results, second.results); assert.deepEqual(first.results.map(x => x.path), [...first.results].map(x => x.path).sort((a, b) => a.localeCompare(b)));
  const mixed = await parseVerifiedBatch({ stableReads: [{ ...reads.results[0], status: 'INCONSISTENT', bytes: null }, reads.results[1]], projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest }); assert.equal(mixed.complete, false); assert.equal(mixed.readFailures, 1); assert.equal(mixed.parsedFiles, 1);
  const controller = new AbortController(); controller.abort(); const cancelled = await parseVerifiedBatch({ stableReads: reads.results, projectIdentity: f.projectIdentity, manifestDigest: f.manifestDigest, signal: controller.signal }); assert.equal(cancelled.complete, false);
});

test('read-and-parse pipeline binds manifest, stable reads and parser evidence', async t => {
  const f = await fixture(t); const result = await readAndParseBatch({ ...f, readRequestId: 'pipeline', readConcurrency: 2, parseConcurrency: 2 }); assert.equal(result.complete, true); assert.equal(result.reads.complete, true); assert.equal(result.parsed.complete, true); assert.equal(result.parsed.results.every(item => item.manifestDigest === f.manifestDigest), true);
});
