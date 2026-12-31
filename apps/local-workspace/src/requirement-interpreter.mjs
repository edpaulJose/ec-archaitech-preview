import { createClaim, createStageResult } from './runtime-contracts.mjs';
import { registerRuntimeStage } from './runtime-contracts.mjs';

const VAGUE_TERMS = /\b(improve|better|optimi[sz]e|fix|enhance|robust|scalable|support)\b/i;
const NON_FUNCTIONAL = [
  ['security', /\b(secur|privacy|credential|authorization|authentication)\w*/i],
  ['performance', /\b(performance|latency|throughput|fast|responsive|speed)\b/i],
  ['reliability', /\b(reliable|availability|resilient|fault[- ]tolerant|durable)\b/i],
  ['usability', /\b(accessible|usability|user[- ]friendly|responsive)\b/i],
  ['maintainability', /\b(maintainable|readable|refactor|technical debt)\b/i],
];

function splitSentences(value) { return String(value).split(/(?<=[.!?])\s+|\n+/).map(item => item.trim()).filter(Boolean); }
function normalizeObjective(value) { return String(value).trim().replace(/\s+/g, ' '); }
function unique(values) { return [...new Set(values.map(value => String(value).trim()).filter(Boolean))]; }

function clarify(question, reason, relatedRequirement, expectedInformation, impact) { return { question, reason, relatedRequirement, expectedInformation, impact }; }

export function interpretObjective({ objective, context = {}, scan = null, memory = [] }) {
  if (typeof objective !== 'string' || !objective.trim()) throw new Error('REQUIREMENT_OBJECTIVE_EMPTY');
  const originalObjective = objective;
  const normalizedObjective = normalizeObjective(objective);
  const sentences = splitSentences(originalObjective);
  const functionalRequirements = unique(sentences.filter(sentence => /\b(must|should|shall|need to|needs to|required|allow|add|implement|create|remove|prevent|preserve|ensure)\b/i.test(sentence)));
  const nonFunctionalRequirements = unique(NON_FUNCTIONAL.filter(([, pattern]) => pattern.test(originalObjective)).map(([name]) => name));
  const technicalConstraints = unique(sentences.filter(sentence => /\b(must|only|without|using|on |within |compatible|preserve|do not|never)\b/i.test(sentence)));
  const explicitExclusions = unique(sentences.filter(sentence => /\b(do not|don't|must not|not authorized|without|exclude|never|defer)\b/i.test(sentence)));
  const outcomeMatch = originalObjective.match(/\b(?:so that|so we can|in order to|to ensure|result(?:s)? in)\s+(.+?)(?:[.!?]|$)/i);
  const expectedOutcome = outcomeMatch?.[1]?.trim() || '';
  const ambiguities = [];
  if (VAGUE_TERMS.test(originalObjective)) ambiguities.push('The objective uses broad improvement language without a measurable target.');
  if (!expectedOutcome) ambiguities.push('The expected outcome is not explicit.');
  if (technicalConstraints.some(item => /\bmust\b/i.test(item)) && technicalConstraints.some(item => /\bmust not\b|\bdo not\b/i.test(item))) ambiguities.push('The objective contains potentially conflicting positive and negative constraints.');
  const contextFiles = unique((context.files ?? []).map(file => file.path));
  const missingInformation = [];
  if (!expectedOutcome) missingInformation.push('A measurable or observable expected outcome.');
  if (!contextFiles.length && !scan) missingInformation.push('A repository scan or bounded source context.');
  const assumptions = [];
  if (context.selection?.omittedRelevant?.length) assumptions.push(`Relevant files were omitted by context limits: ${context.selection.omittedRelevant.join(', ')}`);
  const clarifications = [];
  if (!expectedOutcome) clarifications.push(clarify('What observable result should this work achieve?', 'The objective has no explicit outcome.', 'expectedOutcome', 'Success condition, metric, or user-visible result.', 'Proceeding may produce tasks that cannot be verified.'));
  if (VAGUE_TERMS.test(originalObjective)) clarifications.push(clarify('What specific behavior or quality should change?', 'The objective contains broad improvement language.', 'objective', 'Affected behavior, threshold, or example failure.', 'The scope and acceptance criteria may be incorrect.'));
  const confidence = clarifications.length ? 'low' : assumptions.length ? 'medium' : 'high';
  const repositoryFacts = contextFiles.map(file => ({ path: file, provenance: 'observed' }));
  return {
    schema: 'EC-ARCHAITECT-REQUIREMENT-INTERPRETATION-V1', originalObjective, normalizedObjective,
    businessProblem: '', expectedOutcome, functionalRequirements, nonFunctionalRequirements,
    technicalConstraints, explicitExclusions, assumptions, ambiguities, missingInformation,
    interpretationConfidence: confidence, supportingEvidence: { userObjective: ['user:objective'], repository: repositoryFacts }, relatedMemory: memory.map(item => ({ memoryId: item.memoryId, freshness: item.freshness ?? item.status, provenance: item.provenance, memoryAuthority: item.memoryAuthority ?? 'non-authoritative' })), clarifications,
  };
}

export async function runRequirementInterpretation({ binding, objective, context, scan, memory = [], intelligenceProvider = null }) {
  let providerSuggestion = null;
  if (intelligenceProvider) {
    if (typeof intelligenceProvider.interpret !== 'function') throw new Error('REQUIREMENT_PROVIDER_INVALID');
    providerSuggestion = await intelligenceProvider.interpret({ objective, context, scan });
    if (!providerSuggestion || typeof providerSuggestion !== 'object') throw new Error('REQUIREMENT_PROVIDER_RESPONSE_INVALID');
  }
  const interpretation = interpretObjective({ objective, context, scan, memory });
  if (providerSuggestion) interpretation.providerSuggestion = { received: true, canonical: false };
  const claims = [createClaim({ id: 'requirement.objective', description: 'The submitted engineering objective is the user-provided source requirement.', provenance: 'observed', evidence: ['user:objective'], confidence: 'high' })];
  for (const file of interpretation.supportingEvidence.repository) claims.push(createClaim({ id: `repository.${file.path}`, description: `The bounded context included repository file ${file.path}.`, provenance: 'observed', evidence: [file.path], confidence: 'high' }));
  for (const assumption of interpretation.assumptions) claims.push(createClaim({ id: `assumption.${claims.length}`, description: assumption, provenance: 'assumption', evidence: ['context:selection'], confidence: 'medium', missingInformation: interpretation.missingInformation }));
  const status = interpretation.missingInformation.length || interpretation.ambiguities.length ? 'needs-clarification' : 'completed';
  return createStageResult({ stageId: 'requirement-interpretation', status, ...binding, claims, output: interpretation, missingInformation: interpretation.missingInformation, warnings: interpretation.ambiguities });
}

export function registerRequirementInterpretationStage(registry, { intelligenceProvider = null } = {}) {
  return registerRuntimeStage(registry, {
    stageId: 'requirement-interpretation',
    validateInput: request => typeof request.objective === 'string' && request.objective.trim().length > 0,
    run: ({ request, binding }) => runRequirementInterpretation({ binding, objective: request.objective, context: request.context, scan: request.scan, memory: request.memory, intelligenceProvider }),
  });
}
