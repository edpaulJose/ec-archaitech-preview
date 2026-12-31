import { createClaim, createStageResult, registerRuntimeStage } from './runtime-contracts.mjs';
import { decomposeEngineeringTasks } from './engineering-intelligence.mjs';

export const ARCHITECTURE_CRITERIA = Object.freeze([
  'functional-suitability', 'architectural-compatibility', 'performance', 'reliability',
  'scalability', 'security', 'maintainability', 'implementation-complexity', 'operational-cost', 'regression-risk',
]);
const LEVELS = new Set(['strong', 'moderate', 'weak', 'unknown']);
const unique = values => [...new Set((values ?? []).map(String).filter(Boolean))];
const contextPaths = context => new Set((context?.files ?? []).map(file => file.path).filter(Boolean));

export function createAlternative({ id, description, approach, affectedComponents = [], evidence = [], advantages = [], disadvantages = [], complexity = 'unknown', implications = {}, dependencies = [], risks = [], migrationConsiderations = [], verificationRequirements = [], scores = {} }) {
  if (!id || !description || !approach) throw new Error('ARCHITECTURE_ALTERNATIVE_INVALID');
  if (Object.keys(scores).some(key => !ARCHITECTURE_CRITERIA.includes(key))) throw new Error('ARCHITECTURE_SCORE_INVALID');
  const normalizedScores = {};
  for (const criterion of ARCHITECTURE_CRITERIA) { const value = scores[criterion] ?? 'unknown'; if (!LEVELS.has(value)) throw new Error('ARCHITECTURE_SCORE_INVALID'); normalizedScores[criterion] = value; }
  return { alternativeId: String(id), description: String(description), approach: String(approach), affectedComponents: unique(affectedComponents), evidence: unique(evidence), advantages: unique(advantages), disadvantages: unique(disadvantages), implementationComplexity: String(complexity), performanceImplications: String(implications.performance ?? 'unknown'), scalabilityImplications: String(implications.scalability ?? 'unknown'), reliabilityImplications: String(implications.reliability ?? 'unknown'), securityImplications: String(implications.security ?? 'unknown'), maintainabilityImplications: String(implications.maintainability ?? 'unknown'), dependencies: unique(dependencies), risks: unique(risks), migrationConsiderations: unique(migrationConsiderations), verificationRequirements: unique(verificationRequirements), scores: normalizedScores };
}

export function compareAlternatives(alternatives, { weights = {} } = {}) {
  if (!Array.isArray(alternatives) || alternatives.length < 2) throw new Error('ARCHITECTURE_ALTERNATIVES_REQUIRED');
  const criteria = ARCHITECTURE_CRITERIA.map(id => ({ id, weight: Number.isFinite(weights[id]) && weights[id] > 0 ? weights[id] : 1 }));
  const totalWeight = criteria.reduce((sum, criterion) => sum + criterion.weight, 0);
  const comparison = alternatives.map(alternative => {
    const known = criteria.filter(criterion => alternative.scores[criterion.id] !== 'unknown');
    const strengths = known.filter(criterion => alternative.scores[criterion.id] === 'strong').map(criterion => criterion.id);
    const weaknesses = known.filter(criterion => alternative.scores[criterion.id] === 'weak').map(criterion => criterion.id);
    return { alternativeId: alternative.alternativeId, criteria, coverage: known.length / criteria.length, strengths, weaknesses, weightedCoverage: known.reduce((sum, criterion) => sum + criterion.weight, 0) / totalWeight };
  });
  return { criteria, comparison };
}

function validateAlternativeEvidence(alternatives, paths) {
  for (const alternative of alternatives) for (const evidence of alternative.evidence) if (!evidence.startsWith('user:') && !paths.has(evidence)) throw new Error('ARCHITECTURE_EVIDENCE_REFERENCE_INVALID');
}

