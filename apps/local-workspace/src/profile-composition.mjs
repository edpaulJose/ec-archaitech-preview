import fs from 'node:fs/promises';
import path from 'node:path';
import { buildCurrentIntelligence, evaluateFreshness } from './freshness-orchestration.mjs';
import { discoverRepositoryManifest } from './repository-manifest.mjs';
import { collectGitEvidence } from './git-intelligence.mjs';
import { readStableBatch } from './stable-source-read.mjs';
import { readCurrentIndexSnapshot } from './index-snapshot.mjs';
import { readCurrentGraphSnapshot } from './knowledge-graph.mjs';
import { createProjectProfile, ProjectProfileStore } from './repository-profile.mjs';

const DIGEST = /^[a-f0-9]{64}$/;

function requireIdentity(value, projectIdentity, code) {
  if (!value || value.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error(code);
}

function evidenceRef(kind, identity) {
  return identity ? kind + ':' + identity : null;
}

export function buildProfileSnapshot({
  projectIdentity,
  manifest,
  manifestDigest,
  indexSnapshot,
  graphSnapshot,
  architecture,
  freshnessAssessment,
  gitEvidence,
  memoryReferences = [],
  profileRevision = 1,
  publicationMetadata = {},
} = {}) {
  if (!projectIdentity?.identityDigest || !projectIdentity.repositoryRoot) throw new Error('PROFILE_COMPOSITION_PROJECT_INVALID');
  if (!manifest || manifest.status !== 'COMPLETE' || !DIGEST.test(String(manifestDigest ?? ''))) throw new Error('PROFILE_COMPOSITION_MANIFEST_INCOMPLETE');
  requireIdentity(indexSnapshot, projectIdentity, 'PROFILE_COMPOSITION_INDEX_PROJECT_MISMATCH');
  requireIdentity(graphSnapshot, projectIdentity, 'PROFILE_COMPOSITION_GRAPH_PROJECT_MISMATCH');
  if (indexSnapshot.snapshotId !== graphSnapshot.indexSnapshotId) throw new Error('PROFILE_COMPOSITION_INDEX_GRAPH_MISMATCH');
  if (architecture && architecture.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('PROFILE_COMPOSITION_ARCHITECTURE_PROJECT_MISMATCH');
  if (architecture && architecture.graphSnapshotId !== graphSnapshot.graphId) throw new Error('PROFILE_COMPOSITION_ARCHITECTURE_GRAPH_MISMATCH');
  if (freshnessAssessment && freshnessAssessment.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('PROFILE_COMPOSITION_FRESHNESS_PROJECT_MISMATCH');
  if (!gitEvidence || gitEvidence.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('PROFILE_COMPOSITION_GIT_PROJECT_MISMATCH');
  const indexComplete = ['COMPLETE', 'CURRENT_VALID'].includes(indexSnapshot.completeness) || indexSnapshot.completeness === 'CURRENT';
  const graphComplete = graphSnapshot.completeness === 'CURRENT';
  const architectureComplete = architecture?.completeness !== false && architecture?.completeness !== 'PARTIAL';
  const freshnessCurrent = freshnessAssessment?.status === 'CURRENT';
  const complete = indexComplete && graphComplete && architectureComplete && freshnessCurrent && gitEvidence.status === 'CURRENT' && gitEvidence.completeness === 'COMPLETE';
  const sourceEvidenceReferences = [
    evidenceRef('manifest', manifestDigest),
    evidenceRef('index', indexSnapshot.snapshotId),
    evidenceRef('graph', graphSnapshot.graphId),
    evidenceRef('architecture', architecture?.overviewId),
    evidenceRef('freshness', freshnessAssessment?.scanIdentityDigest),
    evidenceRef('git', gitEvidence.evidenceDigest),
  ].filter(Boolean);
  return createProjectProfile({
    projectIdentity,
    profileRevision,
    sourceEvidenceReferences,
    gitEvidence,
    manifestDigest,
    indexSnapshotId: indexSnapshot.snapshotId,
    graphSnapshotId: graphSnapshot.graphId,
    architectureDigest: architecture?.overviewId ?? null,
    memoryReferences,
    freshnessAssessment,
    completeness: complete ? 'COMPLETE' : 'PARTIAL',
    readiness: complete ? 'CURRENT' : 'PARTIAL',
    publicationMetadata,
  });
}

export async function publishProfileSnapshot({ dataDirectory, projectIdentity, profile } = {}) {
  if (!dataDirectory || !projectIdentity?.identityDigest || !profile) throw new Error('PROFILE_COMPOSITION_INPUT_INVALID');
  const store = new ProjectProfileStore(dataDirectory, projectIdentity);
  return store.publish(profile);
}

export async function readPublishedProfile({ dataDirectory, projectIdentity } = {}) {
  const store = new ProjectProfileStore(dataDirectory, projectIdentity);
  return store.readCurrent();
}

// A refresh coordinates the existing publishers; reads never publish or repair.
const refreshing = new Set();
export async function inspectRepositoryUnderstanding({ dataDirectory, projectIdentity }, { duringRefresh = false } = {}) {
  try {
    if (!duringRefresh) {
      const lock = await fs.lstat(path.join(dataDirectory, 'profiles', projectIdentity.identityDigest, 'UNDERSTANDING.lock')).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (lock) return { status: 'CONFLICT', diagnostics: ['UNDERSTANDING_REFRESH_OR_RECOVERY_REQUIRED'] };
    }
    const stored = await readPublishedProfile({ dataDirectory, projectIdentity });
    if (!stored.profile) return { status: ['NO_PROFILE', 'UNAVAILABLE'].includes(stored.status) ? 'UNAVAILABLE' : 'CONFLICT', diagnostics: stored.diagnostics ?? ['PROFILE_UNAVAILABLE'] };
    const profile = stored.profile;
    if (profile.readiness !== 'CURRENT') return { status: profile.readiness, profile, diagnostics: ['PROFILE_NOT_COMPLETE'] };
    const [index, graph, manifest, git] = await Promise.all([
      readCurrentIndexSnapshot({ dataDirectory, projectIdentity }), readCurrentGraphSnapshot({ dataDirectory, projectIdentity }),
      discoverRepositoryManifest({ projectIdentity, repositoryRoot: projectIdentity.repositoryRoot }), collectGitEvidence({ projectIdentity }),
    ]);
    if (!index.snapshot || !graph.graph || profile.indexSnapshotId !== index.snapshot.snapshotId ||
        profile.graphSnapshotId !== graph.graph.graphId || graph.graph.indexSnapshotId !== index.snapshot.snapshotId)
      return { status: 'CONFLICT', profile, diagnostics: ['PROFILE_INDEX_GRAPH_CONFLICT'] };
    if (manifest.status !== 'COMPLETE' || !git.gitEvidence) return { status: 'UNAVAILABLE', profile, diagnostics: ['REPOSITORY_OBSERVATION_INCOMPLETE'] };
    const reads = await readStableBatch({ manifest: manifest.manifest, manifestDigest: manifest.manifestDigest, projectIdentity });
    if (!reads.complete) return { status: 'PARTIAL', profile, diagnostics: ['SOURCE_READ_INCOMPLETE'] };
    const digests = Object.fromEntries(reads.results.filter(item => item.status === 'STABLE').map(item => [item.path, item.contentSha256]));
    const evaluated = await evaluateFreshness({ projectIdentity, repositoryRoot: projectIdentity.repositoryRoot,
      expectedManifestDigest: profile.manifestDigest, expectedSourceDigests: profile.freshnessAssessment?.sourceContentDigests ?? {}, currentSourceDigests: digests,
      indexSnapshot: index.snapshot, indexSnapshotId: profile.indexSnapshotId, graphSnapshot: graph.graph, graphSnapshotId: profile.graphSnapshotId,
      parserPolicyVersion: 'verified-parser-input-1', graphSchemaVersion: 1, retrievalPolicyVersion: 'context-retrieval-1' });
    const gitCurrent = ['head', 'branchState', 'relevantHistoryIdentity'].every(key => profile.gitEvidence[key] === git.gitEvidence[key]) && profile.policyVersions.git === git.gitEvidence.policyVersion;
    return { status: gitCurrent ? evaluated.status : 'STALE', profile,
      diagnostics: gitCurrent ? evaluated.diagnostics : ['GIT_REPOSITORY_CHANGED'] };
  } catch { return { status: 'CONFLICT', diagnostics: ['REPOSITORY_UNDERSTANDING_INVALID'] }; }
}

export async function refreshRepositoryUnderstanding({ dataDirectory, projectIdentity }) {
  const key = dataDirectory + ':' + projectIdentity.identityDigest;
  if (refreshing.has(key)) return { status: 'CONFLICT', diagnostics: ['PROFILE_REFRESH_BUSY'] };
  refreshing.add(key);
  let lock;
  const directory = path.join(dataDirectory, 'profiles', projectIdentity.identityDigest);
  const lockPath = path.join(directory, 'UNDERSTANDING.lock');
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    try { lock = await fs.open(lockPath, 'wx', 0o600); } catch (error) {
      if (error.code === 'EEXIST') return { status: 'CONFLICT', diagnostics: ['PROFILE_REFRESH_BUSY_OR_RECOVERY_REQUIRED'] };
      throw error;
    }
    const previous = await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity }, { duringRefresh: true });
    if (previous.status === 'CURRENT') return { status: 'CURRENT', profileDigest: previous.profile.integrityDigest, idempotent: true, diagnostics: [] };
    const bundle = await buildCurrentIntelligence({ dataDirectory, projectIdentity });
    if (bundle.status !== 'CURRENT') return { status: bundle.status, diagnostics: bundle.diagnostics ?? ['UNDERSTANDING_INCOMPLETE'] };
    const manifest = await discoverRepositoryManifest({ projectIdentity, repositoryRoot: projectIdentity.repositoryRoot });
    const git = await collectGitEvidence({ projectIdentity });
    if (manifest.status !== 'COMPLETE' || manifest.manifestDigest !== bundle.expectedManifestDigest || !git.gitEvidence)
      return { status: 'STALE', diagnostics: ['REPOSITORY_CHANGED_DURING_UNDERSTANDING'] };
    const profile = buildProfileSnapshot({ projectIdentity, manifest: manifest.manifest, manifestDigest: manifest.manifestDigest,
      indexSnapshot: bundle.indexSnapshot, graphSnapshot: bundle.graphSnapshot, freshnessAssessment: bundle.freshness,
      gitEvidence: git.gitEvidence, profileRevision: (previous.profile?.profileRevision ?? 0) + 1 });
    // Revalidate exact source bytes and Git state immediately before publication.
    const reads = await readStableBatch({ manifest: manifest.manifest, manifestDigest: manifest.manifestDigest, projectIdentity });
    const observed = Object.fromEntries(reads.results.filter(item => item.status === 'STABLE').map(item => [item.path, item.contentSha256]));
    const again = await collectGitEvidence({ projectIdentity });
    if (!reads.complete || JSON.stringify(Object.entries(observed).sort()) !== JSON.stringify(Object.entries(bundle.sourceContentDigests).sort()) ||
        !again.gitEvidence || ['head', 'branchState', 'relevantHistoryIdentity', 'outputDigest', 'policyVersion'].some(key => again.gitEvidence[key] !== git.gitEvidence[key]))
      return { status: 'STALE', diagnostics: ['REPOSITORY_CHANGED_BEFORE_PUBLICATION'] };
    await publishProfileSnapshot({ dataDirectory, projectIdentity, profile });
    const result = await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity }, { duringRefresh: true });
    return { status: result.status, profileDigest: result.profile?.integrityDigest ?? null, diagnostics: result.diagnostics, idempotent: false };
  } catch { return { status: 'CONFLICT', diagnostics: ['UNDERSTANDING_PUBLICATION_FAILED'] }; }
  finally { if (lock) { await lock.close(); await fs.unlink(lockPath); } refreshing.delete(key); }
}
