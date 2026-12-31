import { analyzeChangeImpact } from './change-impact.mjs';
import { understandArchitecture } from './architecture-understanding.mjs';
import { createRetrievalRequest, retrieveContext } from './context-retrieval.mjs';

const OBJECTIVES = new Set(['UNDERSTAND', 'INVESTIGATE', 'PLAN', 'IMPLEMENT', 'VERIFY', 'CHANGE_IMPACT']);

export function prepareAgentIntelligence({ projectIdentity, graph, indexSnapshotId, objective, objectiveType = 'UNDERSTAND', changedNodeIds = [], sourceEvidence = [], byteBudget = 32_000, maxDepth = 3, maxWork = 5000, tokenizer = null, freshnessEvaluation = null } = {}) {
  if (!projectIdentity?.identityDigest || !graph?.graphId || !indexSnapshotId || !OBJECTIVES.has(objectiveType)) throw new Error('AGENT_INTELLIGENCE_INPUT_INVALID');
  const request = createRetrievalRequest({ projectIdentity, graphSnapshotId: graph.graphId, indexSnapshotId, objective, objectiveType, changedNodeIds, byteBudget, maxDepth, maxWork });
  const retrieval = retrieveContext({ request, projectIdentity, graph, sourceEvidence, tokenizer });
  const architecture = understandArchitecture({ graph, projectIdentity, graphSnapshotId: graph.graphId, maxObservations: Math.min(500, request.maxWork) });
  const impact = changedNodeIds.length ? analyzeChangeImpact({ graph, projectIdentity, graphSnapshotId: graph.graphId, changes: changedNodeIds.map(nodeId => ({ nodeId, changeType: 'MODIFY' })), maxDepth, maxWork, maxResults: 200 }) : null;
  // Retrieval ranks symbols, modules and file nodes independently. Context
  // delivery is file-oriented, so collapse those candidates deterministically
  // while retaining the highest-ranked (first) evidence for each path.
  const files = [...new Map(retrieval.selectedEvidence.filter(item => item.path).map(item => [item.path, { path: item.path, content: item.content, provenance: item.provenance, evidenceId: item.evidenceId }])).values()];
  return Object.freeze({ projectIdentityDigest: projectIdentity.identityDigest, graphSnapshotId: graph.graphId, indexSnapshotId, objective, objectiveType, retrieval, architecture, impact, freshness: freshnessEvaluation, context: { files, relationships: graph.relationships, selection: { omittedRelevant: retrieval.omittedEvidence, mandatoryEvidenceExcluded: retrieval.mandatoryEvidenceExcluded, complete: retrieval.complete, diagnostics: retrieval.diagnostics, freshness: freshnessEvaluation?.status ?? 'UNVERIFIED' }, intelligence: { architectureId: architecture.overviewId, impactId: impact?.impactId ?? null, retrievalId: retrieval.retrievalId, freshnessStatus: freshnessEvaluation?.status ?? 'UNVERIFIED' } } });
}