export function evaluateArchitecture({ objective, requirements = {}, investigation = {}, context = {}, memory = [], alternatives, weights = {}, selectedAlternativeId = null }) {
  const paths = contextPaths(context); const normalized = (alternatives ?? []).map(createAlternative);
  validateAlternativeEvidence(normalized, paths);
  if (investigation.findings?.some(finding => finding.status === 'confirmed' && finding.provenance !== 'observed')) throw new Error('ARCHITECTURE_INVESTIGATION_INVALID');
  const comparison = compareAlternatives(normalized, { weights });
  const selected = selectedAlternativeId ? normalized.find(alternative => alternative.alternativeId === selectedAlternativeId) : normalized[0];
  if (!selected) throw new Error('ARCHITECTURE_SELECTION_INVALID');
  const rejected = normalized.filter(alternative => alternative.alternativeId !== selected.alternativeId).map(alternative => ({ alternativeId: alternative.alternativeId, reason: alternative.disadvantages[0] ?? 'Lower documented fit for the stated criteria.' }));
  return { schema: 'EC-ARCHAITECT-ARCHITECTURE-EVALUATION-V1', objective, requirements, relatedMemory: memory.map(item => ({ memoryId: item.memoryId, freshness: item.freshness ?? item.status, memoryAuthority: item.memoryAuthority ?? 'non-authoritative' })), alternatives: normalized, evaluation: comparison, recommendation: { status: 'proposed', selectedAlternativeId: selected.alternativeId, rationale: `Selected ${selected.alternativeId} based on documented criteria coverage and evidence; human approval remains required.`, supportingEvidence: selected.evidence, rejectedAlternatives: rejected, uncertainty: selected.scores && Object.values(selected.scores).includes('unknown') ? ['Some evaluation criteria remain unknown.'] : [], tradeoffs: selected.disadvantages, affectedComponents: selected.affectedComponents, requiredChanges: selected.approach, humanApprovalRequired: true, assessmentProvenance: 'inferred', observedPerformance: 'NOT_MEASURED' } };
}

export function createEngineeringStrategy({ objective, evaluation, requirements = {}, investigation = {}, tasks = null, verificationRequirements = [], rollbackConsiderations = [], deploymentConsiderations = [], outstandingRisks = [] }) {
  if (!evaluation?.recommendation || evaluation.recommendation.status !== 'proposed') throw new Error('ENGINEERING_STRATEGY_RECOMMENDATION_INVALID');
  const generatedTasks = decomposeEngineeringTasks({ objective, affectedComponents: evaluation.recommendation.affectedComponents, expectedFiles: [], verificationRequirements, tasks });
  return { schema: 'EC-ARCHAITECT-ENGINEERING-STRATEGY-V1', objective, selectedAlternativeId: evaluation.recommendation.selectedAlternativeId, requirements, investigationSummary: { unresolvedFindings: (investigation.findings ?? []).filter(finding => ['plausible', 'unverified'].includes(finding.status)).map(finding => finding.findingId) }, implementationPhases: generatedTasks.map((task, index) => ({ phase: index + 1, taskId: task.id, objective: task.objective })), tasks: generatedTasks, affectedComponents: evaluation.recommendation.affectedComponents, expectedChanges: evaluation.recommendation.requiredChanges, authorizedScopeProposals: [], acceptanceCriteria: generatedTasks.flatMap(task => task.acceptanceCriteria), verificationStrategy: verificationRequirements, regressionStrategy: ['Run the approved verification commands and inspect the exact change scope.'], deploymentConsiderations: unique(deploymentConsiderations), rollbackConsiderations: unique(rollbackConsiderations), outstandingRisks: unique(outstandingRisks), approvalStatus: 'proposed', implementationAuthorization: 'not-granted' };
}

export async function runArchitectureEvaluation({ binding, objective, requirements, investigation, context, memory = [], intelligenceProvider = null, alternatives = null, weights = {}, selectedAlternativeId = null }) {
  let evaluation;
  if (intelligenceProvider) {
    if (typeof intelligenceProvider.evaluateArchitecture !== 'function') throw new Error('ARCHITECTURE_PROVIDER_INVALID');
    const proposed = await intelligenceProvider.evaluateArchitecture({ objective, requirements, investigation, context });
    if (!proposed || !Array.isArray(proposed.alternatives)) throw new Error('ARCHITECTURE_PROVIDER_RESPONSE_INVALID');
    evaluation = evaluateArchitecture({ objective, requirements, investigation, context, memory, alternatives: proposed.alternatives, weights: proposed.weights ?? weights, selectedAlternativeId: proposed.selectedAlternativeId ?? selectedAlternativeId });
  } else evaluation = evaluateArchitecture({ objective, requirements, investigation, context, memory, alternatives, weights, selectedAlternativeId });
  const selected = evaluation.alternatives.find(alternative => alternative.alternativeId === evaluation.recommendation.selectedAlternativeId);
  const claims = selected.evidence.map((evidence, index) => createClaim({ id: `architecture.${selected.alternativeId}.${index}`, description: `Evidence supporting ${selected.alternativeId}: ${evidence}`, provenance: context?.files?.some(file => file.path === evidence && file.provenance === 'observed' && file.digest) ? 'observed' : 'unverified', evidence: [evidence], confidence: 'medium' }));
  return createStageResult({ stageId: 'architecture-evaluation', status: 'completed', ...binding, claims, output: evaluation, warnings: evaluation.recommendation.uncertainty });
}

