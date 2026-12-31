import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWorkspaceServer } from '../src/server.mjs';
import { createProjectIdentity, createProvenance } from '../src/platform-contracts.mjs';
import { collectGitEvidence } from '../src/git-intelligence.mjs';
import { createProjectProfile, ProjectProfileStore } from '../src/repository-profile.mjs';
import { createMemoryEntry, EngineeringMemoryStore } from '../src/engineering-memory.mjs';
import { composeEvidenceFirstAnswer } from '../src/evidence-first-questions.mjs';

const run = promisify(execFile);

async function git(root, args) { return run('git', ['-C', root, ...args], { encoding: 'utf8' }); }

test('P6 end-to-end read-only foundation demonstration preserves evidence and stale states', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p6-'));
  const data = path.join(root, 'data'); const repo = path.join(root, 'repo');
  await fs.mkdir(repo); await fs.writeFile(path.join(repo, 'README.md'), '# fixture\n');
  await git(repo, ['init', '-q']); await git(repo, ['config', 'user.email', 'p6@example.invalid']); await git(repo, ['config', 'user.name', 'P6 Fixture']); await git(repo, ['add', 'README.md']); await git(repo, ['commit', '-qm', 'fixture']);
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const server = createWorkspaceServer({ dataDirectory: data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const register = async () => fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'P6 fixture', description: 'read-only fixture', repositoryPath: repo }) }).then(async response => ({ status: response.status, body: await response.json() }));
  const first = await register(); assert.equal(first.status, 201); const project = first.body.project;
  const second = await register(); assert.equal(second.status, 200); assert.equal(second.body.idempotent, true); assert.equal(second.body.project.id, project.id);
  const scanned = await fetch(`${base}/api/projects/${project.id}/scan`, { method: 'POST' }).then(response => response.json()); assert.ok(scanned.scan.totalFilesObserved >= 1);
  const identity = await createProjectIdentity({ ...project, repositoryPath: repo });
  const gitEvidence = await collectGitEvidence({ projectIdentity: identity, repositoryRoot: repo }); assert.equal(gitEvidence.status, 'CURRENT'); assert.equal(gitEvidence.gitEvidence.projectIdentityDigest, identity.identityDigest);
  const profile = createProjectProfile({ projectIdentity: identity, gitEvidence: gitEvidence.gitEvidence, manifestDigest: 'a'.repeat(64), indexSnapshotId: 'b'.repeat(64), graphSnapshotId: 'c'.repeat(64), architectureDigest: 'd'.repeat(64), memoryReferences: ['memory:p6'], freshnessAssessment: { projectIdentityDigest: identity.identityDigest, scanIdentityDigest: 'e'.repeat(64), sourceContentDigests: { 'README.md': 'f'.repeat(64) }, status: 'CURRENT' }, completeness: 'COMPLETE', readiness: 'CURRENT' });
  await new ProjectProfileStore(data, identity).publish(profile);
  const memory = createMemoryEntry({ projectIdentity: identity, category: 'architecture', subject: 'fixture', content: 'Read-only fixture observation', provenance: 'observed', evidenceReferences: ['profile:' + profile.integrityDigest], scanIdentityDigest: profile.freshnessIdentity }); await new EngineeringMemoryStore(data, identity).append(memory);
  const profileRoute = await fetch(`${base}/api/projects/${project.id}/workspace/profile`).then(response => response.json()); assert.equal(profileRoute.profile.readiness, 'CURRENT'); assert.equal(profileRoute.profile.gitEvidence.head, gitEvidence.gitEvidence.head); assert.equal(profileRoute.profile.projectIdentityDigest, identity.identityDigest);
  const workspace = await fetch(`${base}/api/projects/${project.id}/workspace`).then(response => response.json()); assert.equal(workspace.workspace.profile.status, 'CURRENT'); assert.equal(workspace.workspace.profile.provenance.kind, 'observed');
  const answer = composeEvidenceFirstAnswer({ projectIdentity: identity, question: 'Which repository files exist?', profile, authoritativeProfile: (await new ProjectProfileStore(data, identity).readCurrent()).profile, repositoryObservation: { status: 'CURRENT', projectIdentityDigest: identity.identityDigest, repositoryRoot: identity.repositoryRoot } }); assert.equal(answer.status, 'ANSWERED'); assert.ok(answer.evidence.length > 0); assert.equal(answer.projectIdentityDigest, identity.identityDigest);
  const memoryAfterRestart = await new EngineeringMemoryStore(data, identity).read(); assert.equal(memoryAfterRestart.length, 1); const restarted = new ProjectProfileStore(data, identity); assert.equal((await restarted.readCurrent()).profile.integrityDigest, profile.integrityDigest);
  const stale = createProjectProfile({ projectIdentity: identity, profileRevision: 2, gitEvidence: gitEvidence.gitEvidence, manifestDigest: profile.manifestDigest, indexSnapshotId: profile.indexSnapshotId, graphSnapshotId: profile.graphSnapshotId, architectureDigest: profile.architectureDigest, memoryReferences: profile.memoryReferences, freshnessAssessment: { ...profile.freshnessAssessment, status: 'STALE' }, completeness: 'PARTIAL', readiness: 'STALE' }); await restarted.publish(stale); const staleRoute = await fetch(`${base}/api/projects/${project.id}/workspace/profile`).then(response => response.json()); assert.equal(staleRoute.profile.readiness, 'STALE'); assert.equal(staleRoute.profile.status, 'STALE');
  const before = await fs.readFile(path.join(repo, 'README.md')); await fetch(`${base}/api/projects/${project.id}/workspace`).then(response => response.json()); const after = await fs.readFile(path.join(repo, 'README.md')); assert.deepEqual(after, before);
});
