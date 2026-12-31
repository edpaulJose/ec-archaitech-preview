import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createProjectIdentity, createTaskIdentity, createAgentEvent, createProvenance, AppendOnlyEventStore } from './platform-contracts.mjs';
import { generateEngineeringPlan, approveEngineeringInstruction, computeInstructionDigest } from './engineering-intelligence.mjs';
import { createTask, authorizeTask, executeTask, persistTask, runIndependentVerification } from './agent-engine.mjs';
import { createRuntime, registerRuntimeStage, createStageResult, createClaim } from './runtime-contracts.mjs';
import { registerRequirementInterpretationStage } from './requirement-interpreter.mjs';
import { registerRootCauseAnalysisStage } from './root-cause-analysis.mjs';
import { registerArchitectureEvaluationStage, registerEngineeringStrategyStage } from './architecture-strategy.mjs';
import { prepareAgentIntelligence } from './agent-intelligence-integration.mjs';
import { orchestrateFreshness, buildCurrentIntelligence } from './freshness-orchestration.mjs';

export const AGENT_RUNTIME_SCHEMA = 'EC-ARCHAITECT-AGENT-RUNTIME-V1';
export const RUNTIME_STATES = Object.freeze([
  'REQUESTED', 'UNDERSTANDING', 'INVESTIGATING', 'REASONING', 'PLANNING',
  'AWAITING_APPROVAL', 'APPROVED', 'EXECUTING', 'RECOVERING', 'REPLANNING',
  'VERIFYING', 'AWAITING_USER_TEST', 'FEEDBACK_RECEIVED', 'BLOCKED', 'FAILED', 'CANCELLED', 'ACCEPTED',
]);

const TRANSITIONS = Object.freeze({
  REQUESTED: ['UNDERSTANDING', 'BLOCKED', 'CANCELLED', 'FAILED'],
  UNDERSTANDING: ['INVESTIGATING', 'REASONING', 'PLANNING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  INVESTIGATING: ['REASONING', 'PLANNING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  REASONING: ['PLANNING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  PLANNING: ['AWAITING_APPROVAL', 'REPLANNING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  AWAITING_APPROVAL: ['APPROVED', 'REPLANNING', 'BLOCKED', 'CANCELLED'],
  APPROVED: ['EXECUTING', 'REPLANNING', 'BLOCKED', 'CANCELLED'],
  EXECUTING: ['VERIFYING', 'RECOVERING', 'FAILED', 'CANCELLED', 'BLOCKED'],
  RECOVERING: ['EXECUTING', 'VERIFYING', 'REPLANNING', 'FAILED', 'CANCELLED', 'BLOCKED'],
  REPLANNING: ['PLANNING', 'AWAITING_APPROVAL', 'BLOCKED', 'CANCELLED'],
  VERIFYING: ['AWAITING_USER_TEST', 'FAILED', 'BLOCKED', 'CANCELLED'],
  AWAITING_USER_TEST: ['ACCEPTED', 'FEEDBACK_RECEIVED', 'REPLANNING', 'FAILED', 'CANCELLED'],
  FEEDBACK_RECEIVED: ['REPLANNING', 'CANCELLED'],
  BLOCKED: ['RECOVERING', 'REPLANNING', 'CANCELLED'], FAILED: ['RECOVERING', 'REPLANNING', 'CANCELLED'],
  CANCELLED: [], ACCEPTED: [],
});

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const decisionDigest = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const eventDigest = event => crypto.createHash('sha256').update(JSON.stringify(canonical(Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'eventDigest'))))).digest('hex');
const unique = values => [...new Set((values ?? []).map(String).filter(Boolean))];
const timestamp = () => new Date().toISOString();

function assertTransition(from, to) {
  if (!RUNTIME_STATES.includes(from) || !TRANSITIONS[from]?.includes(to)) throw new Error('AGENT_RUNTIME_TRANSITION_INVALID');
}

function runtimeFile(dataDirectory, runtimeId) {
  return path.join(dataDirectory, 'agent-runtime', `${runtimeId}.json`);
}

function executionLockFile(dataDirectory, runtimeId) {
  return path.join(dataDirectory, 'agent-runtime', `${runtimeId}.execute.lock`);
}

function decisionLockFile(dataDirectory, runtimeId) {
  return path.join(dataDirectory, 'agent-runtime', `${runtimeId}.decision.lock`);
}

function decisionJournalFile(dataDirectory, runtimeId) {
  return path.join(dataDirectory, 'agent-runtime', `${runtimeId}.decision.json`);
}

function cancellationFile(dataDirectory, runtimeId, executionId) {
  return path.join(dataDirectory, 'agent-runtime', `${runtimeId}.${executionId}.cancel.json`);
}

function mutationLockFile(dataDirectory, runtimeId) {
  return path.join(dataDirectory, 'agent-runtime', `${runtimeId}.mutation.lock`);
}

function processStartIdentity(pid = process.pid) {
  try {
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000 });
    if (result.status !== 0) return null;
    const value = result.stdout.trim();
    return value || null;
  } catch { return null; }
}

function isMatchingLiveProcess(processInfo) {
  if (!processInfo?.pid || !processInfo?.processStartIdentity) return false;
  try {
    process.kill(Number(processInfo.pid), 0);
    return processStartIdentity(processInfo.pid) === processInfo.processStartIdentity;
  } catch { return false; }
}

async function waitForProcessExit(processInfo, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isMatchingLiveProcess(processInfo)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !isMatchingLiveProcess(processInfo);
}

async function writeAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(temporary, 'w', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temporary, file);
  try { const directory = await fs.open(path.dirname(file), 'r'); try { await directory.sync(); } finally { await directory.close(); } } catch {}
  try { await fs.chmod(file, 0o600); } catch {}
}

async function acquireRuntimeFileLock(file, busyCode = 'AGENT_RUNTIME_MUTATION_IN_PROGRESS', attempts = 200) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const handle = await fs.open(file, 'wx', 0o600);
      const ownerToken = crypto.randomUUID();
      await handle.writeFile(JSON.stringify({ ownerToken, pid: process.pid, processStartIdentity: processStartIdentity(), acquiredAt: timestamp() }), 'utf8');
      await handle.sync(); await handle.close();
      return async () => {
        try { const current = JSON.parse(await fs.readFile(file, 'utf8')); if (current.ownerToken === ownerToken) await fs.rm(file, { force: true }); } catch {}
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = JSON.parse(await fs.readFile(file, 'utf8')); } catch { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
      const observedStart = owner?.pid ? processStartIdentity(owner.pid) : null;
      if (owner?.pid && owner.processStartIdentity && observedStart === owner.processStartIdentity) { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
      if (owner?.pid && owner.processStartIdentity && observedStart && observedStart !== owner.processStartIdentity) { await fs.rm(file, { force: true }); continue; }
      if (owner?.pid && !observedStart) {
        try { process.kill(owner.pid, 0); await new Promise(resolve => setTimeout(resolve, 10)); continue; }
        catch (probeError) { if (probeError.code !== 'ESRCH' && probeError.code !== 'EPERM') throw probeError; if (probeError.code === 'EPERM') { await new Promise(resolve => setTimeout(resolve, 10)); continue; } }
      }
      await fs.rm(file, { force: true });
    }
  }
  throw new Error(busyCode);
}

function metrics(providerResult = null, startedAt, finishedAt = null) {
  const usage = providerResult?.usage ?? providerResult?.diagnostics?.usage ?? null;
  return {
    measured: Boolean(usage), inputTokens: usage?.inputTokens ?? usage?.promptTokens ?? null,
    outputTokens: usage?.outputTokens ?? usage?.completionTokens ?? null,
    totalTokens: usage?.totalTokens ?? null, estimatedCost: providerResult?.estimatedCost ?? null,
    startedAt, finishedAt,
  };
}

export function allowedRuntimeTransitions(state) { return [...(TRANSITIONS[state] ?? [])]; }

export function transitionRuntimeTask(runtimeTask, nextState, evidence = []) {
  assertTransition(runtimeTask.state, nextState);
  const at = timestamp();
  runtimeTask.state = nextState;
  runtimeTask.updatedAt = at;
  runtimeTask.history.push({ state: nextState, at, evidence: unique(evidence) });
  return runtimeTask;
}

export function createDefaultRuntimeStages() {
  return { run: async ({ objective, context }) => ({ status: 'completed', objective, files: (context?.files ?? []).map(file => file.path), evidence: ['bounded-context'] }) };
}

