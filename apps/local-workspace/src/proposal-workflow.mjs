import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createProjectIdentity } from './platform-contracts.mjs';
import { interpretObjective } from './requirement-interpreter.mjs';
import { evaluateArchitecture } from './architecture-strategy.mjs';
import { decomposeEngineeringTasks, validateTaskGraph } from './engineering-intelligence.mjs';
import { createRoleContract, createRoleOutput, validateRoleContract, validateRoleOutput } from './agent-role-contracts.mjs';
import { createDurableHandoff, validateDurableHandoff } from './agent-handoff.mjs';
import { FRESHNESS_SCHEMA, FRESHNESS_STATES, buildCurrentIntelligence, compareFreshnessSnapshots, validateFreshnessSnapshot } from './freshness-orchestration.mjs';

export const PROPOSAL_SCHEMA = 'EC-ARCHAITECT-ENGINEERING-PROPOSAL-WORKFLOW-V1';
export const PROPOSAL_STATES = Object.freeze([
  'CREATED', 'PRODUCT_OWNER_PROCESSING', 'PRODUCT_OWNER_COMPLETED',
  'ARCHITECT_PROCESSING', 'ARCHITECT_COMPLETED', 'PLANNER_PROCESSING',
  'PLANNER_COMPLETED', 'PROPOSAL_READY', 'BLOCKED', 'FAILED', 'CANCELLED',
]);
const ROLES = Object.freeze(['product-owner', 'architect', 'planner']);
const STAGE_BY_ROLE = Object.freeze({ 'product-owner': ['CREATED', 'PRODUCT_OWNER_PROCESSING', 'PRODUCT_OWNER_COMPLETED'], architect: ['PRODUCT_OWNER_COMPLETED', 'ARCHITECT_PROCESSING', 'ARCHITECT_COMPLETED'], planner: ['ARCHITECT_COMPLETED', 'PLANNER_PROCESSING', 'PLANNER_COMPLETED'] });
const now = () => new Date().toISOString();
function canonical(value) { if (Array.isArray(value)) return `[${value.map(item => item === undefined ? 'null' : canonical(item)).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`; if (value === undefined) return 'null'; return JSON.stringify(value); }
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
const unique = values => [...new Set((values ?? []).map(String).filter(Boolean))].sort();
const roleId = role => `r2b-${role}`;
function integrityBody(proposal) { return Object.fromEntries(Object.entries(proposal).filter(([key]) => key !== 'proposalIntegrity')); }
function proposalIntegrityDigest(proposal) { return digest(integrityBody(proposal)); }
function evidenceBindingDigest(proposal) { return digest({ proposalId: proposal.proposalId, projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, context: proposal.context, scan: proposal.scan, memory: proposal.memory, sourceEvidence: proposal.sourceEvidence, freshness: proposal.freshness, freshnessAssessment: proposal.freshnessAssessment, freshnessAssessmentHistory: proposal.freshnessAssessmentHistory, evidenceProvenance: proposal.evidenceProvenance }); }
function validateFreshnessBundle(freshness, identity) {
  if (freshness == null) return { schema: FRESHNESS_SCHEMA, version: 1, status: 'UNVERIFIED', projectIdentityDigest: identity.identityDigest, repositoryRoot: identity.repositoryRoot, scanId: null, scanIdentityDigest: null, repositorySnapshotId: null, sourceContentDigestSchema: 'EC-ARCHAITECT-SOURCE-DIGEST-MAP-V1', sourceContentDigestIdentity: digest({}), sourceContentDigestCount: 0, sourceContentDigests: {}, manifestDigest: null, indexSnapshotId: null, graphSnapshotId: null, evaluatedAt: now(), reducedConfidence: true, diagnostics: ['FRESHNESS_BUNDLE_MISSING'], sourceStatus: null };
  if (freshness.schema !== FRESHNESS_SCHEMA || freshness.version !== 1 || !FRESHNESS_STATES.includes(freshness.status) || freshness.projectIdentityDigest !== identity.identityDigest || freshness.repositoryRoot !== identity.repositoryRoot || !freshness.sourceContentDigests || typeof freshness.sourceContentDigests !== 'object' || Array.isArray(freshness.sourceContentDigests)) throw new Error('PROPOSAL_FRESHNESS_BUNDLE_INVALID');
  if (Object.keys(freshness.sourceContentDigests).some(item => item.startsWith('/') || item.includes('..') || item.includes('\\'))) throw new Error('PROPOSAL_FRESHNESS_PATH_INVALID');
  if (freshness.status !== 'UNVERIFIED') { try { validateFreshnessSnapshot(freshness, { requireCurrent: freshness.status === 'CURRENT' }); } catch (error) { throw new Error(error.message === 'FRESHNESS_SNAPSHOT_INCOMPLETE' ? 'PROPOSAL_FRESHNESS_BUNDLE_INCOMPLETE' : 'PROPOSAL_FRESHNESS_BUNDLE_INVALID'); } }
  if (freshness.status === 'CURRENT' && (!freshness.manifestDigest || !freshness.indexSnapshotId || !freshness.graphSnapshotId || !freshness.scanId || !freshness.scanIdentityDigest || !freshness.repositorySnapshotId)) throw new Error('PROPOSAL_FRESHNESS_BUNDLE_INCOMPLETE');
  return JSON.parse(JSON.stringify(freshness));
}
function stageOutputBindingDigest(proposal, role, output) { return digest({ proposalId: proposal.proposalId, projectId: proposal.projectId, role, output }); }
function handoffBindingDigest(proposal, handoff) { return digest({ proposalId: proposal.proposalId, projectId: proposal.projectId, sourceOutputId: handoff.sourceOutputId, destinationRole: handoff.destinationRole, handoffId: handoff.handoffId }); }
function cancellationIdentity(proposal, role, request) { return digest({ cancellationId: request.cancellationId, proposalId: proposal.proposalId, projectId: proposal.projectId, taskId: request.taskId, requestId: request.requestId, operationId: request.operationId, role, revision: request.revision }); }
function stageTaskIdentity(proposal, role) { const stage = proposal.stages[role]; return { taskId: stage.taskId, taskIdentityDigest: digest({ taskId: stage.taskId, proposalId: proposal.proposalId, projectId: proposal.projectId, stage: role, sourceRole: role, destinationRole: role === 'product-owner' ? 'architect' : role === 'architect' ? 'planner' : null, contractId: proposal.contracts[role].contractId }) }; }
function initializeStageIdentities(proposal) { for (const role of ROLES) { const stage = proposal.stages[role]; stage.taskId ??= crypto.randomUUID(); stage.taskIdentityDigest = stageTaskIdentity(proposal, role).taskIdentityDigest; stage.requestIdentity ??= null; } return proposal; }
function requestInputIdentity(proposal, role, taskIdentityDigest) { return digest({ proposalId: proposal.proposalId, projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, role, taskIdentityDigest, contractId: proposal.contracts[role].contractId, request: proposal.request, objective: proposal.objective, freshness: proposal.freshness, evidenceProvenance: proposal.evidenceProvenance, context: role === 'product-owner' ? proposal.context : undefined, scan: role === 'product-owner' ? proposal.scan : undefined, memory: role === 'product-owner' ? proposal.memory : undefined, sourceEvidence: role === 'product-owner' ? proposal.sourceEvidence : undefined, alternatives: role === 'architect' ? proposal.alternatives : undefined, requestedTasks: role === 'planner' ? proposal.requestedTasks : undefined }); }
function refreshProposalBindings(proposal) {
  proposal.evidenceBinding = evidenceBindingDigest(proposal);
  for (const role of ROLES) { const stage = proposal.stages?.[role]; if (stage?.output) { stage.output.proposalId = proposal.proposalId; stage.output.outputId = stage.outputId; stage.outputBindingDigest = stageOutputBindingDigest(proposal, role, stage.output); } }
  for (const handoff of proposal.handoffs ?? []) { handoff.proposalId = proposal.proposalId; handoff.handoffBindingDigest = handoffBindingDigest(proposal, handoff); }
  return proposal;
}
function refreshProposalIntegrity(proposal) { refreshProposalBindings(proposal); proposal.proposalIntegrity = proposalIntegrityDigest(proposal); return proposal; }
async function writeAtomic(file, value, fsOps = fs, beforePublish = null) {
  await fsOps.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let published = false;
  try {
    const handle = await fsOps.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    if (beforePublish) await beforePublish();
    await fsOps.rename(temporary, file); published = true;
    try { const directory = await fsOps.open(path.dirname(file), 'r'); try { await directory.sync(); } finally { await directory.close(); } } catch {}
    try { await fsOps.chmod(file, 0o600); } catch {}
  } catch (error) {
    if (!published) { try { await fsOps.rm(temporary, { force: true }); } catch {} }
    throw error;
  }
}

