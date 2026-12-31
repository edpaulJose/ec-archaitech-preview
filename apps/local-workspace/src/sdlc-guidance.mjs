// Advisory projection over persisted workspace evidence. It never changes authority.
const audiences = new Set(['beginner', 'intermediate', 'senior', 'technical-lead', 'engineering-manager']);
const list = value => Array.isArray(value) ? value : [];
const status = value => String(value ?? 'UNAVAILABLE').toUpperCase();

export function buildSdlcGuidance(workspace, { audience = 'intermediate' } = {}) {
  if (!audiences.has(audience)) throw new Error('GUIDANCE_AUDIENCE_INVALID');
  if (!workspace?.project?.identity?.projectId || !workspace?.project?.identity?.identityDigest) throw new Error('GUIDANCE_PROJECT_IDENTITY_REQUIRED');
  const planning = workspace.planning ?? {};
  const profile = workspace.profile ?? {};
  const repositoryStatus = workspace.repositoryUnderstanding?.status ?? profile.freshnessAssessment?.status ?? profile.status;
  const requirements = planning.requirements ?? workspace.requirements ?? {};
  const discovery = planning.discovery?.record?.sessions?.at(-1) ?? null;
  const plans = planning.plans ?? workspace.engineeringPlans ?? {};
  const currentPlan = list(plans.record?.plans).findLast(plan => plan.planStatus === 'proposed') ?? null;
  const approval = list(plans.record?.approvalProjection?.decisions).find(item => item.planId === currentPlan?.planId && item.planRevision === currentPlan?.planRevision) ?? null;
  const architectureValidity = planning.architecture?.workspaceValidity ?? [];
  const schedule = planning.taskSchedule ?? {};
  const problems = [];
  const add = (code, evidence) => problems.push({ code, evidence });
  if (status(repositoryStatus) !== 'CURRENT' || status(profile.readiness) !== 'CURRENT') add('REPOSITORY_PROFILE_NOT_CURRENT', list(profile.provenance?.evidence));
  if (status(workspace.planningFreshness?.status) !== 'CURRENT') add('PLANNING_EVIDENCE_INCOMPLETE', list(workspace.planningFreshness?.diagnostics));
  if (discovery && workspace.discoveryFreshness === 'STALE') add('DISCOVERY_EVIDENCE_STALE', [discovery.sessionId]);
  if (status(plans.status) === 'STALE' || architectureValidity.some(item => item.status === 'STALE')) add('PLANNING_BINDINGS_STALE', [...list(plans.diagnostics)]);
  if (status(requirements.status) === 'CONFLICT' || status(plans.status) === 'CONFLICT') add('PLANNING_CONFLICT', [...list(requirements.diagnostics), ...list(plans.diagnostics)]);
  for (const item of list(currentPlan?.unresolvedPlanningItems)) add('UNRESOLVED_PLAN_ITEM', [String(item.id ?? item)]);
  const verification = list(workspace.verification);
  if (verification.some(item => status(item.result) === 'FAILED')) add('VERIFICATION_FAILED', verification.filter(item => status(item.result) === 'FAILED').map(item => item.verificationId));
  let nextAction = 'REVIEW_PROJECT_CONTEXT';
  if (problems.some(item => item.code === 'PLANNING_CONFLICT')) nextAction = 'RESOLVE_CONTRADICTORY_EVIDENCE';
  else if (problems.some(item => item.code === 'REPOSITORY_PROFILE_NOT_CURRENT')) nextAction = 'REFRESH_REPOSITORY_PROFILE';
  else if (problems.some(item => item.code === 'DISCOVERY_EVIDENCE_STALE')) nextAction = 'REVIEW_STALE_DISCOVERY';
  else if (problems.some(item => item.code === 'PLANNING_BINDINGS_STALE')) nextAction = 'REVIEW_STALE_PLANNING_BINDINGS';
  else if (discovery?.status === 'QUESTIONING') nextAction = 'RESUME_GUIDED_DISCOVERY';
  else if (discovery?.status === 'REQUIREMENTS_REVIEW') nextAction = discovery.requirementIds?.length ? 'REVIEW_PROPOSED_REQUIREMENTS' : 'FORMULATE_PROPOSED_REQUIREMENTS';
  else if (!requirements.record?.requirements?.length && status(requirements.status) !== 'CURRENT') nextAction = 'BEGIN_GUIDED_DISCOVERY';
  else if (status(requirements.status) !== 'CURRENT' || requirements.record?.requirements?.some(item => item.status !== 'accepted-for-planning')) nextAction = 'REVIEW_REQUIREMENTS';
  else if (!currentPlan) nextAction = 'PREPARE_ENGINEERING_PLAN';
  else if (approval?.status !== 'APPROVED') nextAction = 'REQUEST_HUMAN_PLAN_APPROVAL';
  else if (status(schedule.status) !== 'CURRENT') nextAction = 'REVIEW_TASK_SCHEDULE';
  else if (problems.some(item => item.code === 'VERIFICATION_FAILED')) nextAction = 'REVIEW_VERIFICATION_FAILURE';
  else nextAction = 'REVIEW_READY_TASKS';
  return {
    schema: 'EC-ARCHAITECT-SDLC-GUIDANCE-V1', audience, authority: 'ADVISORY_ONLY',
    projectId: workspace.project.identity.projectId, projectIdentityDigest: workspace.project.identity.identityDigest,
    lifecycleState: workspace.lifecycle?.record?.state ?? 'UNKNOWN', nextAction,
    explanation: nextAction === 'BEGIN_GUIDED_DISCOVERY' ? 'Repository understanding is current. Describe the engineering outcome and clarify requirements before planning.' : 'Review the persisted evidence and the indicated next decision.',
    repository: { status: repositoryStatus ?? 'UNAVAILABLE', evidence: list(profile.sourceEvidenceReferences) }, problems,
    discovery: discovery ? { sessionId: discovery.sessionId, objective: discovery.objective, status: discovery.status, freshness: workspace.discoveryFreshness ?? 'UNAVAILABLE', openQuestionIds: discovery.questions.filter(item => item.resolution === 'open').map(item => item.questionId), requirementsRevision: discovery.requirementsRevision, requirementsDigest: discovery.requirementsDigest ?? null, humanConfirmation: discovery.status === 'CONFIRMED' ? 'RECORDED' : 'OUTSTANDING' } : null,
    plan: currentPlan ? { planId: currentPlan.planId, revision: currentPlan.planRevision, digest: currentPlan.planDigest, approval: approval?.status ?? 'PENDING' } : null,
    developerControlled: { status: workspace.developerTaskReadiness?.developerControlled?.status ?? 'NOT_EVALUATED', nextAction: workspace.developerTaskReadiness?.developerControlled?.nextAction ?? 'REVIEW_APPROVED_TASK_CONTEXT', workObserved: false, authority: 'SEPARATE_EXPLICIT_USER_PERMISSION_IN_CODING_CLIENT' },
    controlledExecution: { status: 'BLOCKED', qualification: 'NOT_VERIFIED' },
    taskSchedule: { status: schedule.status ?? 'NOT_STARTED', readyTaskIds: list(schedule.readyTaskIds) },
    verification: { observed: verification.length, failed: verification.filter(item => status(item.result) === 'FAILED').length },
    executionAuthorization: 'NOT_GRANTED', providerDispatch: 'DISABLED',
  };
}
