import { createMemoryEntry, validateMemoryEntry, EngineeringMemoryStore } from './engineering-memory.mjs';
import { sha256, validateProjectProfile } from './repository-profile.mjs';

const digest = value => sha256(value);

function profileBinding(profile, projectIdentity) {
  validateProjectProfile(profile, projectIdentity);
  const freshnessIdentity = profile.freshnessIdentity ?? (profile.freshnessAssessment == null ? null : sha256(profile.freshnessAssessment));
  if (!freshnessIdentity || !profile.gitEvidence?.evidenceDigest) throw new Error('MEMORY_PROFILE_EVIDENCE_INCOMPLETE');
  return profile;
}
const profileFreshnessIdentity = profile => profile.freshnessIdentity ?? (profile.freshnessAssessment == null ? null : sha256(profile.freshnessAssessment));

const REVALIDATION_SCHEMA = 'EC-ARCHAITECT-MEMORY-REVALIDATION-V1';
const REVALIDATION_STATUSES = new Set(['CURRENT', 'STALE', 'INCONSISTENT']);
const REVALIDATION_KEYS = new Set(['schema', 'version', 'projectIdentityDigest', 'originalProfileDigest', 'currentProfileDigest', 'currentFreshnessIdentity', 'status', 'assessments', 'assessmentDigest']);
const ASSESSMENT_ITEM_KEYS = new Set(['memoryId', 'revision', 'assessment']);
const ASSESSMENT_KEYS = new Set(['status', 'diagnostics', 'originalProfileDigest', 'currentProfileDigest', 'originalFreshnessIdentity', 'currentFreshnessIdentity', 'originalGitEvidenceDigest', 'currentGitEvidenceDigest']);
const HEX64 = /^[a-f0-9]{64}$/;

function assertExactKeys(value, allowed, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(code);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(code);
}

export function validateMemoryRevalidation(result, projectIdentity) {
  assertExactKeys(result, REVALIDATION_KEYS, 'MEMORY_REVALIDATION_INVALID');
  if (result.schema !== REVALIDATION_SCHEMA || result.version !== 1 || result.projectIdentityDigest !== projectIdentity?.identityDigest) throw new Error('MEMORY_REVALIDATION_PROJECT_BINDING_MISMATCH');
  for (const key of ['projectIdentityDigest', 'originalProfileDigest', 'currentProfileDigest', 'currentFreshnessIdentity', 'assessmentDigest']) if (!HEX64.test(result[key] ?? '')) throw new Error('MEMORY_REVALIDATION_INVALID');
  if (!REVALIDATION_STATUSES.has(result.status) || !Array.isArray(result.assessments)) throw new Error('MEMORY_REVALIDATION_INVALID');
  for (const item of result.assessments) {
    assertExactKeys(item, ASSESSMENT_ITEM_KEYS, 'MEMORY_REVALIDATION_INVALID');
    if (typeof item.memoryId !== 'string' || !Number.isSafeInteger(item.revision) || item.revision < 1) throw new Error('MEMORY_REVALIDATION_INVALID');
    assertExactKeys(item.assessment, ASSESSMENT_KEYS, 'MEMORY_REVALIDATION_INVALID');
    if (!REVALIDATION_STATUSES.has(item.assessment.status) || !Array.isArray(item.assessment.diagnostics)) throw new Error('MEMORY_REVALIDATION_INVALID');
    for (const key of ['originalProfileDigest', 'currentProfileDigest', 'originalFreshnessIdentity', 'currentFreshnessIdentity', 'originalGitEvidenceDigest', 'currentGitEvidenceDigest']) if (!HEX64.test(item.assessment[key] ?? '')) throw new Error('MEMORY_REVALIDATION_INVALID');
    if (item.assessment.originalProfileDigest !== result.originalProfileDigest || item.assessment.currentProfileDigest !== result.currentProfileDigest || item.assessment.currentFreshnessIdentity !== result.currentFreshnessIdentity) throw new Error('MEMORY_REVALIDATION_BINDING_MISMATCH');
    if (item.assessment.diagnostics.some(value => typeof value !== 'string')) throw new Error('MEMORY_REVALIDATION_INVALID');
  }
  const expectedDigest = digest(result.assessments);
  if (expectedDigest !== result.assessmentDigest) throw new Error('MEMORY_REVALIDATION_INTEGRITY_INVALID');
  const expectedStatus = result.assessments.some(item => item.assessment.status === 'INCONSISTENT') ? 'INCONSISTENT' : result.assessments.some(item => item.assessment.status === 'STALE') ? 'STALE' : 'CURRENT';
  if (result.status !== expectedStatus) throw new Error('MEMORY_REVALIDATION_INVALID');
  return result;
}

export function createProfileMemoryEntry({ profile, projectIdentity, category, content, provenance, subject = null, evidenceReferences = [], sourceTaskOrDecision = null, memoryId, revision = 1, createdAt, lastValidatedAt } = {}) {
  profileBinding(profile, projectIdentity);
  const freshnessIdentity = profileFreshnessIdentity(profile);
  const refs = [...new Set([...evidenceReferences.map(String), `profile:${profile.integrityDigest}`, `freshness:${freshnessIdentity}`, `git:${profile.gitEvidence.evidenceDigest}`])].sort();
  return createMemoryEntry({ projectIdentity, category, content, provenance, subject, evidenceReferences: refs, sourceTaskOrDecision, memoryId, revision, createdAt, lastValidatedAt, scanIdentityDigest: freshnessIdentity, contextDigest: profile.integrityDigest });
}