function bindingError(proposal, identity) { if (!identity?.identityDigest || proposal.projectId !== identity.projectId || proposal.projectIdentityDigest !== identity.identityDigest) throw new Error('PROPOSAL_PROJECT_MISMATCH'); }
function assertState(state) { if (!PROPOSAL_STATES.includes(state)) throw new Error('PROPOSAL_STATE_INVALID'); }
function transition(proposal, state, actor = 'coordinator', evidence = [], diagnostic = null) {
  assertState(state); const allowed = { CREATED: ['PRODUCT_OWNER_PROCESSING', 'CANCELLED'], PRODUCT_OWNER_PROCESSING: ['PRODUCT_OWNER_COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'], PRODUCT_OWNER_COMPLETED: ['ARCHITECT_PROCESSING', 'BLOCKED', 'CANCELLED'], ARCHITECT_PROCESSING: ['ARCHITECT_COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'], ARCHITECT_COMPLETED: ['PLANNER_PROCESSING', 'BLOCKED', 'CANCELLED'], PLANNER_PROCESSING: ['PLANNER_COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'], PLANNER_COMPLETED: ['PROPOSAL_READY', 'BLOCKED', 'CANCELLED'], PROPOSAL_READY: ['CANCELLED'], BLOCKED: ['PRODUCT_OWNER_PROCESSING', 'ARCHITECT_PROCESSING', 'PLANNER_PROCESSING', 'CANCELLED'], FAILED: ['PRODUCT_OWNER_PROCESSING', 'ARCHITECT_PROCESSING', 'PLANNER_PROCESSING', 'CANCELLED'], CANCELLED: [] };
  if (proposal.state !== state && !allowed[proposal.state]?.includes(state)) throw new Error('PROPOSAL_TRANSITION_INVALID');
  const at = now(); proposal.state = state; proposal.updatedAt = at; proposal.revision += 1; proposal.history.push({ state, previousState: proposal.history.at(-1)?.state ?? null, actor, at, evidence: unique(evidence), diagnostic });
  return proposal;
}

export function createProposal({ project, objective, request = objective, context = {}, scan = null, memory = [], evidence = [], alternatives = null, tasks = null, freshness = null } = {}) {
  if (!project?.id || !objective || typeof objective !== 'string') throw new Error('PROPOSAL_INPUT_INVALID');
  return createProjectIdentity(project).then(projectIdentity => {
    const createdAt = now(); const runtimeId = crypto.randomUUID();
    const contracts = Object.fromEntries(ROLES.map(role => [role, createRoleContract({ role, agentId: roleId(role), projectIdentity, runtimeId })]));
    const verifiedFreshness = validateFreshnessBundle(freshness, projectIdentity); const body = { schema: PROPOSAL_SCHEMA, version: 1, proposalId: crypto.randomUUID(), projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, repositoryRoot: projectIdentity.repositoryRoot, runtimeId, request: String(request).trim(), objective: String(objective).trim(), context, scan, memory, sourceEvidence: unique(evidence), evidenceProvenance: { userRequirements: ['request', 'objective'], callerSuppliedContext: ['context', 'scan', 'memory', 'sourceEvidence'], repositoryObserved: verifiedFreshness.status === 'CURRENT' ? ['freshness-bound-evidence'] : [], unverified: verifiedFreshness.status === 'CURRENT' ? [] : ['context', 'scan', 'memory', 'sourceEvidence'] }, freshness: verifiedFreshness, readiness: verifiedFreshness.status === 'CURRENT' ? 'EVIDENCE_CURRENT' : 'EVIDENCE_UNVERIFIED', alternatives, requestedTasks: tasks, contracts, stages: Object.fromEntries(ROLES.map(role => [role, { role, status: 'PENDING', output: null, outputId: null, startedAt: null, completedAt: null, failure: null }])), handoffs: [], unresolvedQuestions: [], risks: [], blockers: [], revisionHistory: [], proposalRevision: 1, state: 'CREATED', status: 'DRAFT', history: [{ state: 'CREATED', actor: 'coordinator', at: createdAt, evidence: [] }], createdAt, updatedAt: createdAt, revision: 0 };
    body.proposalIdentity = digest({ schema: body.schema, proposalId: body.proposalId, projectId: body.projectId, projectIdentityDigest: body.projectIdentityDigest, runtimeId, request: body.request, objective: body.objective, proposalRevision: body.proposalRevision });
    initializeStageIdentities(body); body.freshnessAssessment = null; body.freshnessAssessmentHistory = []; body.cancellations = []; return refreshProposalIntegrity(body);
  });
}

