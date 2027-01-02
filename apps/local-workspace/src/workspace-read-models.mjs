import { constants } from 'node:fs';
import { checkInstallation } from './authorization/owner-bootstrap.mjs';
import { inspectRepositoryUnderstanding } from './profile-composition.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppendOnlyEventStore, createProjectIdentity } from './platform-contracts.mjs';
import { ConcurrentMonitoringEventStore } from './external-monitoring.mjs';
import { analyzeTaskDependencies } from './task-dependency-intelligence.mjs';
import { buildExecutionIntelligence } from './agent-activity-intelligence.mjs';
import { ProjectProfileStore } from './repository-profile.mjs';
import { ProjectLifecycleStore, deliveryReviewState, recoveryAction } from './project-lifecycle.mjs';
import { RequirementsStore } from './requirements-registry.mjs';
import { ArchitectureDecisionStore, architectureDecisionValidity } from './architecture-decisions.mjs';
import { EngineeringPlanStore, planningBinding, validatePlanArchitecture, taskExecutionReadiness } from './engineering-plan-approval.mjs';
import { createTaskSchedule, TaskOrchestrationStore } from './task-orchestration.mjs';
import { DeliveryFeedbackStore, correctionSource } from './delivery-feedback-contracts.mjs';
import { GuidedProjectDiscoveryStore } from './guided-project-discovery.mjs';
import { AuthorizationRepository } from './authorization/authorization-repository.mjs';
import { membershipOperations } from './authorization/project-membership.mjs';
import { grantConfirmationOperations } from './authorization/grant-confirmation.mjs';
import { executionGrantOperations } from './authorization/execution-grant.mjs';
import { CODEX_DISPATCH_GATE } from './codex-execution.mjs';
import { ExecutionProcessLedger } from './execution-process-supervision.mjs';
import { ProviderQualificationStore } from './provider-qualification.mjs';
import { approvalOperations, projectPlanApprovals } from './authorization/approval-lifecycle.mjs';
import { admissionProjection } from './execution-admission.mjs';
import { WORK_PACKAGE_EVIDENCE_CAPABILITY } from './authorization/evidence-filesystem.mjs';
import { projectWorkspaceEnrollment } from './development-workspace-enrollment.mjs';

export const WORKSPACE_PROJECTION_SCHEMA = 'EC-ARCHAITECT-PROJECT-WORKSPACE-READ-MODEL-V1';
const MAX_PAGE_SIZE = 100;
const STATUS_ORDER = ['blocked', 'failed', 'implementing', 'reviewing-changes', 'verifying', 'awaiting-approval', 'ready', 'planning', 'completed', 'idle', 'unknown'];
const sha256 = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const iso = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
const text = value => value == null ? null : String(value);
const list = value => Array.isArray(value) ? value : [];

function pageOptions(page = {}) {
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(page.limit ?? 50, 10) || 50));
  const offset = Math.max(0, Number.parseInt(page.offset ?? 0, 10) || 0);
  return { limit, offset };
}

async function readEvents(dataDirectory, projectIdentity) {
  const core = await new AppendOnlyEventStore(dataDirectory, projectIdentity).read(projectIdentity.projectId);
  let monitoring = [];
  try { monitoring = await new ConcurrentMonitoringEventStore(dataDirectory, projectIdentity).read(); } catch (error) { if (!String(error.message).startsWith('ENOENT')) throw error; }
  const all = [...core, ...monitoring];
  const invalid = all.find(event => event.projectId !== projectIdentity.projectId || event.projectIdentityDigest !== projectIdentity.identityDigest);
  if (invalid) throw new Error('WORKSPACE_EVENT_PROJECT_MISMATCH');
  const seen = new Set();
  return all.filter(event => { if (!event?.eventId || seen.has(event.eventId)) return false; seen.add(event.eventId); return true; })
    .sort((a, b) => (iso(a.observedAt) ?? '').localeCompare(iso(b.observedAt) ?? '') || String(a.eventId).localeCompare(String(b.eventId)));
}

function eventEvidence(event) { return { kind: event.provenance?.kind ?? 'unverified', evidence: list(event.provenance?.evidence).map(String), eventId: event.eventId }; }
function eventTaskId(event) { return event.taskIdentityDigest ? (event.payload?.taskId ?? null) : (event.payload?.taskId ?? null); }

function projectTasks(project, tasks) {
  return tasks.filter(task => task.projectId === project.id).map(task => {
    const dependencies = list(task.dependencies ?? task.plan?.dependencies).map(value => typeof value === 'object' ? value.taskId ?? value.id : value).filter(Boolean).map(String).sort();
    return {
      taskId: task.id, title: task.plan?.objective ?? task.objective ?? task.id, description: task.plan?.request ?? task.request ?? null,
      status: task.status ?? 'unknown', priority: task.priority ?? null, parentTaskId: task.parentTaskId ?? task.parentId ?? null, dependencies, blockingRelationships: list(task.blockingRelationships ?? task.blocks).map(String).sort(), relatedTasks: list(task.relatedTasks ?? task.related).map(String).sort(), affectedComponents: list(task.affectedComponents ?? task.plan?.affectedComponents).map(String).sort(),
      risks: list(task.risks ?? task.plan?.risks),
      assignedAgentId: task.assignedAgentId ?? null, assignedSessionId: task.assignedSessionId ?? null,
      authorizedScope: list(task.plan?.expectedFiles ?? task.authorizedFileScope).map(String).sort(),
      approval: task.approval ? { status: 'approved', digest: task.approval.planDigest ?? null, approvedAt: task.approval.approvedAt ?? null } : { status: 'pending' },
      verification: { status: task.execution?.verification?.every?.(item => item.exitCode === 0) ? 'passed' : task.execution?.verification?.length ? 'failed' : 'unknown', evidence: list(task.execution?.verification).map(item => item.command ?? item.evidence).filter(Boolean) },
      createdAt: task.createdAt ?? null, updatedAt: task.updatedAt ?? null,
      completionEvidence: task.execution?.completionEvidence ?? null, projectIdentityDigest: task.projectIdentity?.identityDigest ?? null,
    };
  }).sort((a, b) => a.taskId.localeCompare(b.taskId));
}

