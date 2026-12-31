import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { collectGitEvidence, compareGitEvidence, summarizeChanges } from '../src/git-intelligence.mjs';
import { createProjectProfile } from '../src/repository-profile.mjs';

const run = promisify(execFile);
async function git(root, args) { return run('git', args, { cwd: root, shell: false, env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture Author', GIT_AUTHOR_EMAIL: 'author@example.invalid', GIT_COMMITTER_NAME: 'Fixture Committer', GIT_COMMITTER_EMAIL: 'committer@example.invalid' } }); }
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p3-'));
  await git(root, ['init', '-q']);
  await git(root, ['config', 'user.name', 'Fixture']);
  await git(root, ['config', 'user.email', 'fixture@example.invalid']);
  await fs.writeFile(path.join(root, 'one.txt'), 'one\n');
  await git(root, ['add', 'one.txt']); await git(root, ['commit', '-qm', 'initial']);
  await fs.writeFile(path.join(root, 'one.txt'), 'two\n'); await fs.writeFile(path.join(root, 'two.txt'), 'new\n');
  await git(root, ['add', 'one.txt', 'two.txt']); await git(root, ['commit', '-qm', 'update']);
  const identity = await createProjectIdentity({ id: 'p3-fixture', name: 'P3 fixture', repositoryPath: root });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, identity };
}

test('P3 collector gathers bounded provenance and never mutates a real repository', async t => {
  const f = await fixture(t);
  const before = await Promise.all([git(f.root, ['rev-parse', 'HEAD']), git(f.root, ['status', '--porcelain=v1']), git(f.root, ['show-ref']), git(f.root, ['config', '--local', '--list'])]);
  const evidence = await collectGitEvidence({ projectIdentity: f.identity });
  assert.equal(evidence.status, 'CURRENT');
  assert.equal(evidence.gitEvidence.projectIdentityDigest, f.identity.identityDigest);
  assert.equal(evidence.gitEvidence.canonicalRepositoryRoot, f.identity.repositoryRoot);
  assert.equal(evidence.commits.length, 2);
  assert(evidence.commits[0].parents.length === 1);
  assert(evidence.changes.some(change => change.status === 'ADDED' && change.path === 'two.txt'));
  assert.equal(evidence.gitEvidence.outputDigest.length, 64);
  assert.equal(evidence.gitEvidence.outputDigest, evidence.outputDigest);
  assert.equal(evidence.gitEvidence.projectIdentityDigest, f.identity.identityDigest);
  assert.equal(evidence.gitEvidence.status, 'CURRENT');
  assert.equal(evidence.gitEvidence.completeness, 'COMPLETE');
  assert.equal(evidence.gitEvidence.repositoryIdentity, f.identity.repositoryRoot);
  assert.equal(evidence.gitEvidence.head, evidence.head);
  assert.equal(evidence.gitEvidence.branchState, evidence.branchState);
  assert.equal(evidence.gitEvidence.relevantHistoryIdentity, evidence.relevantHistoryIdentity);
  assert.equal(evidence.changeSummary.changedPathCount, evidence.changes.length);
  assert.equal(summarizeChanges(evidence.changes, ['two.txt']).classifications.find(item => item.path === 'two.txt').significance, 'OBSERVED_ARCHITECTURE_BOUNDARY_PATH');
  assert(evidence.noWriteProof.noShell);
  const after = await Promise.all([git(f.root, ['rev-parse', 'HEAD']), git(f.root, ['status', '--porcelain=v1']), git(f.root, ['show-ref']), git(f.root, ['config', '--local', '--list'])]);
  assert.deepEqual(after.map(item => item.stdout), before.map(item => item.stdout));
  assert(evidence.commits.every(commit => !String(commit.author).includes('@')));
});

test('P3 collector is project-bound, deterministic, and classifies unavailable roots', async t => {
  const f = await fixture(t);
  const [first, second] = await Promise.all([collectGitEvidence({ projectIdentity: f.identity }), collectGitEvidence({ projectIdentity: f.identity })]);
  assert.deepEqual(first.commits, second.commits);
  assert.deepEqual(first.changes, second.changes);
  assert.deepEqual(first.relevantHistoryIdentity, second.relevantHistoryIdentity);
  const foreign = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p3-foreign-'));
  t.after(() => fs.rm(foreign, { recursive: true, force: true }));
  assert.equal((await collectGitEvidence({ projectIdentity: f.identity, repositoryRoot: foreign })).status, 'INCONSISTENT');
  assert.equal((await collectGitEvidence({ projectIdentity: { ...f.identity, repositoryRoot: foreign }, repositoryRoot: f.root })).status, 'INCONSISTENT');
  assert.equal((await collectGitEvidence({ projectIdentity: f.identity, repositoryRoot: path.join(f.root, 'missing') })).status, 'UNAVAILABLE');
});

test('P3 Git evidence changes invalidate the bound revision without changing source evidence', async t => {
  const f = await fixture(t), first = await collectGitEvidence({ projectIdentity: f.identity });
  await fs.writeFile(path.join(f.root, 'three.txt'), 'third\n'); await git(f.root, ['add', 'three.txt']); await git(f.root, ['commit', '-qm', 'third']);
  const current = await collectGitEvidence({ projectIdentity: f.identity });
  const assessment = compareGitEvidence(first.gitEvidence, current.gitEvidence);
  assert.equal(assessment.status, 'STALE');
  assert(assessment.diagnostics.includes('GIT_HISTORY_OR_REPOSITORY_REVISION_CHANGED'));
  assert.notEqual(first.relevantHistoryIdentity, current.relevantHistoryIdentity);
  const base = createProjectProfile({ projectIdentity: f.identity, gitEvidence: first.gitEvidence, readiness: 'CURRENT', completeness: 'COMPLETE' });
  const changed = createProjectProfile({ projectIdentity: f.identity, gitEvidence: current.gitEvidence, readiness: 'CURRENT', completeness: 'COMPLETE' });
  assert.notEqual(base.integrityDigest, changed.integrityDigest);
});

test('P3 collector reports non-repository and empty-history states explicitly', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p3-nonrepo-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'p3-nonrepo', name: 'Nonrepo', repositoryPath: directory });
  const result = await collectGitEvidence({ projectIdentity: identity });
  assert(['NOT_A_REPOSITORY', 'UNAVAILABLE'].includes(result.status));
  assert(result.diagnostics.length > 0);
});

test('P3 collector downgrades shallow history instead of claiming complete evidence', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, '.git', 'shallow'), `${(await git(f.root, ['rev-parse', 'HEAD'])).stdout.trim()}\n`);
  const result = await collectGitEvidence({ projectIdentity: f.identity });
  assert.equal(result.status, 'PARTIAL');
  assert(result.diagnostics.includes('GIT_HISTORY_SHALLOW'));
  assert.equal(result.gitEvidence.completeness, 'PARTIAL');
});

test('P3 collector preserves detached-HEAD state as observed metadata', async t => {
  const f = await fixture(t);
  const head = (await git(f.root, ['rev-parse', 'HEAD'])).stdout.trim();
  await git(f.root, ['checkout', '--detach', '-q', head]);
  const result = await collectGitEvidence({ projectIdentity: f.identity });
  assert.equal(result.status, 'CURRENT');
  assert.equal(result.branchState, 'HEAD');
});
