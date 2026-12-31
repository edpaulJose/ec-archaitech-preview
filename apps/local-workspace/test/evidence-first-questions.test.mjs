import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createGitEvidence, createProjectProfile, ProjectProfileStore } from '../src/repository-profile.mjs';
import { createMemoryEntry, EngineeringMemoryStore } from '../src/engineering-memory.mjs';
import { composeEvidenceFirstAnswer as composeRaw } from '../src/evidence-first-questions.mjs';
import { answerProjectQuestion, streamAssistantQuestion } from '../src/assistant.mjs';

const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
const sha256 = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
const sourceRecord = (identity, filePath, content = `content:${filePath}`, snapshotId = null) => ({ path: filePath, content, sourceDigest: crypto.createHash('sha256').update(content).digest('hex'), projectIdentityDigest: identity.identityDigest, evidenceId: `source:${filePath}`, provenance: { projectIdentityDigest: identity.identityDigest, snapshotId } });
const composeEvidenceFirstAnswer = options => composeRaw({ ...options, authoritativeProfile: options.authoritativeProfile ?? options.profile });
import crypto from 'node:crypto';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p5-')), data = path.join(root, 'data');
  const identity = await createProjectIdentity({ id: 'p5', name: 'P5', repositoryPath: root });
  const git = createGitEvidence({ projectIdentity: identity, repositoryIdentity: 'p5', isRepository: true, head: 'a'.repeat(40), branchState: 'main', relevantHistoryIdentity: 'b'.repeat(64), completeness: 'COMPLETE', status: 'CURRENT' });
  const logicalGraph = { schema: 'EC-ARCHAITECT-KNOWLEDGE-GRAPH-V1', version: 1, projectIdentityDigest: identity.identityDigest, projectId: identity.projectId, indexSnapshotId: 'd'.repeat(64), indexSnapshotDigest: 'd'.repeat(64), graphSchemaVersion: 1, nodes: [{ nodeId: 'file:readme', type: 'FILE', path: 'README.md', qualifiedName: 'README', projectIdentityDigest: identity.identityDigest }], relationships: [], completeness: 'CURRENT', diagnostics: [] };
  const graph = { ...logicalGraph, graphId: sha256(logicalGraph) };
  const profile = createProjectProfile({ projectIdentity: identity, gitEvidence: git, manifestDigest: 'c'.repeat(64), indexSnapshotId: 'd'.repeat(64), graphSnapshotId: graph.graphId, architectureDigest: 'f'.repeat(64), memoryReferences: ['memory:one'], freshnessAssessment: { projectIdentityDigest: identity.identityDigest, scanIdentityDigest: 'b'.repeat(64), sourceContentDigests: { 'README.md': crypto.createHash('sha256').update('content:README.md').digest('hex') }, status: 'CURRENT' }, completeness: 'COMPLETE', readiness: 'CURRENT' });
  const store = new ProjectProfileStore(data, identity); await store.publish(profile); const authoritativeProfile = (await store.readCurrent()).profile;
  t.after(() => fs.rm(root, { recursive: true, force: true })); return { root, data, identity, profile: authoritativeProfile, authoritativeProfile, graph };
}

test('answers repository and architecture questions from current evidence without a provider', async t => {
  const f = await fixture(t); const result = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: f.profile, graph: f.graph, repositoryObservation: { status: 'CURRENT', projectIdentityDigest: f.identity.identityDigest, repositoryRoot: f.identity.repositoryRoot }, sourceEvidence: [sourceRecord(f.identity, 'README.md', 'content:README.md', f.graph.graphId)] });
  assert.equal(result.status, 'ANSWERED'); assert.equal(result.provider, 'DISABLED'); assert(result.evidence.some(item => item.kind === 'profile')); assert(result.evidence.some(item => item.kind === 'source')); assert.equal(result.freshness, 'CURRENT');
  const architecture = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'What architecture relationships exist?', profile: f.profile, graph: f.graph }); assert.equal(architecture.status, 'ANSWERED'); assert(architecture.evidence.some(item => item.kind === 'graph-node'));
});

test('retrieves historical memory and labels it without presenting it as current', async t => {
  const f = await fixture(t); const memory = createMemoryEntry({ projectIdentity: f.identity, category: 'architecture', subject: 'boundary', content: 'Historical observation', provenance: 'observed', status: 'historical', contextDigest: f.profile.integrityDigest, scanIdentityDigest: f.profile.freshnessIdentity }); await new EngineeringMemoryStore(f.data, f.identity).append(memory); const entries = await new EngineeringMemoryStore(f.data, f.identity).read(); const result = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'What architecture convention was recorded?', profile: f.profile, memoryEntries: entries }); assert.equal(result.status, 'ANSWERED'); assert.equal(result.evidence.find(item => item.kind === 'memory').freshness, 'HISTORICAL');
});