function riskRecords(tasks) {
  const risks = [];
  for (const task of tasks) {
    for (const risk of list(task.risks ?? task.plan?.risks)) {
      const value = typeof risk === 'object' ? risk : { description: String(risk) };
      risks.push({ riskId: String(value.riskId ?? `task:${task.taskId}:risk:${risks.length + 1}`), description: text(value.description) ?? 'Unspecified risk.', severity: text(value.severity) ?? 'unknown', taskId: task.taskId, status: text(value.status) ?? 'open', provenance: value.provenance ?? { kind: 'inferred', evidence: [task.taskId] } });
    }
    if (task.status === 'blocked') risks.push({ riskId: `task:${task.taskId}`, description: `Task ${task.taskId} is blocked.`, severity: 'unknown', taskId: task.taskId, status: 'open', provenance: { kind: 'observed', evidence: [task.taskId] } });
  }
  return risks;
}

function statusFor(tasks, events) {
  const statuses = tasks.map(task => task.status);
  if (statuses.includes('blocked')) return { status: 'blocked', provenance: { kind: 'observed', evidence: tasks.filter(task => task.status === 'blocked').map(task => task.taskId) } };
  if (tasks.some(task => task.verification.status === 'failed')) return { status: 'failed', provenance: { kind: 'observed', evidence: tasks.filter(task => task.verification.status === 'failed').map(task => task.taskId) } };
  const mapped = statuses.map(status => status === 'reviewing-changes' ? 'reviewing' : status).filter(Boolean);
  for (const candidate of STATUS_ORDER) if (mapped.includes(candidate)) return { status: candidate, provenance: { kind: 'observed', evidence: tasks.filter(task => mapped.includes(task.status === 'reviewing-changes' ? 'reviewing' : task.status)).map(task => task.taskId) } };
  if (events.length) return { status: 'unknown', provenance: { kind: 'observed', evidence: events.slice(-5).map(event => event.eventId) } };
  return { status: 'idle', provenance: { kind: 'observed', evidence: [] } };
}

function agentAndSessions(events) {
  const agents = new Map(), sessions = new Map();
  for (const event of events) {
    const payload = event.payload ?? {};
    const sessionId = payload.sessionRecordId ?? payload.sessionId ?? null;
    const agentKey = event.agentIdentityDigest ?? `${event.sourceType ?? 'provider'}:${event.source ?? 'unknown'}`;
    const agent = agents.get(agentKey) ?? { agentId: event.agentIdentityDigest ?? null, provider: event.source ?? null, origin: event.sourceType === 'external-agent' ? 'external' : event.sourceType === 'managed-agent' ? 'managed' : 'unknown', availability: 'unknown', state: 'unknown', activeSessionIds: [], lastObservedEvent: null, taskIds: new Set(), capabilities: null, monitoringStatus: event.sourceType === 'external-agent' ? 'observed' : 'unknown', provenance: eventEvidence(event) };
    agent.lastObservedEvent = event.observedAt; agent.provenance = eventEvidence(event);
    if (payload.taskId) agent.taskIds.add(String(payload.taskId));
    if (event.kind.endsWith('session.started')) agent.state = 'started';
    if (event.kind.endsWith('agent.working')) agent.state = 'running';
    if (event.kind.endsWith('agent.waiting')) agent.state = 'waiting';
    if (event.kind.endsWith('session.completed')) agent.state = 'completed';
    if (event.kind.endsWith('session.failed')) agent.state = 'failed';
    if (event.kind.endsWith('session.cancelled')) agent.state = 'cancelled';
    agents.set(agentKey, agent);
    if (sessionId) {
      const session = sessions.get(String(sessionId)) ?? { sessionId: String(sessionId), projectIdentityDigest: event.projectIdentityDigest, agentIdentityDigest: event.agentIdentityDigest ?? null, provider: event.source ?? null, origin: event.sourceType === 'external-agent' ? 'external' : event.sourceType === 'managed-agent' ? 'managed' : 'unknown', state: 'unknown', startTime: null, lastActivity: null, endTime: null, taskIds: new Set(), eventCount: 0, monitoringProvenance: eventEvidence(event), recoveryStatus: 'recovered-from-events' };
      session.eventCount += 1; session.lastActivity = event.observedAt; session.monitoringProvenance = eventEvidence(event); if (payload.taskId) session.taskIds.add(String(payload.taskId));
      if (event.kind.endsWith('session.started')) { session.state = 'started'; session.startTime ??= event.observedAt; }
      if (event.kind.endsWith('agent.working')) session.state = 'running'; if (event.kind.endsWith('agent.waiting')) session.state = 'waiting';
      if (event.kind.endsWith('session.completed')) { session.state = 'completed'; session.endTime = event.observedAt; }
      if (event.kind.endsWith('session.failed')) { session.state = 'failed'; session.endTime = event.observedAt; }
      if (event.kind.endsWith('session.cancelled')) { session.state = 'cancelled'; session.endTime = event.observedAt; }
      sessions.set(String(sessionId), session);
    }
  }
  for (const session of sessions.values()) { const agent = agents.get(session.agentIdentityDigest ?? `${session.origin === 'external' ? 'external-agent' : 'provider'}:${session.provider}`); if (agent && !['completed', 'failed', 'cancelled'].includes(session.state)) agent.activeSessionIds.push(session.sessionId); }
  return { agents: [...agents.values()].map(agent => ({ ...agent, activeSessionCount: agent.activeSessionIds.length, activeSessionIds: agent.activeSessionIds.sort(), taskIds: [...agent.taskIds].sort() })).sort((a, b) => String(a.agentId ?? a.provider).localeCompare(String(b.agentId ?? b.provider))), sessions: [...sessions.values()].map(session => ({ ...session, taskIds: [...session.taskIds].sort() })).sort((a, b) => a.sessionId.localeCompare(b.sessionId)) };
}

