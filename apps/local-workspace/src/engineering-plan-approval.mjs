import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ArchitectureDecisionStore, architectureDecisionValidity, readArchitectureContext } from './architecture-decisions.mjs';
import { generateEngineeringPlan, validateTaskGraph } from './engineering-intelligence.mjs';

export const PLAN_REGISTRY_SCHEMA = 'EC-ARCHAITECT-PLAN-REGISTRY-V1';
export const PLAN_APPROVAL_SCHEMA = 'EC-ARCHAITECT-PLAN-APPROVAL-V1';
export const PLAN_ENVELOPE_V2 = 'EC-ARCHAITECT-ENGINEERING-PLAN-ENVELOPE-V2';
export const PROPOSED_CONFIRMATION_SCHEMA = 'EC-ARCHAITECT-PROPOSED-CONFIRMATION-CONTRACT-V1';
const PLAN_ENVELOPE_V1 = 'EC-ARCHAITECT-ENGINEERING-PLAN-ENVELOPE-V1';
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const canonicalJson = value => JSON.stringify(canonicalize(value));
const now = () => new Date().toISOString();
const unique = values => [...new Set((values ?? []).map(value => String(value).trim()).filter(Boolean))].sort();
const binding = identity => { const root = identity?.repositoryRoot ?? identity?.canonicalRepositoryRoot; const digest = identity?.identityDigest ?? identity?.projectIdentityDigest; if (!identity?.projectId || !root || !digest) throw new Error('PLAN_PROJECT_IDENTITY_REQUIRED'); return { projectId: String(identity.projectId), projectIdentityDigest: String(digest), canonicalRepositoryRoot: String(root) }; };
const digest = value => sha256(canonicalJson(value));
const planDigest = plan => digest(Object.fromEntries(Object.entries(plan).filter(([key]) => !['planDigest', 'approval', 'createdAt', 'updatedAt', 'planStatus'].includes(key))));
const registryDigest = record => digest(Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'integrityDigest')));

export class PlanApprovalError extends Error { constructor(code, details = {}) { super(code); this.name = 'PlanApprovalError'; this.code = code; Object.assign(this, details); } }

const V2_INPUT_FIELDS = new Set(['schema', 'planId', 'title', 'proposedConfirmationContract', 'objective',
  'requirementIds', 'architectureDecisionIds', 'tasks', 'dependencyGraph', 'authorizedImplementationScope',
  'explicitExclusions', 'permittedRoutineActions', 'risks', 'assumptions', 'deliveryCriteria',
  'verificationRequirements', 'expectedRevision']);
const V2_PLAN_FIELDS = ['schema', 'planId', 'planRevision', 'projectId', 'projectIdentityDigest',
  'canonicalRepositoryRoot', 'title', 'proposedConfirmationContract', 'objective', 'requirementIds',
  'architectureDecisionIds', 'tasks', 'dependencyGraph', 'authorizedImplementationScope',
  'explicitExclusions', 'permittedRoutineActions', 'risks', 'assumptions', 'deliveryCriteria',
  'verificationRequirements', 'planStatus', 'approval', 'executionAuthorization',
  'providerAuthorization', 'developerAuthorization', 'deploymentAuthorization', 'planDigest'];
const CONTRACT_FIELDS = ['schema', 'contractId', 'status', 'intentTypes', 'requiredBindings',
  'securityAcceptanceCriteria'];
const REQUIRED_BINDINGS = ['challengeId', 'exclusionsDigest', 'expiresAt', 'intentDigest', 'intentType',
  'membershipRevision', 'planDigest', 'planId', 'planRevision', 'principalId', 'projectId',
  'scopeDigest', 'sessionId'].sort();
const INTENT_TYPES = ['PLAN_APPROVAL', 'QUALIFICATION_ONLY'];
const PACKAGE_IDS = Array.from({ length: 6 }, (_, index) => `A1P-0${index + 1}`);
const CRITERION_IDS = Array.from({ length: 14 }, (_, index) => `AC-${String(index + 1).padStart(2, '0')}`);
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, fields) => plain(value) && Object.keys(value).length === fields.length &&
  Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const nonempty = value => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= 4096 && value.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(value);
const textList = (value, max = 128) => Array.isArray(value) && value.length <= max &&
  Object.keys(value).length === value.length &&
  value.every(nonempty) && new Set(value).size === value.length;
const sameList = (left, right) => Array.isArray(left) && left.length === right.length &&
  left.every((item, index) => item === right[index]);
