import crypto from 'node:crypto';
import { isAuthoritativeProfile, validateProjectProfile } from './repository-profile.mjs';
import { validateMemoryEntry } from './engineering-memory.mjs';

const SCHEMA = 'EC-ARCHAITECT-EVIDENCE-FIRST-ANSWER-V1';
const QUESTION_KINDS = Object.freeze({ repository: /\b(file|folder|repository|project|dependency|configuration|package|source)\b/i, architecture: /\b(architecture|component|module|relationship|graph|dependency)\b/i, history: /\b(history|changed|change|commit|branch|revision|previous|when)\b/i, convention: /\b(convention|pattern|style|standard|naming|practice)\b/i });
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
function questionKind(question) { return Object.entries(QUESTION_KINDS).find(([, pattern]) => pattern.test(question))?.[0] ?? null; }
function profileFreshness(profile) { return String(profile?.readiness ?? 'UNAVAILABLE').toUpperCase(); }
function citation(kind, id, sourceIdentity, freshness, projectIdentityDigest, details = {}) { return { citationId: `${kind}:${id}`, kind, sourceIdentity, freshness, projectIdentityDigest, ...details }; }
function validateGraphEvidence(graph, projectIdentity, profile = null) { if (!graph) return null; if (graph.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('QUESTION_GRAPH_PROJECT_MISMATCH'); if (typeof graph.graphId !== 'string' || !/^[a-f0-9]{64}$/i.test(graph.graphId)) throw new Error('QUESTION_GRAPH_ID_INVALID'); if (profile?.graphSnapshotId && profile.graphSnapshotId !== graph.graphId) throw new Error('QUESTION_GRAPH_SNAPSHOT_MISMATCH'); if (!['CURRENT', 'PARTIAL'].includes(String(graph.completeness).toUpperCase()) || !Array.isArray(graph.nodes) || !Array.isArray(graph.relationships)) throw new Error('QUESTION_GRAPH_UNAVAILABLE'); const { graphId, operational, ...logical } = graph; if (digest(logical) !== graphId) throw new Error('QUESTION_GRAPH_DIGEST_MISMATCH'); const nodeIds = new Set(graph.nodes.map(node => node?.nodeId)); if ([...nodeIds].some(id => typeof id !== 'string' || !id) || graph.nodes.some(node => node?.projectIdentityDigest && node.projectIdentityDigest !== projectIdentity.identityDigest)) throw new Error('QUESTION_GRAPH_EVIDENCE_MISMATCH'); if (graph.relationships.some(edge => !nodeIds.has(edge?.sourceNodeId) || !nodeIds.has(edge?.targetNodeId) || (edge?.projectIdentityDigest && edge.projectIdentityDigest !== projectIdentity.identityDigest))) throw new Error('QUESTION_GRAPH_EVIDENCE_MISMATCH'); return graph; }
function normalizeMemory(entries, projectIdentity) { return (entries ?? []).map(entry => validateMemoryEntry(entry, projectIdentity)).filter(entry => entry.status !== 'invalidated'); }

// Integrity failures are materially different from optional evidence being
// unavailable. Once a supplied evidence envelope fails validation, the answer
// must not fall back to otherwise-valid profile evidence.
const FATAL_INTEGRITY_DIAGNOSTICS = new Set([
  'QUESTION_PROFILE_INVALID',
  'QUESTION_GRAPH_INVALID',
  'QUESTION_MEMORY_INVALID',
  'QUESTION_SOURCE_INVALID',
  'QUESTION_SOURCE_PROJECT_MISMATCH',
]);

export function composeEvidenceFirstAnswer({ projectIdentity, question, profile = null, graph = null, memoryEntries = [], sourceEvidence = [], provider = null, authoritativeProfile = null, repositoryObservation = null } = {}) {
  if (!projectIdentity?.identityDigest || typeof question !== 'string' || !question.trim()) throw new Error('QUESTION_CONTEXT_INVALID');
  const normalizedQuestion = question.trim().replace(/\s+/g, ' '), requestIdentity = digest({ schema: SCHEMA, projectIdentityDigest: projectIdentity.identityDigest, question: normalizedQuestion });
  const diagnostics = [], limitations = [], evidence = []; let normalizedProfile = null, normalizedGraph = null, memories = [];
  try {
    if (!authoritativeProfile || !isAuthoritativeProfile(authoritativeProfile)) throw new Error('QUESTION_TRUST_ANCHOR_UNAVAILABLE');
    validateProjectProfile(authoritativeProfile, projectIdentity);
    if (profile && digest(profile) !== digest(authoritativeProfile)) throw new Error('QUESTION_PROFILE_SUBSTITUTION');
    normalizedProfile = authoritativeProfile;
  } catch (error) { diagnostics.push(error.message === 'QUESTION_TRUST_ANCHOR_UNAVAILABLE' ? 'QUESTION_TRUST_ANCHOR_UNAVAILABLE' : 'QUESTION_PROFILE_INVALID'); }
  try { normalizedGraph = validateGraphEvidence(graph, projectIdentity, normalizedProfile); } catch { diagnostics.push('QUESTION_GRAPH_INVALID'); }
  try { memories = normalizeMemory(memoryEntries, projectIdentity); } catch { diagnostics.push('QUESTION_MEMORY_INVALID'); }
  const freshness = profileFreshness(normalizedProfile), kind = questionKind(normalizedQuestion);
  if (!normalizedProfile) diagnostics.push('QUESTION_PROFILE_UNAVAILABLE');
  if (freshness !== 'CURRENT') limitations.push(`Profile readiness is ${freshness}; claims are limited to explicitly observed evidence.`);
  if (!kind) diagnostics.push('QUESTION_UNSUPPORTED');
  if (normalizedProfile) evidence.push(citation('profile', normalizedProfile.integrityDigest, normalizedProfile.integrityDigest, freshness, projectIdentity.identityDigest, { profileRevision: normalizedProfile.profileRevision }));
  if (normalizedGraph && (kind === 'architecture' || kind === 'repository' || kind === 'convention')) {
    for (const node of normalizedGraph.nodes.slice().sort((a, b) => String(a.nodeId).localeCompare(String(b.nodeId))).slice(0, 24)) evidence.push(citation('graph-node', node.nodeId, normalizedGraph.graphId, normalizedGraph.completeness, projectIdentity.identityDigest, { path: node.path ?? null, type: node.type, qualifiedName: node.qualifiedName ?? null }));
    for (const relationship of normalizedGraph.relationships.slice().sort((a, b) => String(a.relationshipId).localeCompare(String(b.relationshipId))).slice(0, 24)) evidence.push(citation('graph-relationship', relationship.relationshipId, normalizedGraph.graphId, normalizedGraph.completeness, projectIdentity.identityDigest, { sourceNodeId: relationship.sourceNodeId, targetNodeId: relationship.targetNodeId, type: relationship.type, resolution: relationship.resolution }));
    if (normalizedGraph.completeness !== 'CURRENT') limitations.push('Architecture graph evidence is partial.');
  }
  if (kind === 'history' && normalizedProfile?.gitEvidence) evidence.push(citation('git', normalizedProfile.gitEvidence.evidenceDigest, normalizedProfile.gitEvidence.evidenceDigest, normalizedProfile.gitEvidence.status, projectIdentity.identityDigest, { head: normalizedProfile.gitEvidence.head, branchState: normalizedProfile.gitEvidence.branchState, relevantHistoryIdentity: normalizedProfile.gitEvidence.relevantHistoryIdentity }));
  if (kind === 'repository' || kind === 'convention' || kind === 'history') for (const item of sourceEvidence.slice().sort((a, b) => String(a.path ?? '').localeCompare(String(b.path ?? ''))).slice(0, 24)) { try { if (!item || item.projectIdentityDigest !== projectIdentity.identityDigest || item.provenance?.projectIdentityDigest && item.provenance.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('QUESTION_SOURCE_PROJECT_MISMATCH'); if (item.path && /(^|\/)(\.env|credentials?|secrets?|\.npmrc|id_rsa)(\/|$)/i.test(item.path)) continue; if (typeof item.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(item.sourceDigest) || item.content == null || !item.path) throw new Error('QUESTION_SOURCE_INVALID'); const expectedDigests = authoritativeProfile?.freshnessAssessment?.sourceContentDigests; if (repositoryObservation?.status !== 'CURRENT' || repositoryObservation.projectIdentityDigest !== projectIdentity.identityDigest || repositoryObservation.repositoryRoot !== projectIdentity.repositoryRoot || !expectedDigests || typeof expectedDigests !== 'object' || Array.isArray(expectedDigests) || expectedDigests[item.path] !== item.sourceDigest) throw new Error('QUESTION_SOURCE_RECORD_MISSING'); if (item.provenance?.snapshotId && authoritativeProfile?.graphSnapshotId && item.provenance.snapshotId !== authoritativeProfile.graphSnapshotId) throw new Error('QUESTION_SOURCE_REVISION_MISMATCH'); if (crypto.createHash('sha256').update(String(item.content)).digest('hex') !== item.sourceDigest) throw new Error('QUESTION_SOURCE_DIGEST_MISMATCH'); evidence.push(citation('source', item.path, item.sourceDigest, item.freshness ?? freshness, projectIdentity.identityDigest, { path: item.path })); } catch (error) { diagnostics.push(error.message === 'QUESTION_SOURCE_PROJECT_MISMATCH' ? 'QUESTION_SOURCE_PROJECT_MISMATCH' : 'QUESTION_SOURCE_INVALID'); } }
  for (const entry of memories.slice().sort((a, b) => String(a.memoryId).localeCompare(String(b.memoryId)))) evidence.push(citation('memory', entry.memoryId, entry.contextDigest ?? entry.contentDigest, entry.status === 'current' ? freshness : 'HISTORICAL', projectIdentity.identityDigest, { revision: entry.revision, subject: entry.subject, memoryStatus: entry.status, evidenceReferences: entry.evidenceReferences }));
  const subjects = new Map(); for (const entry of memories) if (entry.subject) subjects.set(entry.subject, [...(subjects.get(entry.subject) ?? []), entry.contentDigest]); const contradictory = [...subjects].filter(([, values]) => new Set(values).size > 1).map(([subject]) => subject);
  if (contradictory.length) { diagnostics.push('QUESTION_CONTRADICTORY_EVIDENCE'); limitations.push(`Conflicting memory observations remain unresolved for: ${contradictory.join(', ')}.`); }
  const fatalIntegrityFailure = diagnostics.some(diagnostic => FATAL_INTEGRITY_DIAGNOSTICS.has(diagnostic));
  const unavailable = fatalIntegrityFailure || diagnostics.includes('QUESTION_TRUST_ANCHOR_UNAVAILABLE') || diagnostics.includes('QUESTION_PROFILE_UNAVAILABLE') || diagnostics.includes('QUESTION_UNSUPPORTED') || !evidence.length;
  if (unavailable) return { schema: SCHEMA, version: 1, requestIdentity, projectIdentityDigest: projectIdentity.identityDigest, question: normalizedQuestion, kind, status: 'UNAVAILABLE', answer: null, evidence: [], confidence: 'NONE', freshness: 'UNAVAILABLE', diagnostics: [...new Set(diagnostics)], limitations: [...new Set(limitations)], provider: provider?.configured ? 'ADVISORY_NOT_USED' : 'DISABLED', answerDigest: digest({ requestIdentity, status: 'UNAVAILABLE', diagnostics }) };
  const confidence = contradictory.length || freshness !== 'CURRENT' || evidence.length < 2 ? 'LOW' : 'MEDIUM'; const answer = `Evidence-backed ${kind} question received. ${evidence.length} bound evidence item(s) are available; no unsupported conclusion is asserted.`;
  return { schema: SCHEMA, version: 1, requestIdentity, projectIdentityDigest: projectIdentity.identityDigest, question: normalizedQuestion, kind, status: 'ANSWERED', answer, evidence, confidence, freshness, diagnostics: [...new Set(diagnostics)], limitations: [...new Set(limitations)], provider: provider?.configured ? 'ADVISORY_NOT_USED' : 'DISABLED', answerDigest: digest({ requestIdentity, answer, evidence, confidence, freshness, diagnostics, limitations }) };
}

export const evidenceFirstQuestionContract = Object.freeze({ schema: SCHEMA, version: 1, statuses: ['ANSWERED', 'UNAVAILABLE'], confidence: ['NONE', 'LOW', 'MEDIUM'], providerPolicy: 'deterministic-evidence-first; provider advisory only' });