function dependencyGraph(tasks, projectId) {
  const analysis = analyzeTaskDependencies({ projectId, tasks: tasks.map(task => ({
    id: task.taskId, projectId, status: task.status, dependencies: task.dependencies, blockingRelationships: task.blockingRelationships, parentTaskId: task.parentTaskId, relatedTasks: task.relatedTasks,
    affectedComponents: task.affectedComponents, approval: task.approval?.status === 'approved' ? task.approval : null,
    execution: task.verification.status === 'failed' ? { verification: [{ exitCode: 1 }] } : task.verification.status === 'passed' ? { verification: [{ exitCode: 0 }] } : {},
  })) });
  return { ...analysis, schema: 'EC-ARCHAITECT-TASK-GRAPH-READ-MODEL-V1', edges: analysis.edges.map(({ from, to, kind }) => ({ from, to, kind })), relationships: analysis.edges, issues: analysis.diagnostics.map(issue => ({ ...issue, reference: issue.details?.reference ?? undefined })) };
}

async function readPlanningRecord(Store, dataDirectory, projectIdentity) {
  try {
    const record = await new Store(dataDirectory, projectIdentity).read();
    if (!record) return { status: 'UNAVAILABLE', record: null, diagnostics: ['NO_PERSISTED_RECORD'] };
    return { status: record.revision > 0 ? 'CURRENT' : 'UNAVAILABLE', record, diagnostics: record.revision > 0 ? [] : ['NO_PERSISTED_RECORD'] };
  } catch (error) {
    return { status: 'UNAVAILABLE', record: null, diagnostics: [String(error.code ?? error.message ?? error)] };
  }
}