function rejectV2Duplicates(input) {
  const collections = [
    ['REQUIREMENT_IDS', input.requirementIds],
    ['ARCHITECTURE_DECISION_IDS', input.architectureDecisionIds],
    ['AUTHORIZED_FILES', input.authorizedImplementationScope?.files],
    ['AUTHORIZED_TASK_IDS', input.authorizedImplementationScope?.tasks],
    ['AUTHORIZED_VERIFICATION_COMMANDS', input.authorizedImplementationScope?.verificationCommands],
    ['EXPLICIT_EXCLUSIONS', input.explicitExclusions],
    ['PERMITTED_ROUTINE_ACTIONS', input.permittedRoutineActions],
    ['RISKS', input.risks],
    ['ASSUMPTIONS', input.assumptions],
    ['DELIVERY_CRITERIA', input.deliveryCriteria],
    ['VERIFICATION_REQUIREMENTS', input.verificationRequirements],
  ];
  for (const [field, values] of collections) {
    if (values === undefined) continue;
    if (!Array.isArray(values) || Object.keys(values).length !== values.length ||
        !values.every(nonempty)) throw new PlanApprovalError('PLAN_V2_INVALID');
    const normalized = values.map(value => value.trim());
    if (new Set(normalized).size !== normalized.length) {
      throw new PlanApprovalError(`PLAN_V2_DUPLICATE_${field}`);
    }
  }
}
function jsonOnly(value, depth = 0) {
  if (depth > 64) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isSafeInteger(value) && !Object.is(value, -0);
  if (Array.isArray(value)) return Object.keys(value).length === value.length &&
    Reflect.ownKeys(value).length === value.length + 1 &&
    value.every(item => jsonOnly(item, depth + 1));
  return plain(value) && Reflect.ownKeys(value).length === Object.keys(value).length &&
    Object.values(value).every(item => jsonOnly(item, depth + 1));
}
function validateV2Metadata(contract) {
  if (!exact(contract, CONTRACT_FIELDS) || contract.schema !== PROPOSED_CONFIRMATION_SCHEMA ||
      contract.contractId !== 'EC-HUMAN-INTENT-CONFIRMATION-V1' ||
      contract.status !== 'PROPOSED_NOT_IMPLEMENTED' ||
      !sameList(contract.intentTypes, INTENT_TYPES) ||
      !sameList(contract.requiredBindings, REQUIRED_BINDINGS) ||
      !Array.isArray(contract.securityAcceptanceCriteria) ||
      contract.securityAcceptanceCriteria.length !== CRITERION_IDS.length ||
      !contract.securityAcceptanceCriteria.every((criterion, index) =>
        exact(criterion, ['id', 'text']) && criterion.id === CRITERION_IDS[index] && nonempty(criterion.text))) {
    throw new PlanApprovalError('PLAN_V2_METADATA_INVALID');
  }
}
function validateV2Plan(plan) {
  if (!exact(plan, V2_PLAN_FIELDS) || !jsonOnly(plan) || !nonempty(plan.title) ||
      plan.planId !== 'A1-PLAN-01' || !nonempty(plan.objective) ||
      !textList(plan.requirementIds) || !textList(plan.architectureDecisionIds) ||
      !textList(plan.explicitExclusions) || !textList(plan.permittedRoutineActions) ||
      !textList(plan.risks) || !textList(plan.assumptions) || !textList(plan.deliveryCriteria) ||
      !textList(plan.verificationRequirements) || !Array.isArray(plan.tasks) ||
      plan.tasks.length !== PACKAGE_IDS.length || plan.dependencyGraph !== null ||
      !exact(plan.authorizedImplementationScope, ['files', 'tasks', 'verificationCommands']) ||
      !textList(plan.authorizedImplementationScope.files) ||
      !textList(plan.authorizedImplementationScope.tasks) ||
      !textList(plan.authorizedImplementationScope.verificationCommands) ||
      !sameList(plan.authorizedImplementationScope.tasks, PACKAGE_IDS) ||
      !['proposed', 'superseded'].includes(plan.planStatus) || plan.approval !== null) {
    throw new PlanApprovalError('PLAN_V2_INVALID');
  }
  validateV2Metadata(plan.proposedConfirmationContract);
  for (let index = 0; index < PACKAGE_IDS.length; index += 1) {
    const task = plan.tasks[index];
    if (!exact(task, ['id', 'title', 'objective', 'scope', 'dependencies', 'acceptanceCriteria',
      'verificationRequirements', 'requiredApproval']) ||
        task.id !== PACKAGE_IDS[index] || !nonempty(task.title) ||
        !nonempty(task.objective) || !nonempty(task.scope) ||
        !sameList(task.dependencies, index ? [PACKAGE_IDS[index - 1]] : []) ||
        !textList(task.acceptanceCriteria) || !task.acceptanceCriteria.length ||
        !textList(task.verificationRequirements) || task.requiredApproval !== true) {
      throw new PlanApprovalError('PLAN_V2_TASK_INVALID');
    }
  }
}