export function validateProposal(proposal, identity = null, { checkIntegrity = true, checkBindings = true } = {}) {
  if (!proposal || proposal.schema !== PROPOSAL_SCHEMA || proposal.version !== 1 || !proposal.proposalId || !proposal.proposalIdentity) throw new Error('PROPOSAL_INVALID');
  assertState(proposal.state); if (identity) bindingError(proposal, identity); if (!Array.isArray(proposal.history) || !proposal.stages || !Array.isArray(proposal.handoffs)) throw new Error('PROPOSAL_RECORD_INVALID');
  if (!Number.isSafeInteger(proposal.revision) || proposal.revision < 0 || !Number.isSafeInteger(proposal.proposalRevision) || proposal.proposalRevision < 1) throw new Error('PROPOSAL_REVISION_INVALID');
  if (!proposal.freshness || proposal.freshness.schema !== FRESHNESS_SCHEMA || !FRESHNESS_STATES.includes(proposal.freshness.status) || proposal.freshness.projectIdentityDigest !== proposal.projectIdentityDigest || proposal.freshness.repositoryRoot !== proposal.repositoryRoot) throw new Error('PROPOSAL_FRESHNESS_BUNDLE_INVALID');
  if (!Array.isArray(proposal.cancellations)) throw new Error('PROPOSAL_CANCELLATION_RECORD_INVALID');
  if (!Array.isArray(proposal.freshnessAssessmentHistory)) throw new Error('PROPOSAL_FRESHNESS_HISTORY_INVALID');
  for (const assessment of proposal.freshnessAssessmentHistory) if (!assessment?.assessmentId || assessment.proposalId !== proposal.proposalId || assessment.projectId !== proposal.projectId || assessment.projectIdentityDigest !== proposal.projectIdentityDigest) throw new Error('PROPOSAL_FRESHNESS_HISTORY_INVALID');
  if (proposal.freshnessAssessment && (!proposal.freshnessAssessment.assessmentId || proposal.freshnessAssessmentHistory.at(-1)?.assessmentId !== proposal.freshnessAssessment.assessmentId)) throw new Error('PROPOSAL_FRESHNESS_HISTORY_INVALID');
  if (!['EVIDENCE_CURRENT', 'EVIDENCE_UNVERIFIED'].includes(proposal.readiness)) throw new Error('PROPOSAL_FRESHNESS_READINESS_INVALID');
  if (proposal.freshness.status === 'CURRENT') { try { validateFreshnessSnapshot(proposal.freshness, { requireCurrent: true }); } catch (error) { throw new Error(error.message === 'FRESHNESS_DIGEST_MAP_INVALID' ? 'PROPOSAL_FRESHNESS_BUNDLE_INVALID' : 'PROPOSAL_FRESHNESS_IDENTITY_MISMATCH'); } }
  if (checkBindings && proposal.evidenceBinding !== evidenceBindingDigest(proposal)) throw new Error('PROPOSAL_EVIDENCE_BINDING_MISMATCH');
  for (const cancellation of proposal.cancellations) { if (!['CANCELLATION_REQUESTED', 'CANCELLING', 'CANCELLED'].includes(cancellation.status) || !cancellation.cancellationId || cancellation.proposalId !== proposal.proposalId || cancellation.projectId !== proposal.projectId || cancellation.projectIdentityDigest !== proposal.projectIdentityDigest || !cancellation.taskId || !cancellation.requestId || !cancellation.operationId || !cancellation.identityDigest || !Array.isArray(cancellation.resources) || !cancellation.cleanup || !['CLEANUP_COMPLETE', 'CLEANUP_PENDING', 'CLEANUP_FAILED', 'CLEANUP_NOT_REQUIRED'].includes(cancellation.cleanup.state) || cancellation.identityDigest !== cancellationIdentity(proposal, cancellation.role, cancellation)) throw new Error('PROPOSAL_CANCELLATION_IDENTITY_MISMATCH'); }
  for (const role of ROLES) {
    validateRoleContract(proposal.contracts?.[role], { projectIdentityDigest: proposal.projectIdentityDigest, role });
    const stage = proposal.stages[role];
    if (!stage || stage.role !== role || !['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'].includes(stage.status)) throw new Error('PROPOSAL_STAGE_INVALID');
    if (stage.output != null && (typeof stage.output !== 'object' || Array.isArray(stage.output))) throw new Error('PROPOSAL_STAGE_OUTPUT_INVALID');
    if (stage.output?.projectIdentityDigest && stage.output.projectIdentityDigest !== proposal.projectIdentityDigest) throw new Error('PROPOSAL_STAGE_OUTPUT_BINDING_MISMATCH');
    if (stage.output?.projectId && stage.output.projectId !== proposal.projectId) throw new Error('PROPOSAL_STAGE_OUTPUT_BINDING_MISMATCH');
    if (!stage.taskId || stage.taskIdentityDigest !== stageTaskIdentity(proposal, role).taskIdentityDigest) throw new Error('PROPOSAL_TASK_IDENTITY_MISMATCH');
    if (checkBindings && stage.requestIdentity) { const request = stage.requestIdentity; if (request.requestId == null || request.taskId !== stage.taskId || request.taskIdentityDigest !== stage.taskIdentityDigest || request.proposalId !== proposal.proposalId || request.projectId !== proposal.projectId || request.role !== role || request.contractId !== proposal.contracts[role].contractId || request.inputIdentity !== requestInputIdentity(proposal, role, stage.taskIdentityDigest)) throw new Error('PROPOSAL_REQUEST_IDENTITY_MISMATCH'); if (request.processIdentity && (request.processIdentity.proposalId !== proposal.proposalId || request.processIdentity.projectId !== proposal.projectId || request.processIdentity.taskId !== request.taskId || request.processIdentity.requestId !== request.requestId || request.processIdentity.operationId !== request.taskId || !Number.isInteger(request.processIdentity.pid) || !request.processIdentity.processStartIdentity || !request.processIdentity.ownerToken)) throw new Error('PROPOSAL_PROCESS_IDENTITY_MISMATCH'); }
    if (stage.roleOutput) { validateRoleOutput({ contract: proposal.contracts[role], output: stage.roleOutput }); const persistedOutput = Object.fromEntries(Object.entries(stage.output ?? {}).filter(([key]) => !['proposalId', 'outputId', 'outputBindingDigest'].includes(key))); if (stage.roleOutput.proposalId !== proposal.proposalId || stage.roleOutput.taskId !== stage.taskId || stage.roleOutput.taskIdentityDigest !== stage.taskIdentityDigest || stage.roleOutput.requestId !== stage.requestIdentity?.requestId || stage.roleOutput.inputIdentity !== stage.requestIdentity?.inputIdentity || JSON.stringify(stage.roleOutput.output) !== JSON.stringify(persistedOutput)) throw new Error('PROPOSAL_STAGE_OUTPUT_BINDING_MISMATCH'); }
    if (checkBindings && stage.output && (stage.output.proposalId !== proposal.proposalId || stage.output.outputId !== stage.outputId || stage.outputBindingDigest !== stageOutputBindingDigest(proposal, role, stage.output))) throw new Error('PROPOSAL_STAGE_OUTPUT_BINDING_MISMATCH');
    if (stage.status === 'COMPLETED' && (!stage.output || typeof stage.outputId !== 'string' || !stage.outputId)) throw new Error('PROPOSAL_STAGE_OUTPUT_INVALID');
  }
  for (const handoff of proposal.handoffs) {
    if (!handoff || handoff.sourceOutput !== handoff.sourceOutputId) throw new Error('PROPOSAL_HANDOFF_INVALID');
    if (checkBindings && (handoff.proposalId !== proposal.proposalId || handoff.handoffBindingDigest !== handoffBindingDigest(proposal, handoff))) throw new Error('PROPOSAL_HANDOFF_BINDING_MISMATCH');
    validateDurableHandoff(handoff, { projectIdentity: { projectId: proposal.projectId, identityDigest: proposal.projectIdentityDigest }, requireComplete: true });
  }
  if (checkBindings) {
    for (const historical of proposal.revisionHistory ?? []) {
      if (!historical || historical.proposalId !== proposal.proposalId || historical.projectId !== proposal.projectId || historical.projectIdentityDigest !== proposal.projectIdentityDigest || historical.proposalIntegrity !== proposalIntegrityDigest(historical)) throw new Error('PROPOSAL_HISTORY_BINDING_MISMATCH');
    }
  }
  const expected = digest({ schema: proposal.schema, proposalId: proposal.proposalId, projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, runtimeId: proposal.runtimeId, request: proposal.request, objective: proposal.objective, proposalRevision: proposal.proposalRevision });
  if (proposal.proposalIdentity !== expected) throw new Error('PROPOSAL_IDENTITY_MISMATCH');
  if (checkIntegrity && proposal.proposalIntegrity !== proposalIntegrityDigest(proposal)) throw new Error('PROPOSAL_INTEGRITY_MISMATCH');
  return proposal;
}

