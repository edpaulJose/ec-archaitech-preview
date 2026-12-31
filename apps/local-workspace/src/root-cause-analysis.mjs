import { createClaim, createStageResult, registerRuntimeStage } from './runtime-contracts.mjs';

export const FINDING_STATUSES = Object.freeze(['confirmed', 'strongly-supported', 'plausible', 'unverified', 'rejected']);

const unique = values => [...new Set((values ?? []).map(String).filter(Boolean))];
const contextPaths = context => new Set((context?.files ?? []).map(file => file.path).filter(Boolean));

export function createRootCauseFinding({ id, problemStatement, proposedCause, provenance = 'inferred', supportingEvidence = [], counterevidence = [], confidence = 'low', affectedComponents = [], relatedRequirements = [], alternativeExplanations = [], missingInformation = [], recommendedVerification = [], status = 'unverified' }) {
  if (!id || !problemStatement || !proposedCause) throw new Error('ROOT_CAUSE_FINDING_INVALID');
  if (!FINDING_STATUSES.includes(status)) throw new Error('ROOT_CAUSE_STATUS_INVALID');
  const finding = { findingId: String(id), problemStatement: String(problemStatement), proposedCause: String(proposedCause), provenance, supportingEvidence: unique(supportingEvidence), counterevidence: unique(counterevidence), confidence: String(confidence), affectedComponents: unique(affectedComponents), relatedRequirements: unique(relatedRequirements), alternativeExplanations: unique(alternativeExplanations), missingInformation: unique(missingInformation), recommendedVerification: unique(recommendedVerification), status };
  if (status === 'confirmed' && (provenance !== 'observed' || finding.supportingEvidence.length < 2 || finding.recommendedVerification.length === 0)) throw new Error('ROOT_CAUSE_CONFIRMATION_UNSUPPORTED');
  return finding;
}

function validateFinding(finding, availablePaths) {
  if (!FINDING_STATUSES.includes(finding.status)) throw new Error('ROOT_CAUSE_STATUS_INVALID');
  const references = [...finding.supportingEvidence, ...finding.counterevidence];
  if (references.some(reference => !reference.startsWith('user:') && !reference.startsWith('context:') && !availablePaths.has(reference))) throw new Error('ROOT_CAUSE_EVIDENCE_REFERENCE_INVALID');
  if (finding.status === 'confirmed' && (finding.provenance !== 'observed' || finding.supportingEvidence.length < 2 || finding.recommendedVerification.length === 0)) throw new Error('ROOT_CAUSE_CONFIRMATION_UNSUPPORTED');
  if (finding.status !== 'unverified' && finding.supportingEvidence.length === 0 && finding.status !== 'rejected') throw new Error('ROOT_CAUSE_EVIDENCE_REQUIRED');
  return finding;
}

function localHypotheses({ objective, context, requirements }) {
  const paths = [...contextPaths(context)];
  const lowered = String(objective).toLowerCase();
  const findings = [];
  const authPaths = paths.filter(file => /auth|session|login|credential|permission/i.test(file));
  const servicePaths = paths.filter(file => /api|service|repository|handler|route|error/i.test(file));
  if (/(auth|login|session|credential|permission|security)/i.test(lowered) && authPaths.length) {
    findings.push(createRootCauseFinding({ id: 'cause-auth-boundary', problemStatement: objective, proposedCause: `The relevant behavior is concentrated in the observed authentication-related components (${authPaths.join(', ')}).`, provenance: 'inferred', supportingEvidence: authPaths, confidence: 'medium', affectedComponents: authPaths, relatedRequirements: requirements?.functionalRequirements ?? [], alternativeExplanations: ['The defect may originate in an unselected caller or configuration path.'], missingInformation: ['Runtime request/response evidence', 'Tests covering the failing path'], recommendedVerification: ['Trace the failing request through each referenced component', 'Run the relevant authentication tests'], status: 'plausible' }));
  } else if (/(error|failure|bug|crash|exception|latency|performance)/i.test(lowered) && servicePaths.length) {
    findings.push(createRootCauseFinding({ id: 'cause-service-boundary', problemStatement: objective, proposedCause: `The bounded context shows service or API components that may participate in the reported behavior (${servicePaths.join(', ')}).`, provenance: 'inferred', supportingEvidence: servicePaths, confidence: 'low', affectedComponents: servicePaths, relatedRequirements: requirements?.functionalRequirements ?? [], alternativeExplanations: ['The issue may be caused by an external dependency or runtime configuration not present in context.'], missingInformation: ['Failure reproduction and runtime logs'], recommendedVerification: ['Reproduce the problem and correlate the failing path with the referenced modules'], status: 'plausible' }));
  }
  if (!findings.length) findings.push(createRootCauseFinding({ id: 'cause-unresolved', problemStatement: objective, proposedCause: 'No root cause can be established from the supplied bounded context.', provenance: 'unverified', confidence: 'low', alternativeExplanations: ['The cause may be outside the selected repository files.', 'The objective may describe a symptom rather than a reproducible problem.'], missingInformation: ['A reproducible failure or measurable symptom', 'Relevant source, test, configuration, and runtime evidence'], recommendedVerification: ['Provide a reproduction and expand context around the failing component'], status: 'unverified' }));
  return findings;
}

