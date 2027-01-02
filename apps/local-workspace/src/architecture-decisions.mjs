import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { RequirementsStore } from './requirements-registry.mjs';
import { GuidedProjectDiscoveryStore } from './guided-project-discovery.mjs';
import { inspectRepositoryUnderstanding } from './profile-composition.mjs';
import { createProjectIdentity } from './platform-contracts.mjs';
import { evaluateArchitecture, createAlternative } from './architecture-strategy.mjs';

export const ARCHITECTURE_DECISIONS_SCHEMA = 'EC-ARCHAITECT-DECISION-REGISTRY-V1';
export const ARCHITECTURE_DECISION_STATUSES = Object.freeze(['proposed', 'stale', 'contradictory', 'superseded']);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const canonicalJson = value => JSON.stringify(canonicalize(value));
const now = () => new Date().toISOString();
const unique = values => [...new Set((values ?? []).map(value => String(value).trim()).filter(Boolean))].sort();
const binding = identity => {
  const root = identity?.repositoryRoot ?? identity?.canonicalRepositoryRoot; const digest = identity?.identityDigest ?? identity?.projectIdentityDigest;
  if (!identity?.projectId || !root || !digest) throw new Error('ARCHITECTURE_PROJECT_IDENTITY_REQUIRED');
  return { projectId: String(identity.projectId), projectIdentityDigest: String(digest), canonicalRepositoryRoot: String(root) };
};
const recordDigest = record => sha256(canonicalJson(Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'integrityDigest'))));

export class ArchitectureDecisionError extends Error { constructor(code, details = {}) { super(code); this.name = 'ArchitectureDecisionError'; this.code = code; Object.assign(this, details); } }

// Only this server-side resolver establishes planning evidence. Caller freshness labels
// and pure composition results never establish a qualified persisted recommendation.
export async function readArchitectureContext(dataDirectory, projectIdentity, sessionId = null) {
  const expected = binding(projectIdentity);
  const identity = await createProjectIdentity({ id: expected.projectId, repositoryPath: expected.canonicalRepositoryRoot });
  if (identity.identityDigest !== expected.projectIdentityDigest) throw new ArchitectureDecisionError('ARCHITECTURE_PROJECT_BINDING_MISMATCH');
  const requirements = await new RequirementsStore(dataDirectory, identity).read();
  const discovery = await new GuidedProjectDiscoveryStore(dataDirectory, identity).read();
  const session = sessionId ? discovery.sessions.find(item => item.sessionId === sessionId) :
    discovery.sessions.findLast(item => item.status === 'CONFIRMED' && item.requirementsDigest === requirements.integrityDigest);
  if (!session || session.status !== 'CONFIRMED' || session.requirementsRevision !== requirements.revision ||
      session.requirementsDigest !== requirements.integrityDigest || !session.requirementIds.length ||
      session.requirementIds.some(id => !requirements.requirements.some(item => item.requirementId === id &&
        item.status === 'accepted-for-planning' && !item.unresolvedQuestions.length)))
    throw new ArchitectureDecisionError('ARCHITECTURE_CONFIRMED_REQUIREMENTS_REQUIRED');
  const understanding = await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity: identity });
  if (understanding.status !== 'CURRENT') throw new ArchitectureDecisionError('ARCHITECTURE_REPOSITORY_NOT_CURRENT');
  const sources = understanding.profile.freshnessAssessment.sourceContentDigests;
  // Discovery observations may cover only a subset of the qualified repository.
  // All source observations that informed confirmation must still match it.
  if ((session.investigation.observed.relevantFiles ?? []).some(item => item.truncated || sources[item.path] !== item.digest))
    throw new ArchitectureDecisionError('ARCHITECTURE_DISCOVERY_STALE');
  const observations = Object.entries(sources).sort(([a], [b]) => a.localeCompare(b)).map(([file, digest]) =>
    ({ reference: `repository:${file}`, path: file, digest, kind: 'repository-source', status: 'CURRENT', provenance: 'observed' }));
  observations.push({ reference: 'user:objective', digest: session.objectiveDigest, kind: 'user-objective', status: 'CURRENT', provenance: 'submitted' });
  const snapshot = { ...expected, sessionId: session.sessionId, requirementsRevision: requirements.revision,
    requirementsDigest: requirements.integrityDigest, objectiveDigest: session.objectiveDigest,
    profileDigest: understanding.profile.integrityDigest, observations };
  return { ...snapshot, contextDigest: sha256(canonicalJson(snapshot)), requirements: requirements.requirements.filter(item => session.requirementIds.includes(item.requirementId)), objective: session.objective };
}

