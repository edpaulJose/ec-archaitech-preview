const array = value => Array.isArray(value) ? value : [];
const statusValue = value => String(value ?? '').toUpperCase();
// Read models may return an empty, synthetic registry record alongside the
// NO_PERSISTED_RECORD diagnostic. Treat that as an empty lifecycle state, not
// as a failed or contradictory planning projection.
const hasNoRecord = value => array(value?.diagnostics).includes('NO_PERSISTED_RECORD');
const isUnavailable = value => value?.status === 'UNAVAILABLE' && !hasNoRecord(value);

function stage(id, label, status, detail) {
  return { id, label, status, detail };
}

function planApproval(plans, currentPlan) {
  if (!currentPlan || plans?.status !== 'CURRENT') return null;
  const decision = array(plans.record?.approvalProjection?.decisions)
    .find(item => item.planId === currentPlan.planId && item.planRevision === currentPlan.planRevision) ?? null;
  if (decision && decision.planDigest !== currentPlan.planDigest) {
    return { ...decision, status: 'CONFLICT' };
  }
  return decision;
}

const normalizedStatus = value => statusValue(value).replaceAll('-', '_').replaceAll(' ', '_');

function verificationResult(command, taskId, records) {
  const matches = array(records).filter(item => item.taskId === taskId && item.description === command)
    .sort((a, b) => String(a.completedAt ?? a.startedAt ?? '').localeCompare(String(b.completedAt ?? b.startedAt ?? '')) || String(a.verificationId ?? '').localeCompare(String(b.verificationId ?? '')));
  const latest = matches.at(-1);
  if (!latest) return { command, status: 'NOT_RUN', evidence: [], record: null, independentStatus: 'UNVERIFIED' };
  const result = normalizedStatus(latest.result);
  const evidence = array(latest.evidence);
  const status = result === 'RUNNING' ? 'RUNNING'
    : result === 'INTERRUPTED' || latest.exitSignal ? 'INTERRUPTED'
      : result === 'FAILED' || Number.isInteger(latest.exitCode) && latest.exitCode !== 0 ? 'FAILED'
        : result === 'PASSED' && latest.exitCode === 0 && evidence.length ? 'PASSED'
          : result === 'PASSED' || result === 'UNKNOWN' || result === 'INCONCLUSIVE' ? 'UNVERIFIED' : 'UNVERIFIED';
  return { command, status, evidence: evidence.map(String), record: latest, independentStatus: 'UNVERIFIED' };
}

function taskVerificationStatus(results) {
  if (!results.length) return 'NOT_SPECIFIED';
  if (results.some(item => item.status === 'FAILED')) return 'FAILED';
  if (results.some(item => item.status === 'INTERRUPTED')) return 'INTERRUPTED';
  if (results.some(item => item.status === 'RUNNING')) return 'RUNNING';
  if (results.every(item => item.status === 'PASSED')) return 'PASSED';
  if (results.every(item => item.status === 'NOT_RUN')) return 'NOT_RUN';
  return 'UNVERIFIED';
}

function taskExecutionStatus(runtimeTask) {
  if (!runtimeTask) return 'NOT_OBSERVED';
  const value = normalizedStatus(runtimeTask.status);
  if (['READY', 'WAITING', 'BLOCKED', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'INTERRUPTED'].includes(value)) return value;
  if (['RUNNING', 'IMPLEMENTING', 'REVIEWING_CHANGES', 'VERIFYING'].includes(value)) return value === 'RUNNING' ? 'IN_PROGRESS' : value === 'VERIFYING' ? 'IN_PROGRESS' : 'IN_PROGRESS';
  return 'UNKNOWN';
}