export async function buildProjectWorkspace({ dataDirectory, project, registryTasks = [], page = {} }) {
  const projectIdentity = await createProjectIdentity(project), events = await readEvents(dataDirectory, projectIdentity), tasks = projectTasks(project, registryTasks), execution = buildExecutionIntelligence(events, page), profileResult = await new ProjectProfileStore(dataDirectory, projectIdentity).readCurrent().catch(error => ({ status: 'INCONSISTENT', profile: null, diagnostics: [String(error.message ?? error)] })), authorization = await readAuthorizationProjection(dataDirectory, project, projectIdentity), planning = {
    lifecycle: await readPlanningRecord(ProjectLifecycleStore, dataDirectory, projectIdentity),
    discovery: await readPlanningRecord(GuidedProjectDiscoveryStore, dataDirectory, projectIdentity),
    requirements: await readPlanningRecord(RequirementsStore, dataDirectory, projectIdentity),
    architecture: await readPlanningRecord(ArchitectureDecisionStore, dataDirectory, projectIdentity),
    plans: await readEngineeringPlanProjection(dataDirectory, project, projectIdentity),
    deliveryFeedback: await readPlanningRecord(DeliveryFeedbackStore, dataDirectory, projectIdentity),
  }, sessionByAgent = new Map();
  if (planning.architecture.record) {
    planning.architecture.workspaceValidity = await Promise.all(planning.architecture.record.decisions.map(async decision => ({ decisionId: decision.decisionId, revision: decision.revision, ...(await architectureDecisionValidity(dataDirectory, projectIdentity, decision)) })));
  }
  const planRecord = planning.plans.record;
  const initiatives = planning.requirements.record?.initiatives ?? null;
  const eerDeferral = authorization.requirementsDeferrals?.EER ?? null;
  planning.requirementInitiatives = initiatives ? {
    status: eerDeferral?.requestId === planning.requirements.record.lastInitiativeTransition?.requestId &&
      eerDeferral.coreDiscoverySessionId === initiatives.find(item => item.initiativeId === 'CORE-SDLC')?.discoverySessionId &&
      planning.discovery.record?.sessions?.some(item => item.sessionId === eerDeferral.eerDiscoverySessionId && item.status === 'DEFERRED')
      ? 'CURRENT' : 'CONFLICT',
    initiatives: eerDeferral ? initiatives : [], deferral: eerDeferral,
  } : { status: 'NOT_STARTED', initiatives: [], deferral: null };
  const currentPlan = planRecord?.plans?.findLast(plan => plan.planStatus === 'proposed') ?? null;
  const planDecision = planRecord?.approvalProjection?.decisions?.find(item => item.planId === currentPlan?.planId && item.planRevision === currentPlan?.planRevision);
  planning.taskSchedule = { status: 'NOT_STARTED', schedule: null, readyTaskIds: [] };
  if (planning.plans.status === 'CURRENT' && currentPlan && planDecision?.status === 'APPROVED') {
    try {
      const identity = `${currentPlan.planId}:r${currentPlan.planRevision}`;
      const scheduleId = createTaskSchedule({ projectIdentity, planIdentity: identity, planDigest: currentPlan.planDigest, tasks: currentPlan.tasks.map(task => ({ taskId: task.id, objective: task.objective, dependencies: task.dependencies })) }).scheduleId;
      const store = new TaskOrchestrationStore(dataDirectory, projectIdentity);
      const schedule = await store.get(scheduleId);
      planning.taskSchedule = { status: 'CURRENT', schedule, readyTaskIds: await store.ready(scheduleId) };
    } catch (error) {
      planning.taskSchedule = { status: error.code === 'TASK_ORCHESTRATION_NOT_FOUND' ? 'NOT_STARTED' : 'UNAVAILABLE', schedule: null, readyTaskIds: [], diagnostics: [String(error.code ?? error.message)] };
    }
  }
  authorization.executionAdmission = admissionProjection({
    schedule: planning.taskSchedule.status === 'CURRENT' ? planning.taskSchedule.schedule : null,
    sandboxQualification: authorization.sandboxQualification,
  });
  authorization.workPackageEvidence = WORK_PACKAGE_EVIDENCE_CAPABILITY;
  authorization.developmentWorkspaceEnrollment = await projectWorkspaceEnrollment({
    history: authorization.developmentWorkspaceEnrollments ?? [], projectIdentity,
    publishedRoot: projectIdentity.repositoryRoot,
    repositoryIdentity: project.repositoryIdentity ?? projectIdentity.repositoryRoot,
  });
  for (const session of execution.sessions) if (session.agentIdentityDigest && session.active) sessionByAgent.set(session.agentIdentityDigest, [...(sessionByAgent.get(session.agentIdentityDigest) ?? []), session.sessionId]);
  const agents = execution.agents.map(agent => ({ ...agent, activeSessionIds: (sessionByAgent.get(agent.agentId) ?? []).sort(), activeSessionCount: (sessionByAgent.get(agent.agentId) ?? []).length }));
  const sessions = execution.sessions, { limit, offset } = pageOptions(page), activity = events.map(event => ({ eventId: event.eventId, type: event.kind, timestamp: event.observedAt, projectId: event.projectId, source: event.source, sourceType: event.sourceType ?? 'provider', taskId: eventTaskId(event), provenance: eventEvidence(event), ordering: event.ordering ?? 'uncertain', payload: event.payload })).slice(offset, offset + limit);
  const changes = events.filter(event => event.kind.endsWith('file.modified') || event.kind.endsWith('file.changed')).map(event => ({ path: event.payload?.path ?? null, changeType: event.payload?.changeType ?? 'modified', taskId: eventTaskId(event), agentId: event.agentIdentityDigest ?? null, sessionId: event.payload?.sessionRecordId ?? event.payload?.sessionId ?? null, source: event.source, sourceType: event.sourceType ?? 'provider', firstObservedAt: event.observedAt, lastObservedAt: event.observedAt, authorizationStatus: event.payload?.authorizationStatus ?? 'unknown', reviewStatus: event.payload?.reviewStatus ?? 'unknown', provenance: eventEvidence(event) }));
  const taskVerification = tasks.flatMap(task => list(registryTasks.find(item => item.id === task.taskId)?.execution?.verification).map((item, index) => ({ verificationId: `${task.taskId}:verification:${index + 1}`, taskId: task.taskId, description: item.command ?? 'Verification command', origin: 'managed-agent', startedAt: item.startedAt ?? null, completedAt: item.completedAt ?? null, exitCode: item.exitCode ?? null, result: item.exitCode === 0 ? 'passed' : 'failed', evidence: list(item.evidence ?? item.output), failure: item.exitCode === 0 ? null : item.error ?? 'Verification failed.', provenance: { kind: 'observed', evidence: [task.taskId] } })));
  const verification = [...events.filter(event => event.kind.includes('verification')).map(event => ({ verificationId: event.eventId, taskId: eventTaskId(event), description: event.payload?.description ?? event.kind, origin: event.sourceType ?? 'provider', startedAt: event.payload?.startedAt ?? event.observedAt, completedAt: event.payload?.completedAt ?? event.observedAt, exitCode: event.payload?.exitCode ?? null, result: event.payload?.result ?? 'unknown', evidence: list(event.payload?.evidence), failure: event.payload?.failure ?? null, provenance: eventEvidence(event) })), ...taskVerification];
  const status = statusFor(tasks, events), graph = dependencyGraph(tasks, project.id), risks = riskRecords(tasks), builtAt = new Date().toISOString(), sourceDigest = sha256({ projectId: project.id, events, tasks });
  const profile = profileResult.profile ? { status: profileResult.status, readiness: profileResult.profile.readiness, completeness: profileResult.profile.completeness, profileRevision: profileResult.profile.profileRevision, profileSchemaVersion: profileResult.profile.profileSchemaVersion, projectIdentityDigest: profileResult.profile.projectIdentityDigest, canonicalRepositoryRoot: profileResult.profile.canonicalRepositoryRoot, gitEvidence: profileResult.profile.gitEvidence, manifestDigest: profileResult.profile.manifestDigest, indexSnapshotId: profileResult.profile.indexSnapshotId, graphSnapshotId: profileResult.profile.graphSnapshotId, architectureDigest: profileResult.profile.architectureDigest, memoryDigest: profileResult.profile.memoryDigest ?? null, freshnessIdentity: profileResult.profile.freshnessIdentity ?? null, freshnessAssessment: profileResult.profile.freshnessAssessment ?? null, sourceEvidenceReferences: profileResult.profile.sourceEvidenceReferences ?? [], memoryReferences: profileResult.profile.memoryReferences ?? [], diagnostics: profileResult.diagnostics, provenance: { kind: 'observed', evidence: [profileResult.profile.integrityDigest] } } : { status: profileResult.status ?? 'UNAVAILABLE', readiness: null, completeness: null, profileRevision: null, projectIdentityDigest: projectIdentity.identityDigest, canonicalRepositoryRoot: projectIdentity.repositoryRoot, gitEvidence: null, diagnostics: profileResult.diagnostics ?? ['PROFILE_UNAVAILABLE'], provenance: { kind: 'unavailable', evidence: [] } };
  const repositoryUnderstanding = await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity });
  if (profileResult.profile) {
    profile.snapshotStatus = profile.status;
    profile.freshnessAssessment = { ...profile.freshnessAssessment, status: repositoryUnderstanding.status, diagnostics: repositoryUnderstanding.diagnostics };
  }
  const developerTaskReadiness = taskExecutionReadiness({ project: { identity: projectIdentity }, planning, authorization, profile, repositoryUnderstanding });
  return { developerTaskReadiness, repositoryUnderstanding: { status: repositoryUnderstanding.status, diagnostics: repositoryUnderstanding.diagnostics }, schema: WORKSPACE_PROJECTION_SCHEMA, projectionVersion: 5, project: { identity: projectIdentity, name: project.name, repositoryRoot: projectIdentity.repositoryRoot, repositoryMetadata: project.lastScan?.git ?? null, status, lastObservedActivity: events.at(-1)?.observedAt ?? null, activeAgentCount: agents.filter(agent => agent.active).length, activeSessionCount: sessions.filter(session => session.active).length, totalTaskCount: tasks.length, completedTaskCount: tasks.filter(task => task.status === 'completed').length, blockedTaskCount: tasks.filter(task => task.status === 'blocked').length, pendingApprovalCount: tasks.filter(task => task.approval.status !== 'approved').length, outstandingVerificationCount: tasks.filter(task => task.verification.status === 'unknown').length, knownRisks: risks }, authorization, profile, planning, lifecycle: planning.lifecycle, requirements: planning.requirements, architectureDecisions: planning.architecture, engineeringPlans: planning.plans, deliveryFeedback: planning.deliveryFeedback, agents, sessions, tasks, activity: { items: activity, total: events.length, offset, limit, ordering: 'timestamp,eventId' }, executionHistory: execution.history, executionFailures: execution.failures, changes, verification, risks, graph, freshness: { ...execution.freshness, builtAt, sourceDigest, stale: false, sourceEventCount: events.length, sourceTaskCount: tasks.length }, planningFreshness: { status: Object.values(planning).some(item => item.status === 'UNAVAILABLE' || item.status === 'CONFLICT') ? 'PARTIAL' : 'CURRENT', evidence: Object.values(planning).flatMap(item => item.record?.integrityDigest ? [item.record.integrityDigest] : []), diagnostics: Object.values(planning).flatMap(item => item.diagnostics) } };
}