// The default production pipeline deliberately stops at the provider-neutral
// reasoning boundary. Provider output is advisory and never authorizes writes.
function registerContextInvestigationStage(registry) {
  return registerRuntimeStage(registry, { stageId: 'repository-investigation', run: ({ request, binding }) => {
    const files = request.context?.files ?? [];
    if (!files.length) return createStageResult({ stageId: 'repository-investigation', status: 'insufficient-context', ...binding, missingInformation: ['Bounded repository context'], warnings: ['No selected repository files were available.'] });
    const claims = files.map(file => createClaim({ id: `investigation.${file.path}`, description: `The bounded scan supplied ${file.path} for investigation.`, provenance: 'observed', evidence: [file.path], confidence: 'high' }));
    return createStageResult({ stageId: 'repository-investigation', status: 'completed', ...binding, claims, output: { files: files.map(file => file.path), relationships: request.context.relationships ?? [], selection: request.context.selection ?? {} } });
  } });
}

function registerEvidenceAnalysisStage(registry) {
  return registerRuntimeStage(registry, { stageId: 'evidence-analysis', run: ({ request, binding, priorResults }) => {
    const investigation = priorResults.find(result => result.stageId === 'repository-investigation');
    if (!investigation || investigation.status !== 'completed') return createStageResult({ stageId: 'evidence-analysis', status: investigation?.status ?? 'insufficient-context', ...binding, missingInformation: investigation?.missingInformation ?? ['Repository investigation'], warnings: ['Evidence analysis requires repository investigation.'] });
    const relationships = request.context.relationships ?? [];
    const claims = relationships.map((edge, index) => createClaim({ id: `evidence.relationship.${index}`, description: `${edge.from} relates to ${edge.to} as ${edge.kind}.`, provenance: edge.provenance === 'inferred' ? 'inferred' : 'observed', evidence: [edge.from, edge.to], confidence: edge.provenance === 'inferred' ? 'medium' : 'high' }));
    return createStageResult({ stageId: 'evidence-analysis', status: 'completed', ...binding, claims, output: { observedFiles: request.context.files.map(file => file.path), relationships, omittedRelevant: request.context.selection?.omittedRelevant ?? [] } });
  } });
}

export function createDefaultIntelligenceRuntime() {
  const runtimeFor = ({ architectureRequired = false, alternatives = [] } = {}) => {
    const sequence = ['requirement-interpretation', 'repository-investigation', 'evidence-analysis', 'root-cause-analysis'];
    if (architectureRequired) sequence.push('architecture-evaluation', 'engineering-strategy');
    const runtime = createRuntime({ sequence });
    registerRequirementInterpretationStage(runtime.stages);
    registerContextInvestigationStage(runtime.stages);
    registerEvidenceAnalysisStage(runtime.stages);
    registerRootCauseAnalysisStage(runtime.stages);
    if (architectureRequired) {
      registerArchitectureEvaluationStage(runtime.stages, { alternatives });
      registerEngineeringStrategyStage(runtime.stages);
    }
    return runtime;
  };
  return { run: args => runtimeFor({ architectureRequired: Boolean(args.input?.architectureRequired), alternatives: args.input?.alternatives ?? [] }).run(args) };
}

// Kept as a separate helper for callers that need the fixed reasoning subset.
export function createBasicIntelligenceRuntime() {
  const runtime = createRuntime({ sequence: ['requirement-interpretation', 'root-cause-analysis'] });
  registerRequirementInterpretationStage(runtime.stages);
  registerRootCauseAnalysisStage(runtime.stages);
  return runtime;
}

export class AgentRuntime {
  constructor({ dataDirectory, intelligenceRuntime = createDefaultIntelligenceRuntime(), eventStoreFactory = null, provider = null, freshnessEvaluator = null } = {}) {
    if (!dataDirectory) throw new Error('AGENT_RUNTIME_DATA_DIRECTORY_REQUIRED');
    this.dataDirectory = dataDirectory;
    this.intelligenceRuntime = intelligenceRuntime;
    this.eventStoreFactory = eventStoreFactory ?? ((directory, identity) => new AppendOnlyEventStore(directory, identity));
    this.provider = provider;
    // Custom evaluators are used by callers/tests that deliberately provide
    // pre-built evidence. Automatic repository intelligence is enabled only
    // for the production freshness pipeline, avoiding hidden filesystem work
    // for those bounded callers.
    this.automaticIntelligence = freshnessEvaluator == null;
    this.freshnessEvaluator = freshnessEvaluator ?? orchestrateFreshness;
    this.activeExecutions = new Set();
    this.activeControllers = new Map();
    this.ready = this.recoverDecisions().then(() => this.recoverActive());
  }

  async persist(runtimeTask) { await writeAtomic(runtimeFile(this.dataDirectory, runtimeTask.runtimeId), runtimeTask); return runtimeTask; }