function readinessForTask(task, scheduledTask, schedule, readyIds, taskById) {
  if (!schedule || !scheduledTask) return { status: 'NOT_SCHEDULED', blockers: [] };
  const dependencies = array(scheduledTask.dependencies).map(String);
  const blocked = dependencies.filter(id => {
    const dependency = schedule.tasks.find(item => String(item.taskId) === id);
    return ['BLOCKED', 'FAILED', 'INTERRUPTED'].includes(normalizedStatus(dependency?.status)) || ['BLOCKED', 'FAILED', 'INTERRUPTED'].includes(taskExecutionStatus(taskById.get(id)));
  });
  if (blocked.length) return { status: 'BLOCKED', blockers: blocked.map(id => `${id} is blocked or failed in the current project task records.`) };
  if (scheduledTask.status === 'BLOCKED') return { status: 'BLOCKED', blockers: [`The persisted schedule marks ${task.id} as blocked.`] };
  if (readyIds.has(String(task.id))) return { status: 'READY', blockers: [] };
  if (scheduledTask.status === 'COMPLETED') return { status: 'SCHEDULE_COMPLETED', blockers: [] };
  if (scheduledTask.status === 'IN_PROGRESS') return { status: 'WAITING', blockers: ['An orchestration lease is active; no runtime completion is implied.'] };
  const outstanding = dependencies.filter(id => schedule.tasks.find(item => item.taskId === id)?.status !== 'COMPLETED');
  if (outstanding.length) return { status: 'WAITING', blockers: outstanding.map(id => `${id} has not reached the schedule prerequisite state.`) };
  return { status: 'UNKNOWN', blockers: ['The current schedule does not report this task as ready.'] };
}

function buildPlanWorkItems({ plan, decision, taskSchedule, runtimeTasks, verificationRecords, changes, activity: activityRecords }) {
  if (!plan || decision?.status !== 'APPROVED') return [];
  const schedule = taskSchedule?.status === 'CURRENT' && taskSchedule.schedule?.planIdentity === `${plan.planId}:r${plan.planRevision}` && taskSchedule.schedule?.planDigest === plan.planDigest
    ? taskSchedule.schedule : null;
  const scheduledById = new Map(array(schedule?.tasks).map(item => [String(item.taskId), item]));
  const readyIds = new Set(schedule ? array(taskSchedule.readyTaskIds).map(String) : []);
  const runtimeById = new Map(array(runtimeTasks).map(item => [String(item.taskId), item]));
  const planTasks = array(plan.tasks);
  const taskById = new Map(planTasks.map(item => [String(item.id), item]));
  return planTasks.map(task => {
    const id = String(task.id);
    const scheduledTask = scheduledById.get(id) ?? null;
    const runtimeTask = runtimeById.get(id) ?? null;
    const readiness = readinessForTask(task, scheduledTask, schedule, readyIds, new Map(planTasks.map(item => [String(item.id), runtimeById.get(String(item.id))])));
    const executionStatus = taskExecutionStatus(runtimeTask);
    const commands = array(task.verificationRequirements).map(String);
    const verification = commands.map(command => verificationResult(command, id, verificationRecords));
    const verificationStatus = taskVerificationStatus(verification);
    const implementationEvidence = runtimeTask?.completionEvidence ?? null;
    const hasImplementationEvidence = implementationEvidence != null && String(implementationEvidence).trim() !== '' && !/missing|unverified|not[-_ ]?recorded/i.test(String(implementationEvidence));
    const changedFiles = array(changes).filter(item => item.taskId === id).map(item => ({ path: item.path, changeType: item.changeType, firstObservedAt: item.firstObservedAt, lastObservedAt: item.lastObservedAt }));
    const activity = array(activityRecords).filter(item => item.taskId === id).map(item => ({ eventId: item.eventId, type: item.type, source: item.source, timestamp: item.timestamp ?? item.observedAt }));
    const verifiedTaskCompletion = executionStatus === 'COMPLETED' && hasImplementationEvidence && verificationStatus === 'PASSED';
    let status, statusReason;
    if (verificationStatus === 'FAILED' || executionStatus === 'FAILED' || readiness.status === 'BLOCKED') {
      status = executionStatus === 'FAILED' ? 'FAILED' : 'BLOCKED';
      if (verificationStatus === 'FAILED') { status = 'FAILED'; statusReason = 'A required verification command failed or exited unsuccessfully.'; }
      else statusReason = executionStatus === 'FAILED' ? runtimeTask?.verification?.failure ?? 'The persisted runtime task failed.' : readiness.blockers.join(' ');
    } else if (verificationStatus === 'INTERRUPTED' || executionStatus === 'INTERRUPTED') {
      status = 'INTERRUPTED'; statusReason = 'The persisted runtime task was interrupted.';
    } else if (executionStatus === 'IN_PROGRESS') {
      status = 'IN_PROGRESS'; statusReason = 'A runtime task record reports active work.';
    } else if (verifiedTaskCompletion) {
      status = 'WAITING'; statusReason = 'Task verification is recorded, but no authoritative work-package acceptance record is available.';
    } else if (executionStatus === 'COMPLETED' || readiness.status === 'SCHEDULE_COMPLETED') {
      status = 'WAITING'; statusReason = 'A task or schedule reports completion; implementation verification and work-package acceptance remain unverified.';
    } else if (readiness.status === 'READY') {
      status = 'READY'; statusReason = 'The current approved schedule marks this task ready; no execution is implied.';
    } else if (readiness.status === 'WAITING') {
      status = 'WAITING'; statusReason = readiness.blockers.join(' ');
    } else if (!schedule) {
      status = 'NOT_STARTED'; statusReason = taskSchedule?.status === 'UNAVAILABLE' ? 'The current approved schedule is unavailable.' : 'No current schedule is recorded for this approved plan.';
    } else {
      status = 'UNKNOWN'; statusReason = 'Current schedule or runtime evidence is insufficient to determine work status.';
    }
    const hasPackageId = /^A1P-\d{2}$/.test(id);
    const criteria = array(task.acceptanceCriteria).map(text => ({ text, status: 'OUTSTANDING' }));
    return {
      id, kind: hasPackageId ? 'WORK_PACKAGE' : 'PLAN_TASK', name: String(task.title ?? id), purpose: String(task.objective ?? ''), description: String(task.scope ?? ''),
      requirementIds: array(plan.requirementIds).map(String), requirementMapping: 'Plan-level only; this record does not map requirements to individual tasks.',
      dependencies: array(task.dependencies).map(String), authorizedFiles: array(plan.authorizedImplementationScope?.files).map(String), authorizedFilesMapping: 'Plan-wide scope; per-task file mapping is not recorded.',
      acceptanceCriteria: criteria, outstandingAcceptanceCriteria: criteria.length,
      taskCounts: { total: 1, completed: verifiedTaskCompletion ? 1 : 0, ready: readiness.status === 'READY' ? 1 : 0, waiting: status === 'WAITING' ? 1 : 0, blocked: ['BLOCKED', 'FAILED', 'INTERRUPTED'].includes(status) ? 1 : 0 },
      verificationCommands: commands, verification, verificationStatus, independentVerificationStatus: 'UNVERIFIED',
      taskId: id, planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest,
      scheduleStatus: schedule ? scheduledTask?.status ?? 'MISSING_TASK' : taskSchedule?.status ?? 'NOT_STARTED', readiness: readiness.status, blockers: readiness.blockers,
      executionStatus, implementationEvidence, changedFiles, activity, verifiedTaskCompletion, status, statusReason,
      nextAction: status === 'READY' ? 'Inspect the ready task; execution remains separately authorized.' : status === 'WAITING' ? statusReason : status === 'BLOCKED' || status === 'FAILED' || status === 'INTERRUPTED' ? `Review the blocker: ${statusReason}` : 'Review the persisted task and verification details.',
    };
  });
}

