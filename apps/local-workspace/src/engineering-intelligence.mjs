import crypto from 'node:crypto';
import { createProjectIdentity } from './platform-contracts.mjs';
import { analyzeTaskDependencies } from './task-dependency-intelligence.mjs';

export const ENGINEERING_INSTRUCTION_SCHEMA = 'EC-ARCHAITECT-ENGINEERING-INSTRUCTION-V1';
export const ENGINEERING_PLAN_SCHEMA = 'EC-ARCHAITECT-ENGINEERING-PLAN-V1';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
const digest = value => sha256(stable(value));

function requireText(value, code) { if (typeof value !== 'string' || !value.trim()) throw new Error(code); return value.trim(); }

export function validateTaskGraph(tasks = []) {
  if (!Array.isArray(tasks) || !tasks.length) throw new Error('ENGINEERING_TASKS_REQUIRED');
  const ids = new Set();
  for (const task of tasks) {
    if (!task?.id || ids.has(task.id)) throw new Error('ENGINEERING_TASK_ID_DUPLICATE');
    ids.add(task.id);
    if (!Array.isArray(task.dependencies)) throw new Error('ENGINEERING_TASK_DEPENDENCIES_INVALID');
    if (task.dependencies.includes(task.id) || task.dependencies.some(dependency => !tasks.some(candidate => candidate.id === dependency))) throw new Error('ENGINEERING_TASK_DEPENDENCY_INVALID');
  }
  const visiting = new Set(), visited = new Set();
  const visit = id => {
    if (visiting.has(id)) throw new Error('ENGINEERING_TASK_DEPENDENCY_CYCLE');
    if (visited.has(id)) return;
    visiting.add(id); const task = tasks.find(item => item.id === id);
    for (const dependency of task.dependencies) visit(dependency);
    visiting.delete(id); visited.add(id);
  };
  for (const task of tasks) visit(task.id);
  return tasks.map(task => ({ ...task, dependencies: [...task.dependencies].sort() }));
}

export function decomposeEngineeringTasks({ objective, affectedComponents = [], expectedFiles = [], verificationRequirements = [], risk = 'medium', tasks = null }) {
  const title = requireText(objective, 'ENGINEERING_OBJECTIVE_REQUIRED');
  const proposed = tasks ?? [{
    id: `ENG-${digest({ title, affectedComponents }).slice(0, 12)}`,
    objective: title,
    scope: affectedComponents.length ? `Address the identified components: ${affectedComponents.join(', ')}` : title,
    dependencies: [], expectedChanges: [...new Set(expectedFiles)].sort(),
    acceptanceCriteria: ['Implementation satisfies the approved objective.', 'No unauthorized files are changed.'],
    verificationRequirements: [...verificationRequirements], risk, requiredApproval: true,
  }];
  return validateTaskGraph(proposed);
}

export async function generateEngineeringPlan({ project, objective, scan, context = { files: [], relationships: [], selection: {} }, expectedFiles = [], verificationRequirements = [], tasks = null, risk = 'medium' }) {
  const projectIdentity = await createProjectIdentity(project);
  const request = { schema: 'EC-ARCHAITECT-ENGINEERING-REQUEST-V1', projectIdentity, objective: requireText(objective, 'ENGINEERING_OBJECTIVE_REQUIRED'), submittedAt: new Date().toISOString() };
  const observedFacts = [
    `Repository root: ${projectIdentity.repositoryRoot}`,
    `Observed files: ${scan?.totalFilesObserved ?? 0}`,
    `Technologies: ${(scan?.technologies?.frameworks ?? []).join(', ') || 'none detected'}`,
    `Languages: ${(scan?.technologies?.languages ?? []).map(item => item.name).join(', ') || 'none detected'}`,
    `Git working tree: ${scan?.git?.dirty ? 'dirty' : 'clean or unavailable'}`,
  ];
  const relationships = (context.relationships ?? []).map(edge => ({ ...edge, provenance: edge.provenance ?? 'observed' }));
  const omitted = context.selection?.omittedRelevant ?? [];
  const assumptions = omitted.length ? [`Relevant files omitted by bounded context: ${omitted.join(', ')}`] : [];
  const components = [...new Set((context.files ?? []).map(file => file.path).filter(Boolean))].sort();
  const planTasks = decomposeEngineeringTasks({ objective: request.objective, affectedComponents: components, expectedFiles, verificationRequirements, tasks, risk });
  const dependencyAnalysis = analyzeTaskDependencies({ projectId: project.id, tasks: planTasks });
  const instructionBody = {
    schema: ENGINEERING_INSTRUCTION_SCHEMA, instructionId: `INST-${digest({ projectIdentity, objective: request.objective }).slice(0, 16)}`,
    projectIdentity, taskId: planTasks[0].id, instructionRevision: 1, objective: request.objective,
    problemStatement: request.objective, engineeringContext: { observedFacts, relationships, assumptions },
    architectureEvidence: relationships, observedRepositoryFacts: observedFacts, inferredRelationships: relationships.filter(edge => edge.provenance === 'inferred'),
    unverifiedAssumptions: assumptions, affectedComponents: components, authorizedFileScope: [...new Set(expectedFiles)].sort(),
    implementationRequirements: planTasks.map(task => task.objective), technicalConstraints: ['Preserve project boundaries.', 'Do not modify files outside approved scope.'],
    explicitExclusions: ['No provider may alter this canonical instruction.', 'No execution or approval is implied by plan generation.'],
    dependencies: planTasks.flatMap(task => task.dependencies), dependencyAnalysisDigest: dependencyAnalysis.digest, acceptanceCriteria: planTasks.flatMap(task => task.acceptanceCriteria),
    verificationRequirements: [...verificationRequirements], securityConsiderations: ['Require explicit approval bound to this instruction digest.', 'Treat inferred evidence as non-authoritative.'],
    approvalStatus: 'proposed', createdAt: request.submittedAt,
  };
  return {
    schema: ENGINEERING_PLAN_SCHEMA, request, projectIdentity, tasks: planTasks, dependencyAnalysis,
    instruction: { ...instructionBody, instructionDigest: digest(instructionBody), approval: null },
    evidence: { observedFacts, inferredRelationships: relationships.filter(edge => edge.provenance === 'inferred'), unverifiedAssumptions: assumptions, omittedRelevantFiles: omitted },
  };
}

