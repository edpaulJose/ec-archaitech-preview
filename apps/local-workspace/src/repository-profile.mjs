import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const PROFILE_SCHEMA = 'EC-ARCHAITECT-PROJECT-PROFILE-V2';
export const PROFILE_SCHEMA_V1 = 'EC-ARCHAITECT-PROJECT-PROFILE-V1';
export const GIT_EVIDENCE_SCHEMA = 'EC-ARCHAITECT-GIT-EVIDENCE-V1';
export const PROFILE_STATES = Object.freeze(['CURRENT', 'PARTIAL', 'STALE', 'INCONSISTENT', 'UNVERIFIED', 'UNAVAILABLE']);
const TRANSITIONS = Object.freeze({
  UNAVAILABLE: ['PARTIAL', 'CURRENT'], UNVERIFIED: ['CURRENT', 'PARTIAL'], PARTIAL: ['CURRENT', 'UNAVAILABLE'],
  CURRENT: ['STALE', 'INCONSISTENT', 'PARTIAL'], STALE: ['CURRENT', 'PARTIAL'], INCONSISTENT: ['UNAVAILABLE'],
});
const FAILURE_STATES = new Set(['NOT_A_REPOSITORY', 'UNAVAILABLE', 'TIMEOUT', 'OUTPUT_LIMIT', 'MALFORMED', 'PARTIAL']);

export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
  return value;
}