test('reports stale, partial and unavailable evidence explicitly', async t => {
  const f = await fixture(t); const staleGit = createGitEvidence({ projectIdentity: f.identity, repositoryIdentity: 'p5', isRepository: true, head: 'a'.repeat(40), branchState: 'main', relevantHistoryIdentity: 'b'.repeat(64), completeness: 'COMPLETE', status: 'CURRENT' }); const stale = createProjectProfile({ projectIdentity: f.identity, gitEvidence: staleGit, manifestDigest: f.profile.manifestDigest, indexSnapshotId: f.profile.indexSnapshotId, graphSnapshotId: f.profile.graphSnapshotId, architectureDigest: f.profile.architectureDigest, memoryReferences: f.profile.memoryReferences, freshnessAssessment: f.profile.freshnessAssessment, completeness: 'PARTIAL', readiness: 'STALE' }); const staleStore = new ProjectProfileStore(f.data, f.identity); await staleStore.publish(stale); const persistedStale = (await staleStore.readCurrent()).profile; const staleResult = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: persistedStale, graph: f.graph }); assert.equal(staleResult.status, 'ANSWERED'); assert.equal(staleResult.freshness, 'STALE'); assert.equal(staleResult.confidence, 'LOW'); assert(staleResult.limitations.length > 0); const unavailable = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which repository files exist?' }); assert.equal(unavailable.status, 'UNAVAILABLE'); assert.equal(unavailable.confidence, 'NONE'); const unsupported = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'What is the meaning of life?', profile: f.profile }); assert.equal(unsupported.status, 'UNAVAILABLE'); assert(unsupported.diagnostics.includes('QUESTION_UNSUPPORTED'));
});

test('fails closed for missing, contradictory, cross-project and tampered evidence', async t => {
  const f = await fixture(t), otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-p5-other-')), other = await createProjectIdentity({ id: 'other', name: 'Other', repositoryPath: otherRoot }); t.after(() => fs.rm(otherRoot, { recursive: true, force: true })); const foreign = createMemoryEntry({ projectIdentity: other, category: 'risk', subject: 'x', content: 'foreign', provenance: 'observed' }); const foreignResult = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'What repository dependency exists?', profile: f.profile, memoryEntries: [foreign] }); assert.equal(foreignResult.status, 'UNAVAILABLE'); assert.equal(foreignResult.evidence.length, 0); assert(foreignResult.diagnostics.includes('QUESTION_MEMORY_INVALID')); const invalidGraph = { ...f.graph, projectIdentityDigest: other.identityDigest }; const invalidGraphResult = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'What architecture relationship exists?', profile: f.profile, graph: invalidGraph }); assert.equal(invalidGraphResult.status, 'UNAVAILABLE'); assert.equal(invalidGraphResult.evidence.length, 0); assert(invalidGraphResult.diagnostics.includes('QUESTION_GRAPH_INVALID')); const tampered = { ...f.profile, manifestDigest: '0'.repeat(64) }; const result = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: tampered, authoritativeProfile: f.profile, graph: f.graph }); assert.equal(result.status, 'UNAVAILABLE'); assert(result.diagnostics.includes('QUESTION_PROFILE_INVALID')); const a = createMemoryEntry({ projectIdentity: f.identity, category: 'risk', subject: 'same', content: 'one', provenance: 'observed' }); const b = createMemoryEntry({ projectIdentity: f.identity, category: 'risk', subject: 'same', content: 'two', provenance: 'observed' }); const contradictory = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'What repository risk exists?', profile: f.profile, memoryEntries: [a, b] }); assert(contradictory.diagnostics.includes('QUESTION_CONTRADICTORY_EVIDENCE')); assert.equal(contradictory.confidence, 'LOW');
});

test('valid profile with optional evidence unavailable remains an explicit bounded answer', async t => {
  const f = await fixture(t); const result = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: f.profile, graph: null, memoryEntries: [] }); assert.equal(result.status, 'ANSWERED'); assert(result.evidence.some(item => item.kind === 'profile')); assert.equal(result.diagnostics.length, 0);
});

test('mixed invalid evidence is fatal and cannot fall back to profile-only output', async t => {
  const f = await fixture(t); const valid = createMemoryEntry({ projectIdentity: f.identity, category: 'architecture', subject: 'valid', content: 'valid', provenance: 'observed' }); const tampered = { ...valid, content: 'tampered' }; const result = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'What architecture relationship exists?', profile: f.profile, graph: f.graph, memoryEntries: [tampered] }); assert.equal(result.status, 'UNAVAILABLE'); assert.equal(result.answer, null); assert.equal(result.evidence.length, 0); assert(result.diagnostics.includes('QUESTION_MEMORY_INVALID'));
});

test('rejects graph digest, node, and snapshot substitution', async t => {
  const f = await fixture(t); for (const graph of [{ ...f.graph, graphId: 'a'.repeat(64) }, { ...f.graph, nodes: [{ ...f.graph.nodes[0], path: 'substituted.js' }] }, { ...f.graph, graphId: 'b'.repeat(64), nodes: [{ ...f.graph.nodes[0], path: 'substituted.js' }] }]) { const result = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'What architecture relationship exists?', profile: f.profile, graph }); assert.equal(result.status, 'UNAVAILABLE'); assert.equal(result.evidence.length, 0); assert(result.diagnostics.includes('QUESTION_GRAPH_INVALID')); }
});