function workProgress(items, scheduleStatus, planVerification = []) {
  const counts = Object.fromEntries(['READY', 'WAITING', 'BLOCKED', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'INTERRUPTED', 'NOT_STARTED', 'UNKNOWN'].map(status => [status, items.filter(item => item.status === status).length]));
  const verified = items.filter(item => item.verifiedTaskCompletion).length;
  const unassignedPlanChecks = planVerification.filter(check => check.association === 'PLAN_LEVEL_UNMAPPED');
  const totalCommands = items.reduce((sum, item) => sum + item.verificationCommands.length, 0) + unassignedPlanChecks.length;
  const passedCommands = items.reduce((sum, item) => sum + item.verification.filter(check => check.status === 'PASSED').length, 0) + unassignedPlanChecks.filter(check => check.status === 'PASSED').length;
  const outstandingVerification = items.reduce((sum, item) => sum + item.verification.filter(check => check.status !== 'PASSED').length, 0) + unassignedPlanChecks.filter(check => check.status !== 'PASSED').length;
  const acceptanceCriteria = items.reduce((sum, item) => sum + item.acceptanceCriteria.length, 0);
  return { total: items.length, counts, verifiedTaskCompletion: verified, taskEvidencePercent: items.length ? Math.floor(verified / items.length * 100) : null,
    acceptanceRecords: 'UNAVAILABLE', acceptedWorkPackages: null, totalVerificationCommands: totalCommands, passedVerificationCommands: passedCommands,
    outstandingVerification, totalAcceptanceCriteria: acceptanceCriteria, outstandingAcceptanceCriteria: acceptanceCriteria, scheduleStatus };
}

