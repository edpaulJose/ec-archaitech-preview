import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createGitEvidence } from '../src/repository-profile.mjs';
import { buildProfileSnapshot, publishProfileSnapshot, readPublishedProfile } from '../src/profile-composition.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p2-'));
  const data = path.join(root, 'data'), repository = path.join(root, 'repo');
  await fs.mkdir(repository);
  const identity = await createProjectIdentity({ id: 'p2-project', name: 'P2 fixture', repositoryPath: repository });
  const gitEvidence = createGitEvidence({ projectIdentity: identity, repositoryIdentity: 'fixture', isRepository: true, head: 'a'.repeat(40), branchState: 'main', relevantHistoryIdentity: 'history', completeness: 'COMPLETE', status: 'CURRENT' });
  const indexSnapshot = { schema: 'EC-ARCHAITECT-INDEX-SNAPSHOT-V1', projectIdentityDigest: identity.identityDigest, snapshotId: 'b'.repeat(64), completeness: 'COMPLETE' };
  const graphSnapshot = { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', projectIdentityDigest: identity.identityDigest, graphId: 'c'.repeat(64), indexSnapshotId: indexSnapshot.snapshotId, completeness: 'CURRENT' };
  const freshness = { projectIdentityDigest: identity.identityDigest, scanIdentityDigest: 'd'.repeat(64), status: 'CURRENT' };
  const architecture = { projectIdentityDigest: identity.identityDigest, graphSnapshotId: graphSnapshot.graphId, overviewId: 'e'.repeat(64), completeness: true };
  const input = { projectIdentity: identity, manifest: { status: 'COMPLETE' }, manifestDigest: 'f'.repeat(64), indexSnapshot, graphSnapshot, architecture, freshnessAssessment: freshness, gitEvidence, memoryReferences: ['memory:' + '1'.repeat(64)] };
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, data, identity, input };
}

test('P2 profile composition binds every evidence section and publishes atomically', async t => {
  const f = await fixture(t), profile = buildProfileSnapshot(f.input);
  assert.equal(profile.readiness, 'CURRENT');
  assert(profile.sourceEvidenceReferences.every(value => value.includes(':')));
  const published = await publishProfileSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, profile });
  assert.equal(published.profile.integrityDigest, profile.integrityDigest);
  const recovered = await readPublishedProfile({ dataDirectory: f.data, projectIdentity: f.identity });
  assert.equal(recovered.status, 'CURRENT');
  assert.equal(recovered.profile.integrityDigest, profile.integrityDigest);
});

test('P2 composition fails closed for mismatched evidence and partial inputs', async t => {
  const f = await fixture(t);
  assert.throws(() => buildProfileSnapshot({ ...f.input, graphSnapshot: { ...f.input.graphSnapshot, indexSnapshotId: '0'.repeat(64) } }), /PROFILE_COMPOSITION_INDEX_GRAPH_MISMATCH/);
  const partial = buildProfileSnapshot({ ...f.input, freshnessAssessment: { ...f.input.freshnessAssessment, status: 'PARTIAL' } });
  assert.equal(partial.readiness, 'PARTIAL');
  assert.equal(partial.completeness, 'PARTIAL');
});

test('P2 publication serializes concurrent profiles and rejects corrupt pointers without mixed state', async t => {
  const f = await fixture(t), first = buildProfileSnapshot(f.input), second = buildProfileSnapshot({ ...f.input, profileRevision: 2, architecture: { ...f.input.architecture, overviewId: '1'.repeat(64) } });
  const store = new (await import('../src/repository-profile.mjs')).ProjectProfileStore(f.data, f.identity);
  const results = await Promise.allSettled([publishProfileSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, profile: first }), publishProfileSnapshot({ dataDirectory: f.data, projectIdentity: f.identity, profile: second })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected' && /PROFILE_REFRESH_BUSY/.test(result.reason.message)).length, 1);
  const current = await readPublishedProfile({ dataDirectory: f.data, projectIdentity: f.identity });
  assert.equal(current.status, 'CURRENT');
  assert.equal(current.profile.indexSnapshotId, f.input.indexSnapshot.snapshotId);
  assert.equal(current.profile.graphSnapshotId, f.input.graphSnapshot.graphId);
  await fs.writeFile(path.join(f.data, 'profiles', f.identity.identityDigest, 'CURRENT'), '{corrupt\n');
  const corrupt = await store.readCurrent();
  assert.equal(corrupt.status, 'INCONSISTENT');
  assert.equal(corrupt.profile, null);
});

