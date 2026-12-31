import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createGitEvidence, createProjectProfile, ProjectProfileStore, assertReadinessTransition, validateProjectProfile, sha256 } from '../src/repository-profile.mjs';

async function fixture(t, id = crypto.randomUUID()) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p0-'));
  const repository = path.join(root, 'repo'), data = path.join(root, 'data');
  await fs.mkdir(repository); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = { id, name: 'P0 fixture', repositoryPath: repository }, identity = await createProjectIdentity(project);
  return { root, repository, data, project, identity };
}

function evidence(identity, overrides = {}) { return createGitEvidence({ projectIdentity: identity, repositoryIdentity: 'fixture-repository', isRepository: true, head: 'a'.repeat(40), branchState: 'main', relevantHistoryIdentity: 'history-1', observedAt: '2026-01-01T00:00:00.000Z', completeness: 'COMPLETE', status: 'CURRENT', output: { head: 'a'.repeat(40) }, ...overrides }); }
function profile(f, overrides = {}) { const gitEvidence = overrides.gitEvidence ?? evidence(f.identity); return createProjectProfile({ projectIdentity: f.identity, profileRevision: overrides.profileRevision ?? 1, sourceEvidenceReferences: ['manifest:1', 'index:1', 'graph:1'], gitEvidence, manifestDigest: 'b'.repeat(64), indexSnapshotId: 'c'.repeat(64), graphSnapshotId: 'd'.repeat(64), architectureDigest: 'e'.repeat(64), memoryReferences: ['memory:1'], freshnessAssessment: { source: 'CURRENT', git: gitEvidence.status }, completeness: overrides.completeness ?? 'COMPLETE', readiness: overrides.readiness ?? 'CURRENT', publicationMetadata: { createdAt: '2026-01-01T00:00:00.000Z' } }); }

test('P0-T01: profile identity is deterministic and evidence-bound', async t => {
  const f = await fixture(t); const first = profile(f); const second = profile(f);
  assert.equal(first.integrityDigest, second.integrityDigest);
  assert.notEqual(profile(f, { gitEvidence: evidence(f.identity, { relevantHistoryIdentity: 'history-2' }) }).integrityDigest, first.integrityDigest);
  assert.throws(() => validateProjectProfile(first, { ...f.identity, projectId: 'other' }), /PROFILE_PROJECT_BINDING_MISMATCH/);
});

test('P0-T02: Git evidence has explicit bounded failure and unavailable states', async t => {
  const f = await fixture(t); const nonRepo = evidence(f.identity, { isRepository: false, completeness: 'UNAVAILABLE', status: 'NOT_A_REPOSITORY', head: null, branchState: null, relevantHistoryIdentity: null });
  assert.equal(nonRepo.status, 'NOT_A_REPOSITORY'); assert.doesNotThrow(() => profile(f, { gitEvidence: nonRepo, readiness: 'UNAVAILABLE', completeness: 'PARTIAL' }));
  assert.throws(() => createGitEvidence({ projectIdentity: f.identity, status: 'MUTATING' }), /GIT_EVIDENCE_STATUS_INVALID/);
});

test('P0-T03: readiness transitions are closed and deterministic', async t => {
  await fixture(t); assert.equal(assertReadinessTransition('UNAVAILABLE', 'PARTIAL'), 'PARTIAL'); assert.equal(assertReadinessTransition('PARTIAL', 'CURRENT'), 'CURRENT');
  assert.throws(() => assertReadinessTransition('CURRENT', 'UNAVAILABLE'), /PROFILE_READINESS_TRANSITION_INVALID/);
});

test('FIX-RESTART and FIX-REFRESH-FAIL preserve the last-known-good snapshot', async t => {
  const f = await fixture(t), store = new ProjectProfileStore(f.data, f.identity), current = profile(f);
  await store.publish(current); const restarted = new ProjectProfileStore(f.data, f.identity); assert.equal((await restarted.readCurrent()).profile.integrityDigest, current.integrityDigest);
  await assert.rejects(() => store.publish({ ...current, integrityDigest: '0'.repeat(64) }), /PROFILE_INTEGRITY_INVALID/);
  assert.equal((await store.readCurrent()).profile.integrityDigest, current.integrityDigest);
});

test('FIX-REFRESH-CONCURRENT serializes competing publications', async t => {
  const f = await fixture(t), store = new ProjectProfileStore(f.data, f.identity), a = profile(f), b = profile(f, { profileRevision: 2, gitEvidence: evidence(f.identity, { relevantHistoryIdentity: 'history-2' }) });
  const results = await Promise.allSettled([store.publish(a), store.publish(b)]); assert.equal(results.filter(item => item.status === 'fulfilled').length, 1); assert.equal(results.filter(item => item.status === 'rejected' && /PROFILE_REFRESH_BUSY/.test(item.reason.message)).length, 1);
  assert.match((await store.readCurrent()).profile.integrityDigest, /^[a-f0-9]{64}$/);
});