function authorizationBinding(project, projectIdentity) {
  return { kind: 'project', installationId: 'local-workspace', projectId: projectIdentity.projectId,
    repositoryRoot: projectIdentity.repositoryRoot, repositoryIdentity: project.repositoryIdentity ?? projectIdentity.repositoryRoot,
    projectIdentityDigest: projectIdentity.identityDigest };
}

function authorizationReader(dataDirectory) {
  return new AuthorizationRepository({ dataDirectory,
    operations: { ...membershipOperations, ...approvalOperations, ...grantConfirmationOperations,
      ...executionGrantOperations } });
}

export async function readEngineeringPlanProjection(dataDirectory, project, projectIdentity) {
  const plans = new EngineeringPlanStore(dataDirectory, projectIdentity);
  try {
    return await plans.withLockedRegistry(async registry => {
      // Match approval admission: acquire the plan lock before the SA-01 locks.
      let record;
      try {
        await authorizationReader(dataDirectory).transact(authorizationBinding(project, projectIdentity), ({ current }) => {
          record = projectPlanApprovals(registry, current);
          return null;
        });
      } catch {
        record = projectPlanApprovals(registry, null);
      }
      const currentPlan = registry.plans.findLast(item => item.planStatus === 'proposed');
      if (currentPlan) {
        try { await validatePlanArchitecture(dataDirectory, projectIdentity, currentPlan); }
        catch (error) { return { status: 'STALE', record, diagnostics: [error.code ?? error.message] }; }
      }
      const observed = record.approvalProjection.status;
      if (observed === 'CONFLICT') {
        return { status: observed, record, diagnostics: ['APPROVAL_PROJECTION_CONFLICT'] };
      }
      if (registry.revision === 0) {
        return { status: 'UNAVAILABLE', record, diagnostics: ['NO_PERSISTED_RECORD'] };
      }
      return { status: observed, record, diagnostics: observed === 'UNAVAILABLE' ? ['APPROVAL_STATE_UNAVAILABLE'] : [] };
    }, { historicalRead: true });
  } catch (error) {
    return { status: 'UNAVAILABLE', record: null, diagnostics: [String(error.code ?? error.message)] };
  }
}