export async function architectureDecisionValidity(dataDirectory, projectIdentity, decision) {
  if (!decision?.planningBinding) return { status: 'UNQUALIFIED', diagnostics: ['LEGACY_RECOMMENDATION_NOT_QUALIFIED'] };
  try {
    const context = await readArchitectureContext(dataDirectory, projectIdentity, decision.planningBinding.sessionId);
    return context.contextDigest === decision.planningBinding.contextDigest ? { status: 'CURRENT', diagnostics: [] } :
      { status: 'STALE', diagnostics: ['ARCHITECTURE_BINDING_CHANGED'] };
  } catch (error) { return { status: 'STALE', diagnostics: [error.code ?? error.message] }; }
}

function qualifyEvidence(input, context) {
  if (!Array.isArray(input.requirementIds) || !input.requirementIds.length ||
      input.requirementIds.some(id => !context.requirements.some(item => item.requirementId === id)))
    throw new ArchitectureDecisionError('ARCHITECTURE_REQUIREMENT_REFERENCE_INVALID');
  const resolve = reference => context.observations.find(item => item.reference === reference);
  const evidence = normalizeEvidence(input.evidence ?? [], context);
  if (!evidence.some(item => resolve(item.reference)?.kind === 'repository-source'))
    throw new ArchitectureDecisionError('ARCHITECTURE_REPOSITORY_EVIDENCE_REQUIRED');
  for (const item of evidence) {
    const actual = resolve(item.reference);
    if (!actual || actual.digest !== item.digest || item.status !== 'CURRENT' || item.kind !== actual.kind)
      throw new ArchitectureDecisionError('ARCHITECTURE_EVIDENCE_REFERENCE_INVALID');
  }
  for (const alternative of input.alternatives ?? []) {
    if (!(alternative.evidence?.length) || alternative.evidence.some(reference => !evidence.some(item => item.reference === reference)))
      throw new ArchitectureDecisionError('ARCHITECTURE_EVIDENCE_REFERENCE_INVALID');
  }
  return evidence.map(item => ({ ...item, observedAt: null, provenance: resolve(item.reference).provenance }));
}

function normalizeEvidence(evidence, expected) {
  if (!Array.isArray(evidence)) throw new ArchitectureDecisionError('ARCHITECTURE_EVIDENCE_INVALID');
  return evidence.map(item => {
    if (!item || typeof item !== 'object' || !item.reference || !item.kind) throw new ArchitectureDecisionError('ARCHITECTURE_EVIDENCE_INVALID');
    if (item.projectId != null && String(item.projectId) !== expected.projectId) throw new ArchitectureDecisionError('ARCHITECTURE_EVIDENCE_PROJECT_MISMATCH');
    if (item.projectIdentityDigest != null && String(item.projectIdentityDigest) !== expected.projectIdentityDigest) throw new ArchitectureDecisionError('ARCHITECTURE_EVIDENCE_PROJECT_MISMATCH');
    const status = item.status ?? 'UNVERIFIED';
    if (!['CURRENT', 'STALE', 'CONTRADICTORY', 'UNAVAILABLE', 'UNVERIFIED'].includes(status)) throw new ArchitectureDecisionError('ARCHITECTURE_EVIDENCE_STATUS_INVALID');
    return { reference: String(item.reference), kind: String(item.kind), digest: item.digest == null ? null : String(item.digest), status, observedAt: item.observedAt == null ? null : String(item.observedAt), projectId: expected.projectId, projectIdentityDigest: expected.projectIdentityDigest };
  });
}