export function assessMemoryFreshness({ entry, originalProfile, currentProfile = null, currentScanIdentityDigest = null, currentGitEvidenceDigest = null, projectIdentity } = {}) {
  validateMemoryEntry(entry, projectIdentity);
  profileBinding(originalProfile, projectIdentity);
  if (entry.contextDigest !== originalProfile.integrityDigest || !entry.evidenceReferences.includes(`profile:${originalProfile.integrityDigest}`)) return { status: 'INCONSISTENT', diagnostics: ['MEMORY_PROFILE_EVIDENCE_MISMATCH'], originalProfileDigest: originalProfile.integrityDigest, currentProfileDigest: currentProfile?.integrityDigest ?? null };
  const currentDigest = currentProfile?.integrityDigest ?? originalProfile.integrityDigest;
  const currentFreshness = currentProfile ? profileFreshnessIdentity(currentProfile) : currentScanIdentityDigest ?? profileFreshnessIdentity(originalProfile);
  const currentGit = currentProfile?.gitEvidence?.evidenceDigest ?? currentGitEvidenceDigest ?? originalProfile.gitEvidence.evidenceDigest;
  const changed = currentDigest !== originalProfile.integrityDigest || currentFreshness !== entry.scanIdentityDigest || currentGit !== originalProfile.gitEvidence.evidenceDigest;
  return { status: changed ? 'STALE' : 'CURRENT', diagnostics: changed ? ['MEMORY_CURRENT_EVIDENCE_CHANGED'] : [], originalProfileDigest: originalProfile.integrityDigest, currentProfileDigest: currentDigest, originalFreshnessIdentity: entry.scanIdentityDigest, currentFreshnessIdentity: currentFreshness, originalGitEvidenceDigest: originalProfile.gitEvidence.evidenceDigest, currentGitEvidenceDigest: currentGit };
}

export function revalidateMemoryEntries({ entries = [], originalProfile, currentProfile = null, currentScanIdentityDigest = null, currentGitEvidenceDigest = null, projectIdentity } = {}) {
  profileBinding(originalProfile, projectIdentity);
  if (currentProfile) profileBinding(currentProfile, projectIdentity);
  const assessments = entries.map(entry => ({ memoryId: entry.memoryId, revision: entry.revision, assessment: assessMemoryFreshness({ entry, originalProfile, currentProfile, currentScanIdentityDigest, currentGitEvidenceDigest, projectIdentity }) }));
  const result = { schema: REVALIDATION_SCHEMA, version: 1, projectIdentityDigest: projectIdentity.identityDigest, originalProfileDigest: originalProfile.integrityDigest, currentProfileDigest: currentProfile?.integrityDigest ?? originalProfile.integrityDigest, currentFreshnessIdentity: currentProfile ? profileFreshnessIdentity(currentProfile) : currentScanIdentityDigest ?? profileFreshnessIdentity(originalProfile), status: assessments.some(item => item.assessment.status === 'INCONSISTENT') ? 'INCONSISTENT' : assessments.some(item => item.assessment.status === 'STALE') ? 'STALE' : 'CURRENT', assessments, assessmentDigest: digest(assessments) };
  return validateMemoryRevalidation(result, projectIdentity);
}

export async function persistMemoryRevalidation({ dataDirectory, projectIdentity, result, memoryId, revision = 1 } = {}) {
  if (!dataDirectory || !projectIdentity?.identityDigest) throw new Error('MEMORY_REVALIDATION_INPUT_INVALID');
  validateMemoryRevalidation(result, projectIdentity);
  const entry = createMemoryEntry({ projectIdentity, category: 'investigation', subject: 'memory-revalidation', content: JSON.stringify(result), provenance: 'observed', evidenceReferences: [`profile:${result.originalProfileDigest}`, `profile-current:${result.currentProfileDigest}`, `revalidation:${result.assessmentDigest}`], scanIdentityDigest: result.currentFreshnessIdentity, contextDigest: result.originalProfileDigest, memoryId, revision });
  return new EngineeringMemoryStore(dataDirectory, projectIdentity).append(entry);
}

export async function readPersistedMemoryRevalidations({ dataDirectory, projectIdentity } = {}) {
  const entries = await new EngineeringMemoryStore(dataDirectory, projectIdentity).read();
  return entries.filter(entry => entry.subject === 'memory-revalidation').map(entry => {
    let result;
    try { result = JSON.parse(entry.content); } catch { throw new Error('MEMORY_REVALIDATION_INVALID'); }
    validateMemoryRevalidation(result, projectIdentity);
    if (!entry.evidenceReferences.includes(`revalidation:${result.assessmentDigest}`)) throw new Error('MEMORY_REVALIDATION_EVIDENCE_MISMATCH');
    return { entry, result };
  });
}