async function readAuthorizationProjection(dataDirectory, project, projectIdentity) {
  const binding = { kind: 'project', installationId: 'local-workspace', projectId: projectIdentity.projectId, repositoryRoot: projectIdentity.repositoryRoot, repositoryIdentity: project.repositoryIdentity ?? projectIdentity.repositoryRoot, projectIdentityDigest: projectIdentity.identityDigest };
  try {
    const repository = authorizationReader(dataDirectory);
    const view = (await repository.transact(binding)).view;
    const executionGrants = Object.values(view.state?.executionGrants ?? {}).map(grant => ({
      grantId: grant.grantId, status: grant.status, providerId: grant.intent.provider.providerId,
      providerVersion: grant.intent.provider.version, workspaceId: grant.intent.workspace.workspaceId,
      planId: grant.intent.plan.planId, planRevision: grant.intent.plan.revision,
      taskId: grant.intent.request.taskId, executionRequestId: grant.intent.request.requestId,
      issuedAt: grant.issuedAt, consumedAt: grant.consumedAt ?? null, revokedAt: grant.revokedAt ?? null,
      recoveryStatus: grant.status === 'CONSUMED' ? 'INTERRUPTED_PENDING_RECONCILIATION' : null,
    })).sort((a, b) => a.grantId.localeCompare(b.grantId));
    const processDirectory = path.join(dataDirectory, 'execution-processes', projectIdentity.projectId);
    const processFiles = await fs.readdir(processDirectory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (processFiles.some(name => !name.endsWith('.json'))) {
      throw new Error('EXECUTION_PROCESS_RECOVERY_REQUIRED');
    }
    const processLedger = new ExecutionProcessLedger({ dataDirectory, projectId: projectIdentity.projectId });
    const executionProcesses = [];
    for (const file of processFiles.filter(name => name.endsWith('.json')).sort()) {
      const record = await processLedger.read(file.slice(0, -5));
      executionProcesses.push({ executionRequestId: record.executionRequestId,
        grantId: record.grantId, taskId: record.taskId, workspaceId: record.workspaceId,
        state: record.state, processIdentity: record.process?.identity ?? null,
        processPid: record.process?.pid ?? null, parentPid: record.process?.parentPid ?? null,
        processGroupId: record.process?.processGroupId ?? null,
        providerSessionId: record.process?.sessionId ?? null,
        childProcessIds: record.childProcessIds ?? record.process?.childProcessIds ?? [],
        startedAt: record.startedAt ?? null, finishedAt: record.finishedAt ?? null,
        runtimeDurationMs: record.startedAt ? Math.max(0, Date.parse(record.finishedAt ?? new Date().toISOString()) - Date.parse(record.startedAt)) : null,
        exitCode: record.exitCode, exitSignal: record.exitSignal ?? null, terminationReason: record.terminationReason,
        stdoutBytes: Buffer.byteLength(record.stdout), stderrBytes: Buffer.byteLength(record.stderr),
        outputTruncated: record.outputTruncated === true,
        history: record.history.map(item => ({ state: item.state, at: item.at, reason: item.reason ?? null })),
        qualification: 'TEST_LEDGER_ONLY', executionAuthority: 'not-granted' });
    }
    const providerRegistry = await new ProviderQualificationStore(dataDirectory, projectIdentity).read();
    const providerQualifications = providerRegistry.records.map(item => ({ providerId: item.providerId,
      status: item.status, qualificationId: item.qualificationId, expiresAt: item.expiresAt,
      executionAuthorization: item.executionAuthorization,
      nativeSandboxEvidence: 'NOT_VERIFIED' }));
    const requirementsDeferrals = Object.fromEntries(Object.entries(view.state?.githubRequirementsDeferrals ?? {}).map(([id, decision]) => {
      const event = view.events.find(item => item.sequence === decision.eventSequence && item.command.requestId === decision.requestId);
      return [id, { ...decision, eventId: event?.eventId ?? null }];
    }));
    return { status: 'CURRENT', projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, sequence: view.sequence, approvals: view.state?.approvals ?? {}, requirementsDeferrals,
      developmentWorkspaceEnrollments: (view.state?.developmentWorkspaceEnrollments ?? []).map(record => ({ ...record,
        eventId: view.events.find(event => event.sequence === record.eventSequence &&
          event.command.requestId === record.requestId)?.eventId ?? null })), historyLength: view.state?.history?.length ?? 0,
      authority: 'read-only-projection', executionAuthorization: 'not-granted', executionGrants, executionProcesses, providerQualifications, sandboxQualification: 'NOT_VERIFIED', codexDispatchGate: CODEX_DISPATCH_GATE };
  } catch (error) {
    return { status: 'UNAVAILABLE', projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, sequence: null, approvals: {}, requirementsDeferrals: {},
      developmentWorkspaceEnrollments: [], historyLength: 0, diagnostics: [String(error.code ?? error.message ?? error)], authority: 'read-only-projection', executionAuthorization: 'not-granted', executionGrants: [], executionProcesses: [], providerQualifications: [], sandboxQualification: 'NOT_VERIFIED', codexDispatchGate: CODEX_DISPATCH_GATE };
  }
}

export function projectWorkspaceSection(workspace, section, page = {}) {
  if (section === 'authorization') return { authorization: workspace.authorization };
  if (section === 'profile') return { profile: workspace.profile };
  if (section === 'agents') return { agents: workspace.agents };
  if (section === 'sessions') return { sessions: workspace.sessions };
  if (section === 'tasks') return { tasks: workspace.tasks, taskSchedule: workspace.planning.taskSchedule };
  if (section === 'activity') return workspace.activity;
  if (section === 'changes') return { changes: workspace.changes };
  if (section === 'verification') return { verification: workspace.verification };
  if (section === 'graph') return workspace.graph;
  if (section === 'lifecycle') return { lifecycle: workspace.lifecycle };
  if (section === 'requirements') return { requirements: workspace.requirements };
  if (section === 'architecture-decisions') return { architectureDecisions: workspace.architectureDecisions };
  if (section === 'plans' || section === 'engineering-plans') return { engineeringPlans: workspace.engineeringPlans };
  if (section === 'planning') return { lifecycle: workspace.lifecycle, discovery: workspace.planning.discovery, requirements: workspace.requirements, requirementInitiatives: workspace.planning.requirementInitiatives, architectureDecisions: workspace.architectureDecisions, engineeringPlans: workspace.engineeringPlans, taskSchedule: workspace.planning.taskSchedule, planningFreshness: workspace.planningFreshness };
  if (section === 'delivery' || section === 'feedback') return { deliveryFeedback: workspace.deliveryFeedback };
  return workspace;
}

// Only project approved fields. Receipt output, repository roots, Git diffs,
// arbitrary error text and private configuration never enter this response.
const reviewId = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) &&
  !/(?:gh[pousr]_|github_pat_|sk-|AKIA)[a-zA-Z0-9_-]{12,}/i.test(value);
function reviewFiles(files) {
  return files.map(file => typeof file === 'string' && file.length <= 240 &&
    file.split('/').every(part => reviewId(part) && part !== '..' && part !== '.') &&
    !/(?:^|\/)\.(?:env|npmrc|ssh)|secret|credential|password|token|private[-_.]?key|\.(?:pem|key|p12)$/i.test(file)
    ? file : '[private path]');
}
function reviewCommand(command) {
  if (command === 'npm run test' || command === 'node --version') return command;
  const args = command.split(' ');
  if (args[0] !== 'node' || args[1] !== '--test') return '[private command]';
  return ['node --test', ...reviewFiles(args.slice(2))].join(' ');
}