function requirementsStage(proposal) { const result = interpretObjective({ objective: proposal.objective, context: proposal.context, scan: proposal.scan, memory: proposal.memory }); return { schema: 'EC-ARCHAITECT-PRODUCT-OWNER-REQUIREMENTS-V1', role: 'product-owner', projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, request: proposal.request, requirements: result, explicitRequirements: result.functionalRequirements, inferredRequirements: result.assumptions, unresolvedQuestions: result.clarifications, freshness: proposal.freshness, evidenceProvenance: proposal.evidenceProvenance, authority: 'advisory-proposal' }; }
function architectureStage(proposal) { const alternatives = proposal.alternatives; if (!Array.isArray(alternatives) || alternatives.length < 2) throw Object.assign(new Error('PROPOSAL_ARCHITECTURE_EVIDENCE_INSUFFICIENT'), { missing: ['At least two evidence-backed alternatives'] }); const requirements = proposal.stages['product-owner'].output.requirements; const investigation = { findings: [] }; const evaluation = evaluateArchitecture({ objective: proposal.objective, requirements, investigation, context: proposal.context, memory: proposal.memory, alternatives }); return { schema: 'EC-ARCHAITECT-ARCHITECT-PROPOSAL-V1', role: 'architect', projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, evaluation, recommendation: { ...evaluation.recommendation, status: 'proposed', humanApprovalRequired: true }, unresolvedDecisions: evaluation.recommendation.uncertainty, freshness: proposal.freshness, evidenceProvenance: proposal.evidenceProvenance, authority: 'advisory-proposal' }; }
function plannerStage(proposal) { const architecture = proposal.stages.architect.output; const components = architecture.evaluation.recommendation.affectedComponents ?? []; const planTasks = decomposeEngineeringTasks({ objective: proposal.objective, affectedComponents: components, expectedFiles: [], verificationRequirements: [], tasks: proposal.requestedTasks }); const graph = validateTaskGraph(planTasks); return { schema: 'EC-ARCHAITECT-PLANNER-PROPOSAL-V1', role: 'planner', projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, tasks: graph.map(task => ({ ...task, owner: 'developer', authorizationGranted: false })), dependencies: graph.flatMap(task => task.dependencies), acceptanceCriteria: graph.flatMap(task => task.acceptanceCriteria), risks: ['Implementation authorization remains human-controlled.'], blockers: [], freshness: proposal.freshness, evidenceProvenance: proposal.evidenceProvenance, authority: 'advisory-proposal', executionAuthorized: false }; }