function normalizePlan(input, expected, revision = 1, planId = crypto.randomUUID()) {
  const v2 = input?.schema === PLAN_ENVELOPE_V2;
  if (!v2 && (input?.planId === 'A1-PLAN-01' || Object.hasOwn(input ?? {}, 'title') ||
      Object.hasOwn(input ?? {}, 'proposedConfirmationContract'))) {
    throw new PlanApprovalError('PLAN_V2_SCHEMA_REQUIRED');
  }
  if (v2 && (!plain(input) || Reflect.ownKeys(input).length !== Object.keys(input).length ||
      Object.keys(input).some(key => !V2_INPUT_FIELDS.has(key)) || !nonempty(input.title) ||
      input.planId !== 'A1-PLAN-01' || !jsonOnly(input))) throw new PlanApprovalError('PLAN_V2_INVALID');
  if (v2) rejectV2Duplicates(input);
  if (!String(input?.objective ?? '').trim()) throw new PlanApprovalError('PLAN_OBJECTIVE_REQUIRED');
  const tasks = validateTaskGraph(input.tasks ?? []);
  const authorizedScope = { files: unique(input.authorizedImplementationScope?.files ?? input.authorizedFileScope), tasks: unique(input.authorizedImplementationScope?.tasks ?? tasks.map(task => task.id)), verificationCommands: unique(input.authorizedImplementationScope?.verificationCommands ?? input.verificationRequirements) };
  const planningEvidence = v2 ? {} : {
    ...(input.repositoryFindings === undefined ? {} : { repositoryFindings: input.repositoryFindings }),
    ...(input.verificationStrategy === undefined ? {} : { verificationStrategy: input.verificationStrategy }),
    ...(input.unresolvedPlanningItems === undefined ? {} : { unresolvedPlanningItems: input.unresolvedPlanningItems }),
  };
  const plan = { schema: v2 ? PLAN_ENVELOPE_V2 : PLAN_ENVELOPE_V1, planId, planRevision: revision, ...expected,
    ...(v2 ? { title: input.title, proposedConfirmationContract: input.proposedConfirmationContract } : {}),
    objective: String(input.objective).trim(), requirementIds: unique(input.requirementIds), architectureDecisionIds: unique(input.architectureDecisionIds), tasks, dependencyGraph: input.dependencyGraph ?? null, authorizedImplementationScope: authorizedScope, explicitExclusions: unique(input.explicitExclusions ?? ['provider execution', 'Developer execution', 'deployment', 'sensitive permission changes']), permittedRoutineActions: unique(input.permittedRoutineActions), risks: unique(input.risks), assumptions: unique(input.assumptions), deliveryCriteria: unique(input.deliveryCriteria), verificationRequirements: unique(input.verificationRequirements), ...planningEvidence, planStatus: 'proposed', approval: null, executionAuthorization: 'not-granted', providerAuthorization: 'not-granted', developerAuthorization: 'not-granted', deploymentAuthorization: 'not-granted' };
  if (v2) validateV2Plan({ ...plan, planDigest: '0'.repeat(64) });
  plan.planDigest = planDigest(plan); return plan;
}

export async function generateBoundedEngineeringPlan({ project, objective, scan, context, tasks, requirementIds = [], architectureDecisionIds = [], authorizedImplementationScope, explicitExclusions, permittedRoutineActions, verificationRequirements = [], risks = [], assumptions = [], deliveryCriteria = [] }) {
  const evidenceFiles = [...new Set((context?.files ?? []).map(file => file.path).filter(file => typeof file === 'string' && file && !file.startsWith('/') && !file.split('/').includes('..')))].sort();
  const objectiveTerms = new Set(objective.toLowerCase().split(/[^a-z0-9]+/).filter(term => term.length > 2));
  const repositoryFindings = evidenceFiles.map(file => {
    const source = (context.files ?? []).find(item => item.path === file);
    const matchingTerms = [...objectiveTerms].filter(term => `${file} ${source?.content ?? ''}`.toLowerCase().includes(term));
    return { path: file, status: matchingTerms.length ? 'POTENTIALLY_AFFECTED' : 'CONTEXT_ONLY', responsibility: 'Inspected repository source/document', rationale: matchingTerms.length ? `Repository path or content matches objective terms: ${matchingTerms.join(', ')}` : 'Included as bounded context; impact is not established', evidence: 'bounded-source-context', matchingTerms };
  });
  const proposedFiles = repositoryFindings.filter(item => item.status === 'POTENTIALLY_AFFECTED').map(item => item.path);
  const scopedContext = { ...context, files: (context?.files ?? []).filter(file => proposedFiles.includes(file.path)) };
  const generated = await generateEngineeringPlan({ project, objective, scan, context: scopedContext, tasks, expectedFiles: proposedFiles, verificationRequirements });
  const verificationStrategy = [];
  for (const file of context?.files ?? []) {
    if (path.basename(file.path ?? '') !== 'package.json' || typeof file.content !== 'string') continue;
    try {
      const pkg = JSON.parse(file.content), prefix = path.dirname(file.path) === '.' ? '.' : path.dirname(file.path);
      for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
        if (!['test', 'build', 'lint', 'typecheck'].includes(name) || typeof script !== 'string' || !script.trim()) continue;
        const command = prefix === '.' ? `npm run ${name}` : `npm run ${name} --prefix ${prefix}`;
        verificationStrategy.push({ name: `package script: ${name}`, command, status: 'EXISTING', verifies: `Runs the repository-declared ${name} script`, evidence: file.path, result: 'NOT_RUN' });
      }
    } catch { /* malformed package metadata remains unresolved */ }
  }
  const requestedFiles = authorizedImplementationScope?.files;
  const files = requestedFiles?.length ? unique(requestedFiles) : proposedFiles;
  const commands = authorizedImplementationScope?.verificationCommands?.length ? unique(authorizedImplementationScope.verificationCommands) : verificationStrategy.map(item => item.command);
  const unresolved = [
    ...(!files.length ? ['No implementation file was established from repository evidence.'] : []),
    ...files.filter(file => !proposedFiles.includes(file)).map(file => `Implementation path is not supported by repository evidence: ${file}`),
    ...(!commands.length ? ['No relevant executable verification command was established from repository configuration.'] : []),
    ...commands.filter(command => !verificationStrategy.some(item => item.command === command)).map(command => `Verification command is not declared by inspected repository configuration: ${command}`),
  ];
  const result = normalizePlan({ ...generated, objective, tasks: generated.tasks, requirementIds, architectureDecisionIds,
    authorizedImplementationScope: authorizedImplementationScope ?? { files, tasks: generated.tasks.map(task => task.id), verificationCommands: commands },
    explicitExclusions, permittedRoutineActions, verificationRequirements: verificationRequirements.length ? verificationRequirements : commands, risks, assumptions: [...assumptions, ...unresolved], deliveryCriteria },
    binding(generated.projectIdentity), 1, crypto.randomUUID());
  result.repositoryFindings = repositoryFindings;
  result.verificationStrategy = verificationStrategy;
  result.unresolvedPlanningItems = unresolved;
  result.planDigest = planDigest(result);
  return result;
}