export function composeArchitectureDecision(input, projectIdentity) {
  const expected = binding(projectIdentity); const decisionId = String(input?.decisionId ?? '').trim();
  if (!decisionId || !String(input.objective ?? '').trim()) throw new ArchitectureDecisionError('ARCHITECTURE_DECISION_INVALID');
  if (!Array.isArray(input.alternatives) || input.alternatives.length < 2) throw new ArchitectureDecisionError('ARCHITECTURE_ALTERNATIVES_REQUIRED');
  const alternatives = input.alternatives.map(item => createAlternative(item));
  const evidence = normalizeEvidence(input.evidence ?? [], expected);
  const stale = evidence.some(item => item.status === 'STALE' || item.status === 'UNAVAILABLE'); const contradictory = evidence.some(item => item.status === 'CONTRADICTORY');
  const evaluation = evaluateArchitecture({ objective: input.objective, requirements: { requirementIds: unique(input.requirementIds) }, context: { files: evidence.map(item => ({ path: item.reference })) }, alternatives: input.alternatives, weights: input.weights ?? {}, selectedAlternativeId: input.selectedAlternativeId ?? alternatives[0].alternativeId });
  // The comparison engine ranks the first alternative by default. A ranking
  // alone must never resolve an open architecture question.
  const recommendation = input.selectedAlternativeId
    ? { ...evaluation.recommendation, status: 'proposed', nonAuthoritative: true, humanApprovalRequired: true }
    : { status: 'unresolved', selectedAlternativeId: null, rejectedAlternatives: [], tradeoffs: [],
        rationale: 'No approach selected. Review the alternatives before planning.',
        nonAuthoritative: true, humanApprovalRequired: true };
  return { schema: 'EC-ARCHAITECT-ARCHITECTURE-DECISION-V1', decisionId, ...expected, objective: String(input.objective), requirementIds: unique(input.requirementIds), alternatives, evaluation: evaluation.evaluation, recommendation, rationale: String(input.rationale ?? recommendation.rationale), tradeoffs: unique(input.tradeoffs ?? recommendation.tradeoffs), technologyDecisions: unique(input.technologyDecisions), integrationDecisions: unique(input.integrationDecisions), considerations: { security: String(input.considerations?.security ?? 'unknown'), performance: String(input.considerations?.performance ?? 'unknown'), reliability: String(input.considerations?.reliability ?? 'unknown'), scalability: String(input.considerations?.scalability ?? 'unknown') }, dependencies: unique(input.dependencies), constraints: unique(input.constraints), evidence, status: contradictory ? 'contradictory' : stale ? 'stale' : (input.status ?? 'proposed'), supersedes: input.supersedes == null ? null : String(input.supersedes), authority: 'recommendation-only', implementationAuthorization: 'not-granted' };
}

export function validateArchitectureDecision(record, projectIdentity) {
  const expected = binding(projectIdentity);
  if (!record || record.schema !== ARCHITECTURE_DECISIONS_SCHEMA) throw new ArchitectureDecisionError('ARCHITECTURE_REGISTRY_SCHEMA_INVALID');
  if (record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || record.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot) throw new ArchitectureDecisionError('ARCHITECTURE_PROJECT_BINDING_MISMATCH');
  if (!Array.isArray(record.decisions) || !Number.isInteger(record.revision) || record.revision < 1) throw new ArchitectureDecisionError('ARCHITECTURE_REGISTRY_INVALID');
  const ids = new Set();
  for (const decision of record.decisions) {
    if (!decision.decisionId || ids.has(decision.decisionId) || !ARCHITECTURE_DECISION_STATUSES.includes(decision.status) || decision.authority !== 'recommendation-only' || decision.implementationAuthorization !== 'not-granted') throw new ArchitectureDecisionError('ARCHITECTURE_DECISION_INVALID');
    ids.add(decision.decisionId); normalizeEvidence(decision.evidence, expected);
    if (!Array.isArray(decision.alternatives) || decision.alternatives.length < 2 || !Array.isArray(decision.history) || !decision.history.length) throw new ArchitectureDecisionError('ARCHITECTURE_DECISION_INVALID');
  }
  if (record.integrityDigest !== recordDigest(record)) throw new ArchitectureDecisionError('ARCHITECTURE_REGISTRY_INTEGRITY_INVALID');
  return record;
}