export class ProposalStore {
  constructor(dataDirectory, projectIdentity, { publicationFs = fs, cleanupFs = fs, publicationBarrier = null } = {}) { if (!dataDirectory || !projectIdentity?.identityDigest) throw new Error('PROPOSAL_STORE_INPUT_INVALID'); this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; this.publicationFs = publicationFs; this.cleanupFs = cleanupFs; this.publicationBarrier = publicationBarrier; }
  #file(id) { return path.join(this.dataDirectory, 'proposals', this.projectIdentity.projectId, `${id}.json`); }
  async #lock(file) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const lock = `${file}.lock`;
    const lockId = digest({ schema: 'EC-ARCHAITECT-PROPOSAL-LOCK-V1', file, projectId: this.projectIdentity.projectId });
    const processStartIdentity = pid => { try { const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000 }); return result.status === 0 ? result.stdout.trim() || null : null; } catch { return null; } };
    const owner = { schema: 'EC-ARCHAITECT-PROPOSAL-LOCK-V1', version: 1, token: crypto.randomUUID(), pid: process.pid, processStartIdentity: processStartIdentity(process.pid), lockId, acquiredAt: now() };
    if (!owner.processStartIdentity) throw new Error('PROPOSAL_LOCK_IDENTITY_UNAVAILABLE');
    const sameOwner = value => value?.schema === owner.schema && value?.version === owner.version && value?.token === owner.token && value?.pid === owner.pid && value?.processStartIdentity === owner.processStartIdentity && value?.lockId === owner.lockId;
    const assertOwned = async () => {
      let current;
      try { current = JSON.parse(await fs.readFile(lock, 'utf8')); } catch { throw new Error('PROPOSAL_LOCK_LOST'); }
      if (!sameOwner(current)) throw new Error('PROPOSAL_LOCK_LOST');
      const observed = processStartIdentity(owner.pid);
      if (!observed || observed !== owner.processStartIdentity) throw new Error('PROPOSAL_LOCK_LOST');
    };
    const release = async () => {
      try {
        const current = JSON.parse(await fs.readFile(lock, 'utf8'));
        if (sameOwner(current)) await fs.rm(lock, { force: true });
      } catch {}
    };
    release.assertOwned = assertOwned;
    const reclaim = async expected => {
      const quarantine = `${lock}.reclaim-${process.pid}-${crypto.randomUUID()}`;
      try { await fs.rename(lock, quarantine); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      try {
        const moved = JSON.parse(await fs.readFile(quarantine, 'utf8'));
        if (moved?.token !== expected?.token || moved?.lockId !== lockId) throw new Error('PROPOSAL_LOCK_RECLAIM_RACE');
        await fs.rm(quarantine, { force: true }); return true;
      } catch (error) {
        try { await fs.rename(quarantine, `${lock}.ambiguous-${crypto.randomUUID()}`); } catch {}
        throw error;
      }
    };
    let ambiguous = false;
    for (let i = 0; i < 200; i += 1) {
      try {
        const handle = await fs.open(lock, 'wx', 0o600);
        try { await handle.writeFile(JSON.stringify(owner), 'utf8'); await handle.sync(); }
        catch (writeError) { try { await handle.close(); } catch {} try { await fs.rm(lock, { force: true }); } catch {} throw writeError; }
        await handle.close();
        return release;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let current;
        try { current = JSON.parse(await fs.readFile(lock, 'utf8')); } catch { ambiguous = true; await new Promise(resolve => setTimeout(resolve, 5)); continue; }
        if (current?.schema !== owner.schema || current?.version !== owner.version || !current?.token || !current?.lockId || !current?.pid || !current?.processStartIdentity || current.lockId !== lockId) { ambiguous = true; await new Promise(resolve => setTimeout(resolve, 5)); continue; }
        const observed = processStartIdentity(current.pid);
        if (observed === current.processStartIdentity) { await new Promise(resolve => setTimeout(resolve, 5)); continue; }
        if (observed == null) {
          try { process.kill(Number(current.pid), 0); ambiguous = true; await new Promise(resolve => setTimeout(resolve, 5)); continue; }
          catch (probeError) { if (probeError.code === 'EPERM') { await new Promise(resolve => setTimeout(resolve, 5)); continue; } if (probeError.code !== 'ESRCH') throw probeError; }
        }
        await reclaim(current);
      }
    }
    throw new Error(ambiguous ? 'PROPOSAL_LOCK_AMBIGUOUS' : 'PROPOSAL_STORE_BUSY');
  }
  #attach(proposal) { Object.defineProperty(proposal, '_loadedRevision', { value: proposal.revision ?? 0, writable: true, enumerable: false, configurable: true }); return proposal; }
  async create(proposal) { validateProposal(proposal, this.projectIdentity); const file = this.#file(proposal.proposalId), release = await this.#lock(file); try { try { return { duplicate: true, proposal: this.#attach(validateProposal(JSON.parse(await fs.readFile(file, 'utf8')), this.projectIdentity)) }; } catch (error) { if (error.code !== 'ENOENT') throw error; } await writeAtomic(file, proposal, this.publicationFs, release.assertOwned); return { duplicate: false, proposal: this.#attach(proposal) }; } finally { await release(); } }
  async get(id) { try { return this.#attach(validateProposal(JSON.parse(await fs.readFile(this.#file(id), 'utf8')), this.projectIdentity)); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
  async save(proposal) {
    validateProposal(proposal, this.projectIdentity, { checkIntegrity: false, checkBindings: false });
    const file = this.#file(proposal.proposalId), release = await this.#lock(file);
    try {
      const current = await this.get(proposal.proposalId);
      if (!current) throw new Error('PROPOSAL_NOT_FOUND');
      if (!Number.isSafeInteger(proposal._loadedRevision)) throw new Error('PROPOSAL_REVISION_BASELINE_REQUIRED');
      if (current.revision !== proposal._loadedRevision) throw new Error('PROPOSAL_CONCURRENT_UPDATE');
      if (!Number.isSafeInteger(proposal.revision) || proposal.revision <= proposal._loadedRevision) throw new Error('PROPOSAL_REVISION_REQUIRED');
      for (const role of ROLES) { const stage = proposal.stages[role]; if (stage.requestIdentity && stage.status === 'FAILED') { stage.requestIdentity = { ...stage.requestIdentity, requestId: crypto.randomUUID(), inputIdentity: requestInputIdentity(proposal, role, stage.taskIdentityDigest) }; } }
      refreshProposalIntegrity(proposal);
      validateProposal(proposal, this.projectIdentity);
      await writeAtomic(file, proposal, this.publicationFs, release.assertOwned);
      proposal._loadedRevision = proposal.revision;
      return proposal;
    } finally { await release(); }
  }
  async list() { try { const names = await fs.readdir(path.join(this.dataDirectory, 'proposals', this.projectIdentity.projectId)); return (await Promise.all(names.filter(n => n.endsWith('.json')).sort().map(n => this.get(n.slice(0, -5))))).filter(Boolean); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } }
}

export class ProposalWorkflow {
  constructor({ dataDirectory, projectIdentity, store = null } = {}) { this.projectIdentity = projectIdentity; this.store = store ?? new ProposalStore(dataDirectory, projectIdentity); }
  async start(input) { const proposal = await createProposal({ ...input, project: { ...input.project, repositoryPath: this.projectIdentity.repositoryRoot } }); if (proposal.projectIdentityDigest !== this.projectIdentity.identityDigest) throw new Error('PROPOSAL_PROJECT_MISMATCH'); const created = await this.store.create(proposal); return created.proposal; }
  async recover(proposalId) { return this.store.get(proposalId); }
  async revalidateFreshness(proposalId, freshness) { const proposal = await this.store.get(proposalId); if (!proposal) throw new Error('PROPOSAL_NOT_FOUND'); if (ROLES.some(role => proposal.stages[role].status === 'COMPLETED')) throw new Error('PROPOSAL_FRESHNESS_REVISION_REQUIRED'); proposal.freshness = validateFreshnessBundle(freshness, this.projectIdentity); proposal.readiness = proposal.freshness.status === 'CURRENT' ? 'EVIDENCE_CURRENT' : 'EVIDENCE_UNVERIFIED'; proposal.evidenceProvenance.repositoryObserved = proposal.freshness.status === 'CURRENT' ? ['freshness-bound-evidence'] : []; proposal.evidenceProvenance.unverified = proposal.freshness.status === 'CURRENT' ? [] : ['context', 'scan', 'memory', 'sourceEvidence']; proposal.revision += 1; proposal.updatedAt = now(); return this.store.save(proposal); }
  async revalidateFreshnessFromRepository(proposalId, { dataDirectory, signal, readHooks = {}, discoveryHooks = {} } = {}) {
    if (!dataDirectory) throw new Error('PROPOSAL_FRESHNESS_DATA_DIRECTORY_REQUIRED');
    const proposal = await this.store.get(proposalId); if (!proposal) throw new Error('PROPOSAL_NOT_FOUND');
    if (ROLES.some(role => proposal.stages[role].status === 'COMPLETED')) throw new Error('PROPOSAL_FRESHNESS_REVISION_REQUIRED');
    const current = await buildCurrentIntelligence({ dataDirectory, projectIdentity: this.projectIdentity, repositoryRoot: this.projectIdentity.repositoryRoot, signal, readHooks, discoveryHooks });
    const observed = current.freshness ?? current;
    const baseline = proposal.freshness.status === 'UNVERIFIED' && observed.status === 'CURRENT';
    const comparison = baseline ? { outcome: 'CURRENT', diagnostics: [], changed: [], missing: [], added: [] } : compareFreshnessSnapshots(proposal.freshness, observed);
    const original = JSON.parse(JSON.stringify(proposal.freshness));
    if (baseline) proposal.freshness = validateFreshnessBundle(observed, this.projectIdentity);
    const assessment = { schema: 'EC-ARCHAITECT-FRESHNESS-COMPARISON-V1', version: 1, assessmentId: crypto.randomUUID(), proposalId: proposal.proposalId, projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, original, current: JSON.parse(JSON.stringify(observed)), comparedAt: now(), outcome: comparison.outcome, diagnostics: comparison.diagnostics, changed: comparison.changed, missing: comparison.missing, added: comparison.added, renamed: comparison.renamed ?? [] };
    proposal.freshnessAssessmentHistory = [...(proposal.freshnessAssessmentHistory ?? []), assessment]; proposal.freshnessAssessment = assessment;
    proposal.readiness = comparison.outcome === 'CURRENT' ? 'EVIDENCE_CURRENT' : 'EVIDENCE_UNVERIFIED';
    proposal.evidenceProvenance.repositoryObserved = comparison.outcome === 'CURRENT' ? ['freshness-bound-evidence'] : [];
    proposal.evidenceProvenance.unverified = comparison.outcome === 'CURRENT' ? [] : ['context', 'scan', 'memory', 'sourceEvidence'];
    proposal.revision += 1; proposal.updatedAt = now(); return this.store.save(proposal);
  }
  async cancel(proposalId, { role, cancellationId, reason = 'cancelled', resources = [] } = {}) {
    if (!ROLES.includes(role) || !cancellationId) throw new Error('PROPOSAL_CANCELLATION_IDENTITY_REQUIRED');
    const proposal = await this.store.get(proposalId); if (!proposal) throw new Error('PROPOSAL_NOT_FOUND');
    const stage = proposal.stages[role]; const request = stage.requestIdentity;
    if (!request?.requestId || !request.taskId || request.proposalId !== proposal.proposalId || request.projectId !== proposal.projectId) throw new Error('PROPOSAL_CANCELLATION_TARGET_INVALID');
    const operationId = request.taskId;
    const existing = proposal.cancellations.find(item => item.cancellationId === cancellationId);
    if (existing) { if (existing.identityDigest !== cancellationIdentity(proposal, role, { ...existing, cancellationId })) throw new Error('PROPOSAL_CANCELLATION_CONFLICT'); return proposal; }
    if (stage.status === 'COMPLETED' || proposal.state === 'PROPOSAL_READY') throw new Error('PROPOSAL_CANCELLATION_COMPLETED');
    if (proposal.state === 'CANCELLED') throw new Error('PROPOSAL_CANCELLATION_TERMINAL');
    const ownedResources = [];
    for (const resource of resources) { const item = { path: String(resource.path ?? ''), ownerToken: String(resource.ownerToken ?? '') }; if (item.path && item.ownerToken === operationId) { try { const stat = await fs.lstat(item.path); item.identity = { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 }; } catch (error) { if (error.code !== 'ENOENT') throw new Error('PROPOSAL_CLEANUP_OWNERSHIP_UNAVAILABLE'); item.identity = null; } ownedResources.push(item); } }
    if (ownedResources.length !== resources.length || ownedResources.some(resource => !path.isAbsolute(resource.path))) throw new Error('PROPOSAL_CLEANUP_OWNERSHIP_INVALID');
    const record = { schema: 'EC-ARCHAITECT-PROPOSAL-CANCELLATION-V1', version: 1, cancellationId, proposalId: proposal.proposalId, projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, taskId: request.taskId, requestId: request.requestId, operationId, role, owner: role, requestedAt: now(), status: 'CANCELLATION_REQUESTED', revision: proposal.revision, reason, resources: ownedResources, cleanup: { state: ownedResources.length ? 'CLEANUP_PENDING' : 'CLEANUP_NOT_REQUIRED', attemptedAt: null, completedAt: null, failures: [] } };
    record.identityDigest = cancellationIdentity(proposal, role, record); proposal.cancellations.push(record); proposal.revision += 1; proposal.updatedAt = now(); await this.store.save(proposal);
    record.status = 'CANCELLING'; proposal.revision += 1; proposal.updatedAt = now(); await this.store.save(proposal);
    record.status = 'CANCELLED'; transition(proposal, 'CANCELLED', role, [cancellationId], reason); proposal.status = 'CANCELLED'; return this.store.save(proposal);
  }
  async cleanupCancellationResources(proposalId, cancellationId) {
    const proposal = await this.store.get(proposalId); if (!proposal) throw new Error('PROPOSAL_NOT_FOUND'); const record = proposal.cancellations.find(item => item.cancellationId === cancellationId); if (!record) throw new Error('PROPOSAL_CANCELLATION_NOT_FOUND'); if (record.cleanup.state === 'CLEANUP_NOT_REQUIRED' || record.cleanup.state === 'CLEANUP_COMPLETE') return proposal;
    record.cleanup.state = 'CLEANUP_PENDING'; record.cleanup.attemptedAt = now(); record.cleanup.failures = [];
    for (const resource of record.resources) { try { const stat = await this.store.cleanupFs.lstat(resource.path); const identity = { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 }; if (resource.identity && JSON.stringify(identity) !== JSON.stringify(resource.identity)) { record.cleanup.failures.push({ path: resource.path, code: 'RESOURCE_OWNERSHIP_CHANGED' }); continue; } await this.store.cleanupFs.rm(resource.path, { recursive: true, force: false }); } catch (error) { if (error.code !== 'ENOENT') record.cleanup.failures.push({ path: resource.path, code: error.code ?? error.message }); } }
    record.cleanup.state = record.cleanup.failures.length ? 'CLEANUP_FAILED' : 'CLEANUP_COMPLETE'; record.cleanup.completedAt = record.cleanup.failures.length ? null : now(); proposal.revision += 1; proposal.updatedAt = now(); return this.store.save(proposal);
  }
  async associateOperationProcess(proposalId, { role, pid, processStartIdentity, ownerToken } = {}) {
    if (!ROLES.includes(role) || !Number.isInteger(pid) || pid <= 0 || !processStartIdentity || !ownerToken) throw new Error('PROPOSAL_PROCESS_IDENTITY_REQUIRED');
    const proposal = await this.store.get(proposalId); if (!proposal) throw new Error('PROPOSAL_NOT_FOUND'); const request = proposal.stages[role].requestIdentity; if (!request?.requestId) throw new Error('PROPOSAL_PROCESS_OPERATION_INVALID');
    const association = { projectId: proposal.projectId, projectIdentityDigest: proposal.projectIdentityDigest, proposalId: proposal.proposalId, taskId: request.taskId, requestId: request.requestId, operationId: request.taskId, role, pid, processStartIdentity, ownerToken, associatedAt: now() };
    proposal.stages[role].requestIdentity.processIdentity = association; proposal.revision += 1; proposal.updatedAt = now(); return this.store.save(proposal);
  }
  async verifyOperationProcess(proposalId, { role, pid, processStartIdentity, ownerToken } = {}) {
    const proposal = await this.store.get(proposalId); if (!proposal) throw new Error('PROPOSAL_NOT_FOUND'); const association = proposal.stages[role]?.requestIdentity?.processIdentity; if (!association || association.proposalId !== proposal.proposalId || association.projectId !== proposal.projectId || association.pid !== pid || association.processStartIdentity !== processStartIdentity || association.ownerToken !== ownerToken) throw new Error('PROPOSAL_PROCESS_IDENTITY_MISMATCH'); return true;
  }
  async runStage(proposalId, role, options = {}) {
    if (!ROLES.includes(role)) throw new Error('PROPOSAL_ROLE_INVALID'); const proposal = await this.store.get(proposalId); if (!proposal) throw new Error('PROPOSAL_NOT_FOUND'); let stage = proposal.stages[role]; const [required, processing, completed] = STAGE_BY_ROLE[role];
    const task = stageTaskIdentity(proposal, role); const inputIdentity = requestInputIdentity(proposal, role, task.taskIdentityDigest);
    if (stage.requestIdentity && options.requestId && stage.requestIdentity.requestId !== options.requestId) throw new Error('PROPOSAL_REQUEST_CONFLICT');
    if (stage.requestIdentity && options.inputIdentity && stage.requestIdentity.inputIdentity !== options.inputIdentity) throw new Error('PROPOSAL_REQUEST_CONFLICT');
    if (proposal.state === 'CANCELLED' || proposal.cancellations.some(item => item.role === role && ['CANCELLATION_REQUESTED', 'CANCELLING', 'CANCELLED'].includes(item.status))) throw new Error('PROPOSAL_CANCELLED');
    if (proposal.state === completed || stage.status === 'COMPLETED') return proposal;
    if (![required, 'BLOCKED', 'FAILED', processing].includes(proposal.state)) throw new Error('PROPOSAL_STAGE_ORDER_INVALID');
    if (proposal.state !== processing) transition(proposal, processing, role);
    const retryingFailed = stage.status === 'FAILED' || proposal.state === 'BLOCKED';
    const requestId = options.requestId ?? (retryingFailed ? crypto.randomUUID() : stage.requestIdentity?.requestId ?? crypto.randomUUID());
    stage.requestIdentity = { requestId, taskId: task.taskId, taskIdentityDigest: task.taskIdentityDigest, proposalId: proposal.proposalId, projectId: proposal.projectId, role, contractId: proposal.contracts[role].contractId, inputIdentity };
    stage.status = 'PROCESSING'; stage.startedAt ??= now(); stage.failure = null; await this.store.save(proposal); if (this.store.publicationBarrier) await this.store.publicationBarrier({ proposalId, role, phase: 'before-publication' }); const published = await this.store.get(proposalId); if (!published) throw new Error('PROPOSAL_NOT_FOUND'); Object.assign(proposal, published); proposal._loadedRevision = published.revision; stage = proposal.stages[role];
    try {
      if (proposal.state === 'CANCELLED' || proposal.cancellations.some(item => item.role === role && ['CANCELLATION_REQUESTED', 'CANCELLING', 'CANCELLED'].includes(item.status))) throw new Error('PROPOSAL_CANCELLED');
      const output = role === 'product-owner' ? requirementsStage(proposal) : role === 'architect' ? architectureStage(proposal) : plannerStage(proposal);
      const contract = proposal.contracts[role]; const roleOutput = createRoleOutput({ contract, output: JSON.parse(JSON.stringify(output)), proposalId: proposal.proposalId, taskId: task.taskId, taskIdentityDigest: task.taskIdentityDigest, requestId, inputIdentity, evidence: role === 'product-owner' ? ['user:objective'] : unique((output.evaluation?.recommendation?.supportingEvidence ?? []).concat(output.requirements?.supportingEvidence?.repository?.map(item => item.path) ?? [])), status: 'PROPOSED' }); validateRoleOutput({ contract, output: roleOutput });
      if (proposal.state === 'CANCELLED' || proposal.cancellations.some(item => item.role === role && ['CANCELLATION_REQUESTED', 'CANCELLING', 'CANCELLED'].includes(item.status))) throw new Error('PROPOSAL_CANCELLED');
      stage.status = 'COMPLETED'; stage.roleOutput = roleOutput; stage.output = { ...output, proposalId: proposal.proposalId, outputId: roleOutput.outputId }; stage.outputId = roleOutput.outputId; stage.completedAt = now(); proposal.unresolvedQuestions = unique((proposal.unresolvedQuestions ?? []).concat(output.unresolvedQuestions ?? output.recommendation?.uncertainty ?? [])); proposal.risks = unique((proposal.risks ?? []).concat(output.risks ?? []));
      if (role === 'product-owner') { transition(proposal, 'PRODUCT_OWNER_COMPLETED', role, [roleOutput.outputId]); const handoff = createDurableHandoff({ sourceContract: contract, destinationContract: proposal.contracts.architect, destinationRole: 'architect', output: roleOutput, projectIdentity: this.projectIdentity, evidence: roleOutput.evidence, requestIdentity: stage.requestIdentity }); proposal.handoffs.push({ ...handoff, sourceOutput: roleOutput.outputId, proposalId: proposal.proposalId }); }
      if (role === 'architect') { transition(proposal, 'ARCHITECT_COMPLETED', role, [roleOutput.outputId]); const handoff = createDurableHandoff({ sourceContract: contract, destinationContract: proposal.contracts.planner, destinationRole: 'planner', output: roleOutput, projectIdentity: this.projectIdentity, evidence: roleOutput.evidence, requestIdentity: stage.requestIdentity }); proposal.handoffs.push({ ...handoff, sourceOutput: roleOutput.outputId, proposalId: proposal.proposalId }); }
      if (role === 'planner') { transition(proposal, 'PLANNER_COMPLETED', role, [roleOutput.outputId]); transition(proposal, 'PROPOSAL_READY', 'coordinator', [roleOutput.outputId]); proposal.status = 'PROPOSAL_READY_FOR_HUMAN_REVIEW'; }
      return await this.store.save(proposal);
    } catch (error) { if (error.message === 'PROPOSAL_CANCELLED' || proposal.state === 'CANCELLED') throw error; stage.status = 'FAILED'; stage.failure = { code: error.code ?? error.message, missing: error.missing ?? [] }; transition(proposal, 'BLOCKED', role, [], stage.failure.code); proposal.status = 'BLOCKED'; await this.store.save(proposal); throw error; }
  }
  async revise(proposalId, changes = {}) { const current = await this.store.get(proposalId); if (!current) throw new Error('PROPOSAL_NOT_FOUND'); current.revisionHistory.push(JSON.parse(JSON.stringify(current))); current.proposalRevision += 1; if (changes.objective) current.objective = String(changes.objective); if (changes.request) current.request = String(changes.request); if (changes.context) current.context = changes.context; if (changes.alternatives) current.alternatives = changes.alternatives; if (changes.tasks) current.requestedTasks = changes.tasks; current.stages = Object.fromEntries(ROLES.map(role => [role, { role, status: 'PENDING', output: null, outputId: null, startedAt: null, completedAt: null, failure: null }])); initializeStageIdentities(current); current.handoffs = []; current.unresolvedQuestions = []; current.risks = []; current.blockers = []; current.state = 'CREATED'; current.status = 'DRAFT'; current.proposalIdentity = digest({ schema: current.schema, proposalId: current.proposalId, projectId: current.projectId, projectIdentityDigest: current.projectIdentityDigest, runtimeId: current.runtimeId, request: current.request, objective: current.objective, proposalRevision: current.proposalRevision }); current.updatedAt = now(); current.revision += 1; current.history.push({ state: 'CREATED', previousState: 'PROPOSAL_READY', actor: 'coordinator', trigger: 'proposal-revision', at: current.updatedAt, evidence: [] }); return this.store.save(current); }
}

export const proposalWorkflowPolicy = Object.freeze({ schema: PROPOSAL_SCHEMA, roles: ROLES, developerInvoked: false, autonomousApproval: false, humanReviewRequired: true, providerNeutral: true, finalState: 'PROPOSAL_READY' });
