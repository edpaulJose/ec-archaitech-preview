import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createGitEvidence, createProjectProfile, sha256 } from '../src/repository-profile.mjs';
import { createMemoryEntry, validateMemoryEntry, EngineeringMemoryStore } from '../src/engineering-memory.mjs';
import { assessMemoryFreshness, createProfileMemoryEntry, persistMemoryRevalidation, readPersistedMemoryRevalidations, revalidateMemoryEntries } from '../src/memory-composition.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p4-memory-')), data = path.join(root, 'data');
  const projectIdentity = await createProjectIdentity({ id: 'p4-project', name: 'P4 fixture', repositoryPath: root });
  const makeProfile = (head, history) => {
    const gitEvidence = createGitEvidence({ projectIdentity, repositoryIdentity: 'p4', isRepository: true, head, branchState: 'main', relevantHistoryIdentity: history, completeness: 'COMPLETE', status: 'CURRENT' });
    return createProjectProfile({ projectIdentity, gitEvidence, manifestDigest: 'a'.repeat(64), indexSnapshotId: 'b'.repeat(64), graphSnapshotId: 'c'.repeat(64), architectureDigest: 'd'.repeat(64), freshnessAssessment: { projectIdentityDigest: projectIdentity.identityDigest, scanIdentityDigest: history, status: 'CURRENT' }, memoryReferences: ['memory:1'], completeness: 'COMPLETE', readiness: 'CURRENT' });
  };
  const originalProfile = makeProfile('1'.repeat(40), 'e'.repeat(64));
  const currentProfile = makeProfile('2'.repeat(40), 'f'.repeat(64));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, data, projectIdentity, originalProfile, currentProfile };
}

test('P4 memory composition binds profile, freshness and Git identities and recovers after restart', async t => {
  const f = await fixture(t);
  const entry = createProfileMemoryEntry({ profile: f.originalProfile, projectIdentity: f.projectIdentity, category: 'architecture', subject: 'boundary', content: 'Observed boundary.', provenance: 'observed', evidenceReferences: ['source:fixture'] });
  const store = new EngineeringMemoryStore(f.data, f.projectIdentity);
  assert.equal((await store.append(entry)).appended, true);
  const recovered = await new EngineeringMemoryStore(f.data, f.projectIdentity).read();
  assert.equal(recovered[0].contextDigest, f.originalProfile.integrityDigest);
  assert(recovered[0].evidenceReferences.includes(`profile:${f.originalProfile.integrityDigest}`));
  assert.equal(assessMemoryFreshness({ entry: recovered[0], originalProfile: f.originalProfile, projectIdentity: f.projectIdentity }).status, 'CURRENT');
  validateMemoryEntry(recovered[0], f.projectIdentity);
});

test('P4 explicit revalidation marks changed evidence stale while retaining history', async t => {
  const f = await fixture(t);
  const entry = createProfileMemoryEntry({ profile: f.originalProfile, projectIdentity: f.projectIdentity, category: 'constraint', subject: 'runtime', content: 'Observed constraint.', provenance: 'observed' });
  const assessment = assessMemoryFreshness({ entry, originalProfile: f.originalProfile, currentProfile: f.currentProfile, projectIdentity: f.projectIdentity });
  assert.equal(assessment.status, 'STALE');
  const result = revalidateMemoryEntries({ entries: [entry], originalProfile: f.originalProfile, currentProfile: f.currentProfile, projectIdentity: f.projectIdentity });
  assert.equal(result.status, 'STALE');
  assert.equal(result.assessments[0].memoryId, entry.memoryId);
  assert.equal(result.assessments[0].assessment.originalProfileDigest, f.originalProfile.integrityDigest);
  assert.equal(result.assessmentDigest.length, 64);
  const persisted = await persistMemoryRevalidation({ dataDirectory: f.data, projectIdentity: f.projectIdentity, result, memoryId: 'revalidation-1' });
  assert.equal(persisted.appended, true);
  const history = await new EngineeringMemoryStore(f.data, f.projectIdentity).read();
  assert.equal(history.length, 1);
  assert(history[0].evidenceReferences.includes(`revalidation:${result.assessmentDigest}`));
});

test('P4 rejects cross-project, substituted and tampered memory evidence', async t => {
  const f = await fixture(t), otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p4-other-'));
  t.after(() => fs.rm(otherRoot, { recursive: true, force: true }));
  const other = await createProjectIdentity({ id: 'other', name: 'Other', repositoryPath: otherRoot });
  const entry = createMemoryEntry({ projectIdentity: f.projectIdentity, category: 'risk', content: 'Risk', provenance: 'observed', scanIdentityDigest: f.originalProfile.freshnessIdentity, contextDigest: f.originalProfile.integrityDigest, evidenceReferences: [`profile:${f.originalProfile.integrityDigest}`, `freshness:${f.originalProfile.freshnessIdentity}`, `git:${f.originalProfile.gitEvidence.evidenceDigest}`] });
  assert.throws(() => validateMemoryEntry(entry, other), /MEMORY_PROJECT_BINDING_MISMATCH/);
  assert.throws(() => assessMemoryFreshness({ entry: { ...entry, contextDigest: '0'.repeat(64) }, originalProfile: f.originalProfile, projectIdentity: f.projectIdentity }), /MEMORY_INTEGRITY_INVALID/);
  assert.throws(() => createProfileMemoryEntry({ profile: { ...f.originalProfile, projectIdentityDigest: other.identityDigest }, projectIdentity: f.projectIdentity, category: 'risk', content: 'bad', provenance: 'observed' }), /PROFILE_PROJECT_BINDING_MISMATCH|MEMORY_PROFILE_BINDING_MISMATCH/);
});