async function observedFixture(t) {
  const { execFile } = await import('node:child_process'); const { promisify } = await import('node:util'); const run = promisify(execFile);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-observed-understanding-')));
  const repo = path.join(root, 'repo'), data = path.join(root, 'data'); await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'app.js'), 'export const value = 1;\n');
  await fs.writeFile(path.join(repo, 'types.ts'), 'export const typed: string = "ok";\n');
  await run('git', ['init', '--quiet'], { cwd: repo }); await run('git', ['add', '.'], { cwd: repo });
  await run('git', ['-c', 'user.name=Disposable', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Observed fixture'], { cwd: repo });
  const identity = await createProjectIdentity({ id: 'observed-profile', repositoryPath: repo });
  t.after(() => fs.rm(root, { recursive: true, force: true })); return { root, repo, data, identity, run, input: { dataDirectory: data, projectIdentity: identity } };
}

test('real JS/TS understanding publishes current evidence, detects same-size edits and refreshes without planning', async t => {
  const { refreshRepositoryUnderstanding, inspectRepositoryUnderstanding } = await import('../src/profile-composition.mjs');
  const f = await observedFixture(t), first = await refreshRepositoryUnderstanding(f.input);
  assert.equal(first.status, 'CURRENT'); const observed = await inspectRepositoryUnderstanding(f.input);
  assert.equal(observed.profile.gitEvidence.head, (await f.run('git', ['rev-parse', 'HEAD'], { cwd: f.repo })).stdout.trim());
  assert.equal((await refreshRepositoryUnderstanding(f.input)).idempotent, true);
  const before = await fs.readFile(path.join(f.data, 'profiles', f.identity.identityDigest, 'CURRENT'));
  await fs.writeFile(path.join(f.repo, 'app.js'), 'export const value = 2;\n');
  assert.equal((await inspectRepositoryUnderstanding(f.input)).status, 'STALE');
  assert.deepEqual(await fs.readFile(path.join(f.data, 'profiles', f.identity.identityDigest, 'CURRENT')), before, 'read-only inspection never publishes');
  const refreshed = await refreshRepositoryUnderstanding(f.input); assert.equal(refreshed.status, 'CURRENT'); assert.notEqual(first.profileDigest, refreshed.profileDigest);
  await f.run('git', ['checkout', '-qb', 'changed-branch'], { cwd: f.repo });
  assert.equal((await inspectRepositoryUnderstanding(f.input)).status, 'STALE');
  assert.equal((await refreshRepositoryUnderstanding(f.input)).status, 'CURRENT');
  await fs.unlink(path.join(f.repo, 'types.ts')); assert.equal((await inspectRepositoryUnderstanding(f.input)).status, 'STALE');
  assert.equal((await fs.readdir(f.data)).includes('engineering-plans'), false);
});

test('refresh serializes contention and failed profile publication retains history with explicit conflict', async t => {
  const { refreshRepositoryUnderstanding, inspectRepositoryUnderstanding } = await import('../src/profile-composition.mjs');
  const { ProjectProfileStore } = await import('../src/repository-profile.mjs');
  const f = await observedFixture(t); const attempts = await Promise.all([refreshRepositoryUnderstanding(f.input), refreshRepositoryUnderstanding(f.input)]);
  assert.equal(attempts.filter(x => x.status === 'CURRENT').length, 1); assert.equal(attempts.filter(x => x.status === 'CONFLICT').length, 1);
  const pointer = path.join(f.data, 'profiles', f.identity.identityDigest, 'CURRENT'), before = await fs.readFile(pointer);
  await fs.writeFile(path.join(f.repo, 'app.js'), 'export const value = 3;\n');
  const mock = t.mock.method(ProjectProfileStore.prototype, 'publish', async () => { throw Error('injected publication interruption'); });
  assert.equal((await refreshRepositoryUnderstanding(f.input)).status, 'CONFLICT'); mock.mock.restore();
  assert.deepEqual(await fs.readFile(pointer), before);
  assert.equal((await inspectRepositoryUnderstanding(f.input)).status, 'CONFLICT');
  assert.equal((await refreshRepositoryUnderstanding(f.input)).status, 'CURRENT');
  const unrelated = await createProjectIdentity({ id: 'foreign', repositoryPath: f.repo });
  assert.notEqual((await inspectRepositoryUnderstanding({ ...f.input, projectIdentity: unrelated })).status, 'CURRENT');
  await fs.unlink(path.join(f.data, 'indexes', f.identity.identityDigest, 'CURRENT'));
  assert.equal((await inspectRepositoryUnderstanding(f.input)).status, 'CONFLICT');
});

test('unsupported parsing stays partial and never publishes a fabricated CURRENT profile', async t => {
  const { refreshRepositoryUnderstanding } = await import('../src/profile-composition.mjs');
  const f = await observedFixture(t); await fs.unlink(path.join(f.repo, 'app.js')); await fs.unlink(path.join(f.repo, 'types.ts')); await fs.writeFile(path.join(f.repo, 'unsupported.py'), 'x = 1\n');
  assert.equal((await refreshRepositoryUnderstanding(f.input)).status, 'PARTIAL');
  assert.equal((await readPublishedProfile({ dataDirectory: f.data, projectIdentity: f.identity })).profile, null);
});