function recommendedAction({ project, planning, stages, currentPlan, decision, planReady, scheduleReady, taskCounts }) {
  const session = array(planning.discovery?.record?.sessions).at(-1) ?? null;
  if (!project?.lastScan) return { id: 'scan', title: 'Scan this repository', detail: 'Build a current, read-only project understanding before planning.', target: 'scan' };
  if (stages.find(item => item.id === 'repository')?.status === 'BLOCKED') return { id: 'rescan', title: 'Refresh repository understanding', detail: 'The current repository profile is stale or inconsistent.', target: 'scan' };
  if (planningFreshnessBlocked(planning)) return { id: 'planning-integrity', title: 'Review planning consistency', detail: 'One or more planning records are unavailable or contradictory. Resolve the read-model issue before continuing.', target: 'journey' };
  if (!session) return { id: 'discovery', title: 'Start guided understanding', detail: 'Describe the outcome and clarify repository-specific requirements.', target: 'guided-discovery' };
  if (!['REQUIREMENTS_REVIEW', 'CONFIRMED'].includes(statusValue(session.status))) return { id: 'clarification', title: 'Complete guided clarification', detail: 'Answer or defer the open questions before confirming requirements.', target: 'guided-discovery' };
  const requirements = planning.requirements?.record;
  const confirmed = statusValue(session.status) === 'CONFIRMED' && Number(session.confirmedRequirementsRevision) === Number(requirements?.revision);
  if (!confirmed) return { id: 'requirements', title: 'Review and confirm requirements', detail: 'Confirmation is tied to the current requirements revision.', target: 'guided-discovery' };
  if (!currentPlan) return { id: 'plan', title: 'Prepare an engineering plan', detail: 'Create a project-bound plan from the confirmed requirements for separate review.', target: 'guided-discovery' };
  if (!planReady) return { id: 'scope', title: 'Resolve plan scope gaps', detail: 'Implementation files, verification commands, or mandatory planning items remain unresolved.', target: 'journey' };
  if (decision?.status !== 'APPROVED') return { id: 'approval', title: 'Review the exact engineering plan', detail: decision?.status === 'CONFLICT' ? 'Approval evidence conflicts with the current plan.' : 'Plan approval is a separate human decision and does not grant execution authority.', target: 'journey' };
  if (planning.taskSchedule?.status === 'CURRENT' && !scheduleReady) return { id: 'schedule-conflict', title: 'Review task schedule consistency', detail: 'The visible schedule does not match the currently approved plan binding.', target: 'tasks' };
  if (!scheduleReady) return { id: 'schedule', title: 'Create the dependent task schedule', detail: 'The approved plan is ready for task scheduling.', target: 'journey' };
  if (taskCounts.blocked > 0) return { id: 'blocked-tasks', title: 'Review blocked task dependencies', detail: 'The current approved schedule contains blocked tasks.', target: 'tasks' };
  if (taskCounts.ready > 0) return { id: 'ready-tasks', title: 'Inspect the next ready task', detail: 'The approved schedule identifies work whose prerequisites are satisfied. Inspection does not launch execution.', target: 'tasks' };
  if (taskCounts.waiting > 0) return { id: 'waiting-tasks', title: 'Review task prerequisites', detail: 'Scheduled work is waiting on prerequisite tasks or additional evidence.', target: 'tasks' };
  const verification = stages.find(item => item.id === 'verification');
  if (verification.status !== 'COMPLETED') return { id: 'verification', title: 'Review verification evidence', detail: 'Only recorded successful verification results count as complete.', target: 'verification' };
  if (stages.at(-1)?.status === 'COMPLETED') return { id: 'delivery', title: 'Review project delivery', detail: 'Review the historical delivery. It does not establish current external acceptance.', target: 'intelligence' };
  return { id: 'tasks', title: 'Review the approved task schedule', detail: 'Inspect task readiness and dependencies. Provider dispatch remains disabled.', target: 'tasks' };
}

function planningFreshnessBlocked(planning) {
  return [planning?.requirements, planning?.plans, planning?.discovery]
    .some(item => item?.status === 'CONFLICT' || (item?.status === 'UNAVAILABLE' && !hasNoRecord(item)));
}