function validatePlanningEvidence(plan) {
  const fields = ['repositoryFindings', 'verificationStrategy', 'unresolvedPlanningItems'];
  if (!fields.some(field => Object.hasOwn(plan, field))) return;
  if (!fields.every(field => Object.hasOwn(plan, field)) || !Array.isArray(plan.repositoryFindings) ||
      !Array.isArray(plan.verificationStrategy) || !textList(plan.unresolvedPlanningItems)) {
    throw new PlanApprovalError('PLAN_PLANNING_EVIDENCE_INVALID');
  }
  const findingPaths = new Set();
  for (const finding of plan.repositoryFindings) {
    if (!finding || Object.keys(finding).sort().join(',') !== 'evidence,matchingTerms,path,rationale,responsibility,status' ||
        !nonempty(finding.path) || finding.path.startsWith('/') || finding.path.split(/[\\/]/).includes('..') ||
        !['POTENTIALLY_AFFECTED', 'CONTEXT_ONLY'].includes(finding.status) ||
        !nonempty(finding.responsibility) || !nonempty(finding.rationale) || !nonempty(finding.evidence) ||
        !textList(finding.matchingTerms) || findingPaths.has(finding.path)) {
      throw new PlanApprovalError('PLAN_PLANNING_EVIDENCE_INVALID');
    }
    findingPaths.add(finding.path);
  }
  for (const item of plan.verificationStrategy) {
    if (!item || Object.keys(item).sort().join(',') !== 'command,evidence,name,result,status,verifies' ||
        !nonempty(item.name) || !nonempty(item.command) || item.status !== 'EXISTING' ||
        item.result !== 'NOT_RUN' || !nonempty(item.verifies) || !findingPaths.has(item.evidence)) {
      throw new PlanApprovalError('PLAN_PLANNING_EVIDENCE_INVALID');
    }
  }
}

export function validatePlan(plan, projectIdentity) {
  const expected = binding(projectIdentity); if (!plan || ![PLAN_ENVELOPE_V1, PLAN_ENVELOPE_V2].includes(plan.schema)) throw new PlanApprovalError('PLAN_SCHEMA_INVALID');
  if (plan.projectId !== expected.projectId || plan.projectIdentityDigest !== expected.projectIdentityDigest || plan.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot) throw new PlanApprovalError('PLAN_PROJECT_BINDING_MISMATCH');
  if (plan.schema === PLAN_ENVELOPE_V2) validateV2Plan(plan);
  validatePlanningEvidence(plan);
  if (!Number.isInteger(plan.planRevision) || plan.planRevision < 1 || !plan.planId || plan.planDigest !== planDigest(plan)) throw new PlanApprovalError('PLAN_INTEGRITY_INVALID');
  try { validateTaskGraph(plan.tasks); } catch (error) { throw new PlanApprovalError(error.message); }
  if (plan.executionAuthorization !== 'not-granted' || plan.providerAuthorization !== 'not-granted' || plan.developerAuthorization !== 'not-granted' || plan.deploymentAuthorization !== 'not-granted') throw new PlanApprovalError('PLAN_AUTHORITY_INVALID');
  return plan;
}

function envelopeDigest(envelope) { return digest(envelope); }