export async function runEngineeringStrategy({ binding, objective, requirements, investigation, evaluation, verificationRequirements = [], tasks = null }) {
  if (!evaluation) throw new Error('ENGINEERING_STRATEGY_EVALUATION_REQUIRED');
  const strategy = createEngineeringStrategy({ objective, evaluation, requirements, investigation, tasks, verificationRequirements });
  return createStageResult({ stageId: 'engineering-strategy', status: 'completed', ...binding, claims: [{ id: 'strategy.recommendation', description: `Strategy uses proposed alternative ${strategy.selectedAlternativeId}.`, provenance: 'inferred', evidence: [`architecture:${strategy.selectedAlternativeId}`], confidence: 'medium', missingInformation: strategy.outstandingRisks }], output: strategy, warnings: strategy.outstandingRisks });
}

export function registerArchitectureEvaluationStage(registry, { intelligenceProvider = null, alternatives = null, weights = {}, selectedAlternativeId = null } = {}) {
  return registerRuntimeStage(registry, { stageId: 'architecture-evaluation', validateInput: request => typeof request.objective === 'string' && request.objective.trim().length > 0, run: ({ request, binding, priorResults }) => {
    const requirements = priorResults.find(result => result.stageId === 'requirement-interpretation');
    const investigation = priorResults.find(result => result.stageId === 'root-cause-analysis');
    if (requirements && requirements.status !== 'completed') return createStageResult({ stageId: 'architecture-evaluation', status: requirements.status, ...binding, missingInformation: requirements.missingInformation, warnings: ['Requirement interpretation must complete before architecture evaluation.'] });
    if (investigation && investigation.status !== 'completed') return createStageResult({ stageId: 'architecture-evaluation', status: investigation.status, ...binding, missingInformation: investigation.missingInformation, warnings: ['Root-cause investigation must complete before architecture evaluation.'] });
    return runArchitectureEvaluation({ binding, objective: request.objective, requirements: requirements?.output ?? {}, investigation: investigation?.output ?? {}, context: request.context, memory: request.memory, intelligenceProvider, alternatives: request.input?.alternatives ?? alternatives, weights: request.input?.weights ?? weights, selectedAlternativeId: request.input?.selectedAlternativeId ?? selectedAlternativeId });
  } });
}
export function registerEngineeringStrategyStage(registry, { verificationRequirements = [], tasks = null } = {}) {
  return registerRuntimeStage(registry, { stageId: 'engineering-strategy', validateInput: request => typeof request.objective === 'string' && request.objective.trim().length > 0, run: ({ request, binding, priorResults }) => {
    const requirements = priorResults.find(result => result.stageId === 'requirement-interpretation');
    const investigation = priorResults.find(result => result.stageId === 'root-cause-analysis');
    const architecture = priorResults.find(result => result.stageId === 'architecture-evaluation');
    if ([requirements, investigation, architecture].some(result => result && result.status !== 'completed')) return createStageResult({ stageId: 'engineering-strategy', status: 'blocked', ...binding, missingInformation: [requirements, investigation, architecture].filter(result => result && result.status !== 'completed').flatMap(result => result.missingInformation ?? []), warnings: ['Required prior intelligence stages did not complete.'] });
    return runEngineeringStrategy({ binding, objective: request.objective, requirements: requirements?.output ?? {}, investigation: investigation?.output ?? {}, evaluation: architecture?.output, verificationRequirements: request.input?.verificationRequirements ?? verificationRequirements, tasks: request.input?.tasks ?? tasks });
  } });
}