test('FIX-CROSS-PROJECT rejects profile substitution', async t => {
  const first = await fixture(t, 'project-a'), second = await fixture(t, 'project-b'), record = profile(first);
  assert.throws(() => validateProjectProfile(record, second.identity), /PROFILE_PROJECT_BINDING_MISMATCH/);
});

test('FIX-GIT-HISTORY-ONLY invalidates profile identity while source references remain stable', async t => {
  const f = await fixture(t), original = profile(f), changed = profile(f, { gitEvidence: evidence(f.identity, { relevantHistoryIdentity: 'history-2' }) });
  assert.deepEqual(changed.sourceEvidenceReferences, original.sourceEvidenceReferences); assert.notEqual(changed.integrityDigest, original.integrityDigest); assert.equal(changed.gitEvidence.relevantHistoryIdentity, 'history-2');
});

test('FIX-GIT-NONREPO-TIMEOUT remains explicit and never current', async t => {
  const f = await fixture(t), unavailable = evidence(f.identity, { status: 'TIMEOUT', completeness: 'UNAVAILABLE', isRepository: false, head: null, branchState: null, relevantHistoryIdentity: null });
  assert.throws(() => profile(f, { gitEvidence: unavailable, readiness: 'CURRENT', completeness: 'COMPLETE' }), /PROFILE_CURRENT_EVIDENCE_INCOMPLETE/);
  assert.equal(profile(f, { gitEvidence: unavailable, readiness: 'UNAVAILABLE', completeness: 'PARTIAL' }).readiness, 'UNAVAILABLE');
});

test('profile integrity hardening rejects persisted semantic and metadata tampering', async t => {
  const f = await fixture(t), store = new ProjectProfileStore(f.data, f.identity), current = profile(f);
  await store.publish(current);
  const snapshot = path.join(f.data, 'profiles', f.identity.identityDigest, 'snapshots', current.integrityDigest + '.json');
  const mutations = [
    ['createdAt', value => { value.publicationMetadata.createdAt = '2099-01-01T00:00:00.000Z'; }],
    ['profileRevision', value => { value.profileRevision += 1; }],
    ['project identity', value => { value.projectId = 'other'; }],
    ['canonical root', value => { value.canonicalRepositoryRoot = '/other'; }],
    ['memory digest', value => { value.memoryDigest = '0'.repeat(64); }],
    ['freshness identity', value => { value.freshnessIdentity = '0'.repeat(64); }],
    ['source evidence', value => { value.sourceEvidenceReferences.push('tampered'); }],
    ['Git evidence', value => { value.gitEvidence.head = 'b'.repeat(40); }],
    ['publication metadata', value => { value.publicationMetadata.unknown = true; }],
    ['unknown field', value => { value.unknown = true; }],
    ['missing required field', value => { delete value.sourceEvidenceReferences; }],
  ];
  for (const [name, mutate] of mutations) {
    const tampered = structuredClone(current); mutate(tampered);
    await fs.writeFile(snapshot, JSON.stringify(tampered) + '\n');
    const recovered = await store.readCurrent();
    assert.equal(recovered.status, 'INCONSISTENT', name);
    assert.equal(recovered.profile, null, name);
    await fs.writeFile(snapshot, JSON.stringify(current) + '\n');
    assert.equal((await store.readCurrent()).profile.integrityDigest, current.integrityDigest, name);
  }
});

test('valid V1 snapshots remain recoverable while new profiles use canonical V2 identities', async t => {
  const f = await fixture(t), current = profile(f);
  const v1 = structuredClone(current);
  v1.schema = 'EC-ARCHAITECT-PROJECT-PROFILE-V1'; v1.version = 1; v1.profileSchemaVersion = 1;
  delete v1.memoryDigest; delete v1.freshnessIdentity; v1.policyVersions = { profile: 'profile-1', git: current.gitEvidence.policyVersion };
  delete v1.publicationMetadata;
  delete v1.integrityDigest;
  v1.integrityDigest = sha256(v1);
  const store = new ProjectProfileStore(f.data, f.identity);
  await store.publish(v1);
  assert.equal((await store.readCurrent()).profile.schema, 'EC-ARCHAITECT-PROJECT-PROFILE-V1');
  assert.equal(current.schema, 'EC-ARCHAITECT-PROJECT-PROFILE-V2');
});