  async #acquireExecutionLock(runtimeId) {
    const file = executionLockFile(this.dataDirectory, runtimeId);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      const handle = await fs.open(file, 'wx', 0o600);
      const ownerToken = crypto.randomUUID();
      await handle.writeFile(JSON.stringify({ ownerToken, pid: process.pid, processStartedAt: processStartIdentity(), acquiredAt: timestamp() }), 'utf8');
      await handle.close();
      return async () => {
        try { const current = JSON.parse(await fs.readFile(file, 'utf8')); if (current.ownerToken === ownerToken) await fs.rm(file, { force: true }); } catch {}
      };
    } catch (error) {
      if (error.code === 'EEXIST') {
        let owner = null;
        try { owner = JSON.parse(await fs.readFile(file, 'utf8')); } catch {}
        const observedStart = owner?.pid ? processStartIdentity(owner.pid) : null;
        if (owner?.pid && owner.processStartedAt && observedStart && observedStart !== owner.processStartedAt) {
          await fs.rm(file, { force: true });
          return this.#acquireExecutionLock(runtimeId);
        }
        if (owner?.pid && owner.processStartedAt && !observedStart) {
          try { process.kill(owner.pid, 0); throw new Error('AGENT_RUNTIME_EXECUTION_IN_PROGRESS'); }
          catch (probeError) {
            if (probeError.message === 'AGENT_RUNTIME_EXECUTION_IN_PROGRESS' || probeError.code === 'EPERM') throw new Error('AGENT_RUNTIME_EXECUTION_IN_PROGRESS');
            if (probeError.code !== 'ESRCH') throw probeError;
            await fs.rm(file, { force: true }); return this.#acquireExecutionLock(runtimeId);
          }
        }
        throw new Error('AGENT_RUNTIME_EXECUTION_IN_PROGRESS');
      }
      throw error;
    }
  }

  async #acquireDecisionLock(runtimeId) {
    return acquireRuntimeFileLock(decisionLockFile(this.dataDirectory, runtimeId), 'AGENT_RUNTIME_DECISION_IN_PROGRESS');
  }

  async #acquireMutationLock(runtimeId) {
    return acquireRuntimeFileLock(mutationLockFile(this.dataDirectory, runtimeId));
  }

  async #waitForDecision(runtimeId) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await this.load(runtimeId);
      if (!current || current.state !== 'AWAITING_APPROVAL') return current;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('AGENT_RUNTIME_DECISION_IN_PROGRESS');
  }

  async load(runtimeId) {
    try { return JSON.parse(await fs.readFile(runtimeFile(this.dataDirectory, runtimeId), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  async #loadDecision(runtimeId) {
    try {
      const record = JSON.parse(await fs.readFile(decisionJournalFile(this.dataDirectory, runtimeId), 'utf8'));
      const body = { ...record }; delete body.integrityDigest;
      if (record.schema !== 'EC-ARCHAITECT-DECISION-JOURNAL-V1' || record.runtimeId !== runtimeId || record.integrityDigest !== decisionDigest(body)) throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_CORRUPT');
      return record;
    } catch (error) { if (error.code === 'ENOENT') return null; if (error.message === 'AGENT_RUNTIME_DECISION_EVIDENCE_CORRUPT') throw error; throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_CORRUPT'); }
  }

  async #writeDecision(record) {
    const body = { ...record }; delete body.integrityDigest;
    const complete = { ...body, integrityDigest: decisionDigest(body) };
    await writeAtomic(decisionJournalFile(this.dataDirectory, record.runtimeId), complete);
    return complete;
  }

  #assertDecisionEventBinding(record, runtimeTask, event) {
    const expectedKind = record.decisionType === 'APPROVED' ? 'lifecycle.approved' : 'lifecycle.blocked';
    const payload = event?.payload;
    const expectedState = record.decisionType === 'APPROVED' ? 'APPROVED' : 'BLOCKED';
    const valid = Boolean(event?.eventDigest)
      && eventDigest(event) === event.eventDigest
      && event.kind === expectedKind
      && event.projectId === runtimeTask.projectIdentity.projectId
      && event.projectIdentityDigest === record.projectIdentityDigest
      && event.taskIdentityDigest === record.taskIdentityDigest
      && payload?.decisionId === record.decisionId
      && payload?.decisionDigest === record.integrityDigest
      && payload?.decisionType === record.decisionType
      && payload?.state === expectedState
      && payload?.resultingState === expectedState
      && payload?.projectId === runtimeTask.projectIdentity.projectId
      && payload?.projectIdentityDigest === record.projectIdentityDigest
      && payload?.taskId === runtimeTask.taskIdentity.taskId
      && payload?.taskIdentityDigest === record.taskIdentityDigest
      && payload?.runtimeId === record.runtimeId
      && payload?.planIdentity === record.planIdentity
      && payload?.planDigest === record.planDigest
      && payload?.decisionTimestamp === record.decidedAt
      && payload?.journalVersion === record.journalRevision;
    if (!valid) throw new Error('AGENT_RUNTIME_DECISION_AUDIT_CONFLICT');
    return event;
  }

  async #reconcileDecision(record) {
    const runtimeTask = await this.load(record.runtimeId);
    if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
    if (runtimeTask.projectIdentity?.identityDigest !== record.projectIdentityDigest || runtimeTask.taskIdentity?.identityDigest !== record.taskIdentityDigest || runtimeTask.planDigest !== record.planDigest) throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_CORRUPT');
    const store = this.eventStoreFactory(this.dataDirectory, runtimeTask.projectIdentity);
    const events = await store.read(runtimeTask.projectIdentity.projectId);
    const matching = events.filter(event => event.payload?.decisionId === record.decisionId);
    if (matching.length > 1) throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_CORRUPT');
    if (matching.length === 1) this.#assertDecisionEventBinding(record, runtimeTask, matching[0]);
    if (!matching.length) await this.#event(runtimeTask, record.decisionType === 'APPROVED' ? 'lifecycle.approved' : 'lifecycle.blocked', { state: record.decisionType === 'APPROVED' ? 'APPROVED' : 'BLOCKED', resultingState: record.decisionType === 'APPROVED' ? 'APPROVED' : 'BLOCKED', decisionId: record.decisionId, decisionDigest: record.integrityDigest, decisionType: record.decisionType, projectId: runtimeTask.projectIdentity.projectId, projectIdentityDigest: record.projectIdentityDigest, taskId: runtimeTask.taskIdentity.taskId, taskIdentityDigest: record.taskIdentityDigest, runtimeId: record.runtimeId, planIdentity: record.planIdentity, planDigest: record.planDigest, decisionTimestamp: record.decidedAt, journalVersion: record.journalRevision });
    const expectedState = record.decisionType === 'APPROVED' ? 'APPROVED' : 'BLOCKED';
    if (runtimeTask.state !== expectedState) {
      if (!allowedRuntimeTransitions(runtimeTask.state).includes(expectedState)) throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_CORRUPT');
      transitionRuntimeTask(runtimeTask, expectedState, [`recovered-decision:${record.decisionId}`]);
      const historyEntry = runtimeTask.history.at(-1); historyEntry.at = record.decidedAt;
      runtimeTask.updatedAt = record.decidedAt;
      if (record.decisionType === 'APPROVED') runtimeTask.approval = runtimeTask.approval ?? { approvedBy: record.actor, planDigest: record.planDigest, authorizedFileScope: record.authorizedFileScope ?? [], verificationRequirements: record.verificationRequirements ?? [], approvedAt: record.decidedAt };
      else runtimeTask.rejection = runtimeTask.rejection ?? { reason: record.reason ?? 'human-rejected-plan', rejectedAt: record.decidedAt, projectIdentityDigest: runtimeTask.projectIdentity.identityDigest, planDigest: record.planDigest };
      await this.persist(runtimeTask);
    }
    return runtimeTask;
  }

  async recoverDecisions() {
    let names = [];
    try { names = await fs.readdir(path.join(this.dataDirectory, 'agent-runtime')); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const recovered = [];
    for (const name of names.filter(item => item.endsWith('.decision.json')).sort()) {
      const runtimeId = name.slice(0, -'.decision.json'.length);
      const record = await this.#loadDecision(runtimeId);
      if (record) recovered.push(await this.#reconcileDecision(record));
    }
    return recovered;
  }

  async listPendingApprovals({ projectId, limit = 25, offset = 0 } = {}) {
    await this.ready;
    const boundedLimit = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 25));
    const boundedOffset = Math.max(0, Number.isInteger(offset) ? offset : 0);
    let names = [];
    try { names = await fs.readdir(path.join(this.dataDirectory, 'agent-runtime')); } catch (error) { if (error.code === 'ENOENT') return { approvals: [], total: 0, limit: boundedLimit, offset: boundedOffset }; throw error; }
    const candidates = [];
    for (const name of names.filter(item => item.endsWith('.json')).sort()) {
      try {
        const task = JSON.parse(await fs.readFile(path.join(this.dataDirectory, 'agent-runtime', name), 'utf8'));
        if (task?.state !== 'AWAITING_APPROVAL' || task.projectIdentity?.projectId !== projectId || !task.plan?.instruction || !task.planDigest) continue;
        if (computeInstructionDigest(task.plan.instruction) !== task.planDigest || task.plan.instruction.instructionDigest !== task.planDigest) continue;
        candidates.push({ runtimeId: task.runtimeId, taskId: task.taskIdentity?.taskId ?? task.runtimeId, projectIdentity: task.projectIdentity, objective: task.objective, request: task.request, state: task.state, createdAt: task.createdAt, updatedAt: task.updatedAt, planDigest: task.planDigest, planRevision: task.plan.instructionRevision ?? task.plan.instruction.instructionRevision, authorizedFileScope: [...(task.plan.instruction.authorizedFileScope ?? [])], acceptanceCriteria: [...(task.plan.acceptanceCriteria ?? task.plan.instruction.acceptanceCriteria ?? [])], verificationRequirements: [...(task.plan.verificationRequirements ?? task.plan.instruction.verificationRequirements ?? [])] });
      } catch { /* malformed runtime records are not approvable and fail closed */ }
    }
    candidates.sort((a, b) => `${a.updatedAt ?? ''}\0${a.runtimeId}`.localeCompare(`${b.updatedAt ?? ''}\0${b.runtimeId}`));
    return { approvals: candidates.slice(boundedOffset, boundedOffset + boundedLimit), total: candidates.length, limit: boundedLimit, offset: boundedOffset };
  }

  async recoverActive() {
    let names = [];
    try { names = await fs.readdir(path.join(this.dataDirectory, 'agent-runtime')); } catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
    const recovered = [];
    for (const name of names.filter(item => item.endsWith('.json'))) {
      const task = await this.load(name.slice(0, -5));
      if (!task) continue;
      if (task.pendingFeedback && task.state === 'AWAITING_USER_TEST') {
        task.feedback = [...(task.feedback ?? []), task.pendingFeedback];
        transitionRuntimeTask(task, 'FEEDBACK_RECEIVED', ['recovered-feedback-persistence']);
        task.pendingFeedback = null;
        await this.persist(task); await this.#event(task, 'lifecycle.feedback_received', { feedbackId: task.feedback.at(-1).feedbackId, feedbackDigest: task.feedback.at(-1).feedbackDigest, recovered: true }); recovered.push(task);
        continue;
      }
      if (task.pendingFeedback && task.state === 'FEEDBACK_RECEIVED' && task.feedback?.some(item => item.feedbackId === task.pendingFeedback.feedbackId)) {
        task.pendingFeedback = null; await this.persist(task); continue;
      }
      if (!['EXECUTING', 'VERIFYING', 'REPLANNING'].includes(task.state)) continue;
      let liveOwner = false;
      try {
        const owner = JSON.parse(await fs.readFile(task.state === 'REPLANNING' ? mutationLockFile(this.dataDirectory, task.runtimeId) : executionLockFile(this.dataDirectory, task.runtimeId), 'utf8'));
        const observedStart = owner?.pid ? processStartIdentity(owner.pid) : null;
        liveOwner = Boolean(owner?.pid && owner.processStartedAt && observedStart && owner.processStartedAt === observedStart);
      } catch {}
      if (liveOwner) continue;
      if (task.state === 'REPLANNING') {
        task.recovery = { status: 'intervention-required', reason: 'REPLAN_INTERRUPTED', observedAt: timestamp(), priorState: task.state, pendingReplan: task.pendingReplan ?? null };
        task.state = 'BLOCKED'; task.updatedAt = timestamp(); task.history.push({ state: 'BLOCKED', at: task.updatedAt, evidence: ['recovery-replan-interrupted'] });
        await this.persist(task); await this.#event(task, 'recovery.replan_interrupted', task.recovery); recovered.push(task); continue;
      }
      const providerProcess = task.execution?.processId ? {
        pid: task.execution.processId,
        processStartedAt: task.execution.processStartedAt ?? null,
        processStartIdentity: task.execution.processStartIdentity ?? null,
        executionId: task.execution.executionId ?? null,
      } : null;
      if (isMatchingLiveProcess(providerProcess)) {
        task.recovery = { status: 'provider-live-owner-lost', reason: 'OWNER_PROCESS_GONE_PROVIDER_PROCESS_LIVE', observedAt: timestamp(), priorState: task.state, providerProcess };
        task.state = 'RECOVERING'; task.updatedAt = timestamp(); task.history.push({ state: 'RECOVERING', at: task.updatedAt, evidence: ['recovery-provider-process-live-owner-lost'] });
        await this.persist(task); await this.#event(task, 'recovery.provider_process_live', task.recovery); recovered.push(task); continue;
      }
      task.recovery = { status: 'intervention-required', reason: 'PROCESS_STATUS_UNCONFIRMED', observedAt: timestamp(), priorState: task.state };
      task.state = 'BLOCKED'; task.updatedAt = timestamp(); task.history.push({ state: 'BLOCKED', at: task.updatedAt, evidence: ['recovery-process-status-unconfirmed'] });
      await this.persist(task); await this.#event(task, 'recovery.intervention_required', task.recovery); recovered.push(task);
    }
    return recovered;
  }

  async #event(runtimeTask, kind, payload = {}) {
    const store = this.eventStoreFactory(this.dataDirectory, runtimeTask.projectIdentity);
    const event = createAgentEvent({
      projectIdentity: runtimeTask.projectIdentity,
      taskIdentity: runtimeTask.taskIdentity,
      eventId: payload.decisionId ? `${runtimeTask.runtimeId}:decision:${payload.decisionId}` : `${runtimeTask.runtimeId}:${kind}:${runtimeTask.history.length}`,
      source: 'agent-runtime', sourceType: 'runtime', kind, payload: { runtimeId: runtimeTask.runtimeId, taskId: runtimeTask.taskIdentity.taskId, executionId: runtimeTask.execution?.executionId ?? null, ...payload },
      provenance: createProvenance('observed', [`runtime:${runtimeTask.runtimeId}`]),
    });
    return store.append(event);
  }

  async #revalidateFreshness(runtimeTask, project, phase) {
    const binding = runtimeTask.freshnessBinding;
    if (!binding) return null;
    const evaluation = await this.freshnessEvaluator({ ...binding.input, dataDirectory: this.dataDirectory, autoRefresh: true, projectIdentity: runtimeTask.projectIdentity, repositoryRoot: runtimeTask.projectIdentity.repositoryRoot });
    runtimeTask.freshness = { ...evaluation, phase, checkedAt: timestamp() };
    return evaluation;
  }

  async #invalidateForFreshness(runtimeTask, evaluation, phase) {
    runtimeTask.approval = null;
    runtimeTask.approvalInvalidated = { phase, status: evaluation?.status ?? 'UNVERIFIED', diagnostics: evaluation?.diagnostics ?? ['FRESHNESS_UNAVAILABLE'], at: timestamp() };
    await this.#transition(runtimeTask, 'BLOCKED', ['freshness-invalidated', phase, ...(evaluation?.diagnostics ?? [])]);
    await this.persist(runtimeTask);
  }

  async #transition(runtimeTask, nextState, evidence = []) {
    transitionRuntimeTask(runtimeTask, nextState, evidence);
    await this.#event(runtimeTask, `lifecycle.${nextState.toLowerCase()}`, { state: nextState, evidence });
    await this.persist(runtimeTask);
    return runtimeTask;
  }

  // Decision transitions commit the runtime record before appending its audit
  // event. This makes a failed durable runtime write incapable of returning a
  // successful decision or leaving a decision event for a non-terminal record.
  async #commitDecision(runtimeTask, nextState, evidence = [], decision) {
    const committed = await this.#writeDecision(decision);
    transitionRuntimeTask(runtimeTask, nextState, evidence);
    await this.#event(runtimeTask, committed.decisionType === 'APPROVED' ? 'lifecycle.approved' : 'lifecycle.blocked', { state: nextState, resultingState: nextState, evidence, decisionId: committed.decisionId, decisionDigest: committed.integrityDigest, decisionType: committed.decisionType, projectId: runtimeTask.projectIdentity.projectId, projectIdentityDigest: committed.projectIdentityDigest, taskId: runtimeTask.taskIdentity.taskId, taskIdentityDigest: committed.taskIdentityDigest, runtimeId: committed.runtimeId, planIdentity: committed.planIdentity, planDigest: committed.planDigest, decisionTimestamp: committed.decidedAt, journalVersion: committed.journalRevision });
    await this.persist(runtimeTask);
    return runtimeTask;
  }

  async startRequest({ project, objective, request = objective, scan = project?.lastScan, context = {}, expectedFiles = [], verificationRequirements = [], verificationCommands = [], acceptanceCriteria = [], tasks = null, risk = 'medium', memory = [], architectureRequired = null, alternatives = [], intelligenceArtifacts = null } = {}) {
    await this.ready;
    const projectIdentity = await createProjectIdentity(project);
    if (!scan) throw new Error('AGENT_RUNTIME_SCAN_REQUIRED');
    const runtimeId = crypto.randomUUID();
    const taskIdentity = createTaskIdentity({ taskId: runtimeId, projectIdentity });
    const at = timestamp();
    let integratedIntelligence = null;
    let freshnessEvaluation = null;
    if (intelligenceArtifacts) {
      const freshness = intelligenceArtifacts.freshness ?? {};
      freshnessEvaluation = await this.freshnessEvaluator({ ...freshness, dataDirectory: this.dataDirectory, autoRefresh: true, projectIdentity, repositoryRoot: projectIdentity.repositoryRoot, expectedManifestDigest: freshness.expectedManifestDigest ?? intelligenceArtifacts.manifestDigest ?? null, indexSnapshot: freshness.indexSnapshot ?? intelligenceArtifacts.indexSnapshot ?? null, indexSnapshotId: freshness.indexSnapshotId ?? intelligenceArtifacts.indexSnapshotId ?? null, graphSnapshot: freshness.graphSnapshot ?? intelligenceArtifacts.graphSnapshot ?? null, graphSnapshotId: freshness.graphSnapshotId ?? intelligenceArtifacts.graphSnapshotId ?? null });
      if (freshness.requireCurrent === true && freshnessEvaluation.status !== 'CURRENT') throw new Error(`AGENT_RUNTIME_INTELLIGENCE_NOT_CURRENT:${freshnessEvaluation.status}`);
      integratedIntelligence = prepareAgentIntelligence({ ...intelligenceArtifacts, projectIdentity, objective: String(objective ?? ''), objectiveType: intelligenceArtifacts.objectiveType ?? 'UNDERSTAND', freshnessEvaluation });
      context = integratedIntelligence.context;
    } else {
      if (this.automaticIntelligence) {
        // One automatic pipeline run supplies the immutable snapshots and the
        // exact stable-read bytes used to construct context. A failed refresh
        // is represented explicitly and never turns into CURRENT evidence.
        const automatic = await buildCurrentIntelligence({ dataDirectory: this.dataDirectory, projectIdentity, repositoryRoot: projectIdentity.repositoryRoot });
        freshnessEvaluation = automatic;
        if (automatic.status === 'CURRENT') {
          integratedIntelligence = prepareAgentIntelligence({ projectIdentity, graph: automatic.graphSnapshot, indexSnapshotId: automatic.indexSnapshotId, objective: String(objective ?? ''), objectiveType: /plan|implement|change|fix|improv/i.test(String(objective ?? '')) ? 'PLAN' : 'UNDERSTAND', sourceEvidence: automatic.sourceEvidence ?? [], freshnessEvaluation: automatic });
          context = integratedIntelligence.context;
        }
      } else {
        // Bounded callers still receive their explicit evaluator result; no
        // implicit scan or provider-specific behavior is introduced.
        freshnessEvaluation = await this.freshnessEvaluator({ dataDirectory: this.dataDirectory, autoRefresh: true, projectIdentity, repositoryRoot: projectIdentity.repositoryRoot, expectedManifestDigest: null });
      }
    }
    const runtimeTask = {
      schema: AGENT_RUNTIME_SCHEMA, runtimeId, projectIdentity, taskIdentity,
      objective: String(objective ?? '').trim(), request: String(request ?? objective ?? '').trim(),
      state: 'REQUESTED', createdAt: at, updatedAt: at, history: [{ state: 'REQUESTED', at, evidence: ['user-request'] }],
      plan: null, approval: null, execution: null, verification: null,
      metrics: metrics(null, at), contextBinding: { scanAt: scan.scannedAt ?? null, files: (context.files ?? []).map(file => file.path), graphSnapshotId: integratedIntelligence?.graphSnapshotId ?? null, indexSnapshotId: integratedIntelligence?.indexSnapshotId ?? null, retrievalId: integratedIntelligence?.retrieval.retrievalId ?? null, freshnessStatus: freshnessEvaluation?.status ?? null, freshnessDigest: freshnessEvaluation?.manifestDigest ?? null },
    };
    if (!runtimeTask.objective || !runtimeTask.request) throw new Error('AGENT_RUNTIME_OBJECTIVE_REQUIRED');
    await this.persist(runtimeTask); await this.#event(runtimeTask, 'lifecycle.requested', { objective: runtimeTask.objective });
    try {
      await this.#transition(runtimeTask, 'UNDERSTANDING', ['request-accepted']);
      let reasoning = null;
      if (this.intelligenceRuntime) {
        await this.#transition(runtimeTask, 'INVESTIGATING', ['bounded-context']);
        // Scanner output may contain the caller's spelling of /tmp (for
        // example /var versus /private/var on macOS); bind reasoning to the
        // canonical project identity before handing it to the runtime.
        const shouldEvaluateArchitecture = architectureRequired == null ? /architecture|redesign|database|migration|schema|system design/i.test(runtimeTask.objective) : Boolean(architectureRequired);
        reasoning = await this.intelligenceRuntime.run({ project, objective: runtimeTask.objective, scan: { ...scan, repositoryRoot: projectIdentity.repositoryRoot }, context, input: { memory, architectureRequired: shouldEvaluateArchitecture, alternatives, verificationRequirements, tasks } });
        if (reasoning.status !== 'completed') {
          await this.#transition(runtimeTask, 'BLOCKED', [`reasoning:${reasoning.status}`]);
          runtimeTask.reasoning = reasoning; await this.persist(runtimeTask); return runtimeTask;
        }
      }
      await this.#transition(runtimeTask, 'REASONING', ['reasoning-complete']);
      await this.#transition(runtimeTask, 'PLANNING', ['engineering-plan-generation']);
      const plan = await generateEngineeringPlan({ project, objective: runtimeTask.objective, scan, context, expectedFiles, verificationRequirements, tasks, risk });
      runtimeTask.plan = { ...plan, reasoning: reasoning ? { status: reasoning.status, resultCount: reasoning.results?.length ?? 0 } : null, intelligence: integratedIntelligence ? { retrievalId: integratedIntelligence.retrieval.retrievalId, architectureId: integratedIntelligence.architecture.overviewId, impactId: integratedIntelligence.impact?.impactId ?? null, graphSnapshotId: integratedIntelligence.graphSnapshotId, indexSnapshotId: integratedIntelligence.indexSnapshotId, freshnessStatus: freshnessEvaluation?.status ?? null, freshnessDigest: freshnessEvaluation?.manifestDigest ?? null } : null, request, verificationCommands, acceptanceCriteria };
      if (freshnessEvaluation) runtimeTask.freshnessBinding = { required: Boolean(integratedIntelligence) && (intelligenceArtifacts?.freshness?.requireCurrent !== false), input: { ...(intelligenceArtifacts?.freshness ?? {}), dataDirectory: this.dataDirectory, autoRefresh: true, expectedManifestDigest: intelligenceArtifacts?.freshness?.expectedManifestDigest ?? intelligenceArtifacts?.manifestDigest ?? freshnessEvaluation.manifestDigest, indexSnapshot: intelligenceArtifacts?.freshness?.indexSnapshot ?? intelligenceArtifacts?.indexSnapshot ?? freshnessEvaluation.indexSnapshot ?? null, indexSnapshotId: intelligenceArtifacts?.freshness?.indexSnapshotId ?? intelligenceArtifacts?.indexSnapshotId ?? freshnessEvaluation.indexSnapshotId ?? null, graphSnapshot: intelligenceArtifacts?.freshness?.graphSnapshot ?? intelligenceArtifacts?.graphSnapshot ?? freshnessEvaluation.graphSnapshot ?? null, graphSnapshotId: intelligenceArtifacts?.freshness?.graphSnapshotId ?? intelligenceArtifacts?.graphSnapshotId ?? freshnessEvaluation.graphSnapshotId ?? null }, status: freshnessEvaluation.status, manifestDigest: freshnessEvaluation.manifestDigest };
      runtimeTask.planDigest = plan.instruction.instructionDigest;
      await this.#transition(runtimeTask, 'AWAITING_APPROVAL', ['plan-digest-created']);
      return runtimeTask;
    } catch (error) {
      runtimeTask.failure = { code: error.code ?? error.message };
      try { await this.#transition(runtimeTask, 'FAILED', [runtimeTask.failure.code]); } catch {}
      throw error;
    }
  }

  async approve({ runtimeId, project, planDigest, authorizedFileScope = null, verificationRequirements = null, approvedBy = 'human-owner' }) {
    await this.ready;
    let release;
    try { release = await this.#acquireDecisionLock(runtimeId); }
    catch (error) {
      if (error.message !== 'AGENT_RUNTIME_DECISION_IN_PROGRESS') throw error;
      const current = await this.#waitForDecision(runtimeId);
      if (current?.state === 'APPROVED' && current.approval?.planDigest === planDigest) return current;
      if (current?.state === 'BLOCKED' && current.rejection?.planDigest === planDigest) throw new Error('AGENT_RUNTIME_DECISION_CONFLICT');
      throw error;
    }
    try {
      const runtimeTask = await this.load(runtimeId); if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
      const projectIdentity = await createProjectIdentity(project);
      if (projectIdentity.identityDigest !== runtimeTask.projectIdentity.identityDigest) throw new Error('AGENT_RUNTIME_PROJECT_BINDING_MISMATCH');
      const existingDecision = await this.#loadDecision(runtimeId);
      if (existingDecision) {
        if (existingDecision.planDigest !== planDigest) throw new Error('AGENT_RUNTIME_PLAN_DIGEST_MISMATCH');
        if (existingDecision.decisionType === 'APPROVED') return this.#reconcileDecision(existingDecision);
        throw new Error('AGENT_RUNTIME_DECISION_CONFLICT');
      }
      if (runtimeTask.state === 'APPROVED' && runtimeTask.approval?.planDigest === planDigest) throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_MISSING');
      if (runtimeTask.state === 'BLOCKED' && runtimeTask.rejection?.planDigest === planDigest) throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_MISSING');
      if (runtimeTask.state !== 'AWAITING_APPROVAL') throw new Error('AGENT_RUNTIME_APPROVAL_STATE_INVALID');
      if (planDigest !== runtimeTask.planDigest) throw new Error('AGENT_RUNTIME_PLAN_DIGEST_MISMATCH');
      if (!runtimeTask.plan?.instruction || computeInstructionDigest(runtimeTask.plan.instruction) !== runtimeTask.planDigest || runtimeTask.plan.instruction.instructionDigest !== runtimeTask.planDigest) throw new Error('AGENT_RUNTIME_PLAN_DIGEST_MISMATCH');
      const approvalFreshness = await this.#revalidateFreshness(runtimeTask, project, 'APPROVAL');
      if (approvalFreshness && runtimeTask.freshnessBinding?.required && approvalFreshness.status !== 'CURRENT') { await this.#invalidateForFreshness(runtimeTask, approvalFreshness, 'APPROVAL'); throw new Error(`AGENT_RUNTIME_FRESHNESS_INVALID:${approvalFreshness.status}`); }
      const scope = authorizedFileScope ?? runtimeTask.plan.instruction.authorizedFileScope;
      const verification = verificationRequirements ?? runtimeTask.plan.verificationRequirements;
      runtimeTask.plan.instruction = approveEngineeringInstruction(runtimeTask.plan.instruction, { projectIdentity, taskId: runtimeTask.plan.instruction.taskId, instructionDigest: planDigest, authorizedFileScope: scope, verificationRequirements: verification, approvedBy });
      const decidedAt = timestamp();
      runtimeTask.approval = { approvedBy, planDigest, authorizedFileScope: unique(scope).sort(), verificationRequirements: unique(verification), approvedAt: decidedAt };
      const decision = { schema: 'EC-ARCHAITECT-DECISION-JOURNAL-V1', journalRevision: 1, decisionId: crypto.randomUUID(), decisionType: 'APPROVED', projectIdentityDigest: projectIdentity.identityDigest, taskIdentityDigest: runtimeTask.taskIdentity.identityDigest, runtimeId, planIdentity: runtimeTask.plan.instruction.instructionId, planDigest, actor: String(approvedBy), decidedAt, authorizedFileScope: unique(scope).sort(), verificationRequirements: unique(verification) };
      await this.#commitDecision(runtimeTask, 'APPROVED', ['human-plan-approval', planDigest], decision);
      return runtimeTask;
    } finally { await release(); }
  }

  async reject({ runtimeId, project, reason = 'human-rejected-plan' } = {}) {
    await this.ready;
    let release;
    try { release = await this.#acquireDecisionLock(runtimeId); }
    catch (error) {
      if (error.message !== 'AGENT_RUNTIME_DECISION_IN_PROGRESS') throw error;
      const current = await this.#waitForDecision(runtimeId);
      if (current?.state === 'BLOCKED' && current.rejection?.planDigest === current.planDigest) return current;
      if (current?.state === 'APPROVED' && current.approval?.planDigest === current.planDigest) throw new Error('AGENT_RUNTIME_DECISION_CONFLICT');
      throw error;
    }
    try {
      const runtimeTask = await this.load(runtimeId); if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
      const projectIdentity = await createProjectIdentity(project);
      if (projectIdentity.identityDigest !== runtimeTask.projectIdentity.identityDigest) throw new Error('AGENT_RUNTIME_PROJECT_BINDING_MISMATCH');
      const existingDecision = await this.#loadDecision(runtimeId);
      if (existingDecision) {
        if (existingDecision.decisionType === 'REJECTED') return this.#reconcileDecision(existingDecision);
        throw new Error('AGENT_RUNTIME_DECISION_CONFLICT');
      }
      if (runtimeTask.state === 'BLOCKED' && runtimeTask.rejection?.planDigest === runtimeTask.planDigest) throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_MISSING');
      if (runtimeTask.state === 'APPROVED' && runtimeTask.approval?.planDigest === runtimeTask.planDigest) throw new Error('AGENT_RUNTIME_DECISION_EVIDENCE_MISSING');
      if (runtimeTask.state !== 'AWAITING_APPROVAL') throw new Error('AGENT_RUNTIME_APPROVAL_STATE_INVALID');
      const decidedAt = timestamp();
      runtimeTask.rejection = { reason: String(reason || 'human-rejected-plan').slice(0, 500), rejectedAt: decidedAt, projectIdentityDigest: projectIdentity.identityDigest, planDigest: runtimeTask.planDigest };
      const decision = { schema: 'EC-ARCHAITECT-DECISION-JOURNAL-V1', journalRevision: 1, decisionId: crypto.randomUUID(), decisionType: 'REJECTED', projectIdentityDigest: projectIdentity.identityDigest, taskIdentityDigest: runtimeTask.taskIdentity.identityDigest, runtimeId, planIdentity: runtimeTask.plan?.instruction?.instructionId ?? null, planDigest: runtimeTask.planDigest, actor: 'local-owner', decidedAt, reason: runtimeTask.rejection.reason };
      await this.#commitDecision(runtimeTask, 'BLOCKED', ['human-plan-rejection', runtimeTask.planDigest], decision);
      return runtimeTask;
    } finally { await release(); }
  }

  async execute({ runtimeId, project, provider = this.provider, implementation, signal } = {}) {
    await this.ready;
    let runtimeTask = await this.load(runtimeId); if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
    const projectIdentity = await createProjectIdentity(project);
    if (projectIdentity.identityDigest !== runtimeTask.projectIdentity.identityDigest) throw new Error('AGENT_RUNTIME_PROJECT_BINDING_MISMATCH');
    const decision = await this.#loadDecision(runtimeId);
    if (!decision || decision.decisionType !== 'APPROVED' || decision.planDigest !== runtimeTask.planDigest) throw new Error('AGENT_RUNTIME_APPROVAL_REQUIRED');
    runtimeTask = await this.#reconcileDecision(decision);
    if (runtimeTask.state !== 'APPROVED' || !runtimeTask.approval) throw new Error('AGENT_RUNTIME_APPROVAL_REQUIRED');
    if (this.activeExecutions.has(runtimeId)) throw new Error('AGENT_RUNTIME_EXECUTION_IN_PROGRESS');
    this.activeExecutions.add(runtimeId);
    let releaseExecutionLock;
    try { releaseExecutionLock = await this.#acquireExecutionLock(runtimeId); }
    catch (error) { this.activeExecutions.delete(runtimeId); throw error; }
    const latest = await this.load(runtimeId);
    if (!latest || latest.state !== 'APPROVED' || latest.approval?.planDigest !== runtimeTask.approval.planDigest) {
      this.activeExecutions.delete(runtimeId); await releaseExecutionLock?.();
      throw new Error('AGENT_RUNTIME_EXECUTION_STATE_STALE');
    }
    runtimeTask = latest;
    const executionFreshness = await this.#revalidateFreshness(runtimeTask, project, 'IMPLEMENT');
    if (executionFreshness && runtimeTask.freshnessBinding?.required && executionFreshness.status !== 'CURRENT') { await this.#invalidateForFreshness(runtimeTask, executionFreshness, 'IMPLEMENT'); this.activeExecutions.delete(runtimeId); await releaseExecutionLock?.(); throw new Error(`AGENT_RUNTIME_FRESHNESS_INVALID:${executionFreshness.status}`); }
    const startedAt = timestamp();
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    this.activeControllers.set(runtimeId, controller);
    const executionId = crypto.randomUUID();
    let cancellationPoll;
    try {
      runtimeTask.execution = { executionId, runtimeId, taskId: runtimeTask.taskIdentity.taskId, projectId: runtimeTask.projectIdentity.projectId, projectIdentityDigest: runtimeTask.projectIdentity.identityDigest, approvalDigest: runtimeTask.approval.planDigest, instructionDigest: runtimeTask.planDigest, providerId: provider?.id ?? provider?.providerId ?? 'unknown', status: 'starting', startedAt, lastHeartbeat: startedAt, ownerProcessId: process.pid, ownerProcessStartedAt: startedAt, ownerProcessStartIdentity: processStartIdentity(), providerSessionId: null, processId: null, processStartedAt: null, processStartIdentity: null, verificationRequestId: null };
      // Persist execution identity before exposing EXECUTING. Cancellation and
      // recovery must never observe an execution state without its durable ID.
      await this.#transition(runtimeTask, 'EXECUTING', ['approved-scope']);
      await this.#event(runtimeTask, 'execution.started', runtimeTask.execution);
      cancellationPoll = setInterval(async () => {
        try {
          const request = JSON.parse(await fs.readFile(cancellationFile(this.dataDirectory, runtimeId, executionId), 'utf8'));
          if (request.executionId === executionId && !controller.signal.aborted) controller.abort();
        } catch {}
      }, 100);
      const plan = runtimeTask.plan;
      const task = await createTask({ project, objective: plan.instruction.objective, request: runtimeTask.request, evidence: plan.evidence.observedFacts, expectedFiles: runtimeTask.approval.authorizedFileScope, verificationCommands: plan.verificationCommands ?? [], acceptanceCriteria: plan.instruction.acceptanceCriteria, planText: JSON.stringify(plan.instruction) });
      // The legacy controlled-task record is an execution adapter. Its approval
      // is explicitly rebound to the already-approved runtime instruction digest;
      // execution may not silently create a second, unrelated authorization.
      task.planDigest = runtimeTask.planDigest;
      await authorizeTask({ task, project, planDigest: runtimeTask.planDigest });
      let result;
      if (controller.signal.aborted) throw Object.assign(new Error('AI_PROVIDER_CANCELLED'), { code: 'AI_PROVIDER_CANCELLED' });
      result = await executeTask({ task, project, provider, implementation, signal: controller.signal, executionId, onProviderProcessStart: async processInfo => { const persisted = { ...processInfo, processId: processInfo.pid ?? null }; runtimeTask.execution = { ...runtimeTask.execution, status: 'running', ...persisted }; await this.persist(runtimeTask); await this.#event(runtimeTask, 'provider.process_started', persisted); }, onProviderProcessActivity: async activityInfo => { const persisted = { ...activityInfo, processId: activityInfo.pid ?? null }; runtimeTask.execution = { ...runtimeTask.execution, status: 'active', ...persisted, lastHeartbeat: timestamp() }; await this.persist(runtimeTask); await this.#event(runtimeTask, 'provider.process_active', persisted); }, onVerificationProcessStart: async verificationInfo => { runtimeTask.execution = { ...runtimeTask.execution, status: 'verifying', verificationRequestId: verificationInfo.executionId, verificationProcess: verificationInfo, lastHeartbeat: timestamp() }; await this.persist(runtimeTask); await this.#event(runtimeTask, 'verification.process_started', verificationInfo); }, beforeVerification: async () => { const verificationFreshness = await this.#revalidateFreshness(runtimeTask, project, 'VERIFY'); if (verificationFreshness) { runtimeTask.postExecutionFreshness = verificationFreshness; await this.persist(runtimeTask); await this.#event(runtimeTask, 'freshness.verification_boundary', verificationFreshness); } }, runVerificationCommands: true });
      let cancellationRequested = false;
      try { const request = JSON.parse(await fs.readFile(cancellationFile(this.dataDirectory, runtimeId, executionId), 'utf8')); cancellationRequested = request.executionId === executionId; } catch {}
      if (cancellationRequested || controller.signal.aborted) {
        if (result.status === 'completed') result = { ...result, status: 'cancelled', execution: { ...result.execution, cancellationObserved: true } };
      }
      const providerDiagnostics = result.execution?.diagnostics ?? {};
      runtimeTask.execution = { ...runtimeTask.execution, ...result.execution, status: result.status === 'completed' ? 'completed' : result.status, finishedAt: timestamp(), lastHeartbeat: timestamp(), processId: providerDiagnostics.processId ?? runtimeTask.execution.processId, processStartedAt: providerDiagnostics.processStartedAt ?? runtimeTask.execution.processStartedAt, processStartIdentity: providerDiagnostics.processStartIdentity ?? runtimeTask.execution.processStartIdentity, providerSessionId: providerDiagnostics.providerSessionId ?? runtimeTask.execution.providerSessionId, verificationRequestId: result.execution?.verification?.[0]?.executionId ?? runtimeTask.execution.verificationRequestId };
      runtimeTask.metrics = metrics(result.execution, startedAt, timestamp());
      if (result.status === 'completed') {
        await this.#transition(runtimeTask, 'VERIFYING', ['independent-verification-started']);
        runtimeTask.verification = { status: 'VERIFIED', evidence: result.execution?.verification ?? [] };
        await this.#transition(runtimeTask, 'AWAITING_USER_TEST', ['approved-verification-results']);
      } else if (result.status === 'cancelled') {
        runtimeTask.cancellation = { ...(runtimeTask.cancellation ?? {}), status: 'TERMINATION_CONFIRMED', acknowledgedAt: timestamp() };
        await this.#event(runtimeTask, 'lifecycle.cancellation_acknowledged', runtimeTask.cancellation);
        await this.#transition(runtimeTask, 'CANCELLED', ['execution-cancelled', 'termination-confirmed']);
      } else if (result.execution?.verification?.some(item => item.status === 'INCONCLUSIVE')) {
        runtimeTask.verification = { status: 'INCONCLUSIVE', evidence: result.execution.verification };
        await this.#transition(runtimeTask, 'BLOCKED', ['verification-inconclusive']);
      } else await this.#transition(runtimeTask, 'FAILED', ['execution-failed']);
      await persistTask(result, this.dataDirectory);
      return runtimeTask;
    } catch (error) {
      runtimeTask.failure = { code: error.code ?? error.message }; runtimeTask.metrics = metrics(null, startedAt, timestamp());
      try { await this.#transition(runtimeTask, 'FAILED', [runtimeTask.failure.code]); } catch {}
      throw error;
    } finally {
      clearInterval(cancellationPoll);
      this.activeExecutions.delete(runtimeId);
      this.activeControllers.delete(runtimeId);
      await releaseExecutionLock?.();
    }
  }

  async acceptUserTest({ runtimeId, evidence = [] }) {
    await this.ready;
    const release = await this.#acquireMutationLock(runtimeId);
    try {
      const runtimeTask = await this.load(runtimeId); if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
      if (runtimeTask.state !== 'AWAITING_USER_TEST') throw new Error('AGENT_RUNTIME_USER_TEST_REQUIRED');
      if (!evidence.length) throw new Error('AGENT_RUNTIME_USER_TEST_EVIDENCE_REQUIRED');
      runtimeTask.userTest = { resultId: crypto.randomUUID(), evidence: unique(evidence), recordedAt: timestamp(), status: 'PASSED', projectIdentityDigest: runtimeTask.projectIdentity.identityDigest, planDigest: runtimeTask.planDigest, executionId: runtimeTask.execution?.executionId ?? null };
      await this.#transition(runtimeTask, 'ACCEPTED', evidence); return runtimeTask;
    } finally { await release(); }
  }

  async cancel({ runtimeId, reason = 'user-requested' }) {
    await this.ready;
    const runtimeTask = await this.load(runtimeId); if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
    if (!allowedRuntimeTransitions(runtimeTask.state).includes('CANCELLED')) throw new Error('AGENT_RUNTIME_CANNOT_CANCEL');
    if (['EXECUTING', 'VERIFYING', 'RECOVERING'].includes(runtimeTask.state)) {
      const executionId = runtimeTask.execution?.executionId;
      if (!executionId) {
        await this.#transition(runtimeTask, 'BLOCKED', ['cancellation-execution-identity-missing']);
        return runtimeTask;
      }
      runtimeTask.cancellation = { requestId: crypto.randomUUID(), status: 'REQUESTED', reason, requestedAt: timestamp(), executionId };
      await writeAtomic(cancellationFile(this.dataDirectory, runtimeId, executionId), runtimeTask.cancellation);
      await this.#event(runtimeTask, 'lifecycle.cancellation_requested', runtimeTask.cancellation);
      this.activeControllers.get(runtimeId)?.abort();
      if (!this.activeControllers.has(runtimeId)) {
        const processInfo = runtimeTask.execution?.processId ? { pid: runtimeTask.execution.processId, processStartIdentity: runtimeTask.execution.processStartIdentity } : null;
        if (isMatchingLiveProcess(processInfo)) {
          try { process.kill(Number(processInfo.pid), 'SIGTERM'); runtimeTask.cancellation.status = 'SIGNAL_SENT'; } catch (error) { runtimeTask.cancellation.failure = error.code ?? error.message; }
          if (await waitForProcessExit(processInfo)) runtimeTask.cancellation.status = 'TERMINATION_CONFIRMED';
          else runtimeTask.cancellation.status = 'BLOCKED';
        } else {
          runtimeTask.cancellation.status = 'BLOCKED'; runtimeTask.cancellation.failure = 'PROCESS_STATUS_UNCONFIRMED';
        }
        if (runtimeTask.cancellation.status === 'TERMINATION_CONFIRMED') await this.#transition(runtimeTask, 'CANCELLED', ['recovery-cancellation', 'termination-confirmed']);
        else await this.#transition(runtimeTask, 'BLOCKED', ['recovery-cancellation', 'termination-unconfirmed']);
      }
      await this.persist(runtimeTask);
      return runtimeTask;
    }
    await this.#transition(runtimeTask, 'CANCELLED', [reason]); return runtimeTask;
  }

  async retryVerification({ runtimeId, project, verificationCommands = null } = {}) {
    await this.ready;
    const runtimeTask = await this.load(runtimeId); if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
    if (!['FAILED', 'BLOCKED', 'RECOVERING'].includes(runtimeTask.state)) throw new Error('AGENT_RUNTIME_VERIFICATION_RETRY_INVALID');
    if (!runtimeTask.execution?.before || !runtimeTask.execution?.after) throw new Error('AGENT_RUNTIME_SNAPSHOTS_REQUIRED');
    const projectIdentity = await createProjectIdentity(project);
    if (projectIdentity.identityDigest !== runtimeTask.projectIdentity.identityDigest) throw new Error('AGENT_RUNTIME_PROJECT_BINDING_MISMATCH');
    const executionId = crypto.randomUUID();
    const task = {
      id: runtimeTask.taskIdentity.taskId, projectId: project.id, repositoryPath: projectIdentity.repositoryRoot,
      projectIdentity: runtimeTask.projectIdentity, planDigest: runtimeTask.planDigest,
      approval: { planDigest: runtimeTask.planDigest },
      plan: { expectedFiles: runtimeTask.approval?.authorizedFileScope ?? [], verificationCommands: verificationCommands ?? runtimeTask.plan?.verificationCommands ?? [] },
    };
    await this.#transition(runtimeTask, 'RECOVERING', ['verification-retry-authorized', executionId]);
    await this.#transition(runtimeTask, 'VERIFYING', ['fresh-verification-request', executionId]);
    const startedAt = timestamp();
    const verifier = await runIndependentVerification({ task, project, before: runtimeTask.execution.before, after: runtimeTask.execution.after, executionId, onProcessStart: async info => {
      runtimeTask.execution = { ...runtimeTask.execution, verificationProcess: info, verificationRequestId: executionId, lastHeartbeat: timestamp() }; await this.persist(runtimeTask); await this.#event(runtimeTask, 'verification.process_started', info);
    }});
    const priorVerification = runtimeTask.verification ?? (runtimeTask.execution?.verification?.length ? {
      status: runtimeTask.execution.verification[0].status,
      requestId: runtimeTask.execution.verification[0].executionId ?? runtimeTask.execution.verificationRequestId ?? null,
      evidence: runtimeTask.execution.verification,
    } : null);
    runtimeTask.verificationHistory = [...(runtimeTask.verificationHistory ?? []), ...(priorVerification ? [{ ...priorVerification, retainedAt: timestamp(), reusable: false }] : [])];
    runtimeTask.verification = { status: verifier.status, requestId: executionId, evidence: [verifier], startedAt, completedAt: timestamp() };
    runtimeTask.execution = { ...runtimeTask.execution, verification: [verifier], verificationRequestId: executionId, lastHeartbeat: timestamp() };
    if (verifier.status === 'VERIFIED' && verifier.exitCode === 0) await this.#transition(runtimeTask, 'AWAITING_USER_TEST', ['fresh-approved-verification-results', executionId]);
    else await this.#transition(runtimeTask, 'BLOCKED', ['verification-inconclusive', verifier.failure?.code ?? verifier.status]);
    await this.persist(runtimeTask);
    return runtimeTask;
  }

  async receiveFeedback({ runtimeId, feedback, project = null, feedbackId = null }) {
    await this.ready;
    const release = await this.#acquireMutationLock(runtimeId);
    try {
    const runtimeTask = await this.load(runtimeId); if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
    // Repeated delivery of the same feedback after persistence is idempotent;
    // it must not append a second lifecycle event or duplicate the request.
    const prior = runtimeTask.feedback?.at(-1);
    if (runtimeTask.state === 'FEEDBACK_RECEIVED') {
      if (prior?.feedback === String(feedback ?? '').trim() && (!feedbackId || prior.feedbackId === feedbackId)) return runtimeTask;
      throw new Error('AGENT_RUNTIME_FEEDBACK_CONFLICT');
    }
    if (runtimeTask.state !== 'AWAITING_USER_TEST') throw new Error('AGENT_RUNTIME_FEEDBACK_STATE_INVALID');
    if (typeof feedback !== 'string' || !feedback.trim()) throw new Error('AGENT_RUNTIME_FEEDBACK_REQUIRED');
    const item = { feedbackId: feedbackId ?? crypto.randomUUID(), runtimeId, feedback: feedback.trim(), receivedAt: timestamp(), projectIdentityDigest: runtimeTask.projectIdentity.identityDigest, taskId: runtimeTask.taskIdentity.taskId, priorPlanIdentity: runtimeTask.plan?.instruction?.instructionId ?? null, priorExecutionId: runtimeTask.execution?.executionId ?? runtimeTask.execution?.verification?.[0]?.executionId ?? null, priorExecution: runtimeTask.execution ? JSON.parse(JSON.stringify(runtimeTask.execution)) : null, priorPlanDigest: runtimeTask.planDigest, priorVerificationEvidence: runtimeTask.verification ? JSON.parse(JSON.stringify(runtimeTask.verification)) : null, userTestResult: runtimeTask.userTest ? JSON.parse(JSON.stringify(runtimeTask.userTest)) : null };
    item.feedbackDigest = decisionDigest(item);
    runtimeTask.pendingFeedback = item;
    runtimeTask.feedback = [...(runtimeTask.feedback ?? []), item];
    await this.#transition(runtimeTask, 'FEEDBACK_RECEIVED', ['user-feedback']);
    try {
      const freshness = project ? await this.#revalidateFreshness(runtimeTask, project, 'FEEDBACK') : null;
      runtimeTask.feedback.at(-1).freshness = freshness ?? { status: 'UNVERIFIED', diagnostics: ['FRESHNESS_BINDING_UNAVAILABLE'] };
      runtimeTask.feedbackStatus = freshness?.status ?? 'UNVERIFIED';
    } catch (error) {
      runtimeTask.feedback.at(-1).freshness = { status: 'FAILED', diagnostics: [error.code ?? error.message] };
      runtimeTask.feedbackStatus = 'FAILED';
    }
    runtimeTask.pendingFeedback = null;
    await this.persist(runtimeTask);
    return runtimeTask;
    } finally { await release(); }
  }

  async replan({ runtimeId, project, objective, context = {}, scan = project?.lastScan, expectedFiles = [], verificationRequirements = [], verificationCommands = [], acceptanceCriteria = [], tasks = null, risk = 'medium', operationId = null } = {}) {
    await this.ready;
    const release = await this.#acquireMutationLock(runtimeId);
    try {
    const runtimeTask = await this.load(runtimeId); if (!runtimeTask) throw new Error('AGENT_RUNTIME_NOT_FOUND');
    if (operationId) { const priorOperation = runtimeTask.replanOperations?.find(item => item.operationId === operationId); if (priorOperation) return runtimeTask; }
    if (!allowedRuntimeTransitions(runtimeTask.state).includes('REPLANNING')) throw new Error('AGENT_RUNTIME_REPLAN_INVALID');
    if (!scan) throw new Error('AGENT_RUNTIME_SCAN_REQUIRED');
    const feedback = runtimeTask.feedback?.at(-1) ?? null;
    if (runtimeTask.state === 'FEEDBACK_RECEIVED' && !feedback) throw new Error('AGENT_RUNTIME_FEEDBACK_REQUIRED');
    if (feedback && feedback.priorPlanDigest !== runtimeTask.planDigest) throw new Error('AGENT_RUNTIME_FEEDBACK_STALE');
    const previousPlan = JSON.parse(JSON.stringify(runtimeTask.plan));
    const previousPlanDigest = runtimeTask.planDigest;
    const previousPlanIdentity = runtimeTask.plan?.instruction?.instructionId ?? null;
    const previousExecution = runtimeTask.execution ? JSON.parse(JSON.stringify(runtimeTask.execution)) : null;
    runtimeTask.pendingReplan = { operationId, feedbackId: feedback?.feedbackId ?? null, previousPlanDigest, startedAt: timestamp() };
    await this.persist(runtimeTask);
    const replanningFreshness = await this.#revalidateFreshness(runtimeTask, project, 'REPLAN');
    if (replanningFreshness) runtimeTask.replanningFreshness = replanningFreshness;
    await this.#transition(runtimeTask, 'REPLANNING', ['material-scope-or-plan-change']);
    await this.#transition(runtimeTask, 'PLANNING', ['approval-invalidated']);
    const projectIdentity = await createProjectIdentity(project);
    if (projectIdentity.identityDigest !== runtimeTask.projectIdentity.identityDigest) throw new Error('AGENT_RUNTIME_PROJECT_BINDING_MISMATCH');
    const plan = await generateEngineeringPlan({ project, objective: objective ?? runtimeTask.objective, scan, context, expectedFiles, verificationRequirements, tasks, risk });
    runtimeTask.objective = String(objective ?? runtimeTask.objective).trim();
    const newPlanDigest = plan.instruction.instructionDigest;
    const replanRecord = { replanId: crypto.randomUUID(), operationId: operationId ?? null, feedbackId: feedback?.feedbackId ?? null, previousPlanIdentity, previousPlanDigest, previousPlan, previousExecutionId: previousExecution?.executionId ?? feedback?.priorExecutionId ?? null, previousExecution, previousVerification: runtimeTask.verification ? JSON.parse(JSON.stringify(runtimeTask.verification)) : null, createdAt: timestamp(), newPlanIdentity: plan.instruction.instructionId, newPlanDigest, planDigest: previousPlanDigest, execution: previousExecution, verification: runtimeTask.verification ? JSON.parse(JSON.stringify(runtimeTask.verification)) : null, feedback };
    runtimeTask.priorPlans = [...(runtimeTask.priorPlans ?? []), replanRecord];
    runtimeTask.replanOperations = [...(runtimeTask.replanOperations ?? []), { operationId: operationId ?? replanRecord.replanId, replanId: replanRecord.replanId, feedbackId: feedback?.feedbackId ?? null, previousPlanDigest, newPlanDigest }];
    runtimeTask.plan = { ...plan, reasoning: null, request: runtimeTask.request, verificationCommands, acceptanceCriteria };
    runtimeTask.planDigest = newPlanDigest;
    runtimeTask.approval = null; runtimeTask.execution = null; runtimeTask.verification = null;
    runtimeTask.pendingReplan = null;
    await this.#transition(runtimeTask, 'AWAITING_APPROVAL', ['new-plan-digest-created']);
    return runtimeTask;
    } finally { await release(); }
  }
}

export { TRANSITIONS as RUNTIME_TRANSITIONS };