export function canonicalJson(value) { return JSON.stringify(canonicalize(value)); }
export function sha256(value) { return crypto.createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex'); }

function requiredString(value, code) { if (typeof value !== 'string' || !value.trim()) throw new Error(code); return value; }
function projectBinding(projectIdentity) {
  if (!projectIdentity?.identityDigest || !projectIdentity.projectId || !projectIdentity.repositoryRoot) throw new Error('PROFILE_PROJECT_IDENTITY_REQUIRED');
  return { projectIdentityDigest: projectIdentity.identityDigest, projectId: projectIdentity.projectId, canonicalRepositoryRoot: projectIdentity.repositoryRoot };
}

const V1_PROFILE_KEYS = new Set(['schema', 'version', 'projectIdentityDigest', 'projectId', 'canonicalRepositoryRoot', 'profileSchemaVersion', 'profileRevision', 'sourceEvidenceReferences', 'gitEvidence', 'manifestDigest', 'indexSnapshotId', 'graphSnapshotId', 'architectureDigest', 'memoryReferences', 'freshnessAssessment', 'completeness', 'readiness', 'policyVersions', 'integrityDigest', 'publicationMetadata']);
const V2_PROFILE_KEYS = new Set([...V1_PROFILE_KEYS, 'memoryDigest', 'freshnessIdentity']);
const PUBLICATION_KEYS = new Set(['createdAt', 'publishedAt', 'publicationAttemptId', 'operationalDurationMs']);
const INTEGRITY_EXCLUDED_PUBLICATION_KEYS = new Set(['publishedAt', 'publicationAttemptId', 'operationalDurationMs']);
const authoritativeProfiles = new WeakSet();
function registerAuthoritativeProfile(profile) { if (profile && typeof profile === 'object') authoritativeProfiles.add(profile); return profile; }
export function isAuthoritativeProfile(profile) { return Boolean(profile && typeof profile === 'object' && authoritativeProfiles.has(profile)); }
function assertKnownKeys(value, allowed, code) { for (const key of Object.keys(value ?? {})) if (!allowed.has(key)) throw new Error(code); }
function normalizePublicationMetadata(metadata = {}) {
  assertKnownKeys(metadata, PUBLICATION_KEYS, 'PROFILE_PUBLICATION_METADATA_UNKNOWN_FIELD');
  if (metadata.createdAt != null && (typeof metadata.createdAt !== 'string' || !metadata.createdAt.trim())) throw new Error('PROFILE_PUBLICATION_METADATA_INVALID');
  return { createdAt: metadata.createdAt ?? new Date().toISOString(), publishedAt: metadata.publishedAt ?? null, publicationAttemptId: metadata.publicationAttemptId ?? null, ...(metadata.operationalDurationMs == null ? {} : { operationalDurationMs: metadata.operationalDurationMs }) };
}
function profileIntegrityBody(profile) {
  const { integrityDigest, publicationMetadata, ...body } = profile;
  if (profile.schema === PROFILE_SCHEMA) return { ...body, publicationMetadata: { createdAt: publicationMetadata?.createdAt ?? null } };
  return body;
}
function digestForProfile(profile) { return sha256(profileIntegrityBody(profile)); }
function assertProfileShape(profile) {
  if (!profile || typeof profile !== 'object') throw new Error('PROFILE_INVALID');
  const isV1 = profile.schema === PROFILE_SCHEMA_V1 && profile.version === 1;
  const isV2 = profile.schema === PROFILE_SCHEMA && profile.version === 2;
  if (!isV1 && !isV2) throw new Error('PROFILE_INVALID');
  assertKnownKeys(profile, isV2 ? V2_PROFILE_KEYS : V1_PROFILE_KEYS, 'PROFILE_UNKNOWN_FIELD');
  assertKnownKeys(profile.publicationMetadata, PUBLICATION_KEYS, 'PROFILE_PUBLICATION_METADATA_UNKNOWN_FIELD');
  for (const key of ['profileSchemaVersion', 'profileRevision']) if (!Number.isSafeInteger(profile[key]) || profile[key] < 1) throw new Error('PROFILE_FIELD_INVALID');
  if (!Array.isArray(profile.sourceEvidenceReferences) || !Array.isArray(profile.memoryReferences)) throw new Error('PROFILE_EVIDENCE_REFERENCES_INVALID');
  if (!profile.policyVersions || typeof profile.policyVersions !== 'object') throw new Error('PROFILE_POLICY_VERSIONS_INVALID');
  if (isV2 && (typeof profile.memoryDigest !== 'string' || !/^[a-f0-9]{64}$/.test(profile.memoryDigest) || typeof profile.freshnessIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(profile.freshnessIdentity))) throw new Error('PROFILE_CANONICAL_IDENTITY_INVALID');
  return isV2;
}

export function createGitEvidence({ projectIdentity, repositoryIdentity = null, isRepository = false, head = null, branchState = null, relevantHistoryIdentity = null, observedAt = new Date().toISOString(), completeness = 'UNAVAILABLE', status = 'UNAVAILABLE', output = null, outputDigest = null, policyVersion = 'git-evidence-1', diagnostics = [] } = {}) {
  const binding = projectBinding(projectIdentity);
  if (!PROFILE_STATES.includes(status) && !FAILURE_STATES.has(status)) throw new Error('GIT_EVIDENCE_STATUS_INVALID');
  if (!['COMPLETE', 'PARTIAL', 'UNAVAILABLE'].includes(completeness)) throw new Error('GIT_EVIDENCE_COMPLETENESS_INVALID');
  const body = { schema: GIT_EVIDENCE_SCHEMA, version: 1, ...binding, repositoryIdentity: repositoryIdentity == null ? null : String(repositoryIdentity), isRepository: Boolean(isRepository), head: head == null ? null : String(head), branchState: branchState == null ? null : String(branchState), relevantHistoryIdentity: relevantHistoryIdentity == null ? null : String(relevantHistoryIdentity), observedAt, completeness, status, outputDigest: outputDigest ?? (output == null ? null : sha256(output)), policyVersion: String(policyVersion), diagnostics: [...new Set(diagnostics.map(String))].sort() };
  return { ...body, evidenceDigest: sha256(body) };
}

export function validateGitEvidence(evidence, projectIdentity) {
  if (!evidence || evidence.schema !== GIT_EVIDENCE_SCHEMA || evidence.version !== 1) throw new Error('GIT_EVIDENCE_INVALID');
  const binding = projectBinding(projectIdentity);
  for (const key of Object.keys(binding)) if (evidence[key] !== binding[key]) throw new Error('GIT_EVIDENCE_PROJECT_BINDING_MISMATCH');
  if (!PROFILE_STATES.includes(evidence.status) && !FAILURE_STATES.has(evidence.status)) throw new Error('GIT_EVIDENCE_STATUS_INVALID');
  for (const key of ['projectIdentityDigest', 'projectId', 'canonicalRepositoryRoot', 'repositoryIdentity', 'isRepository', 'completeness', 'status', 'policyVersion']) if (!(key in evidence)) throw new Error('GIT_EVIDENCE_REQUIRED_FIELD_MISSING');
  const { evidenceDigest, ...body } = evidence;
  if (sha256(body) !== evidenceDigest) throw new Error('GIT_EVIDENCE_INTEGRITY_INVALID');
  return evidence;
}

export function canTransitionReadiness(from, to) { return from == null ? PROFILE_STATES.includes(to) : (TRANSITIONS[from] ?? []).includes(to); }
export function assertReadinessTransition(from, to) { if (!canTransitionReadiness(from, to)) throw new Error('PROFILE_READINESS_TRANSITION_INVALID'); return to; }

export function createProjectProfile({ projectIdentity, profileRevision = 1, sourceEvidenceReferences = [], gitEvidence, manifestDigest = null, indexSnapshotId = null, graphSnapshotId = null, architectureDigest = null, memoryReferences = [], freshnessAssessment = null, completeness = 'PARTIAL', readiness = 'UNVERIFIED', publicationMetadata = {} } = {}) {
  const binding = projectBinding(projectIdentity);
  validateGitEvidence(gitEvidence, projectIdentity);
  if (!Number.isSafeInteger(profileRevision) || profileRevision < 1) throw new Error('PROFILE_REVISION_INVALID');
  if (!PROFILE_STATES.includes(readiness)) throw new Error('PROFILE_READINESS_INVALID');
  const normalizedMemoryReferences = [...new Set(memoryReferences.map(String))].sort();
  const normalizedFreshness = freshnessAssessment == null ? null : canonicalize(freshnessAssessment);
  const body = { schema: PROFILE_SCHEMA, version: 2, ...binding, profileSchemaVersion: 2, profileRevision, sourceEvidenceReferences: [...new Set(sourceEvidenceReferences.map(String))].sort(), gitEvidence: { evidenceDigest: gitEvidence.evidenceDigest, status: gitEvidence.status, completeness: gitEvidence.completeness, head: gitEvidence.head, branchState: gitEvidence.branchState, relevantHistoryIdentity: gitEvidence.relevantHistoryIdentity }, manifestDigest, indexSnapshotId, graphSnapshotId, architectureDigest, memoryReferences: normalizedMemoryReferences, memoryDigest: sha256(normalizedMemoryReferences), freshnessAssessment: normalizedFreshness, freshnessIdentity: sha256(normalizedFreshness), completeness, readiness, policyVersions: { profile: 'profile-2', git: gitEvidence.policyVersion } };
  if (readiness === 'CURRENT' && (completeness !== 'COMPLETE' || gitEvidence.completeness !== 'COMPLETE' || gitEvidence.status !== 'CURRENT')) throw new Error('PROFILE_CURRENT_EVIDENCE_INCOMPLETE');
  const result = { ...body, integrityDigest: null, publicationMetadata: normalizePublicationMetadata(publicationMetadata) };
  result.integrityDigest = digestForProfile(result);
  return result;
}

export function validateProjectProfile(profile, projectIdentity) {
  const isV2 = assertProfileShape(profile);
  const binding = projectBinding(projectIdentity); for (const key of Object.keys(binding)) if (profile[key] !== binding[key]) throw new Error('PROFILE_PROJECT_BINDING_MISMATCH');
  if (!PROFILE_STATES.includes(profile.readiness)) throw new Error('PROFILE_READINESS_INVALID');
  if (!profile.gitEvidence || typeof profile.gitEvidence.evidenceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(profile.gitEvidence.evidenceDigest)) throw new Error('PROFILE_GIT_EVIDENCE_REFERENCE_INVALID');
  if (isV2 && profile.memoryDigest !== sha256(profile.memoryReferences)) throw new Error('PROFILE_MEMORY_IDENTITY_INVALID');
  if (isV2 && profile.freshnessIdentity !== sha256(profile.freshnessAssessment)) throw new Error('PROFILE_FRESHNESS_IDENTITY_INVALID');
  if (digestForProfile(profile) !== profile.integrityDigest) throw new Error('PROFILE_INTEGRITY_INVALID');
  if (profile.readiness === 'CURRENT' && (profile.completeness !== 'COMPLETE' || profile.gitEvidence.completeness !== 'COMPLETE' || profile.gitEvidence.status !== 'CURRENT')) throw new Error('PROFILE_CURRENT_EVIDENCE_INCOMPLETE');
  return profile;
}

async function durableWrite(file, text) { const handle = await fs.open(file, 'wx', 0o600); try { await handle.writeFile(text, 'utf8'); await handle.sync(); } finally { await handle.close(); } }

export class ProjectProfileStore {
  constructor(dataDirectory, projectIdentity) { this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; this.root = path.join(dataDirectory, 'profiles', projectIdentity.identityDigest); }
  #snapshotFile(id) { return path.join(this.root, 'snapshots', `${id}.json`); }
  async #ensure() { await fs.mkdir(path.join(this.root, 'snapshots'), { recursive: true, mode: 0o700 }); }
  async #lock() { await this.#ensure(); const lock = path.join(this.root, 'PUBLISH.lock'); try { const handle = await fs.open(lock, 'wx', 0o600); await handle.writeFile(JSON.stringify({ token: crypto.randomUUID(), pid: process.pid }), 'utf8'); await handle.sync(); return async () => { await handle.close().catch(() => {}); await fs.rm(lock, { force: true }).catch(() => {}); }; } catch (error) { if (error.code === 'EEXIST') throw new Error('PROFILE_REFRESH_BUSY'); throw error; } }
  async publish(profile) { validateProjectProfile(profile, this.projectIdentity); const release = await this.#lock(); const snapshot = this.#snapshotFile(profile.integrityDigest); const current = path.join(this.root, 'CURRENT'); const tempSnapshot = `${snapshot}.tmp-${crypto.randomUUID()}`, tempCurrent = `${current}.tmp-${crypto.randomUUID()}`; try { try { await fs.access(snapshot); } catch { await durableWrite(tempSnapshot, `${JSON.stringify(profile)}\n`); const persisted = JSON.parse(await fs.readFile(tempSnapshot, 'utf8')); validateProjectProfile(persisted, this.projectIdentity); await fs.rename(tempSnapshot, snapshot); } const persisted = JSON.parse(await fs.readFile(snapshot, 'utf8')); validateProjectProfile(persisted, this.projectIdentity); await durableWrite(tempCurrent, `${JSON.stringify({ schema: 'EC-ARCHAITECT-PROFILE-CURRENT-V1', version: 1, projectIdentityDigest: this.projectIdentity.identityDigest, profileId: profile.integrityDigest })}\n`); await fs.rename(tempCurrent, current); return { published: true, profile: persisted }; } finally { await fs.rm(tempSnapshot, { force: true }).catch(() => {}); await fs.rm(tempCurrent, { force: true }).catch(() => {}); await release(); } }
  async readCurrent() { await this.#ensure(); let pointer; try { pointer = JSON.parse(await fs.readFile(path.join(this.root, 'CURRENT'), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return { status: 'UNAVAILABLE', profile: null, diagnostics: ['PROFILE_CURRENT_MISSING'] }; return { status: 'INCONSISTENT', profile: null, diagnostics: ['PROFILE_CURRENT_INVALID'] }; } if (pointer.projectIdentityDigest !== this.projectIdentity.identityDigest || !/^[a-f0-9]{64}$/.test(pointer.profileId)) return { status: 'INCONSISTENT', profile: null, diagnostics: ['PROFILE_CURRENT_BINDING_INVALID'] }; try { const profile = JSON.parse(await fs.readFile(this.#snapshotFile(pointer.profileId), 'utf8')); validateProjectProfile(profile, this.projectIdentity); registerAuthoritativeProfile(profile); return { status: profile.readiness, profile, diagnostics: [] }; } catch { return { status: 'INCONSISTENT', profile: null, diagnostics: ['PROFILE_SNAPSHOT_INVALID'] }; } }
}

export const profileContract = Object.freeze({ schema: PROFILE_SCHEMA, historicalSchema: PROFILE_SCHEMA_V1, gitSchema: GIT_EVIDENCE_SCHEMA, states: [...PROFILE_STATES], transitions: TRANSITIONS, integrityExcludedPublicationFields: [...INTEGRITY_EXCLUDED_PUBLICATION_KEYS] });