function validateProviderFindings(providerResult, availablePaths) {
  if (!providerResult || !Array.isArray(providerResult.findings)) throw new Error('ROOT_CAUSE_PROVIDER_RESPONSE_INVALID');
  return providerResult.findings.map((finding, index) => validateFinding(createRootCauseFinding({ ...finding, id: finding.findingId ?? `provider-${index + 1}` }), availablePaths));
}

export async function investigateRootCause({ binding, objective, requirements = {}, context = {}, claims = [], memory = [], investigationScope = {}, intelligenceProvider = null }) {
  const paths = contextPaths(context);
  if (!paths.size) return createStageResult({ stageId: 'root-cause-analysis', status: 'insufficient-context', ...binding, claims: [], output: { schema: 'EC-ARCHAITECT-ROOT-CAUSE-INVESTIGATION-V1', problemStatement: objective, findings: [], investigationQuestions: ['Which component reproduces the reported problem?'], conclusion: 'Investigation cannot proceed without bounded repository evidence.', coverage: { files: 0, omittedRelevantFiles: context.selection?.omittedRelevant ?? [] } }, missingInformation: ['Bounded repository source context'], warnings: ['No repository files were available for investigation.'] });
  let findings;
  if (intelligenceProvider) {
    if (typeof intelligenceProvider.analyzeRootCause !== 'function') throw new Error('ROOT_CAUSE_PROVIDER_INVALID');
    findings = validateProviderFindings(await intelligenceProvider.analyzeRootCause({ objective, requirements, context, claims, investigationScope }), paths);
  } else findings = localHypotheses({ objective, context, requirements });
  const unresolved = findings.filter(finding => ['plausible', 'unverified'].includes(finding.status));
  const output = {
    schema: 'EC-ARCHAITECT-ROOT-CAUSE-INVESTIGATION-V1', problemStatement: objective, relatedMemory: memory.map(item => ({ memoryId: item.memoryId, freshness: item.freshness ?? item.status, memoryAuthority: item.memoryAuthority ?? 'non-authoritative' })),
    investigationScope, relevantComponents: [...new Set(findings.flatMap(finding => finding.affectedComponents))].sort(),
    investigationQuestions: ['Which observed component reproduces the reported behavior?', 'What evidence would distinguish the leading cause from alternatives?'],
    findings, conclusion: unresolved.length ? 'Potential causes were identified, but no root cause is confirmed; additional verification is required.' : 'The investigation produced findings that satisfy the supplied evidence threshold.',
    coverage: { files: paths.size, omittedRelevantFiles: context.selection?.omittedRelevant ?? [] },
  };
  const resultClaims = findings.map(finding => createClaim({ id: `root-cause.${finding.findingId}`, description: finding.proposedCause, provenance: finding.provenance, evidence: finding.supportingEvidence, confidence: finding.confidence, counterevidence: finding.counterevidence, missingInformation: finding.missingInformation, recommendedVerification: finding.recommendedVerification }));
  return createStageResult({ stageId: 'root-cause-analysis', status: 'completed', ...binding, claims: resultClaims, output, missingInformation: unresolved.flatMap(finding => finding.missingInformation) });
}

export function registerRootCauseAnalysisStage(registry, { intelligenceProvider = null } = {}) {
  return registerRuntimeStage(registry, {
    stageId: 'root-cause-analysis',
    validateInput: request => typeof request.objective === 'string' && request.objective.trim().length > 0,
    run: ({ request, binding, priorResults }) => {
      const requirementResult = priorResults.find(result => result.stageId === 'requirement-interpretation');
      return investigateRootCause({ binding, objective: request.objective, requirements: requirementResult?.output ?? {}, context: request.context, claims: priorResults.flatMap(result => result.claims ?? []), memory: request.memory, investigationScope: request.input?.investigationScope ?? {}, intelligenceProvider });
    },
  });
}