export function createApprovalEnvelope(plan, input, projectIdentity) {
  validatePlan(plan, projectIdentity); const expected = binding(projectIdentity); const scope = input?.authorizedImplementationScope ?? plan.authorizedImplementationScope; const exclusions = unique(input?.explicitExclusions ?? plan.explicitExclusions); const routines = unique(input?.permittedRoutineActions ?? plan.permittedRoutineActions);
  if (!plan.authorizedImplementationScope.files.length || !plan.authorizedImplementationScope.verificationCommands.length ||
      (plan.unresolvedPlanningItems?.length ?? 0) > 0) throw new PlanApprovalError('PLAN_SCOPE_INCOMPLETE');
  if (plan.repositoryFindings && plan.authorizedImplementationScope.files.some(file =>
    !plan.repositoryFindings.some(item => item.path === file && item.status === 'POTENTIALLY_AFFECTED'))) {
    throw new PlanApprovalError('PLAN_SCOPE_EVIDENCE_MISMATCH');
  }
  if (plan.verificationStrategy && plan.authorizedImplementationScope.verificationCommands.some(command =>
    !plan.verificationStrategy.some(item => item.command === command && item.status === 'EXISTING'))) {
    throw new PlanApprovalError('PLAN_VERIFICATION_EVIDENCE_MISMATCH');
  }
  if (JSON.stringify(canonicalize(scope)) !== JSON.stringify(canonicalize(plan.authorizedImplementationScope)) || JSON.stringify(exclusions) !== JSON.stringify(unique(plan.explicitExclusions))) throw new PlanApprovalError('PLAN_APPROVAL_SCOPE_MISMATCH');
  const envelope = { schema: PLAN_APPROVAL_SCHEMA, ...expected, planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest, authorizedImplementationScope: scope, explicitExclusions: exclusions, permittedRoutineActions: routines, approvalId: String(input?.approvalId ?? crypto.randomUUID()), approvedBy: String(input?.approvedBy ?? ''), approvedAt: String(input?.approvedAt ?? now()), executionAuthorization: 'not-granted', providerAuthorization: 'not-granted', developerAuthorization: 'not-granted', deploymentAuthorization: 'not-granted' };
  if (!envelope.approvedBy) throw new PlanApprovalError('PLAN_APPROVER_REQUIRED'); envelope.integrityDigest = envelopeDigest(envelope); return envelope;
}

// A bound plan uses the existing delivery-criteria extension, preserving both
// envelope schemas and their canonical digest contracts.
export function planningBinding(plan) {
  const values = (plan.deliveryCriteria ?? []).filter(value => value.startsWith('planning-binding:'));
  if (!values.length) return null;
  if (values.length !== 1) throw new PlanApprovalError('PLAN_PLANNING_BINDING_INVALID');
  try { const value = JSON.parse(values[0].slice('planning-binding:'.length));
    if (!value.sessionId || !/^[a-f0-9]{64}$/.test(value.contextDigest) || !Array.isArray(value.architecture)) throw Error();
    return value;
  } catch { throw new PlanApprovalError('PLAN_PLANNING_BINDING_INVALID'); }
}

export async function validatePlanArchitecture(dataDirectory, identity, plan) {
  const bound = planningBinding(plan);
  if (!bound && !plan.architectureDecisionIds?.length) return;
  const registry = await new ArchitectureDecisionStore(dataDirectory, identity).read();
  for (const id of plan.architectureDecisionIds) {
    const decision = registry.decisions.find(item => item.decisionId === id);
    if (!decision || (await architectureDecisionValidity(dataDirectory, identity, decision)).status !== 'CURRENT')
      throw new PlanApprovalError('PLAN_ARCHITECTURE_NOT_CURRENT');
    if (bound && decision.recommendation?.status === 'unresolved')
      throw new PlanApprovalError('PLAN_ARCHITECTURE_UNRESOLVED');
    if (bound && !bound.architecture.some(item => item.decisionId === id && item.revision === decision.revision && item.digest === decision.proposalDigest))
      throw new PlanApprovalError('PLAN_ARCHITECTURE_BINDING_STALE');
  }
  if (!bound) return;
  const context = await readArchitectureContext(dataDirectory, identity, bound.sessionId);
  if (context.contextDigest !== bound.contextDigest || !plan.architectureDecisionIds.length ||
      bound.architecture.length !== plan.architectureDecisionIds.length ||
      context.requirements.some(item => !plan.requirementIds.includes(item.requirementId)) ||
      plan.requirementIds.some(id => !context.requirements.some(item => item.requirementId === id)))
    throw new PlanApprovalError('PLAN_CONTEXT_STALE');
  const observed = new Set(context.observations.filter(item => item.kind === 'repository-source').map(item => item.path));
  if (!plan.authorizedImplementationScope.files.length || plan.authorizedImplementationScope.files.some(file => !observed.has(file)))
    throw new PlanApprovalError('PLAN_FILE_SCOPE_UNOBSERVED');
  // Commands must be declared by the repository, not generated by a client.
  const packageObservation = context.observations.find(item => item.path === 'package.json');
  let commands = [];
  if (packageObservation) {
    const root = identity.repositoryRoot ?? identity.canonicalRepositoryRoot;
    const bytes = await fs.readFile(path.join(root, 'package.json'));
    if (sha256(bytes) !== packageObservation.digest) throw new PlanApprovalError('PLAN_CONTEXT_STALE');
    commands = Object.keys(JSON.parse(bytes).scripts ?? {}).map(name => `npm run ${name}`);
  }
  if (!plan.authorizedImplementationScope.verificationCommands.length ||
      plan.authorizedImplementationScope.verificationCommands.some(command => !commands.includes(command)) ||
      plan.verificationRequirements.some(command => !commands.includes(command)))
    throw new PlanApprovalError('PLAN_VERIFICATION_COMMAND_UNOBSERVED');
  if (plan.authorizedImplementationScope.tasks.length !== plan.tasks.length ||
      plan.authorizedImplementationScope.tasks.some(id => !plan.tasks.some(task => task.id === id)))
    throw new PlanApprovalError('PLAN_TASK_TRACEABILITY_INVALID');
  const covered = new Set();
  for (const task of plan.tasks) {
    if (task.requiredApproval !== true || !task.requirementIds?.length || !task.criterionRefs?.length ||
        task.requirementIds.some(id => !plan.requirementIds.includes(id)) ||
        task.criterionRefs.some(ref => !context.requirements.some(item => item.requirementId === ref.requirementId &&
          task.requirementIds.includes(ref.requirementId) && Number.isSafeInteger(ref.criterionIndex) && ref.criterionIndex >= 0 && ref.criterionIndex < item.acceptanceCriteria.length)) ||
        !task.acceptanceCriteria?.length || !task.verificationRequirements?.length ||
        task.verificationRequirements.some(command => !commands.includes(command) ||
          !plan.authorizedImplementationScope.verificationCommands.includes(command))) throw new PlanApprovalError('PLAN_TASK_TRACEABILITY_INVALID');
    for (const ref of task.criterionRefs) covered.add(`${ref.requirementId}:${ref.criterionIndex}`);
  }
  if (context.requirements.some(item => item.acceptanceCriteria.some((_, index) => !covered.has(`${item.requirementId}:${index}`))))
    throw new PlanApprovalError('PLAN_TASK_CRITERIA_INCOMPLETE');
}