export function buildWorkhubModel({ project = {}, workspace = {} } = {}) {
  const planning = workspace.planning ?? {};
  const discovery = planning.discovery;
  const session = array(discovery?.record?.sessions).at(-1) ?? null;
  const requirements = planning.requirements;
  const requirementsRecord = requirements?.record;
  const plans = planning.plans ?? workspace.engineeringPlans;
  const planRecord = plans?.record;
  const currentPlan = plans?.status === 'CURRENT' ? array(planRecord?.plans).findLast(plan => plan.planStatus === 'proposed') ?? null : null;
  const decision = planApproval(plans, currentPlan);
  const unresolved = array(currentPlan?.unresolvedPlanningItems);
  const implementationFiles = array(currentPlan?.authorizedImplementationScope?.files);
  const verificationCommands = array(currentPlan?.verificationRequirements);
  const planReady = Boolean(currentPlan && unresolved.length === 0 && implementationFiles.length > 0 && verificationCommands.length > 0);
  const confirmedRequirements = statusValue(session?.status) === 'CONFIRMED'
    && Number(session?.confirmedRequirementsRevision) === Number(requirementsRecord?.revision)
    && Number(session?.requirementsRevision) === Number(requirementsRecord?.revision)
    && requirements?.status === 'CURRENT';
  const profile = workspace.profile;
  const profileFreshness = profile?.freshnessAssessment?.status ?? profile?.readiness ?? profile?.status ?? 'UNAVAILABLE';
  const scanStatus = !project.lastScan ? 'NOT_STARTED'
    : isUnavailable(profile) ? 'UNAVAILABLE'
      : /STALE|OUTDATED|INCONSISTENT|BLOCKED/i.test(String(profileFreshness)) ? 'BLOCKED'
        : profile?.status === 'CURRENT' && profileFreshness === 'CURRENT' ? 'COMPLETED' : 'WAITING';
  const discoveryState = !session ? (isUnavailable(discovery) ? 'UNAVAILABLE' : 'NOT_STARTED')
    : ['REQUIREMENTS_REVIEW', 'CONFIRMED'].includes(statusValue(session.status)) ? 'COMPLETED'
      : ['FAILED', 'BLOCKED'].includes(statusValue(session.status)) ? 'BLOCKED' : 'IN_PROGRESS';
  const requirementsState = confirmedRequirements ? 'COMPLETED'
    : hasNoRecord(requirements) && hasNoRecord(discovery) ? 'NOT_STARTED'
      : isUnavailable(requirements) || isUnavailable(discovery) ? 'UNAVAILABLE'
      : session || requirementsRecord ? 'IN_PROGRESS' : 'NOT_STARTED';
  const planningState = plans?.status === 'CONFLICT' ? 'BLOCKED'
    : isUnavailable(plans) ? 'UNAVAILABLE'
      : !currentPlan ? (hasNoRecord(plans) || !planRecord ? 'NOT_STARTED' : 'WAITING')
        : planReady ? 'COMPLETED' : 'BLOCKED';
  const approvalState = plans?.status === 'CONFLICT' || decision?.status === 'CONFLICT' ? 'BLOCKED'
    : isUnavailable(plans) ? 'UNAVAILABLE'
      : !currentPlan ? 'NOT_STARTED'
        : decision?.status === 'APPROVED' ? 'COMPLETED'
          : decision?.status === 'PENDING' ? 'WAITING' : 'UNAVAILABLE';

  const rawSchedule = planning.taskSchedule;
  const schedule = rawSchedule?.status === 'CURRENT' ? rawSchedule.schedule : null;
  const scheduleBound = Boolean(schedule && currentPlan && decision?.status === 'APPROVED'
    && schedule.planIdentity === `${currentPlan.planId}:r${currentPlan.planRevision}`
    && schedule.planDigest === currentPlan.planDigest);
  const scheduleReady = rawSchedule?.status === 'CURRENT' && scheduleBound;
  const scheduledTasks = scheduleReady ? array(schedule.tasks) : [];
  const readyIds = new Set(scheduleReady ? array(rawSchedule.readyTaskIds).map(String) : []);
  const completedScheduleTasks = scheduledTasks.filter(task => statusValue(task.status) === 'COMPLETED').length;
  const blockedScheduleTasks = scheduledTasks.filter(task => statusValue(task.status) === 'BLOCKED').length;
  const readyScheduleTasks = scheduledTasks.filter(task => readyIds.has(String(task.taskId)) && statusValue(task.status) !== 'COMPLETED').length;
  const taskCounts = {
    approvedScheduled: scheduledTasks.length,
    ready: readyScheduleTasks,
    waiting: Math.max(0, scheduledTasks.length - completedScheduleTasks - blockedScheduleTasks - readyScheduleTasks),
    completed: completedScheduleTasks,
    blocked: blockedScheduleTasks,
    runtimeObserved: array(workspace.tasks).length,
  };
  const scheduleState = scheduleReady ? 'COMPLETED'
    : rawSchedule?.status === 'UNAVAILABLE' || (rawSchedule?.status === 'CURRENT' && !scheduleBound) ? 'UNAVAILABLE'
      : decision?.status === 'APPROVED' ? 'WAITING' : 'NOT_STARTED';

  const workPackages = buildPlanWorkItems({ plan: currentPlan, decision, taskSchedule: rawSchedule, runtimeTasks: workspace.tasks, verificationRecords: workspace.verification, changes: workspace.changes, activity: workspace.activity?.items });
  const planVerification = currentPlan ? array(currentPlan.verificationRequirements).map(command => {
    const associatedTasks = array(currentPlan.tasks).filter(task => array(task.verificationRequirements).includes(command)).map(task => task.id);
    const record = array(workspace.verification).filter(item => item.description === command && (associatedTasks.includes(item.taskId) || (!associatedTasks.length && !item.taskId)))
      .sort((a, b) => String(a.completedAt ?? a.startedAt ?? '').localeCompare(String(b.completedAt ?? b.startedAt ?? ''))).at(-1);
    const result = record ? verificationResult(command, record.taskId, [record]) : { command, status: 'NOT_RUN', evidence: [], record: null, independentStatus: 'UNVERIFIED' };
    return { ...result, taskIds: associatedTasks, association: associatedTasks.length ? 'TASK_BOUND' : 'PLAN_LEVEL_UNMAPPED' };
  }) : [];
  const progress = workProgress(workPackages, rawSchedule?.status ?? 'NOT_STARTED', planVerification);
  const workPackageState = !currentPlan ? 'NOT_STARTED'
    : plans?.status === 'CONFLICT' || decision?.status === 'CONFLICT' ? 'BLOCKED'
      : isUnavailable(plans) ? 'UNAVAILABLE'
        : decision?.status !== 'APPROVED' ? 'WAITING'
          : workPackages.length ? 'CURRENT' : 'UNAVAILABLE';
  const supersededPlans = array(plans?.record?.plans).filter(item => item.planStatus === 'superseded').map(item => ({ planId: item.planId, planRevision: item.planRevision, planDigest: item.planDigest, objective: item.objective, status: 'SUPERSEDED' }));

  const activeRuntime = array(workspace.tasks).some(task => ['RUNNING', 'IMPLEMENTING', 'IN_PROGRESS'].includes(statusValue(task.status)))
    || array(workspace.sessions).some(item => item.active === true);
  const authorization = workspace.authorization ?? {};
  const providerDispatch = authorization.codexDispatchGate == null ? 'UNAVAILABLE'
    : authorization.codexDispatchGate === 'OPEN' ? 'ENABLED' : 'DISABLED';
  const executionState = activeRuntime ? 'IN_PROGRESS' : providerDispatch === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'DEFERRED';

  const verificationItems = array(workspace.verification);
  const passedVerification = verificationItems.filter(item => item.result === 'passed' && item.exitCode === 0 && array(item.evidence).length > 0);
  const failedVerification = verificationItems.some(item => item.result === 'failed' || (Number.isInteger(item.exitCode) && item.exitCode !== 0));
  const incompleteVerification = verificationItems.some(item => item.result !== 'passed' || item.exitCode !== 0 || !array(item.evidence).length);
  const verificationState = failedVerification ? 'BLOCKED'
    : !verificationItems.length ? 'NOT_STARTED'
      : incompleteVerification ? 'WAITING' : 'COMPLETED';
  const lifecycleRecord = workspace.lifecycle?.record;
  const delivered = statusValue(lifecycleRecord?.state) === 'DELIVERED';
  const deliveryState = delivered && verificationState === 'COMPLETED' ? 'COMPLETED'
    : statusValue(lifecycleRecord?.state) === 'BLOCKED' ? 'BLOCKED'
      : isUnavailable(workspace.lifecycle) ? 'UNAVAILABLE'
        : delivered ? 'BLOCKED' : verificationState === 'BLOCKED' ? 'BLOCKED'
          : !lifecycleRecord && !verificationItems.length ? 'NOT_STARTED' : 'WAITING';

  const stages = [
    stage('repository', 'Repository understanding', scanStatus, scanStatus === 'COMPLETED' ? 'Current repository profile and freshness are recorded.' : 'A current repository profile is not established.'),
    stage('discovery', 'Discovery and clarification', discoveryState, session ? `Guided discovery: ${session.status}.` : 'No guided-discovery session is recorded.'),
    stage('requirements', 'Requirements confirmation', requirementsState, confirmedRequirements ? `Requirements revision ${requirementsRecord.revision} is confirmed.` : 'Confirmation must match the current requirements revision.'),
    stage('planning', 'Engineering planning', planningState, currentPlan ? `Plan ${currentPlan.planId} revision ${currentPlan.planRevision}${planReady ? ' has complete scope.' : ' has unresolved scope.'}` : 'No current engineering plan is available.'),
    stage('approval', 'Human plan approval', approvalState, decision?.status ? `Current plan approval: ${decision.status}.` : 'No approval decision is available for the current plan.'),
    stage('schedule', 'Task scheduling', scheduleState, scheduleReady ? `${scheduledTasks.length} approved scheduled tasks are current.` : 'No current approved schedule is available.'),
    stage('execution', 'Engineering execution', executionState, activeRuntime ? 'Persisted runtime activity is observed.' : 'Provider dispatch is disabled; scheduling does not authorize execution.'),
    stage('verification', 'Verification and completion', deliveryState === 'COMPLETED' ? 'COMPLETED' : verificationState === 'BLOCKED' ? 'BLOCKED' : deliveryState, deliveryState === 'COMPLETED' ? 'Historical delivery and checks recorded. External acceptance remains unavailable.' : failedVerification ? 'A recorded verification failed.' : 'Completion requires successful verification evidence and a delivered lifecycle state.'),
  ];
  const completed = stages.filter(item => item.status === 'COMPLETED').length;
  const risks = array(workspace.risks);
  const blockers = risks.filter(item => ['open', 'blocked'].includes(String(item.status ?? '').toLowerCase()) || item.severity === 'blocker');
  const recentActivity = array(workspace.activity?.items).slice().sort((a, b) => {
    const time = Date.parse(b.observedAt ?? '') - Date.parse(a.observedAt ?? '');
    return (Number.isNaN(time) ? 0 : time) || String(b.eventId ?? '').localeCompare(String(a.eventId ?? ''));
  }).slice(0, 5);
  const model = {
    stages,
    progress: { completed, total: stages.length },
    health: {
      engineeringStatus: workspace.project?.status?.status ?? 'UNKNOWN',
      blockers: blockers.length,
      risks: risks.length,
      verification: verificationItems.length ? `${passedVerification.length}/${verificationItems.length} verified` : 'UNKNOWN',
      repositoryFreshness: profileFreshness,
      planningConsistency: workspace.planningFreshness?.status ?? 'UNAVAILABLE',
      activeAgents: Number.isSafeInteger(workspace.project?.activeAgentCount) ? workspace.project.activeAgentCount : 'UNKNOWN',
      observedActivityAt: workspace.project?.lastObservedActivity ?? null,
    },
    tasks: taskCounts,
    plan: currentPlan ? { projectId: currentPlan.projectId, projectIdentityDigest: currentPlan.projectIdentityDigest, planId: currentPlan.planId, planRevision: currentPlan.planRevision, planDigest: currentPlan.planDigest, title: currentPlan.title ?? currentPlan.objective, approvalStatus: decision?.status ?? 'UNAVAILABLE', repositoryRoot: currentPlan.canonicalRepositoryRoot ?? null } : null,
    workPackages,
    workPackageState,
    workProgress: progress,
    planVerification,
    supersededPlans,
    activity: recentActivity,
    capabilities: {
      evidence: authorization.workPackageEvidence?.status ?? 'DEFERRED',
      evidenceCode: authorization.workPackageEvidence?.code ?? 'EVIDENCE_CAPABILITY_DEFERRED',
      providerDispatch,
      executionAuthorization: authorization.executionAuthorization ?? 'UNKNOWN',
    },
  };
  model.nextAction = recommendedAction({ project, planning: { ...planning, plans }, stages, currentPlan, decision, planReady, scheduleReady, taskCounts });
  return model;
}