export function projectTaskReview({ projectId, plan, task, approval, decision, evidence }) {
  if (![projectId, plan.planId, task.id, ...task.dependencies, ...task.requirementIds].every(reviewId)) throw Error('REVIEW_INVALID_IDENTIFIER');
  const attempts = evidence.attempts.map(({ changes, commands, recordedChanges, ...attempt }) => ({
    ...attempt, recordedChanges: recordedChanges ? reviewFiles(recordedChanges) : null,
    commands: commands.map(({ requested, exitCode }) => ({ requested: reviewCommand(requested), exitCode })),
    scope: !changes ? 'UNAVAILABLE' : changes.unauthorizedPaths.length ? 'OUT_OF_SCOPE' : 'WITHIN_SCOPE',
    changes: changes && { files: reviewFiles(changes.changedPaths), unexpected: reviewFiles(changes.unauthorizedPaths),
      added: reviewFiles(changes.added), modified: reviewFiles(changes.modified), deleted: reviewFiles(changes.deletions), preExisting: reviewFiles(changes.preExistingChangedPaths),
      unchangedPreExisting: reviewFiles(changes.preExistingUnchangedPaths) }
  }));
  // Frozen Preview 1 projection, used solely to recognize existing receipts.
  let nextAction = 'Review the remaining acceptance gates. No task has been accepted by this review.';
  if (decision !== 'APPROVED') nextAction = 'Review the historical plan decision before continuing.';
  else if (evidence.status === 'CONFLICT') nextAction = 'Resolve conflicting evidence before relying on these results.';
  else if (attempts.some(item => item.scope === 'OUT_OF_SCOPE')) nextAction = 'Review unexpected changes against the approved file scope.';
  else if (!attempts.length) nextAction = 'Locate the original baseline and verifier receipts. Changes cannot be attributed without a baseline.';
  else if (attempts.some(item => item.snapshot === 'MATCHED' && item.outcome !== 'PASSED')) nextAction = 'Inspect the unsuccessful checks on the current source before requesting verification.';
  else if (attempts.some(item => item.snapshot === 'STALE')) nextAction = 'Compare the changed source with each attempt and review verification for the current snapshot.';
  else if (attempts.some(item => item.outcome !== 'PASSED' || item.snapshot !== 'MATCHED')) nextAction = 'Inspect failed or unavailable checks before requesting fresh verification.';
  return { projectId, taskId: task.id, planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest,
    approvalEventId: approval.eventId, decision, binding: 'MATCHED', requirementIds: task.requirementIds,
    dependencies: task.dependencies, scope: { kind: 'PLAN_WIDE_CEILING', files: reviewFiles(plan.authorizedImplementationScope.files) },
    requiredCommands: plan.authorizedImplementationScope.verificationCommands.map(reviewCommand),
    implementationAuthorization: 'NOT_GRANTED', verificationAssurance: 'OBSERVATION_ONLY',
    evidence: evidence.status, attempts, implementationActor: 'UNAVAILABLE', trustedProofEligible: false,
    acceptance: 'BLOCKED', executionAuthorization: 'NOT_GRANTED', providerDispatch: 'DISABLED',
    outstanding: ['Qualified immutable evidence', 'Protected snapshot and provenance', 'Explicit task-specific owner acceptance'], nextAction };
}