test('P4 accepts valid V1 and V2 profiles but rejects semantic tampering before publication', async t => {
  const f = await fixture(t);
  const v1 = structuredClone(f.originalProfile);
  v1.schema = 'EC-ARCHAITECT-PROJECT-PROFILE-V1'; v1.version = 1; v1.profileSchemaVersion = 1;
  delete v1.memoryDigest; delete v1.freshnessIdentity; delete v1.integrityDigest; delete v1.publicationMetadata;
  v1.policyVersions = { profile: 'profile-1', git: f.originalProfile.policyVersions.git };
  v1.integrityDigest = sha256(v1);
  assert.doesNotThrow(() => createProfileMemoryEntry({ profile: v1, projectIdentity: f.projectIdentity, category: 'architecture', content: 'v1', provenance: 'observed' }));
  assert.doesNotThrow(() => createProfileMemoryEntry({ profile: f.originalProfile, projectIdentity: f.projectIdentity, category: 'architecture', content: 'v2', provenance: 'observed' }));
  const tampered = structuredClone(f.originalProfile); tampered.manifestDigest = '0'.repeat(64);
  assert.throws(() => createProfileMemoryEntry({ profile: tampered, projectIdentity: f.projectIdentity, category: 'architecture', content: 'tampered', provenance: 'observed' }), /PROFILE_INTEGRITY_INVALID/);
  const unknown = structuredClone(f.originalProfile); unknown.unexpected = true;
  assert.throws(() => createProfileMemoryEntry({ profile: unknown, projectIdentity: f.projectIdentity, category: 'architecture', content: 'unknown', provenance: 'observed' }), /PROFILE_UNKNOWN_FIELD/);
});

test('P4 validates revalidation schema and digest before durable persistence', async t => {
  const f = await fixture(t);
  const entry = createProfileMemoryEntry({ profile: f.originalProfile, projectIdentity: f.projectIdentity, category: 'risk', content: 'risk', provenance: 'observed' });
  const result = revalidateMemoryEntries({ entries: [entry], originalProfile: f.originalProfile, currentProfile: f.currentProfile, projectIdentity: f.projectIdentity });
  const persisted = await persistMemoryRevalidation({ dataDirectory: f.data, projectIdentity: f.projectIdentity, result, memoryId: 'assessment-1' });
  assert.equal(persisted.appended, true);
  assert.equal((await readPersistedMemoryRevalidations({ dataDirectory: f.data, projectIdentity: f.projectIdentity })).length, 1);
  const tampered = structuredClone(result); tampered.assessments[0].assessment.diagnostics = ['forged'];
  await assert.rejects(() => persistMemoryRevalidation({ dataDirectory: f.data, projectIdentity: f.projectIdentity, result: tampered, memoryId: 'assessment-2' }), /MEMORY_REVALIDATION_INTEGRITY_INVALID/);
  const malformed = structuredClone(result); delete malformed.assessments;
  await assert.rejects(() => persistMemoryRevalidation({ dataDirectory: f.data, projectIdentity: f.projectIdentity, result: malformed, memoryId: 'assessment-3' }), /MEMORY_REVALIDATION_INVALID/);
  assert.equal((await new EngineeringMemoryStore(f.data, f.projectIdentity).read()).length, 1);
});

test('P4 rejects tampered persisted assessment content during restart recovery', async t => {
  const f = await fixture(t);
  const entry = createProfileMemoryEntry({ profile: f.originalProfile, projectIdentity: f.projectIdentity, category: 'risk', content: 'risk', provenance: 'observed' });
  const result = revalidateMemoryEntries({ entries: [entry], originalProfile: f.originalProfile, currentProfile: f.currentProfile, projectIdentity: f.projectIdentity });
  const assessmentEntry = createMemoryEntry({ projectIdentity: f.projectIdentity, category: 'investigation', subject: 'memory-revalidation', content: JSON.stringify({ ...result, assessments: [] }), provenance: 'observed', evidenceReferences: [`profile:${result.originalProfileDigest}`, `profile-current:${result.currentProfileDigest}`, `revalidation:${result.assessmentDigest}`], scanIdentityDigest: result.currentFreshnessIdentity, contextDigest: result.originalProfileDigest, memoryId: 'assessment-tampered' });
  await new EngineeringMemoryStore(f.data, f.projectIdentity).append(assessmentEntry);
  await assert.rejects(() => readPersistedMemoryRevalidations({ dataDirectory: f.data, projectIdentity: f.projectIdentity }), /MEMORY_REVALIDATION_INTEGRITY_INVALID/);
});

test('P4 rejects current-profile substitution across projects before revalidation', async t => {
  const f = await fixture(t), otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p4-current-'));
  t.after(() => fs.rm(otherRoot, { recursive: true, force: true }));
  const other = await createProjectIdentity({ id: 'other-current', name: 'Other current', repositoryPath: otherRoot });
  const otherGit = createGitEvidence({ projectIdentity: other, repositoryIdentity: 'other', isRepository: true, head: '3'.repeat(40), branchState: 'main', relevantHistoryIdentity: 'g'.repeat(64), completeness: 'COMPLETE', status: 'CURRENT' });
  const otherProfile = createProjectProfile({ projectIdentity: other, gitEvidence: otherGit, completeness: 'COMPLETE', readiness: 'CURRENT' });
  const entry = createProfileMemoryEntry({ profile: f.originalProfile, projectIdentity: f.projectIdentity, category: 'risk', content: 'risk', provenance: 'observed' });
  assert.throws(() => revalidateMemoryEntries({ entries: [entry], originalProfile: f.originalProfile, currentProfile: otherProfile, projectIdentity: f.projectIdentity }), /PROFILE_PROJECT_BINDING_MISMATCH/);
});