test('rejects forged source digest and missing authoritative source reference', async t => {
  const f = await fixture(t); const forged = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: f.profile, sourceEvidence: [{ path: 'README.md', content: 'actual', sourceDigest: '0'.repeat(64), projectIdentityDigest: f.identity.identityDigest, evidenceId: 'source:README.md' }] }); assert.equal(forged.status, 'UNAVAILABLE'); assert.equal(forged.evidence.length, 0); assert(forged.diagnostics.includes('QUESTION_SOURCE_INVALID')); const fabricated = sourceRecord(f.identity, 'not-in-snapshot.js'); const fabricatedResult = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: f.profile, sourceEvidence: [fabricated] }); assert.equal(fabricatedResult.status, 'UNAVAILABLE'); assert(fabricatedResult.diagnostics.includes('QUESTION_SOURCE_INVALID')); const missing = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: f.profile, sourceEvidence: [{ path: 'README.md', sourceDigest: '1'.repeat(64), projectIdentityDigest: f.identity.identityDigest }] }); assert.equal(missing.status, 'UNAVAILABLE'); assert(missing.diagnostics.includes('QUESTION_SOURCE_INVALID'));
});

test('rejects a self-consistent but unpersisted profile trust anchor', async t => {
  const f = await fixture(t); const forged = { ...f.profile, freshnessAssessment: { ...f.profile.freshnessAssessment, sourceContentDigests: { 'fabricated.js': '0'.repeat(64) } } }; const result = composeRaw({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: forged, authoritativeProfile: forged }); assert.equal(result.status, 'UNAVAILABLE'); assert(result.diagnostics.includes('QUESTION_TRUST_ANCHOR_UNAVAILABLE'));
});

test('rejects cloned and post-registration modified authority objects', async t => {
  const f = await fixture(t);
  const cloned = { ...f.profile };
  const cloneResult = composeRaw({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: cloned, authoritativeProfile: cloned });
  assert.equal(cloneResult.status, 'UNAVAILABLE');
  assert(cloneResult.diagnostics.includes('QUESTION_TRUST_ANCHOR_UNAVAILABLE'));
  const modified = f.profile;
  modified.memoryReferences = ['forged-memory'];
  const modifiedResult = composeRaw({ projectIdentity: f.identity, question: 'Which repository files exist?', profile: modified, authoritativeProfile: modified });
  assert.equal(modifiedResult.status, 'UNAVAILABLE');
  assert(modifiedResult.diagnostics.includes('QUESTION_PROFILE_INVALID'));
});

test('streaming ASK emits only the fail-closed unavailable outcome', async t => {
  const f = await fixture(t), events = []; const invalidGraph = { ...f.graph, projectIdentityDigest: '0'.repeat(64) }; const result = await streamAssistantQuestion({ mode: 'ASK', question: 'What architecture relationship exists?', project: { repositoryPath: f.root }, provider: { available: false, configured: false }, evidence: { projectIdentity: f.identity, profile: f.profile, authoritativeProfile: f.profile, graph: invalidGraph }, onEvent: event => events.push(event) }); assert.equal(result.status, 'UNAVAILABLE'); assert.equal(events.length, 1); assert.equal(events[0].type, 'unavailable'); assert.equal(events[0].answer, ''); assert(events[0].diagnostics.includes('QUESTION_GRAPH_INVALID'));
});

test('answer identity and citations are deterministic and bounded', async t => {
  const f = await fixture(t); const source = Array.from({ length: 40 }, (_, i) => sourceRecord(f.identity, `src/${String(i).padStart(2, '0')}.js`)); const first = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which source files exist?', profile: f.profile, graph: f.graph, sourceEvidence: source }); const second = composeEvidenceFirstAnswer({ projectIdentity: f.identity, question: 'Which source files exist?', profile: f.profile, graph: f.graph, sourceEvidence: source.slice().reverse() }); assert.equal(first.requestIdentity, second.requestIdentity); assert.equal(first.answerDigest, second.answerDigest); assert(first.evidence.length <= 26); assert(first.evidence.every(item => item.projectIdentityDigest === f.identity.identityDigest));
});

test('assistant ASK uses deterministic evidence path when provider is unavailable', async t => {
  const f = await fixture(t); const result = await answerProjectQuestion({ mode: 'ASK', question: 'Which repository files exist?', project: { repositoryPath: f.root }, provider: { available: false, configured: false }, evidence: { projectIdentity: f.identity, profile: f.profile, authoritativeProfile: f.profile, graph: f.graph } }); assert.equal(result.status, 'ANSWERED'); assert.equal(result.provider, 'DISABLED'); assert.equal(result.changesApplied, undefined);
});

test('profile module exposes no public authority-granting marker', async () => {
  const module = await import('../src/repository-profile.mjs');
  assert.equal('markAuthoritativeProfile' in module, false);
  assert.equal('registerAuthoritativeProfile' in module, false);
});