export class EngineeringPlanStore {
  constructor(dataDirectory, projectIdentity) { this.dataDirectory = dataDirectory; this.projectIdentity = binding(projectIdentity); }
  #file() { return path.join(this.dataDirectory, 'engineering-plans', `${this.projectIdentity.projectId}.json`); }
  async #lock() { const lock = `${this.#file()}.lock`; await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 }); for (let attempt = 0; attempt < 100; attempt += 1) { try { const handle = await fs.open(lock, 'wx', 0o600); return async () => { await handle.close(); await fs.rm(lock, { force: true }); }; } catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 5)); } } throw new PlanApprovalError('PLAN_REGISTRY_BUSY'); }
  async read() { try { const record = JSON.parse(await fs.readFile(this.#file(), 'utf8')); const expected = this.projectIdentity; if (record.schema !== PLAN_REGISTRY_SCHEMA || record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || record.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot || record.integrityDigest !== registryDigest(record)) throw new PlanApprovalError('PLAN_REGISTRY_INTEGRITY_INVALID'); for (const plan of record.plans) validatePlan(plan, expected); return record; } catch (error) { if (error.code === 'ENOENT') return { schema: PLAN_REGISTRY_SCHEMA, ...this.projectIdentity, revision: 0, plans: [], approvals: [], createdAt: null, updatedAt: null, integrityDigest: registryDigest({ schema: PLAN_REGISTRY_SCHEMA, ...this.projectIdentity, revision: 0, plans: [], approvals: [], createdAt: null, updatedAt: null }) }; if (error instanceof SyntaxError) throw new PlanApprovalError('PLAN_REGISTRY_PERSISTENCE_INVALID'); throw error; } }
  async publish(input, { expectedRevision = null } = {}) {
    const release = await this.#lock();
    try {
      const current = await this.read();
      const prior = current.plans.filter(plan => plan.planId === input.planId).sort((a, b) => b.planRevision - a.planRevision)[0];
      if (prior && planningBinding(prior) && expectedRevision === current.revision - 1) {
        const retry = normalizePlan(input, this.projectIdentity, prior.planRevision, prior.planId);
        if (retry.planDigest === prior.planDigest) { await validatePlanArchitecture(this.dataDirectory, this.projectIdentity, prior); return prior; }
      }
      if (expectedRevision != null && expectedRevision !== current.revision) throw new PlanApprovalError('PLAN_REVISION_CONFLICT', { currentRevision: current.revision });
      if (prior?.schema === PLAN_ENVELOPE_V2 && input?.schema !== PLAN_ENVELOPE_V2) throw new PlanApprovalError('PLAN_SCHEMA_DOWNGRADE_REJECTED');
      const plan = normalizePlan(input, this.projectIdentity, (prior?.planRevision ?? 0) + 1, input.planId ?? crypto.randomUUID());
      await validatePlanArchitecture(this.dataDirectory, this.projectIdentity, plan);
      const plans = current.plans.map(item => item.planId === plan.planId && item.planRevision < plan.planRevision ? { ...item, planStatus: 'superseded' } : item);
      const next = { schema: PLAN_REGISTRY_SCHEMA, ...this.projectIdentity, revision: current.revision + 1,
        plans: [...plans, plan], approvals: current.approvals, createdAt: current.createdAt ?? now(), updatedAt: now() };
      next.integrityDigest = registryDigest(next);
      await atomicWrite(this.#file(), next);
      return plan;
    } finally { await release(); }
  }
  async withLockedRegistry(read, { historicalRead = false } = {}) {
    const release = await this.#lock();
    try {
      const registry = await this.read();
      if (!historicalRead) { for (const plan of registry.plans.filter(item => item.planStatus === 'proposed')) await validatePlanArchitecture(this.dataDirectory, this.projectIdentity, plan); }
      return await read(registry);
    } finally {
      await release();
    }
  }
}

async function atomicWrite(file, value) { await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`; const handle = await fs.open(temporary, 'wx', 0o600); try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); } await fs.rename(temporary, file); try { await fs.chmod(file, 0o600); } catch {}; const directory = await fs.open(path.dirname(file), 'r'); try { await directory.sync(); } catch {} finally { await directory.close(); } }

// Read-only projection. Inputs come from the existing server-side workspace read
// model; this function creates no task, authorization, lease, grant or evidence.
export function approvedTaskContext(workspace, selection = {}) {
  const reject = code => { throw new PlanApprovalError(code); };
  const allowed = ['taskId', 'planId', 'planRevision', 'planDigest'];
  if (!plain(selection) || Object.keys(selection).some(key => !allowed.includes(key)) ||
      Object.entries(selection).some(([key, value]) => key === 'planRevision' ? !Number.isSafeInteger(value) || value < 1 : typeof value !== 'string' || !value.trim() || value.length > 128)) reject('TASK_CONTEXT_SELECTION_INVALID');
  if (['planId', 'planRevision', 'planDigest'].some(key => Object.hasOwn(selection, key)) &&
      !['planId', 'planRevision', 'planDigest'].every(key => Object.hasOwn(selection, key))) reject('TASK_CONTEXT_SELECTION_INVALID');
  const identity = workspace?.project?.identity, planning = workspace?.planning;
  if (!identity?.projectId || !identity.identityDigest || !identity.repositoryRoot || !planning) reject('TASK_CONTEXT_PROJECT_INVALID');
  if (workspace.repositoryUnderstanding?.status !== 'CURRENT' || workspace.profile?.status !== 'CURRENT' || workspace.profile?.readiness !== 'CURRENT') reject('TASK_CONTEXT_REPOSITORY_STALE');
  if (planning.plans?.status !== 'CURRENT' || planning.requirements?.status !== 'CURRENT') reject('TASK_CONTEXT_PLANNING_STALE');
  const registry = planning.plans.record, current = registry?.plans?.findLast(item => item.planStatus === 'proposed');
  if (!current) reject('TASK_CONTEXT_PLAN_REQUIRED');
  validatePlan(current, identity);
  if (selection.planId != null && (current.planId !== selection.planId || current.planRevision !== selection.planRevision || current.planDigest !== selection.planDigest)) reject('TASK_CONTEXT_PLAN_SUBSTITUTION');
  const decision = registry.approvalProjection?.decisions?.find(item => item.planId === current.planId && item.planRevision === current.planRevision && item.planDigest === current.planDigest);
  if (registry.approvalProjection?.status !== 'CURRENT' || decision?.status !== 'APPROVED' ||
      decision.approval?.bindingStatus !== 'EXACT' || decision.approval?.decisionStatus !== 'ACTIVE' || workspace.authorization?.status !== 'CURRENT') reject('TASK_CONTEXT_APPROVAL_REQUIRED');
  const linked = planningBinding(current);
  if (!linked) reject('TASK_CONTEXT_UNQUALIFIED_PLAN');
  const requirements = planning.requirements.record, guided = planning.discovery?.record;
  const session = guided?.sessions?.find(item => item.sessionId === linked.sessionId);
  for (const record of [registry, requirements, guided, planning.architecture?.record]) {
    if (record?.projectId !== identity.projectId || record.projectIdentityDigest !== identity.identityDigest || record.canonicalRepositoryRoot !== identity.repositoryRoot) reject('TASK_CONTEXT_PROJECT_INVALID');
  }
  if (!session || session.status !== 'CONFIRMED' || session.requirementsRevision !== requirements.revision || session.requirementsDigest !== requirements.integrityDigest ||
      current.requirementIds.some(id => !session.requirementIds.includes(id) || !requirements.requirements.some(item => item.requirementId === id && item.status === 'accepted-for-planning'))) reject('TASK_CONTEXT_REQUIREMENTS_STALE');
  const architecture = linked.architecture.map(ref => {
    const record = planning.architecture.record.decisions.find(item => item.decisionId === ref.decisionId);
    const validity = planning.architecture.workspaceValidity?.find(item => item.decisionId === ref.decisionId && item.revision === ref.revision);
    if (!record || record.revision !== ref.revision || record.proposalDigest !== ref.digest || validity?.status !== 'CURRENT' || record.planningBinding?.contextDigest !== linked.contextDigest ||
        !workspace.profile.provenance?.evidence?.includes(record.planningBinding.profileDigest)) reject('TASK_CONTEXT_ARCHITECTURE_STALE');
    return { ...ref, authority: 'recommendation-only' };
  });
  const schedule = planning.taskSchedule;
  if (schedule?.status !== 'CURRENT' || schedule.schedule?.projectId !== identity.projectId || schedule.schedule.projectIdentityDigest !== identity.identityDigest ||
      schedule.schedule.planIdentity !== `${current.planId}:r${current.planRevision}` || schedule.schedule.planDigest !== current.planDigest) reject('TASK_CONTEXT_SCHEDULE_REQUIRED');
  const ready = [...schedule.readyTaskIds].sort();
  const taskId = selection.taskId ?? ready[0];
  if (!taskId) reject('TASK_CONTEXT_NO_READY_TASK');
  const task = current.tasks.find(item => item.id === taskId), scheduled = schedule.schedule.tasks.find(item => item.taskId === taskId);
  if (!task || !scheduled) reject('TASK_CONTEXT_TASK_UNKNOWN');
  if (canonicalJson(task.dependencies) !== canonicalJson(scheduled.dependencies)) reject('TASK_CONTEXT_SCHEDULE_CONFLICT');
  const criteria = (task.criterionRefs ?? []).map(ref => {
    const requirement = requirements.requirements.find(item => item.requirementId === ref.requirementId);
    if (!requirement || !task.requirementIds.includes(ref.requirementId) || !Number.isSafeInteger(ref.criterionIndex) || !requirement.acceptanceCriteria[ref.criterionIndex]) reject('TASK_CONTEXT_REQUIREMENTS_STALE');
    return { ...ref, text: requirement.acceptanceCriteria[ref.criterionIndex] };
  });
  const effectiveState = ['COMPLETED', 'IN_PROGRESS', 'FAILED', 'BLOCKED'].includes(scheduled.status) ? scheduled.status : ready.includes(taskId) ? 'READY' : 'WAITING';
  const packet = { schema: 'EC-ARCHAITECT-APPROVED-TASK-CONTEXT-V1', authority: 'CONTEXT_ONLY',
    project: { projectId: identity.projectId, identityDigest: identity.identityDigest, repositoryRoot: identity.repositoryRoot },
    plan: { planId: current.planId, revision: current.planRevision, digest: current.planDigest, approval: { status: decision.status, eventId: decision.approval.eventId, approvalId: decision.approval.approvalId } },
    requirements: { revision: requirements.revision, digest: requirements.integrityDigest, references: current.requirementIds }, architecture,
    task: { taskId, objective: task.objective, state: effectiveState, dependencies: task.dependencies, acceptanceCriteria: task.acceptanceCriteria, requirementIds: task.requirementIds, criteria },
    scope: { kind: 'PLAN_WIDE_CEILING', files: current.authorizedImplementationScope.files, taskSpecificScope: 'NOT_SEPARATELY_DEFINED', exclusions: current.explicitExclusions },
    verification: { requirements: task.verificationRequirements, commands: current.authorizedImplementationScope.verificationCommands, status: 'NOT_RUN', basis: 'No execution or verification is performed by task retrieval.' },
    repository: { status: 'CURRENT', profileEvidence: workspace.profile.provenance.evidence, gitHead: workspace.profile.gitEvidence?.head ?? null, observations: workspace.profile.freshnessAssessment?.sourceContentDigests ?? {}, coverage: 'Qualified bounded repository observations; not an OS snapshot.' },
    schedule: { scheduleId: schedule.schedule.scheduleId, revision: schedule.schedule.revision, readyTaskIds: ready },
    implementationAuthorization: 'NOT_GRANTED', controlledExecutionAuthorization: 'NOT_GRANTED', providerDispatch: 'DISABLED',
    developerControlled: { permissions: 'SEPARATE_EXPLICIT_USER_PERMISSION_IN_YOUR_CODING_CLIENT', workObserved: false, result: 'UNVERIFIED' },
    controlledExecution: { status: 'BLOCKED', reasons: ['CONTAINMENT_NOT_QUALIFIED', 'EXECUTION_AUTHORIZATION_NOT_GRANTED'] },
    nextAction: effectiveState === 'READY' ? 'REVIEW_SCOPE_AND_AUTHORIZE_IN_YOUR_CODING_CLIENT' : effectiveState === 'WAITING' ? 'WAIT_FOR_DEPENDENCIES' : 'REVIEW_PERSISTED_TASK_STATE',
    snapshot: { planRegistryRevision: registry.revision, requirementsDigest: requirements.integrityDigest, architectureDigest: planning.architecture.record.integrityDigest, discoveryDigest: guided.integrityDigest, authorizationSequence: workspace.authorization.sequence } };
  return { ...packet, contextDigest: digest(packet) };
}

export function taskExecutionReadiness(workspace, selection = {}) {
  try {
    const context = approvedTaskContext(workspace, selection);
    return { projectId: context.project.projectId, taskId: context.task.taskId, contextDigest: context.contextDigest,
      developerControlled: { status: context.task.state, nextAction: context.nextAction, implementationAuthorization: 'NOT_GRANTED', workObserved: false },
      controlledExecution: context.controlledExecution, providerDispatch: 'DISABLED', verification: 'NOT_RUN' };
  } catch (error) {
    if (['TASK_CONTEXT_SELECTION_INVALID', 'TASK_CONTEXT_PROJECT_INVALID', 'TASK_CONTEXT_TASK_UNKNOWN', 'TASK_CONTEXT_PLAN_SUBSTITUTION'].includes(error.code)) throw error;
    return { projectId: workspace?.project?.identity?.projectId ?? null, developerControlled: { status: 'BLOCKED', nextAction: 'REVIEW_CURRENT_REPOSITORY_AND_APPROVED_PLAN', implementationAuthorization: 'NOT_GRANTED', workObserved: false },
      controlledExecution: { status: 'BLOCKED', reasons: ['CONTAINMENT_NOT_QUALIFIED', 'EXECUTION_AUTHORIZATION_NOT_GRANTED'] }, providerDispatch: 'DISABLED', verification: 'NOT_RUN', reasonCodes: [error.code ?? 'TASK_CONTEXT_UNAVAILABLE'] };
  }
}