async function atomicWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`; const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temporary, file); try { await fs.chmod(file, 0o600); } catch {}; const directory = await fs.open(path.dirname(file), 'r'); try { await directory.sync(); } catch {} finally { await directory.close(); }
}

export class ArchitectureDecisionStore {
  constructor(dataDirectory, projectIdentity) { this.dataDirectory = dataDirectory; this.projectIdentity = binding(projectIdentity); }
  #file() { return path.join(this.dataDirectory, 'architecture-decisions', `${this.projectIdentity.projectId}.json`); }
  async #lock() { const lock = `${this.#file()}.lock`; await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 }); for (let attempt = 0; attempt < 100; attempt += 1) { try { const handle = await fs.open(lock, 'wx', 0o600); return async () => { await handle.close(); await fs.rm(lock, { force: true }); }; } catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 5)); } } throw new ArchitectureDecisionError('ARCHITECTURE_REGISTRY_BUSY'); }
  async read() { try { return validateArchitectureDecision(JSON.parse(await fs.readFile(this.#file(), 'utf8')), this.projectIdentity); } catch (error) { if (error.code === 'ENOENT') return { schema: ARCHITECTURE_DECISIONS_SCHEMA, ...this.projectIdentity, revision: 0, decisions: [], createdAt: null, updatedAt: null, integrityDigest: recordDigest({ schema: ARCHITECTURE_DECISIONS_SCHEMA, ...this.projectIdentity, revision: 0, decisions: [], createdAt: null, updatedAt: null }) }; if (error instanceof SyntaxError) throw new ArchitectureDecisionError('ARCHITECTURE_REGISTRY_PERSISTENCE_INVALID'); throw error; } }
  async upsert(input, { expectedRevision = null } = {}) {
    const release = await this.#lock();
    try {
      const fields = new Set(['decisionId', 'objective', 'requirementIds', 'alternatives', 'evidence', 'weights', 'selectedAlternativeId', 'rationale', 'tradeoffs', 'technologyDecisions', 'integrationDecisions', 'considerations', 'dependencies', 'constraints', 'supersedes', 'status', 'discoverySessionId', 'expectedContextDigest', 'expectedRevision']);
      if (!input || Object.keys(input).some(key => !fields.has(key)) || input.status && input.status !== 'proposed' || new Set(input.alternatives?.map(item => item.id)).size !== input.alternatives?.length) throw new ArchitectureDecisionError('ARCHITECTURE_DECISION_INVALID');
      const current = await this.read();
      const context = await readArchitectureContext(this.dataDirectory, this.projectIdentity, input.discoverySessionId);
      if (input.expectedContextDigest != null && input.expectedContextDigest !== context.contextDigest)
        throw new ArchitectureDecisionError('ARCHITECTURE_CONTEXT_CONFLICT');
      const evidence = qualifyEvidence(input, context);
      const candidate = { ...composeArchitectureDecision(input, this.projectIdentity), evidence,
        planningBinding: { sessionId: context.sessionId, requirementsRevision: context.requirementsRevision,
          requirementsDigest: context.requirementsDigest, profileDigest: context.profileDigest, contextDigest: context.contextDigest } };
      const fingerprint = sha256(canonicalJson(candidate));
      const prior = current.decisions.find(item => item.decisionId === candidate.decisionId);
      if (prior?.proposalDigest === fingerprint) return prior;
      if (expectedRevision != null && current.revision !== expectedRevision)
        throw new ArchitectureDecisionError('ARCHITECTURE_REVISION_CONFLICT', { currentRevision: current.revision });
      const at = now();
      const revision = (prior?.revision ?? 0) + 1;
      const decision = { ...candidate, proposalDigest: fingerprint, revision,
        history: [...(prior?.history ?? []), { revision, at, status: candidate.status,
          recommendationDigest: sha256(canonicalJson(candidate.recommendation)), evidenceStatuses: candidate.evidence.map(item => item.status),
          supersedes: candidate.supersedes, proposalDigest: fingerprint, planningBinding: candidate.planningBinding }] };
      const next = { schema: ARCHITECTURE_DECISIONS_SCHEMA, ...this.projectIdentity, revision: current.revision + 1,
        decisions: [...current.decisions.filter(item => item.decisionId !== decision.decisionId), decision].sort((a, b) => a.decisionId.localeCompare(b.decisionId)),
        createdAt: current.createdAt ?? at, updatedAt: at };
      // Lock order: ADR only; other stores are read, never locked under this lock.
      // Bind immutable snapshots and revalidate again at every planning consumer.
      const rechecked = await readArchitectureContext(this.dataDirectory, this.projectIdentity, context.sessionId);
      if (rechecked.contextDigest !== context.contextDigest) throw new ArchitectureDecisionError('ARCHITECTURE_CONTEXT_CONFLICT');
      next.integrityDigest = recordDigest(next); await atomicWrite(this.#file(), next); return decision;
    } finally { await release(); }
  }
}