export async function readTaskReconciliation({ dataDirectory, project, selection, directory, correctionSessionId }) {
  const identity = await createProjectIdentity(project);
  const plans = new EngineeringPlanStore(dataDirectory, identity);
  const registry = await plans.read();
  if (!registry.revision) throw Error('REVIEW_PLAN_UNAVAILABLE');
  // Never initialize authorization storage. Existing SA-01 replay takes its
  // normal transient locks only after both commissioned stores are present.
  const auth = path.join(dataDirectory, 'authorization');
  await fs.access(path.join(auth, 'host.json.commissioned'));
  await fs.access(path.join(auth, 'project-' + project.id, 'aggregate.json.commissioned'));
  const view = (await authorizationReader(dataDirectory).transact(authorizationBinding(project, identity))).view;
  const projection = projectPlanApprovals(registry, view).approvalProjection;
  if (projection.status !== 'CURRENT') throw Error('REVIEW_APPROVAL_CONFLICT');
  const matches = registry.plans.filter(plan => (!selection.planId ||
    (plan.planId === selection.planId && plan.planRevision === selection.planRevision && plan.planDigest === selection.planDigest)) &&
    plan.tasks.some(task => task.id === selection.taskId));
  const approved = matches.flatMap(plan => {
    const entry = projection.decisions.find(item => item.planId === plan.planId &&
      item.planRevision === plan.planRevision && item.planDigest === plan.planDigest);
    const approval = entry?.approval ?? entry?.history.findLast(item => item.decision === 'APPROVED' && item.bindingStatus === 'EXACT');
    return approval ? [{ plan, approval, decision: entry.status }] : [];
  });
  if (approved.length !== 1) throw Error(approved.length ? 'REVIEW_SELECT_EXACT_PLAN' : 'REVIEW_TASK_UNAVAILABLE');
  const { plan, approval, decision } = approved[0];
  const task = plan.tasks.find(item => item.id === selection.taskId);
  const { inspectTaskAttempts } = await import('./independent-verifier.mjs');
  const evidence = await inspectTaskAttempts({ directory, identity, plan, task, approval, operationId: selection.operationId });
  const review = projectTaskReview({ projectId: project.id, plan, task, approval, decision, evidence });
  let requirements = await new RequirementsStore(dataDirectory, identity).read();
  review.objective = plan.objective;
  review.taskObjective = task.objective;
  review.acceptanceCriteria = task.acceptanceCriteria;
  review.architectureDecisionIds = plan.architectureDecisionIds;
  const bound = planningBinding(plan);
  const discovery = await new GuidedProjectDiscoveryStore(dataDirectory, identity).read();
  const sourceSession = discovery.sessions.find(item => item.sessionId === bound?.sessionId);
  // Edits to a pending successor must still qualify against the exact confirmed
  // predecessor. Ordinary review reads always use the active registry.
  if (correctionSessionId && sourceSession?.supersededBy === correctionSessionId &&
      requirements.lastGovernedRevision?.sessionId === correctionSessionId &&
      discovery.sessions.at(-1)?.sessionId === correctionSessionId &&
      discovery.sessions.at(-1).status === 'REQUIREMENTS_REVIEW') {
    requirements = sourceSession.supersededRequirements;
  }
  review.discoveryObjective = sourceSession?.objective ?? null;
  const requirementsMatch = sourceSession?.status === 'CONFIRMED' &&
    sourceSession.requirementsDigest === requirements.integrityDigest && sourceSession.requirementsRevision === requirements.revision;
  review.requirements = requirementsMatch ? requirements.requirements.filter(item => task.requirementIds.includes(item.requirementId))
    .map(({ requirementId, status, text, acceptanceCriteria }) => ({ requirementId, status, text, acceptanceCriteria })) : [];
  review.criterionChecks = (task.criterionRefs ?? []).map(ref => {
    const requirement = review.requirements.find(item => item.requirementId === ref.requirementId);
    return { ...ref, criterion: requirement?.acceptanceCriteria[ref.criterionIndex] ?? null,
      outcome: 'UNVERIFIED', taskObservations: review.attempts.filter(attempt =>
        attempt.commands.some(command => review.requiredCommands.includes(command.requested))).map(attempt => attempt.operationId) };
  });
  const architecture = await new ArchitectureDecisionStore(dataDirectory, identity).read();
  review.architecture = (bound?.architecture ?? []).map(ref => {
    const record = architecture.decisions.find(item => item.decisionId === ref.decisionId);
    const version = record?.history.find(item => item.revision === ref.revision && item.proposalDigest === ref.digest);
    return { ...ref, recordedStatus: version?.status ?? 'UNAVAILABLE', recommendationDigest: version?.recommendationDigest ?? null };
  });
  review.feedbackEligible = decision === 'APPROVED' && requirementsMatch &&
    !registry.plans.some(item => item.planId === plan.planId && item.planRevision > plan.planRevision);
  const legacy = sha256(review);
  const understanding = await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity: identity });
  const currentArchitecture = review.architecture.every(ref => architecture.decisions.some(item =>
    item.decisionId === ref.decisionId && item.revision === ref.revision && item.proposalDigest === ref.digest));
  const currentProfile = understanding.status === 'CURRENT' ? understanding.profile.integrityDigest : null;
  review.feedbackEligible &&= Boolean(currentProfile && currentArchitecture && evidence.status !== 'CONFLICT');
  review.profileDigest = currentProfile;
  review.reviewVersion = 2;
  // Display text, UI order and feedback history cannot change the identity of the facts reviewed.
  review.reviewDigest = sha256([review.reviewVersion, identity.identityDigest, project.id, task.id,
    plan.planId, plan.planRevision, plan.planDigest, approval.eventId, decision, requirements.integrityDigest,
    sourceSession?.requirementsDigest, review.architecture, evidence.status, review.attempts]);
  const applicability = (profile, digest) => {
    const changes = [];
    if (!review.feedbackEligible) changes.push('The current plan, requirements or source cannot be verified.');
    if (profile !== currentProfile) changes.push('The repository profile changed.');
    if (![legacy, review.reviewDigest].includes(digest)) changes.push('The task review or its verification evidence changed.');
    return { current: !changes.length, changes };
  };
  review.deliveryReview = deliveryReviewState(review);
  const reason = !currentProfile ? 'TASK_CONTEXT_REPOSITORY_STALE' :
    !sourceSession ? 'TASK_CONTEXT_DISCOVERY_STALE' : !requirementsMatch ? 'TASK_CONTEXT_REQUIREMENTS_STALE' :
    !currentArchitecture ? 'TASK_CONTEXT_ARCHITECTURE_STALE' : null;
  if (reason) review.deliveryReview.reasons.unshift(recoveryAction(reason));
  review.nextAction = review.deliveryReview.nextAction = recoveryAction(reason) ?? review.deliveryReview.nextAction;
  const history = await new DeliveryFeedbackStore(dataDirectory, identity).read();
  const deliveryId = sha256([project.id, plan.planId, plan.planRevision, plan.planDigest, task.id]);
  review.userTests = (history.userTests ?? []).filter(item => item.deliveryId === deliveryId).map(item => ({
    ...applicability(item.profileDigest, item.reviewDigest),
    requestId: item.requestId, outcome: item.outcome, observation: item.observedBehavior, recordedAt: item.observedAt,
    assurance: item.assurance, reviewedDigest: item.reviewDigest, profileDigest: item.profileDigest
  }));
  if (sourceSession?.correction) {
    const source = correctionSource(history, sourceSession.correction.requestId);
    if (sha256(source) !== sha256(sourceSession.correction)) throw Error('REVIEW_FEEDBACK_CONFLICT');
    review.correctionOf = source;
  }
  review.feedback = history.feedback.filter(item => item.deliveryId === deliveryId).map(item => ({
    ...applicability(item.evidence.find(ref => ref.kind === 'repository-profile')?.digest,
      item.evidence.find(ref => ref.kind === 'review')?.digest),
    feedbackDigest: item.feedbackDigest,
    reassesses: item.evidence.find(ref => ref.kind === 'reassesses')?.reference ?? null,
    replacedBy: history.feedback.find(other => other.evidence.some(ref =>
      ref.kind === 'reassesses' && ref.reference === item.feedbackId))?.feedbackId ?? null,
    requestId: item.feedbackId, classification: item.classification,
    followUps: discovery.sessions.filter(session => session.correction?.requestId === item.feedbackId &&
      session.correction.feedbackDigest === item.feedbackDigest).map(session => ({
      sessionId: session.sessionId, status: session.status, requirementsRevision: session.requirementsRevision,
      requirementIds: session.requirementIds, plans: registry.plans.filter(candidate =>
        planningBinding(candidate)?.sessionId === session.sessionId).map(candidate => ({
        planId: candidate.planId, planRevision: candidate.planRevision, planDigest: candidate.planDigest
      }))
    })),
    requirementId: item.evidence.find(ref => ref.kind === 'requirement')?.reference,
    observed: item.observedBehavior, requested: item.expectedBehavior, recordedAt: item.observedAt,
    reviewedDigest: item.evidence.find(ref => ref.kind === 'review')?.digest
  }));
  return review;
}

export async function readVerifierConfiguration(dataDirectory, offlineVerifierConfig) {
  if (!offlineVerifierConfig) return null;
  if (!path.isAbsolute(offlineVerifierConfig)) throw new Error('INVALID_CONFIGURATION');
  const handle = await fs.open(offlineVerifierConfig, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let configuration;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 65536) throw new Error('INVALID_CONFIGURATION');
    configuration = JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
  if (await fs.realpath(configuration.dataDirectory) !== await fs.realpath(dataDirectory)) throw new Error('DATA_ROOT_MISMATCH');
  return configuration;
}

export async function readReviewProjects(dataDirectory, protection) {
  const file = await fs.open(path.join(dataDirectory, 'projects.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw Error('PROJECT_REGISTRY_INVALID');
    const record = JSON.parse(await file.readFile('utf8'));
    if (record.schema !== 'EC-AIRCHITECT-PROJECT-REGISTRY-V1' || !Array.isArray(record.projects)) throw Error('PROJECT_REGISTRY_INVALID');
    await checkInstallation(dataDirectory, record.projects, protection);
    return record.projects;
  } finally { await file.close(); }
}