export function approveEngineeringInstruction(instruction, { projectIdentity, taskId, instructionDigest, authorizedFileScope, verificationRequirements, approvedBy = 'human-owner' }) {
  if (!instruction?.instructionDigest || instruction.instructionDigest !== instructionDigest) throw new Error('ENGINEERING_INSTRUCTION_DIGEST_MISMATCH');
  if (!projectIdentity || instruction.projectIdentity.identityDigest !== projectIdentity.identityDigest) throw new Error('ENGINEERING_PROJECT_BINDING_MISMATCH');
  if (instruction.taskId !== taskId) throw new Error('ENGINEERING_TASK_BINDING_MISMATCH');
  const scope = [...new Set(authorizedFileScope ?? [])].sort();
  const verification = [...new Set(verificationRequirements ?? [])];
  instruction.approval = { status: 'approved', approvedBy: String(approvedBy), projectIdentityDigest: projectIdentity.identityDigest, taskId, instructionRevision: instruction.instructionRevision, instructionDigest, authorizedFileScope: scope, verificationRequirements: verification };
  instruction.approvalStatus = 'approved';
  return instruction;
}

// Recompute the digest from the canonical instruction body. Approval metadata
// is deliberately excluded so an approval can only bind to the exact proposed
// instruction, never to a later mutable record.
export function computeInstructionDigest(instruction) {
  if (!instruction || typeof instruction !== 'object') throw new Error('ENGINEERING_INSTRUCTION_INVALID');
  const body = { ...instruction };
  delete body.instructionDigest;
  delete body.approval;
  return digest(body);
}

export function reviseEngineeringInstruction(instruction, changes = {}) {
  if (!instruction?.instructionDigest) throw new Error('ENGINEERING_INSTRUCTION_INVALID');
  const next = { ...instruction, ...changes, instructionRevision: instruction.instructionRevision + 1, approvalStatus: 'proposed', approval: null };
  delete next.instructionDigest;
  return { ...next, instructionDigest: digest(next) };
}

export function serializeInstructionForProvider(instruction, providerId) {
  if (!instruction?.instructionDigest) throw new Error('ENGINEERING_INSTRUCTION_INVALID');
  const provider = String(providerId ?? '').toLowerCase();
  if (!['codex-cli', 'claude-code', 'cursor-agent'].includes(provider)) throw new Error('ENGINEERING_PROVIDER_UNSUPPORTED');
  return { schema: 'EC-ARCHAITECT-PROVIDER-INSTRUCTION-V1', providerId: provider, instructionDigest: instruction.instructionDigest, projectIdentity: instruction.projectIdentity, taskId: instruction.taskId, revision: instruction.instructionRevision, prompt: [`Objective: ${instruction.objective}`, `Authorized files: ${instruction.authorizedFileScope.join(', ') || '(none until approval)'}`, `Constraints: ${instruction.technicalConstraints.join(' ')}`, `Acceptance: ${instruction.acceptanceCriteria.join(' ')}`].join('\n') };
}

export function createDecisionRecord({ projectIdentity, context, problem, alternatives, selectedApproach, rationale, tradeoffs = [], risks = [], relatedTasks = [] }) {
  if (!projectIdentity?.identityDigest) throw new Error('ENGINEERING_PROJECT_BINDING_MISMATCH');
  const record = { schema: 'EC-ARCHAITECT-DECISION-RECORD-V1', id: `DEC-${digest({ projectIdentity, problem }).slice(0, 16)}`, projectIdentity, context, problem: requireText(problem, 'ENGINEERING_DECISION_PROBLEM_REQUIRED'), alternatives: alternatives ?? [], selectedApproach: requireText(selectedApproach, 'ENGINEERING_DECISION_SELECTION_REQUIRED'), rationale, tradeoffs, risks, affectedComponents: context?.affectedComponents ?? [], relatedTasks, approvalStatus: 'proposed' };
  return { ...record, digest: digest(record) };
}

export { digest as engineeringDigest };
