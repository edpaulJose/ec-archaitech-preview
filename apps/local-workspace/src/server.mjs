import { DeliveryFeedbackStore } from './delivery-feedback-contracts.mjs';
import { inspectRepositoryUnderstanding, refreshRepositoryUnderstanding } from './profile-composition.mjs';
import { discoverRepositoryManifest } from './repository-manifest.mjs';
import { readStableBatch } from './stable-source-read.mjs';
import os from 'node:os';
import http from 'node:http';
import { constants } from 'node:fs';
import { recoverOfflineVerification } from './independent-verifier.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { defaultDataDirectory, loadRegistry, publicProject, saveRegistry } from './registry.mjs';
import { collectAssistantSourceContext, readProjectDocument, scanRepository } from './scanner.mjs';
import { answerProjectQuestion, AssistantError, assistantProviderForUi, detectAssistantProvider, normalizeModelId, RESPONSE_LENGTHS, streamAssistantQuestion } from './assistant.mjs';
import { createTask, persistTask } from './agent-engine.mjs';
import { generateEngineeringPlan } from './engineering-intelligence.mjs';
import { createTaskSchedule, TaskOrchestrationStore } from './task-orchestration.mjs';
import { evaluateExecutionAdmission } from './execution-admission.mjs';
import { DisposableExecutionWorkspaceStore } from './disposable-execution-workspace.mjs';
import { ProviderQualificationStore } from './provider-qualification.mjs';
import { readTaskReconciliation, buildProjectWorkspace, projectWorkspaceSection, readEngineeringPlanProjection } from './workspace-read-models.mjs';
import { analyzeTaskImpact } from './task-dependency-intelligence.mjs';
import { analyzeArchitecture, analyzeArchitectureImpact, trackArchitectureChanges } from './architecture-relationship-intelligence.mjs';
import { AgentRuntime } from './agent-runtime.mjs';
import { createProjectIdentity } from './platform-contracts.mjs';
import { ProjectProfileStore } from './repository-profile.mjs';
import { readCurrentGraphSnapshot } from './knowledge-graph.mjs';
import { EngineeringMemoryStore } from './engineering-memory.mjs';
import { collectGitEvidence } from './git-intelligence.mjs';
import { ProjectLifecycleStore } from './project-lifecycle.mjs';
import { RequirementsStore } from './requirements-registry.mjs';
import { ArchitectureDecisionStore, readArchitectureContext } from './architecture-decisions.mjs';
import { buildAdaptiveDiscoveryQuestions, GuidedDiscoveryError, GuidedProjectDiscoveryStore, summarizeRepositoryInvestigation } from './guided-project-discovery.mjs';
import { EngineeringPlanStore, generateBoundedEngineeringPlan, validatePlanArchitecture, approvedTaskContext, taskExecutionReadiness } from './engineering-plan-approval.mjs';
import { AuthorizationRepository, authorizationDigest } from './authorization/authorization-repository.mjs';
import { ProjectMembershipRegistry, membershipOperations } from './authorization/project-membership.mjs';
import { assertSessionIdentity, resolveLocalSessionIdentity } from './authorization/human-identity.mjs';
import { ApprovalLifecycle, approvalOperations, projectPlanApprovals } from './authorization/approval-lifecycle.mjs';
import { grantConfirmationOperations } from './authorization/grant-confirmation.mjs';
import { executionGrantOperations } from './authorization/execution-grant.mjs';
import { createGitHubIdentityRoutes } from './authorization/github-identity-routes.mjs';
import { ProjectOwnerBootstrap, installationBinding, checkInstallation } from './authorization/owner-bootstrap.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.resolve(here, '../public');
const BODY_LIMIT = 64 * 1024;
const execFile = promisify(execFileCallback);

async function registeredGitHubRepositoryIdentity(root, expectedRepositoryId) {
  try {
    const { stdout } = await execFile('git', ['remote', 'get-url', 'origin'], {
      cwd: root, shell: false, timeout: 2_000, maxBuffer: 4096, windowsHide: true,
    });
    const value = String(stdout).trim();
    if (!value || value.includes('\n') || value.includes('\r')) return null;
    let owner, repository;
    const ssh = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(value);
    if (ssh) [, owner, repository] = ssh;
    else {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
      const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(parsed.pathname);
      if (!match) return null;
      [, owner, repository] = match;
    }
    const identity = `github:${owner}/${repository}`;
    return identity.toLowerCase() === expectedRepositoryId.toLowerCase() ? expectedRepositoryId : null;
  } catch { return null; }
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-ec-workspace': '1' });
  response.end(JSON.stringify(value));
}

async function readJsonBody(request) {
  let total = 0; const parts = [];
  for await (const part of request) {
    total += part.length;
    if (total > BODY_LIMIT) throw new Error('REQUEST_BODY_TOO_LARGE');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new Error('REQUEST_JSON_INVALID'); }
}

function requestError(error) {
  if (error.message === 'PROTECTED_INSTALLATION_CONFLICT')
    return [409, 'Check the protected installation binding before continuing.', error.message];
  const known = new Map([
    ['REQUEST_BODY_TOO_LARGE', [413, 'Request body is too large.']],
    ['REQUEST_JSON_INVALID', [400, 'Request body must be valid JSON.']],
    ['REPOSITORY_PATH_NOT_DIRECTORY', [400, 'Select an existing repository directory.']],
    ['PROJECT_NAME_REQUIRED', [400, 'Project name is required.']],
    ['PROJECT_DESCRIPTION_TOO_LONG', [400, 'Project description is too long.']],
    ['PROJECT_EXISTS', [409, 'This repository is already registered.']],
    ['PROJECT_IDENTITY_MISMATCH', [409, 'The project identity changed during onboarding.']],
    ['REQUEST_AUTHORITY_FIELDS_REJECTED', [403, 'Identity and role fields must be established by the server.']],
    ['PROJECT_REGISTRATION_FIELDS_INVALID', [400, 'Project registration contains unsupported fields.']],
    ['PROJECT_REPOSITORY_IDENTITY_MISMATCH', [403, 'The selected repository is not the configured EC ArchAItect project.']],
    ['PROJECT_REGISTRATION_OWNER_CONFLICT', [409, 'The existing project registration has a different owner or repository identity.']],
    ['PROJECT_ONBOARDING_REQUIRED', [409, 'Register this application through the authenticated onboarding workflow.']],
    ['STORAGE_LOCATIONS_CONFLICT', [409, 'Legacy and canonical workspace data differ. Resolve the conflict or set AIDF_DATA_DIR explicitly.']],
    ['CANONICAL_PROJECT_DATA_MISSING', [409, 'Canonical project data is missing. Resolve storage before starting the workspace.']],
    ['CANONICAL_PROJECT_DATA_INVALID', [409, 'Canonical project data has an invalid filesystem type. Resolve storage before starting the workspace.']],
    ['PROJECT_NOT_FOUND', [404, 'Project was not found.']],
    ['SCAN_REQUIRED', [409, 'Scan this project before asking a question.']],
    ['PROJECT_STATE_STALE', [409, 'The project scan changed. Refresh the workspace before preparing a plan.']],
    ['QUESTION_REQUIRED', [400, 'Enter a question first.']],
    ['REQUEST_HOST_NOT_ALLOWED', [403, 'This local workspace accepts requests only through a loopback address.']],
    ['REQUEST_ORIGIN_NOT_ALLOWED', [403, 'Cross-origin requests are not allowed.']],
    ['AI_PROVIDER_NOT_CONFIGURED', [503, 'No usable AI provider is configured.']],
    ['AI_PROVIDER_LAUNCH_FAILED', [503, 'The AI provider could not be started.']],
    ['AI_PROVIDER_AUTH_FAILED', [503, 'AI provider authentication failed. Check its login in your terminal.']],
    ['AI_PROVIDER_EXIT_NONZERO', [502, 'The AI provider exited with an error.']],
    ['AI_PROVIDER_TIMEOUT', [504, 'The AI provider request timed out.']],
    ['AI_PROVIDER_CANCELLED', [499, 'The AI provider request was cancelled.']],
    ['AI_PROVIDER_RESPONSE_INVALID', [502, 'The AI provider returned an empty or invalid response.']],
    ['AI_PROVIDER_TEMP_DIRECTORY_FAILED', [500, 'A temporary response directory could not be created.']],
    ['AI_PROVIDER_REQUEST_FAILED', [502, 'The AI provider request failed.']],
    ['AI_PROVIDER_CONNECTION_TIMEOUT', [504, 'The AI provider connection timed out.']],
    ['AI_PROVIDER_IDLE_TIMEOUT', [504, 'The AI provider stopped sending progress.']],
    ['AI_PROVIDER_MAXIMUM_TIMEOUT', [504, 'The AI provider reached the maximum response duration.']],
    ['AI_PROVIDER_STREAM_FAILED', [502, 'The AI response stream failed.']],
    ['AI_PROVIDER_STREAM_ENDED', [502, 'The AI response stream ended before completion.']],
    ['AI_MODEL_INVALID', [400, 'Enter a valid model identifier.']],
    ['AI_PROVIDER_INVALID', [400, 'Choose a supported provider.']],
    ['AI_RESPONSE_LENGTH_INVALID', [400, 'Choose a supported response length.']],
    ['AI_PROJECT_ROOT_UNAVAILABLE', [400, 'The registered project folder is no longer available.']],
    ['AI_MODE_INVALID', [400, 'Choose ASK, ANALYZE, PLAN, or IMPLEMENT.']],
    ['IMPLEMENTATION_AUTHORIZATION_REQUIRED', [403, 'IMPLEMENT is blocked. This workspace has no project-specific authorization to change files. Choose PLAN for a proposed plan.']],
    ['TASK_OBJECTIVE_REQUIRED', [400, 'An implementation objective and request are required.']],
    ['TASK_FILE_SCOPE_REQUIRED', [400, 'List the exact authorized files before implementation.']],
    ['TASK_FILE_SCOPE_INVALID', [400, 'The authorized file scope contains an invalid path.']],
    ['TASK_VERIFICATION_SCOPE_INVALID', [400, 'The verification command list is invalid.']],
    ['TASK_VERIFICATION_COMMAND_INVALID', [400, 'A verification command is invalid.']],
    ['TASK_VERIFICATION_COMMAND_NOT_ALLOWED', [403, 'That verification command is outside the local allowlist.']],
    ['TASK_PROJECT_BINDING_MISMATCH', [409, 'The task is bound to a different project or repository root.']],
    ['TASK_PLAN_DIGEST_MISMATCH', [409, 'The approved plan digest does not match.']],
    ['TASK_NOT_AWAITING_APPROVAL', [409, 'The task is not awaiting approval.']],
    ['TASK_APPROVAL_REQUIRED', [403, 'Explicit approval for this exact task plan is required.']],
    ['TASK_NOT_FOUND', [404, 'The controlled task was not found.']],
    ['ENGINEERING_OBJECTIVE_REQUIRED', [400, 'An engineering objective is required.']],
    ['ENGINEERING_TASKS_REQUIRED', [400, 'At least one engineering task is required.']],
    ['ENGINEERING_TASK_DEPENDENCY_INVALID', [400, 'The engineering task dependency graph is invalid.']],
    ['ENGINEERING_TASK_DEPENDENCY_CYCLE', [400, 'The engineering task dependency graph contains a cycle.']],
    ['AGENT_RUNTIME_NOT_FOUND', [404, 'The agent runtime task was not found.']],
    ['AGENT_RUNTIME_APPROVAL_REQUIRED', [403, 'Explicit approval for this runtime task is required.']],
    ['AGENT_RUNTIME_APPROVAL_STATE_INVALID', [409, 'This runtime task is not awaiting approval.']],
    ['AGENT_RUNTIME_PLAN_DIGEST_MISMATCH', [409, 'The runtime plan digest does not match the approved plan.']],
    ['AGENT_RUNTIME_DECISION_CONFLICT', [409, 'A conflicting durable decision already exists for this runtime plan.']],
    ['AGENT_RUNTIME_DECISION_IN_PROGRESS', [409, 'Another approval decision is currently being persisted for this runtime.']],
    ['AGENT_RUNTIME_DECISION_EVIDENCE_MISSING', [409, 'The runtime decision evidence is missing; the decision cannot be reused.']],
    ['AGENT_RUNTIME_DECISION_EVIDENCE_CORRUPT', [409, 'The runtime decision evidence is corrupt or contradictory.']],
    ['AGENT_RUNTIME_DECISION_AUDIT_CONFLICT', [409, 'The runtime decision audit evidence conflicts with the immutable decision journal.']],
    ['AGENT_RUNTIME_PROJECT_BINDING_MISMATCH', [409, 'The runtime task is bound to a different project.']],
    ['AGENT_RUNTIME_EXECUTION_IN_PROGRESS', [409, 'This runtime task already has an execution in progress.']],
    ['AGENT_RUNTIME_EXECUTION_STATE_STALE', [409, 'The execution request is stale and the runtime state changed before dispatch.']],
    ['AGENT_RUNTIME_CANNOT_CANCEL', [409, 'This runtime task cannot be cancelled in its current state.']],
    ['AGENT_RUNTIME_FEEDBACK_REQUIRED', [400, 'User feedback is required.']],
    ['AGENT_RUNTIME_FEEDBACK_STATE_INVALID', [409, 'User feedback is only accepted after verification and user testing.']],
    ['AGENT_RUNTIME_REPLAN_INVALID', [409, 'This runtime task is not in a replannable state.']],
    ['AGENT_RUNTIME_SCAN_REQUIRED', [409, 'Scan this project before starting an engineering task.']],
    ['AGENT_RUNTIME_OBJECTIVE_REQUIRED', [400, 'An engineering objective and request are required.']],
    ['AGENT_RUNTIME_USER_TEST_EVIDENCE_REQUIRED', [400, 'User-test evidence is required before acceptance.']],
    ['AGENT_RUNTIME_USER_TEST_REQUIRED', [409, 'The task is not ready for user testing.']],
    ['PROJECT_ROOT_UNAVAILABLE', [400, 'The project root is unavailable.']],
    ['DOCUMENT_PATH_INVALID', [400, 'That document path is not allowed.']],
    ['DOCUMENT_TYPE_UNSUPPORTED', [415, 'Only text documentation files can be opened.']],
    ['DOCUMENT_UNAVAILABLE', [404, 'The document is unavailable or excluded.']],
    ['LIFECYCLE_NOT_FOUND', [404, 'The project lifecycle was not found.']],
    ['LIFECYCLE_CONFLICT', [409, 'A different lifecycle intent already exists for this project.']],
    ['LIFECYCLE_BUSY', [409, 'The project lifecycle is busy; retry the operation.']],
    ['LIFECYCLE_REVISION_REQUIRED', [400, 'An expected lifecycle revision is required.']],
    ['LIFECYCLE_REVISION_CONFLICT', [409, 'The lifecycle changed; refresh before retrying.']],
    ['LIFECYCLE_TRANSITION_INVALID', [409, 'That lifecycle transition is not permitted.']],
    ['LIFECYCLE_STATE_INVALID', [400, 'The lifecycle state is invalid.']],
    ['LIFECYCLE_INTENT_INVALID', [400, 'A valid lifecycle intent and objective are required.']],
    ['LIFECYCLE_PROJECT_IDENTITY_REQUIRED', [409, 'The project identity is unavailable.']],
    ['LIFECYCLE_PROJECT_BINDING_MISMATCH', [409, 'The lifecycle belongs to a different project.']],
    ['LIFECYCLE_INTEGRITY_INVALID', [409, 'The persisted lifecycle failed integrity validation.']],
    ['LIFECYCLE_SCHEMA_INVALID', [409, 'The persisted lifecycle schema is invalid.']],
    ['LIFECYCLE_RECORD_INVALID', [409, 'The persisted lifecycle record is invalid.']],
    ['LIFECYCLE_HISTORY_INVALID', [409, 'The lifecycle history is invalid.']],
    ['LIFECYCLE_EVENT_INVALID', [409, 'The lifecycle event is invalid.']],
    ['LIFECYCLE_PERSISTENCE_INVALID', [409, 'The persisted lifecycle cannot be read safely.']],
    ['DISCOVERY_OBJECTIVE_REQUIRED', [400, 'Describe the outcome you want to achieve.']],
    ['DISCOVERY_INTENT_INVALID', [400, 'Choose whether this project is new, continuing, or being improved.']],
    ['DISCOVERY_SCAN_REQUIRED', [409, 'Scan the project before starting guided discovery.']],
    ['DISCOVERY_INVESTIGATION_INVALID', [409, 'The repository investigation is not bound to this project.']],
    ['DISCOVERY_PROJECT_IDENTITY_REQUIRED', [409, 'The discovery project identity is unavailable.']],
    ['DISCOVERY_PROJECT_BINDING_MISMATCH', [409, 'This discovery session belongs to a different project.']],
    ['DISCOVERY_SCHEMA_INVALID', [409, 'The discovery record schema is invalid.']],
    ['DISCOVERY_RECORD_INVALID', [409, 'The discovery record is invalid.']],
    ['DISCOVERY_SESSION_INVALID', [409, 'The discovery session is invalid.']],
    ['DISCOVERY_CONFIRMATION_INVALID', [409, 'Requirements must be reviewed against the current project scan before confirmation.']],
    ['DISCOVERY_INTEGRITY_INVALID', [409, 'The persisted discovery record failed integrity validation.']],
    ['DISCOVERY_PERSISTENCE_INVALID', [409, 'The persisted discovery record cannot be read safely.']],
    ['DISCOVERY_REVISION_CONFLICT', [409, 'Discovery changed in another request; refresh before continuing.']],
    ['DISCOVERY_BUSY', [409, 'Another discovery update is in progress; retry shortly.']],
    ['DISCOVERY_QUESTION_NOT_FOUND', [404, 'That clarification question is no longer available.']],
    ['DISCOVERY_SESSION_NOT_FOUND', [404, 'The discovery session was not found.']],
    ['DISCOVERY_RESPONSE_REQUIRED', [400, 'Answer the question or defer it as an assumption.']],
    ['DISCOVERY_ALREADY_CONFIRMED', [409, 'Confirmed requirements are immutable; start a new discovery to change them.']],
    ['DISCOVERY_QUESTIONS_UNRESOLVED', [409, 'Answer or explicitly defer each required question before drafting requirements.']],
    ['DISCOVERY_REQUIREMENTS_INVALID', [409, 'Requirements are not ready for confirmation.']],
    ['DISCOVERY_REQUIREMENTS_DIGEST_INVALID', [409, 'The discovery requirements binding is invalid.']],
    ['DISCOVERY_RECOVERY_REQUIRED', [409, 'A requirements publication is recovering; retry shortly.']],
    ['DISCOVERY_NOT_CONFIRMED', [409, 'Confirm the reviewed requirements before preparing an engineering plan.']],
    ['DISCOVERY_REQUIREMENTS_STALE', [409, 'Requirements changed after confirmation; review them again before planning.']],
    ['PLAN_REQUIREMENTS_STALE', [409, 'Requirements changed after this plan was created; regenerate and review the plan again.']],
    ['REQUIREMENTS_PROJECT_IDENTITY_REQUIRED', [409, 'The project identity is unavailable.']],
    ['REQUIREMENTS_PROJECT_BINDING_MISMATCH', [409, 'The requirements belong to a different project.']],
    ['REQUIREMENTS_SCHEMA_INVALID', [409, 'The persisted requirements schema is invalid.']],
    ['REQUIREMENTS_RECORD_INVALID', [409, 'The persisted requirements record is invalid.']],
    ['REQUIREMENTS_INTEGRITY_INVALID', [409, 'The persisted requirements failed integrity validation.']],
    ['REQUIREMENTS_PERSISTENCE_INVALID', [409, 'The persisted requirements cannot be read safely.']],
    ['REQUIREMENTS_REVISION_CONFLICT', [409, 'The requirements changed; refresh before retrying.']],
    ['REQUIREMENTS_SET_INVALID', [400, 'Both proposed requirements must be provided together.']],
    ['REQUIREMENTS_SESSION_INVALID', [409, 'The discovery session no longer matches the proposed requirements.']],
    ['REQUIREMENTS_TRACEABILITY_REQUIRED', [400, 'Objective and repository evidence must remain attached.']],
    ['REQUIREMENTS_RECOVERY_REQUIRED', [409, 'A requirements publication is recovering; retry shortly.']],
    ['REQUIREMENTS_RECOVERY_CONFLICT', [409, 'The requirements publication conflicts with persisted state.']],
    ['REQUIREMENTS_TRANSACTION_INVALID', [409, 'The requirements publication record failed integrity validation.']],
    ['REQUIREMENTS_BUSY', [409, 'The requirements are busy; retry the operation.']],
    ['REQUIREMENT_ID_REQUIRED', [400, 'A stable requirement ID is required.']],
    ['REQUIREMENT_CLASSIFICATION_INVALID', [400, 'Requirement classification is invalid.']],
    ['REQUIREMENT_STATUS_INVALID', [400, 'Requirement status is invalid.']],
    ['REQUIREMENT_ACCEPTANCE_REQUIRED', [400, 'At least one acceptance criterion is required.']],
    ['REQUIREMENT_EVIDENCE_INVALID', [400, 'Requirement evidence is invalid.']],
    ['REQUIREMENT_EVIDENCE_PROJECT_MISMATCH', [409, 'Requirement evidence belongs to a different project.']],
    ['REQUIREMENT_EVIDENCE_STATUS_INVALID', [400, 'Requirement evidence status is invalid.']],
    ['ARCHITECTURE_CONFIRMED_REQUIREMENTS_REQUIRED', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['ARCHITECTURE_REPOSITORY_NOT_CURRENT', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['ARCHITECTURE_DISCOVERY_STALE', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['ARCHITECTURE_REQUIREMENT_REFERENCE_INVALID', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['ARCHITECTURE_REPOSITORY_EVIDENCE_REQUIRED', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['ARCHITECTURE_CONTEXT_CONFLICT', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['PLAN_PLANNING_BINDING_INVALID', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['PLAN_ARCHITECTURE_NOT_CURRENT', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['PLAN_ARCHITECTURE_BINDING_STALE', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['PLAN_CONTEXT_STALE', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['PLAN_FILE_SCOPE_UNOBSERVED', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['PLAN_VERIFICATION_COMMAND_UNOBSERVED', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['PLAN_TASK_TRACEABILITY_INVALID', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['PLAN_TASK_CRITERIA_INCOMPLETE', [409, 'Planning evidence or traceability is invalid; reread the exact project bindings.']],
    ['ARCHITECTURE_PROJECT_IDENTITY_REQUIRED', [409, 'The architecture project identity is unavailable.']],
    ['ARCHITECTURE_PROJECT_BINDING_MISMATCH', [409, 'The architecture record belongs to a different project.']],
    ['ARCHITECTURE_REGISTRY_SCHEMA_INVALID', [409, 'The architecture registry schema is invalid.']],
    ['ARCHITECTURE_REGISTRY_INVALID', [409, 'The architecture registry is invalid.']],
    ['ARCHITECTURE_REGISTRY_INTEGRITY_INVALID', [409, 'The architecture registry failed integrity validation.']],
    ['ARCHITECTURE_REGISTRY_PERSISTENCE_INVALID', [409, 'The architecture registry cannot be read safely.']],
    ['ARCHITECTURE_REGISTRY_BUSY', [409, 'The architecture registry is busy; retry the operation.']],
    ['ARCHITECTURE_DECISION_INVALID', [400, 'The architecture decision is invalid.']],
    ['ARCHITECTURE_ALTERNATIVES_REQUIRED', [400, 'At least two architecture alternatives are required.']],
    ['ARCHITECTURE_EVIDENCE_INVALID', [400, 'Architecture evidence is invalid.']],
    ['ARCHITECTURE_EVIDENCE_PROJECT_MISMATCH', [409, 'Architecture evidence belongs to a different project.']],
    ['ARCHITECTURE_EVIDENCE_STATUS_INVALID', [400, 'Architecture evidence status is invalid.']],
    ['ARCHITECTURE_REVISION_CONFLICT', [409, 'The architecture record changed; refresh before retrying.']],
    ['TASK_CONTEXT_SELECTION_INVALID', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_PROJECT_INVALID', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_REPOSITORY_STALE', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_PLANNING_STALE', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_PLAN_REQUIRED', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_PLAN_SUBSTITUTION', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_APPROVAL_REQUIRED', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_UNQUALIFIED_PLAN', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_REQUIREMENTS_STALE', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_ARCHITECTURE_STALE', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_SCHEDULE_REQUIRED', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_NO_READY_TASK', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_TASK_UNKNOWN', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_SCHEDULE_CONFLICT', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['TASK_CONTEXT_SNAPSHOT_CHANGED', [409, 'Task context is unavailable or changed; review the exact current project and approval bindings.']],
    ['PLAN_PROJECT_IDENTITY_REQUIRED', [409, 'The plan project identity is unavailable.']],
    ['PLAN_PROJECT_BINDING_MISMATCH', [409, 'The plan belongs to a different project.']],
    ['PLAN_REGISTRY_INTEGRITY_INVALID', [409, 'The plan registry failed integrity validation.']],
    ['PLAN_REGISTRY_PERSISTENCE_INVALID', [409, 'The plan registry cannot be read safely.']],
    ['PLAN_REGISTRY_BUSY', [409, 'The plan registry is busy; retry the operation.']],
    ['PLAN_SCHEMA_INVALID', [400, 'The plan schema is invalid.']],
    ['PLAN_INTEGRITY_INVALID', [409, 'The plan integrity digest is invalid.']],
    ['PLAN_AUTHORITY_INVALID', [409, 'The plan contains unauthorized execution authority.']],
    ['PLAN_OBJECTIVE_REQUIRED', [400, 'A plan objective is required.']],
    ['PLAN_REVISION_CONFLICT', [409, 'The plan changed; refresh before retrying.']],
    ['PLAN_NOT_FOUND', [404, 'The plan was not found.']],
    ['PLAN_APPROVAL_REQUIRED', [403, 'The exact plan must be approved before tasks can be scheduled.']],
    ['PROVIDER_EXECUTION_REQUIRES_SEPARATE_AUTHORIZATION', [403, 'This route cannot authorize or launch provider execution.']],
    ['EXECUTION_ADMISSION_REQUEST_INVALID', [400, 'The admission request must identify the exact plan, task, schedule, and provider.']],
    ['PLAN_SUPERSEDED', [409, 'The plan has been superseded.']],
    ['PLAN_APPROVER_REQUIRED', [400, 'A human approval identity is required.']],
    ['PLAN_APPROVAL_SCOPE_MISMATCH', [409, 'The approval scope does not match the exact plan.']],
    ['PLAN_APPROVAL_PROJECTION_CONFLICT', [409, 'The plan registry and approval history disagree. Controlled recovery is required.']],
    ['PLAN_APPROVAL_CONFLICT', [409, 'A conflicting approval already exists.']],
    ['APPROVAL_SESSION_REQUIRED', [401, 'An authenticated local session is required.']],
    ['APPROVAL_ROLE_REQUIRED', [403, 'Project approval membership is required.']],
    ['APPROVAL_PROJECT_IDENTITY_REQUIRED', [409, 'The project identity is unavailable.']],
    ['APPROVAL_SCOPE_MISMATCH', [409, 'The approval scope does not match the exact plan.']],
    ['APPROVAL_DECISION_INVALID', [400, 'The approval decision is invalid.']],
    ['APPROVAL_ALREADY_DECIDED', [409, 'This plan already has an active approval decision.']],
    ['APPROVAL_RECORD_INVALID', [409, 'The approval record is invalid.']],
    ['APPROVAL_NOT_ACTIVE', [409, 'The approval is not active.']],
  ]);
  const entry = known.get(error?.message);
  return entry ? [entry[0], entry[1], error.message] : [500, 'The request could not be completed.', 'REQUEST_FAILED'];
}

function planRequirementsBinding(plan) {
  const bindings = (plan.deliveryCriteria ?? []).filter(item => typeof item === 'string' && item.startsWith('requirements-binding:'));
  if (!bindings.length) return null;
  if (bindings.length !== 1) throw new Error('PLAN_REQUIREMENTS_STALE');
  let binding;
  try { binding = JSON.parse(bindings[0].slice('requirements-binding:'.length)); } catch { throw new Error('PLAN_REQUIREMENTS_STALE'); }
  if (!Number.isSafeInteger(binding?.revision) || !Array.isArray(binding?.ids) || !binding.ids.length || new Set(binding.ids).size !== binding.ids.length) throw new Error('PLAN_REQUIREMENTS_STALE');
  return binding;
}

async function ensurePlanRequirementsCurrent(dataDirectory, identity, plan) {
  await validatePlanArchitecture(dataDirectory, identity, plan);
  const binding = planRequirementsBinding(plan);
  if (!binding) return;
  const current = await new RequirementsStore(dataDirectory, identity).read();
  if (current.revision !== binding.revision || binding.ids.some(id => !current.requirements.some(item => item.requirementId === id && item.status === 'accepted-for-planning'))) throw new Error('PLAN_REQUIREMENTS_STALE');
}

// A private, single-use challenge proves access to the local user's temporary
// directory and binds the listener to this protocol, port and selected data root.
// This is a compatibility check, not an authentication boundary against the same UID.
function leaseProof(key, directory, port) {
  return crypto.createHmac('sha256', key).update(JSON.stringify([
    'ec-archaitech/0.1.0/lease-v1', path.resolve(directory), port
  ])).digest('hex');
}

async function acceptLease(request, response, directory, clients) {
  const id = request.headers['x-ec-challenge'];
  if (!/^[a-f0-9]{64}$/.test(id ?? '')) return sendJson(response, 400, {});
  const file = path.join(os.tmpdir(), 'ec-connect-' + id);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let key;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== 32 || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077))
      return sendJson(response, 403, {});
    key = await handle.readFile();
  } finally { await handle.close(); }
  if (response.destroyed) return;
  const listener = request.socket.server;
  clients.add(response);
  response.once('close', () => {
    clients.delete(response);
    if (!clients.size) listener.emit('leasesDrained');
  });
  response.writeHead(200, { 'cache-control': 'no-store', 'x-ec-proof': leaseProof(key, directory, request.socket.localPort) });
  response.flushHeaders();
}

async function borrow(origin, directory) {
  const id = crypto.randomBytes(32).toString('hex'), key = crypto.randomBytes(32);
  const file = path.join(os.tmpdir(), 'ec-connect-' + id);
  await fs.writeFile(file, key, { flag: 'wx', mode: 0o600 });
  try {
    return await new Promise((resolve, reject) => {
      const request = http.get(origin + '/api/local-lease', { agent: false, headers: { 'x-ec-challenge': id } }, response => {
        clearTimeout(timer);
        if (response.statusCode !== 200 || response.headers['x-ec-proof'] !== leaseProof(key, directory, Number(new URL(origin).port))) {
          response.destroy(); reject(Error('INCOMPATIBLE_LISTENER')); return;
        }
        response.on('error', () => {}).resume();
        resolve(response);
      });
      const timer = setTimeout(() => request.destroy(Error('LEASE_TIMEOUT')), 2500);
      request.on('error', error => { clearTimeout(timer); reject(error); });
    });
  } finally { await fs.unlink(file); }
}

// One kernel-exclusive listener. A borrowed HTTP stream lasts exactly as long
// as its client, including abrupt process exit. No PID files or process killing.
export function localWorkspaceSession(origin, allowStart, directory = defaultDataDirectory()) {
  let owned, lease, acquiring;
  const clients = new Set();
  async function acquire() {
    if (owned?.listening || (lease && !lease.destroyed && !lease.readableEnded)) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { lease = await borrow(origin, directory); return; }
      catch (error) {
        if (error.code !== 'ECONNREFUSED' || !allowStart || origin !== 'http://127.0.0.1:4173') throw error;
      }
      const server = createWorkspaceServer({ dataDirectory: directory, clients, offlineVerifierConfig: null,
        assistantProvider: { configured: false, label: 'disabled' } });
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen({ port: 4173, host: '127.0.0.1', exclusive: true }, resolve);
        });
        owned = server; return;
      } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
    }
    throw Error('CONCURRENT_STARTUP');
  }
  return {
    ready() { return acquiring ??= acquire().finally(() => { acquiring = null; }); },
    close() {
      lease?.destroy();
      if (!owned) return;
      function drain() {
        if (clients.size) { owned.once('leasesDrained', drain); return; }
        owned.close();
        const timer = setTimeout(() => owned.closeAllConnections(), 30000).unref();
        owned.once('close', () => clearTimeout(timer));
      }
      drain();
    }
  };
}

export function createWorkspaceServer({ clients = new Set(), dataDirectory = defaultDataDirectory(), assistantProvider, githubOAuth,
  ownerBootstrapTargetRoot, protectedInstallation = process.env.EC_PROTECTED_INSTALLATION,
  commissionProtection = process.env.EC_COMMISSION_PROTECTION === '1',
  offlineVerifierConfig = process.env.EC_OFFLINE_VERIFIER_CONFIG } = {}) {
  let verificationRecovery = { status: offlineVerifierConfig ? 'PENDING' : 'NOT_CONFIGURED' };
  const verifierConfiguration = async () => {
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
  };
  const recoverVerification = async () => {
    if (!offlineVerifierConfig) return;
    try {
      const configuration = await verifierConfiguration();
      const results = await recoverOfflineVerification(configuration);
      verificationRecovery = { status: results.some(result => ['BLOCKED', 'RECOVERY_REQUIRED'].includes(result.status)) ? 'BLOCKED' : results.some(result => result.status === 'ACTIVE_OR_PID_REUSED') ? 'ACTIVE' : 'COMPLETE',
        operations: results.map(({ id, status, duplicate }) => ({ id, status, ...(duplicate ? { duplicate } : {}) })) };
      if (verificationRecovery.status === 'BLOCKED') verificationRecovery.action = 'Check the configured local verifier backend and pending ownership receipts before retrying startup.';
    } catch {
      verificationRecovery = { status: 'BLOCKED', action: 'Check the private offline verifier configuration, data root and receipt directory before retrying startup.' };
    }
  };
  const injectedProvider = assistantProvider;
  const authorizationOperations = { ...membershipOperations, ...approvalOperations, ...grantConfirmationOperations,
    ...executionGrantOperations };
  const protection = installationBinding(protectedInstallation, dataDirectory);
  const expectedRepositoryId = protection?.repositoryIdentity;
  const ownerBootstrap = protection && new ProjectOwnerBootstrap({
    expectedPrincipalId: protection.principalId, expectedRepositoryId, targetRepositoryRoot: ownerBootstrapTargetRoot ?? protection.repositoryRoot });
  // A commissioning run can seal the installation once. Deleting a pin
  // while the server is running must not turn the next read into enrollment.
  let mayCommission = commissionProtection === true;
  const registeredProjects = async () => {
    const registry = await loadRegistry(dataDirectory);
    if (mayCommission && protection &&
        await registeredGitHubRepositoryIdentity(protection.repositoryRoot, expectedRepositoryId) !== expectedRepositoryId)
      throw Error('PROTECTED_INSTALLATION_CONFLICT');
    await checkInstallation(dataDirectory, registry.projects, protection, mayCommission);
    mayCommission = false;
    return registry;
  };
  const requestSession = input => {
    if (input && ['session', 'principalId', 'userId', 'role'].some(field => Object.hasOwn(input, field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
    return resolveLocalSessionIdentity({ sessionId: 'workspace-local-session' });
  };
  const projectApprovalContext = async (project, identity, session) => {
    const repository = new AuthorizationRepository({ dataDirectory, operations: authorizationOperations });
    const installationId = 'local-workspace';
    const projectBinding = { kind: 'project', installationId, projectId: identity.projectId, repositoryRoot: identity.repositoryRoot, repositoryIdentity: project.repositoryIdentity ?? identity.repositoryRoot, projectIdentityDigest: identity.identityDigest };
    try { await repository.initialize({ kind: 'host', installationId }, async () => true); } catch (error) { if (error.code !== 'AUTHORIZATION_ALREADY_INITIALIZED') throw error; }
    try { await repository.initialize(projectBinding, async () => true); } catch (error) { if (error.code !== 'AUTHORIZATION_ALREADY_INITIALIZED') throw error; }
    const membership = new ProjectMembershipRegistry({ repository, ...projectBinding });
    if (project.ownerIdentityDigest === session.identityDigest) await membership.setMember({ session, role: 'OWNER' }).catch(error => { if (error.code !== 'AUTHORIZATION_REQUEST_CONFLICT') throw error; });
    return new ApprovalLifecycle({ repository, membershipRegistry: membership, projectIdentity: identity, installationId,
      repositoryIdentity: project.repositoryIdentity ?? identity.repositoryRoot });
  };
  const agentRuntime = new AgentRuntime({ dataDirectory });
  const settingsPath = path.join(dataDirectory, 'assistant-settings.json');
  let settingsCache;
  const loadAssistantSettings = async () => {
    if (settingsCache !== undefined) return settingsCache;
    try {
      const parsed = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
      settingsCache = { providerId: parsed.providerId === 'codex-cli' || parsed.providerId === 'openai-compatible' ? parsed.providerId : null, model: normalizeModelId(parsed.model), responseLength: RESPONSE_LENGTHS[parsed.responseLength] ? parsed.responseLength : 'standard' };
    } catch { settingsCache = { providerId: null, model: null, responseLength: 'standard' }; }
    return settingsCache;
  };
  const currentProvider = async () => injectedProvider ?? detectAssistantProvider({ settings: await loadAssistantSettings() });
  const questionEvidence = async project => {
    const projectIdentity = await createProjectIdentity(project);
    const profile = await new ProjectProfileStore(dataDirectory, projectIdentity).readCurrent().catch(() => ({ profile: null })).then(result => result.profile);
    const graph = await readCurrentGraphSnapshot({ dataDirectory, projectIdentity }).catch(() => ({ graph: null })).then(result => result.graph);
    const memoryEntries = await new EngineeringMemoryStore(dataDirectory, projectIdentity).read().catch(() => []);
    if (!profile) return null;
    const observed = await collectGitEvidence({ projectIdentity, repositoryRoot: projectIdentity.repositoryRoot }).catch(() => ({ status: 'UNAVAILABLE', diagnostics: ['GIT_OBSERVATION_FAILED'] }));
    const comparison = observed.gitEvidence && profile.gitEvidence?.evidenceDigest === observed.gitEvidence.evidenceDigest && profile.gitEvidence.head === observed.gitEvidence.head && profile.gitEvidence.branchState === observed.gitEvidence.branchState && profile.gitEvidence.relevantHistoryIdentity === observed.gitEvidence.relevantHistoryIdentity ? { status: 'CURRENT', diagnostics: [] } : { status: 'STALE', diagnostics: ['GIT_HISTORY_OR_REPOSITORY_REVISION_CHANGED'] };
    return { projectIdentity, profile, authoritativeProfile: profile, graph, memoryEntries, repositoryObservation: { ...comparison, projectIdentityDigest: projectIdentity.identityDigest, repositoryRoot: projectIdentity.repositoryRoot } };
  };
  const providerStatus = async () => {
    const current = await currentProvider();
    const settings = await loadAssistantSettings();
    const candidates = injectedProvider ? [current] : [
      detectAssistantProvider({ settings: { ...settings, providerId: 'codex-cli' } }),
      detectAssistantProvider({ settings: { ...settings, providerId: 'openai-compatible' } }),
    ];
    return { ...assistantProviderForUi(current), responseLength: settings.responseLength, providers: candidates.map(item => assistantProviderForUi(item)) };
  };
  const discoverModels = async () => {
    const provider = await currentProvider();
    if (provider.mode !== 'http') return { provider: assistantProviderForUi(provider), models: provider.modelCatalog ?? [], discovered: false };
    try {
      const response = await fetch(`${provider.baseUrl.replace(/\/$/, '')}/models`, { headers: { authorization: `Bearer ${provider.apiKey}` }, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP_${response.status}`);
      const data = await response.json(); const ids = Array.isArray(data?.data) ? data.data.map(item => normalizeModelId(item?.id)).filter(Boolean) : [];
      return { provider: assistantProviderForUi(provider), models: ids.map(id => ({ id, name: id, description: 'Discovered from the configured provider models endpoint.' })), discovered: true };
    } catch (error) { return { provider: assistantProviderForUi(provider), models: [], discovered: false, error: 'MODEL_DISCOVERY_FAILED' }; }
  };
  const saveAssistantSettings = async settings => {
    await fs.mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    const temporary = `${settingsPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    await fs.writeFile(temporary, `${JSON.stringify(settings)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, settingsPath);
    try { await fs.chmod(settingsPath, 0o600); } catch {}
    settingsCache = settings;
  };
  let mutationQueue = Promise.resolve();
  const mutateRegistry = operation => {
    const next = mutationQueue.then(async () => {
      const registry = await registeredProjects();
      const value = await operation(registry);
      await saveRegistry(registry, dataDirectory);
      return value;
    });
    mutationQueue = next.catch(() => {});
    return next;
  };
  // loadRegistry commissions the data directory and chmods it. Review
  // requests must only read an existing registry, even on an empty install.
  const reviewProjects = async () => {
    const file = await fs.open(path.join(dataDirectory, 'projects.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw Error('PROJECT_REGISTRY_INVALID');
      const record = JSON.parse(await file.readFile('utf8'));
      if (record.schema !== 'EC-AIRCHITECT-PROJECT-REGISTRY-V1' || !Array.isArray(record.projects)) throw Error('PROJECT_REGISTRY_INVALID');
      await checkInstallation(dataDirectory, record.projects, protection);
      return record.projects;
    } finally { await file.close(); }
  };
  // A scan timestamp participates in confirmation bindings. A read of unchanged
  // files must not manufacture a new timestamp or invalidate a decision.
  const scanKey = scan => JSON.stringify({ ...scan, scannedAt: undefined });
  function recordScan(project, scan) {
    if (project.lastScanAt && scanKey(project.lastScan) === scanKey(scan)) return project.lastScan;
    project.lastScan = scan;
    project.lastScanAt = scan.scannedAt;
    project.scanHistory = [...(project.scanHistory ?? []), { scannedAt: scan.scannedAt,
      fileCount: scan.totalFilesObserved, languageCount: scan.technologies.languages.length,
      warningCount: scan.warnings.length }].slice(-12);
    return scan;
  }

  async function reconcileUnderstanding(project, identity) {
    const binding = { dataDirectory, projectIdentity: identity };
    const root = project.repositoryPath;
    const observed = await scanRepository(root);
    const manifest = await discoverRepositoryManifest({ projectIdentity: identity, repositoryRoot: root });
    const reads = manifest.status === 'COMPLETE' && await readStableBatch({
      projectIdentity: identity, manifest: manifest.manifest, manifestDigest: manifest.manifestDigest });
    const result = await refreshRepositoryUnderstanding(binding);
    if (result.status !== 'CURRENT') return result;
    const stale = { status: 'STALE', diagnostics: ['REPOSITORY_CHANGED_DURING_RECOVERY'] };
    const valid = async () => {
      const check = await inspectRepositoryUnderstanding(binding);
      const profile = check.profile;
      return check.status === 'CURRENT' && profile.integrityDigest === result.profileDigest &&
        profile.manifestDigest === manifest.manifestDigest && reads.complete &&
        reads.results.every(item => item.status === 'STABLE' &&
          profile.freshnessAssessment.sourceContentDigests[item.path] === item.contentSha256) &&
        scanKey(await scanRepository(root)) === scanKey(observed);
    };
    if (!await valid()) return stale;
    const scan = await mutateRegistry(registry => {
      const saved = registry.projects.find(item => item.id === project.id);
      if (!saved || saved.repositoryPath !== root || saved.ownerIdentityDigest !== project.ownerIdentityDigest ||
          saved.repositoryIdentity !== project.repositoryIdentity || saved.lastScanAt !== project.lastScanAt)
        throw Error('PROJECT_STATE_STALE');
      return recordScan(saved, observed);
    });
    const latest = await getProject(project.id);
    if (latest.lastScanAt !== scan.scannedAt || !await valid()) return stale;
    return { ...result, idempotent: result.idempotent && project.lastScanAt === scan.scannedAt };
  }

  const getProject = async id => {
    const registry = await registeredProjects();
    const project = registry.projects.find(item => item.id === id);
    if (!project) throw new Error('PROJECT_NOT_FOUND');
    return project;
  };
  const requiresGitHubRequirementsOwner = async (project, identity) => {
    if (protection && (project.id === protection.projectId || identity.repositoryRoot === protection.repositoryRoot)) {
      if (identity.projectId !== protection.projectId || identity.repositoryRoot !== protection.repositoryRoot ||
          project.repositoryIdentity !== protection.repositoryIdentity) throw Error('PROTECTED_INSTALLATION_CONFLICT');
      return true;
    }
    // An older installation may have lost its repository field before upgrade.
    // Existing SA-01 scope is a veto, never a source of new authority.
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(project.id)) throw Error('PROJECT_REGISTRY_INVALID');
    const aggregate = path.join(dataDirectory, 'authorization', 'project-' + project.id, 'aggregate.json');
    try {
      const { binding } = JSON.parse(await fs.readFile(aggregate, 'utf8'));
      if (binding?.projectId !== project.id || binding.repositoryIdentity !== identity.repositoryRoot ||
          binding.repositoryRoot !== identity.repositoryRoot) throw Error('PROTECTED_INSTALLATION_CONFLICT');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return false;
  };
  const projectAuthorizationBinding = (project, identity) => ({
    kind: 'project', installationId: 'local-workspace', projectId: identity.projectId,
    repositoryRoot: identity.repositoryRoot, repositoryIdentity: project.repositoryIdentity ?? identity.repositoryRoot,
    projectIdentityDigest: identity.identityDigest,
  });
  const verifyRequirementsConfirmationProjection = async (project, identity, requirements, discovery) => {
    if (!(await requiresGitHubRequirementsOwner(project, identity))) return;
    const repository = new AuthorizationRepository({ dataDirectory, operations: authorizationOperations });
    const authorization = await repository.transact(projectAuthorizationBinding(project, identity));
    const confirmations = authorization.view.state?.githubRequirementsConfirmations ?? {};
    const deferral = authorization.view.state?.githubRequirementsDeferrals?.EER;
    const eer = requirements.initiatives?.find(item => item.initiativeId === 'EER');
    const core = requirements.initiatives?.find(item => item.initiativeId === 'CORE-SDLC');
    if (Boolean(deferral) !== Boolean(eer && core)) throw new Error('REQUIREMENTS_AUTHORITY_CONFLICT');
    if (deferral) {
      const eerSession = discovery.sessions.find(item => item.sessionId === deferral.eerDiscoverySessionId);
      const coreSession = discovery.sessions.find(item => item.sessionId === deferral.coreDiscoverySessionId);
      if (deferral.projectId !== identity.projectId || deferral.projectIdentityDigest !== identity.identityDigest ||
          deferral.canonicalRepositoryRoot !== identity.repositoryRoot ||
          deferral.eerRequirementsRevision !== eer.requirementsRevision ||
          deferral.eerRequirementsDigest !== eer.requirementsDigest ||
          deferral.eerDiscoveryRevision !== eer.discoveryRevision ||
          deferral.eerDiscoveryDigest !== eer.discoveryDigest ||
          eerSession?.status !== 'DEFERRED' || eerSession.deferralRequestId !== deferral.requestId ||
          coreSession?.initiativeId !== 'CORE-SDLC' ||
          coreSession.requirementsRevision !== requirements.revision ||
          coreSession.requirementsDigest !== requirements.integrityDigest ||
          !['REQUIREMENTS_REVIEW', 'CONFIRMED'].includes(coreSession.status) ||
          core.discoverySessionId !== coreSession.sessionId ||
          requirements.lastInitiativeTransition?.requestId !== deferral.requestId) {
        throw new Error('REQUIREMENTS_AUTHORITY_CONFLICT');
      }
      if (requirements.revision === deferral.coreRequirementsRevision &&
          (requirements.integrityDigest !== deferral.coreRequirementsDigest ||
            discovery.revision !== deferral.coreDiscoveryRevision ||
            discovery.integrityDigest !== deferral.coreDiscoveryDigest)) throw new Error('REQUIREMENTS_AUTHORITY_CONFLICT');
    }
    const sessions = new Map(discovery.sessions.map(session => [session.sessionId, session]));
    for (const [sessionId, confirmation] of Object.entries(confirmations)) {
      const session = sessions.get(sessionId);
      if (!session || session.status !== 'CONFIRMED' || session.confirmationId !== confirmation.confirmationId ||
          session.confirmedRequirementsRevision !== confirmation.confirmedRequirementsRevision ||
          session.requirementsDigest !== confirmation.confirmedRequirementsDigest ||
          session.confirmedDiscoveryRevision !== confirmation.confirmedDiscoveryRevision ||
          session.confirmationSourceRequirementsRevision !== confirmation.requirementsRevision ||
          session.confirmationSourceRequirementsDigest !== confirmation.requirementsDigest ||
          session.confirmationSourceDiscoveryRevision !== confirmation.discoveryRevision ||
          session.confirmationSourceDiscoveryDigest !== confirmation.discoveryDigest ||
          confirmation.projectId !== identity.projectId || confirmation.projectIdentityDigest !== identity.identityDigest ||
          confirmation.canonicalRepositoryRoot !== identity.repositoryRoot) {
        throw new Error('REQUIREMENTS_AUTHORITY_CONFLICT');
      }
    }
    for (const session of discovery.sessions.filter(item => item.status === 'CONFIRMED')) {
      const confirmation = confirmations[session.sessionId];
      if (!confirmation || confirmation.confirmationId !== session.confirmationId) throw new Error('REQUIREMENTS_AUTHORITY_CONFLICT');
    }
    const latest = requirements.lastGovernedConfirmation;
    const acceptedCount = requirements.requirements.filter(item => item.status === 'accepted-for-planning').length;
    const currentAccepted = requirements.requirements.length > 0 && acceptedCount === requirements.requirements.length;
    if (acceptedCount > 0) {
      if (!currentAccepted) throw new Error('REQUIREMENTS_AUTHORITY_CONFLICT');
      const confirmation = latest?.eventType === 'github-owner-requirements-confirmed-v1'
        ? confirmations[latest.sessionId] : null;
      if (!confirmation || confirmation.confirmationId !== latest.confirmationId ||
          confirmation.confirmedRequirementsRevision !== requirements.revision ||
          confirmation.confirmedRequirementsDigest !== requirements.integrityDigest) throw new Error('REQUIREMENTS_AUTHORITY_CONFLICT');
      if (discovery.revision === confirmation.confirmedDiscoveryRevision &&
          discovery.integrityDigest !== confirmation.confirmedDiscoveryDigest) throw new Error('REQUIREMENTS_AUTHORITY_CONFLICT');
    }
  };
  const recoverRequirements = async (project, identity, requirements) => {
    if (await requiresGitHubRequirementsOwner(project, identity)) {
      const repository = new AuthorizationRepository({ dataDirectory, operations: authorizationOperations });
      const binding = projectAuthorizationBinding(project, identity);
      const result = await requirements.recover({ readAuthorization: () => repository.transact(binding) });
      const currentRequirements = await requirements.read();
      const currentDiscovery = await new GuidedProjectDiscoveryStore(dataDirectory, identity).read();
      await verifyRequirementsConfirmationProjection(project, identity, currentRequirements, currentDiscovery);
      return result;
    }
    return requirements.recover();
  };
  const handleGitHubIdentity = createGitHubIdentityRoutes({
    configuration: githubOAuth, readJson: readJsonBody, sendJson,
    projectContext: async id => {
      const project = await getProject(id);
      const identity = await createProjectIdentity(project);
      const binding = {
        kind: 'project', installationId: 'local-workspace', projectId: identity.projectId,
        repositoryRoot: identity.repositoryRoot, repositoryIdentity: project.repositoryIdentity ?? identity.repositoryRoot,
        projectIdentityDigest: identity.identityDigest,
      };
      const repository = new AuthorizationRepository({ dataDirectory, operations: authorizationOperations });
      const membership = new ProjectMembershipRegistry({ repository, ...binding });
      const localOwner = resolveLocalSessionIdentity({ sessionId: 'workspace-local-session' });
      const repositoryIdentity = await requiresGitHubRequirementsOwner(project, identity)
        ? await registeredGitHubRepositoryIdentity(identity.repositoryRoot, expectedRepositoryId) : null;
      return {
        project, identity, binding, repository, membership, localOwner, repositoryIdentity, ownerBootstrap,
        investigateCoreObjective: async objective => {
          const latest = await getProject(id);
          if (!latest.lastScan || !latest.lastScanAt || latest.repositoryPath !== project.repositoryPath ||
              latest.repositoryIdentity !== project.repositoryIdentity) throw new Error('PROJECT_STATE_STALE');
          const observedScan = await scanRepository(latest.repositoryPath);
          const context = await collectAssistantSourceContext(latest.repositoryPath, observedScan, { question: objective });
          const persistedContext = await collectAssistantSourceContext(latest.repositoryPath, latest.lastScan, { question: objective });
          const persisted = summarizeRepositoryInvestigation({ projectIdentity: identity, project: latest, scan: latest.lastScan,
            scanAt: latest.lastScanAt, context: persistedContext });
          const observed = summarizeRepositoryInvestigation({ projectIdentity: identity, project: latest, scan: observedScan,
            scanAt: latest.lastScanAt, context });
          if (persisted.scanIdentity !== observed.scanIdentity) throw new Error('PROJECT_STATE_STALE');
          return observed;
        },
        plans: new EngineeringPlanStore(dataDirectory, identity), requirements: new RequirementsStore(dataDirectory, identity),
      };
    },
  });

  const server = http.createServer(async (request, response) => {
    try {
      let requestHost;
      try { requestHost = new URL(`http://${request.headers.host ?? ''}`).host.toLowerCase(); } catch { throw new Error('REQUEST_HOST_NOT_ALLOWED'); }
      const allowedHosts = new Set(['127.0.0.1', '127.0.0.1:4173', 'localhost', 'localhost:4173', '[::1]', '[::1]:4173']);
      const hostName = requestHost.replace(/:\d+$/, '');
      if (!allowedHosts.has(requestHost) && !['127.0.0.1', 'localhost', '[::1]'].includes(hostName)) throw new Error('REQUEST_HOST_NOT_ALLOWED');
      const origin = request.headers.origin;
      if (origin) {
        let parsedOrigin;
        try { parsedOrigin = new URL(origin); } catch { throw new Error('REQUEST_ORIGIN_NOT_ALLOWED'); }
        if (parsedOrigin.protocol !== 'http:' || parsedOrigin.host.toLowerCase() !== requestHost) throw new Error('REQUEST_ORIGIN_NOT_ALLOWED');
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/api/local-lease') {
        await acceptLease(request, response, dataDirectory, clients); return;
      }
      if (await handleGitHubIdentity(request, response, url)) return;
      if (request.method === 'GET' && url.pathname === '/api/verification/recovery') return sendJson(response, 200, verificationRecovery);
      if (request.method === 'GET' && url.pathname === '/api/health') return sendJson(response, 200, { ok: true, app: 'EC ArchAItect Workspace' });
      if (request.method === 'GET' && url.pathname === '/api/assistant/status') return sendJson(response, 200, await providerStatus());
      if (request.method === 'GET' && url.pathname === '/api/assistant/models') return sendJson(response, 200, await discoverModels());
      if (request.method === 'POST' && url.pathname === '/api/assistant/settings') {
        if (injectedProvider) throw new Error('AI_PROVIDER_INVALID');
        const input = await readJsonBody(request);
        const providerId = input.providerId === 'codex-cli' || input.providerId === 'openai-compatible' ? input.providerId : input.providerId == null || input.providerId === '' ? null : (() => { throw new Error('AI_PROVIDER_INVALID'); })();
        const model = input.model == null || input.model === '' ? null : normalizeModelId(input.model);
        if (input.model != null && input.model !== '' && !model) throw new Error('AI_MODEL_INVALID');
        const responseLength = RESPONSE_LENGTHS[input.responseLength] ? input.responseLength : input.responseLength == null || input.responseLength === '' ? (await loadAssistantSettings()).responseLength : (() => { throw new Error('AI_RESPONSE_LENGTH_INVALID'); })();
        await saveAssistantSettings({ providerId, model, responseLength });
        return sendJson(response, 200, await providerStatus());
      }
      if (request.method === 'GET' && url.pathname === '/api/projects') {
        if (url.search === '?connect=1') {
          // An empty first-run lookup must not commission an empty data
          // directory before registration consent (or poison the next start).
          const projects = await reviewProjects().catch(error => { if (error.code === 'ENOENT') return []; throw error; });
          return sendJson(response, 200, { projects: projects.map(publicProject) });
        }
        if (url.search === '?review=1') return sendJson(response, 200, { projects: (await reviewProjects()).map(publicProject) });
        const registry = await registeredProjects();
        return sendJson(response, 200, { projects: registry.projects.map(publicProject) });
      }
      const understandingRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/understanding$/i);
      if (understandingRoute) {
        const project = await getProject(understandingRoute[1]);
        const identity = await createProjectIdentity(project);
        if (request.method === 'GET') return sendJson(response, 200, { projectId: project.id,
          projectIdentityDigest: identity.identityDigest, repositoryRoot: identity.repositoryRoot,
          scanCurrent: !!project.lastScan && scanKey(project.lastScan) === scanKey(await scanRepository(project.repositoryPath)),
          understanding: await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity: identity }) });
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const input = await readJsonBody(request);
        if (Object.keys(input).length) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
        if (await requiresGitHubRequirementsOwner(project, identity))
          return sendJson(response, 403, { code: 'GITHUB_OWNER_UNDERSTANDING_WORKFLOW_REQUIRED' });
        const actor = requestSession({});
        if (project.ownerIdentityDigest !== actor.identityDigest) throw new Error('APPROVAL_ROLE_REQUIRED');
        const understanding = await reconcileUnderstanding(project, identity);
        return sendJson(response, 200, { projectId: project.id, understanding, scanCurrent: understanding.status === 'CURRENT', executionAuthorization: 'NOT_GRANTED' });
      }
      if (request.method === 'POST' && url.pathname === '/api/projects/onboard') {
        const input = await readJsonBody(request);
        const session = requestSession(input);
        if (!input || Object.keys(input).some(field => !['name', 'description', 'repositoryPath'].includes(field))) throw new Error('PROJECT_REGISTRATION_FIELDS_INVALID');
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        const description = typeof input.description === 'string' ? input.description.trim() : '';
        const enteredPath = typeof input.repositoryPath === 'string' ? input.repositoryPath.trim() : '';
        if (!name || name.length > 120) throw new Error('PROJECT_NAME_REQUIRED');
        if (description.length > 2000) throw new Error('PROJECT_DESCRIPTION_TOO_LONG');
        if (!enteredPath) throw new Error('REPOSITORY_PATH_NOT_DIRECTORY');
        let canonicalPath;
        try { canonicalPath = await fs.realpath(enteredPath); if (!(await fs.stat(canonicalPath)).isDirectory()) throw new Error(); }
        catch { throw new Error('REPOSITORY_PATH_NOT_DIRECTORY'); }
        const targetRoot = protection?.repositoryRoot;
        const registrationRepositoryIdentity = canonicalPath === targetRoot
          ? await registeredGitHubRepositoryIdentity(canonicalPath, expectedRepositoryId) : null;
        if (canonicalPath === targetRoot && registrationRepositoryIdentity !== expectedRepositoryId) {
          throw new Error('PROJECT_REPOSITORY_IDENTITY_MISMATCH');
        }
        const registration = await mutateRegistry(registry => {
          const existing = registry.projects.find(item => item.repositoryPath === canonicalPath);
          if (existing) {
            if (existing.name !== name || (existing.description ?? '') !== description) throw new Error('PROJECT_EXISTS');
            if (canonicalPath === targetRoot && (existing.ownerIdentityDigest !== session.identityDigest ||
                existing.repositoryIdentity !== expectedRepositoryId)) throw new Error('PROJECT_REGISTRATION_OWNER_CONFLICT');
            return { project: existing, existing: true };
          }
          const project = { id: registrationRepositoryIdentity ? protection.projectId : crypto.randomUUID(), name, description, repositoryPath: canonicalPath,
            ...(registrationRepositoryIdentity ? { repositoryIdentity: registrationRepositoryIdentity } : {}),
            ownerIdentityDigest: session.identityDigest, registeredAt: new Date().toISOString(), lastScanAt: null, lastScan: null, scanHistory: [] };
          registry.projects.push(project);
          return { project, existing: false };
        });
        const scan = await scanRepository(canonicalPath);
        await mutateRegistry(registry => {
          const project = registry.projects.find(item => item.id === registration.project.id);
          if (!project || project.repositoryPath !== canonicalPath) throw new Error('PROJECT_IDENTITY_MISMATCH');
          recordScan(project, scan);
          return project;
        });
        const project = await getProject(registration.project.id);
        const identity = await createProjectIdentity(project);
        await projectApprovalContext(project, identity, session);
        return sendJson(response, registration.existing ? 200 : 201, { project: publicProject(project), scan: project.lastScan, idempotent: registration.existing });
      }
      if (request.method === 'POST' && url.pathname === '/api/projects') {
        const input = await readJsonBody(request);
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        const description = typeof input.description === 'string' ? input.description.trim() : '';
        const enteredPath = typeof input.repositoryPath === 'string' ? input.repositoryPath.trim() : '';
        if (!name || name.length > 120) throw new Error('PROJECT_NAME_REQUIRED');
        if (description.length > 2000) throw new Error('PROJECT_DESCRIPTION_TOO_LONG');
        if (!enteredPath) throw new Error('REPOSITORY_PATH_NOT_DIRECTORY');
        let canonicalPath;
        try { canonicalPath = await fs.realpath(enteredPath); if (!(await fs.stat(canonicalPath)).isDirectory()) throw new Error(); }
        catch { throw new Error('REPOSITORY_PATH_NOT_DIRECTORY'); }
        const targetRoot = protection?.repositoryRoot;
        if (canonicalPath === targetRoot) throw new Error('PROJECT_ONBOARDING_REQUIRED');
        const registration = await mutateRegistry(registry => {
          const existing = registry.projects.find(item => item.repositoryPath === canonicalPath);
          if (existing) {
            if (existing.name !== name || (existing.description ?? '') !== description) throw new Error('PROJECT_EXISTS');
            return { project: existing, existing: true };
          }
          const value = { id: crypto.randomUUID(), name, description, repositoryPath: canonicalPath, registeredAt: new Date().toISOString(), lastScanAt: null, lastScan: null, scanHistory: [] };
          registry.projects.push(value); return { project: value, existing: false };
        });
        return sendJson(response, registration.existing ? 200 : 201, { project: publicProject(registration.project), idempotent: registration.existing });
      }
      const lifecycleRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/lifecycle$/i);
      if (lifecycleRoute) {
        const project = await getProject(lifecycleRoute[1]);
        const identity = await createProjectIdentity(project);
        const lifecycle = new ProjectLifecycleStore(dataDirectory, identity);
        if (request.method === 'GET') return sendJson(response, 200, { lifecycle: await lifecycle.read() });
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const input = await readJsonBody(request);
        if (input.operation === 'create') {
          const result = await lifecycle.create({ intent: input.intent, objective: input.objective });
          return sendJson(response, result.idempotent ? 200 : 201, { lifecycle: result.record, idempotent: result.idempotent });
        }
        if (input.operation === 'transition') {
          const record = await lifecycle.transition({ nextState: input.nextState, expectedRevision: input.expectedRevision, actor: input.actor ?? 'system', authority: input.authority ?? input.actor ?? 'system', evidence: input.evidence ?? [] });
          return sendJson(response, 200, { lifecycle: record });
        }
        throw new Error('LIFECYCLE_INTENT_INVALID');
      }
      const discoveryRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/guided-discovery(?:\/([0-9a-f-]+)\/(answer|context|requirements|revise|confirm))?$/i);
      if (discoveryRoute) {
        const project = await getProject(discoveryRoute[1]);
        const identity = await createProjectIdentity(project);
        const store = new GuidedProjectDiscoveryStore(dataDirectory, identity);
        const currentFreshness = async session => {
          if (!session || session.projectId !== project.id || session.projectIdentityDigest !== identity.identityDigest || session.canonicalRepositoryRoot !== identity.repositoryRoot) throw new GuidedDiscoveryError('DISCOVERY_PROJECT_BINDING_MISMATCH');
          if (!project.lastScan || !project.lastScanAt || project.lastScanAt !== session.scanIdentity.scanAt) throw new Error('PROJECT_STATE_STALE');
          const observedScan = await scanRepository(project.repositoryPath);
          const observedContext = await collectAssistantSourceContext(project.repositoryPath, observedScan, { question: session.objective });
          const observed = summarizeRepositoryInvestigation({ projectIdentity: identity, project, scan: observedScan, scanAt: project.lastScanAt, context: observedContext });
          const stored = session.scanIdentity.scanIdentity;
          if (observed.scanIdentity !== stored) throw new Error('PROJECT_STATE_STALE');
          return observed;
        };
        if (request.method === 'GET' && !discoveryRoute[2]) {
          const requirements = new RequirementsStore(dataDirectory, identity);
          await recoverRequirements(project, identity, requirements);
          const record = await store.read(), session = record.sessions.at(-1) ?? null;
          const sessionFreshness = {};
          for (const item of record.sessions) { try { await currentFreshness(item); sessionFreshness[item.sessionId] = 'CURRENT'; } catch { sessionFreshness[item.sessionId] = 'STALE'; } }
          return sendJson(response, 200, { discovery: record, session, sessionFreshness,
            requirementsConfirmationPolicy: await requiresGitHubRequirementsOwner(project, identity) ? 'GITHUB_OWNER' : 'LOCAL_OS_SESSION',
            freshness: session ? sessionFreshness[session.sessionId] : 'UNAVAILABLE' });
        }
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const input = await readJsonBody(request);
        if (!discoveryRoute[2]) {
          if (Object.keys(input).some(field => !['intent', 'objective', 'expectedRevision', 'feedbackId'].includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
          if (!project.lastScan || !project.lastScanAt) throw new GuidedDiscoveryError('DISCOVERY_SCAN_REQUIRED');
          const observedScan = await scanRepository(project.repositoryPath);
          const context = await collectAssistantSourceContext(project.repositoryPath, observedScan, { question: input.objective });
          const persistedContext = await collectAssistantSourceContext(project.repositoryPath, project.lastScan, { question: input.objective });
          const persistedInvestigation = summarizeRepositoryInvestigation({ projectIdentity: identity, project, scan: project.lastScan, scanAt: project.lastScanAt, context: persistedContext });
          const investigation = summarizeRepositoryInvestigation({ projectIdentity: identity, project, scan: observedScan, scanAt: project.lastScanAt, context });
          if (persistedInvestigation.scanIdentity !== investigation.scanIdentity) throw new Error('PROJECT_STATE_STALE');
          const { record, session, idempotent } = await store.begin({ feedbackId: input.feedbackId, intent: input.intent, objective: input.objective, investigation, questions: buildAdaptiveDiscoveryQuestions(input.objective), expectedRevision: input.expectedRevision });
          const lifecycle = new ProjectLifecycleStore(dataDirectory, identity);
          const existingLifecycle = await lifecycle.read();
          if (!existingLifecycle) await lifecycle.create({ intent: input.intent, objective: session.objective }).catch(error => { if (error.code !== 'LIFECYCLE_CONFLICT') throw error; });
          return sendJson(response, idempotent ? 200 : 201, { discovery: record, session, idempotent });
        }
        const requirementsStore = new RequirementsStore(dataDirectory, identity);
        await recoverRequirements(project, identity, requirementsStore);
        const record = await store.read(), session = record.sessions.find(item => item.sessionId === discoveryRoute[2]);
        if (!session) throw new GuidedDiscoveryError('DISCOVERY_SESSION_NOT_FOUND');
        if (discoveryRoute[3] === 'confirm' && await requiresGitHubRequirementsOwner(project, identity)) {
          return sendJson(response, 409, { error: 'GitHub OWNER confirmation is required for this project.', code: 'GITHUB_OWNER_CONFIRMATION_REQUIRED' });
        }
        await currentFreshness(session);
        if (discoveryRoute[3] === 'answer') {
          if (Object.keys(input).some(field => !['questionId', 'response', 'defer', 'expectedRevision'].includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
          const result = await store.answer({ sessionId: session.sessionId, questionId: input.questionId, response: input.response, defer: input.defer === true, expectedRevision: input.expectedRevision });
          return sendJson(response, 200, { discovery: result.record, session: result.session });
        }
        if (discoveryRoute[3] === 'context') {
          if (Object.keys(input).some(field => !['response', 'expectedRevision'].includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
          const result = await store.addClarification({ sessionId: session.sessionId, response: input.response, expectedRevision: input.expectedRevision });
          return sendJson(response, 200, { discovery: result.record, session: result.session });
        }
        if (discoveryRoute[3] === 'revise') {
          if (Object.keys(input).some(field => !['requirements', 'expectedRevision', 'expectedDigest', 'expectedDiscoveryRevision', 'expectedDiscoveryDigest'].includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
          const requirements = new RequirementsStore(dataDirectory, identity);
          const result = await requirements.reviseWithDiscovery({ sessionId: session.sessionId, requirements: input.requirements, expectedRevision: input.expectedRevision, expectedDigest: input.expectedDigest, expectedDiscoveryRevision: input.expectedDiscoveryRevision, expectedDiscoveryDigest: input.expectedDiscoveryDigest });
          return sendJson(response, 200, { requirements: result.registry, discovery: result.discovery, session: result.discovery.sessions.find(item => item.sessionId === session.sessionId), idempotent: result.idempotent, planApproval: 'NOT_APPROVED', executionAuthorization: 'NOT_GRANTED' });
        }
        if (discoveryRoute[3] === 'requirements') {
          if (Object.keys(input).some(field => !['expectedRevision', 'expectedRequirementsRevision', 'correctionDigest'].includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
          if (input.expectedRevision !== record.revision) throw new GuidedDiscoveryError('DISCOVERY_REVISION_CONFLICT');
          if (session.status !== 'REQUIREMENTS_REVIEW' || session.questions.some(item => item.resolution === 'open')) throw new GuidedDiscoveryError('DISCOVERY_QUESTIONS_UNRESOLVED');
          const requirements = requirementsStore, current = await requirements.read();
          if (input.expectedRequirementsRevision !== current.revision) throw new Error('REQUIREMENTS_REVISION_CONFLICT');
          const sessionKey = session.sessionId.replaceAll('-', '').slice(0, 16).toUpperCase();
          const answers = session.questions.filter(item => item.resolution === 'answered').map(item => `${item.text} ${item.response}`);
          const deferred = session.questions.filter(item => item.resolution === 'deferred').map(item => `Deferred: ${item.text}`);
          const objectiveReferences = [{ reference: `objective:${session.sessionId}`, kind: 'user-objective', status: 'CURRENT' }];
          const clarificationReferences = session.questions.filter(item => item.resolution === 'answered').map(item => ({ reference: `clarification:${item.questionId}`, kind: 'user-clarification', status: 'CURRENT' }));
          const repositoryScanReference = `repository-scan:${session.sessionId}`;
          const repositoryScanEvidence = { reference: repositoryScanReference, kind: 'repository-scan', digest: session.scanIdentity.scanIdentity, status: 'CURRENT' };
          const repositoryReferences = session.investigation.observed.relevantFiles.slice(0, 16).map(item => ({ reference: `repository:${item.path}`, kind: 'repository-source', digest: item.digest, status: 'CURRENT' }));
          const combinedEvidence = [...objectiveReferences, ...clarificationReferences, repositoryScanEvidence, ...repositoryReferences];
          const criteria = [...new Set([`The application satisfies the stated outcome: ${session.objective}`, ...answers.map(value => `The agreed behavior is observable: ${value}`), 'Relevant automated verification is identified and its result is not represented as passed until it is run.'])];
          const base = { classification: 'functional', status: 'proposed', assumptions: deferred, constraints: ['Project-bound changes; planning does not authorize execution.'], ambiguities: deferred, exclusions: ['Provider execution', 'Developer execution', 'Deployment'], acceptanceCriteria: criteria, sourceReferences: [`objective:${session.sessionId}`, ...(session.correction ? [`feedback:${session.correction.requestId}:${session.correction.feedbackDigest}`] : []), ...session.questions.filter(item => item.resolution === 'answered').map(item => `clarification:${item.questionId}`), repositoryScanReference, ...repositoryReferences.map(item => item.reference)], evidence: combinedEvidence, unresolvedQuestions: [], dependencies: [], securityImplications: ['No execution authority follows from requirements confirmation.'] };
          const functionalId = `REQ-F-${sessionKey}`, qualityId = `REQ-NF-${sessionKey}`;
          const assumptions = [...deferred, ...(session.investigation.observed.omittedRelevantFiles.length ? [`Additional potentially relevant files were omitted from the bounded investigation: ${session.investigation.observed.omittedRelevantFiles.join(', ')}`] : [])];
          const risks = [...(session.investigation.observed.dirty ? ['The repository working tree was dirty at the observed scan.'] : []), ...(session.investigation.observed.omittedRelevantFiles.length ? ['The bounded source context may not include every relevant implementation file.'] : [])];
          const publish = requirementsSet => requirements.reviseWithDiscovery({ sessionId: session.sessionId,
            expectedRevision: current.revision, expectedDigest: current.integrityDigest,
            expectedDiscoveryRevision: record.revision, expectedDiscoveryDigest: record.integrityDigest,
            requirements: requirementsSet, sessionAssumptions: assumptions, sessionRisks: risks,
            correctionDigest: input.correctionDigest,
          });
          let result;
          if (session.correction) {
            const source = session.correction;
            if (input.correctionDigest !== source.feedbackDigest || request.headers.origin !== 'http://' + request.headers.host ||
                !request.headers['content-type']?.startsWith('application/json') || await requiresGitHubRequirementsOwner(project, identity))
              return sendJson(response, 403, { error: 'CORRECTION_REVIEW_REQUIRED' });
            requestSession(input);
            result = await new EngineeringPlanStore(dataDirectory, identity).withLockedRegistry(async () => {
              const review = await readTaskReconciliation({ dataDirectory, project, selection: source });
              if (!review.feedbackEligible || !review.feedback.some(entry => entry.requestId === source.requestId &&
                  entry.requirementId === source.requirementId && entry.reviewedDigest === source.reviewDigest) ||
                  (await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity: identity })).status !== 'CURRENT')
                throw new Error('PROJECT_STATE_STALE');
              return publish(current.requirements.map(prior => {
                const target = prior.requirementId === source.requirementId;
                return { ...prior, status: 'proposed', sourceReferences: base.sourceReferences, evidence: combinedEvidence,
                  text: target ? prior.text + '\n' + session.objective : prior.text,
                  acceptanceCriteria: target ? [...new Set([...prior.acceptanceCriteria, ...criteria])] : prior.acceptanceCriteria,
                  assumptions: [...new Set([...prior.assumptions, ...deferred])] };
              }));
            }, { historicalRead: true });
          } else {
            if (input.correctionDigest !== undefined) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
            result = await publish([
              { ...base, requirementId: functionalId, text: [session.objective, ...answers.map(value => `Clarification: ${value}`)].join('\n') },
              { ...base, requirementId: qualityId, classification: 'non-functional',
                text: 'Preserve repository conventions, project isolation, and truthful verification status; keep implementation and execution separately authorized.',
                acceptanceCriteria: ['The plan is grounded in current repository evidence.', 'No execution or deployment is initiated by discovery or planning.'],
                securityImplications: ['Project isolation remains enforced.', 'Human plan approval and execution authorization remain separate.'] },
            ]);
          }
          return sendJson(response, 200, { discovery: result.discovery,
            session: result.discovery.sessions.find(item => item.sessionId === session.sessionId),
            requirements: result.registry, idempotent: result.idempotent,
            planApproval: 'NOT_APPROVED', executionAuthorization: 'NOT_GRANTED' });
        }
        if (discoveryRoute[3] === 'confirm') {
          if (Object.keys(input).some(field => !['expectedRevision', 'requirementsRevision'].includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
          const requirements = new RequirementsStore(dataDirectory, identity), current = await requirements.read();
          if (session.status !== 'CONFIRMED' && (current.revision !== session.requirementsRevision || input.requirementsRevision !== session.requirementsRevision || (session.requirementsDigest && session.requirementsDigest !== current.integrityDigest))) throw new GuidedDiscoveryError('DISCOVERY_REQUIREMENTS_STALE');
          if (session.requirementIds.some(id => current.requirements.find(item => item.requirementId === id)?.unresolvedQuestions?.length)) throw new GuidedDiscoveryError('DISCOVERY_QUESTIONS_UNRESOLVED');
          const result = await requirements.confirmLocalWithDiscovery({ sessionId: session.sessionId,
            expectedRevision: input.requirementsRevision, expectedDiscoveryRevision: input.expectedRevision });
          return sendJson(response, 200, { discovery: result.discovery,
            session: result.discovery.sessions.find(item => item.sessionId === session.sessionId),
            requirements: result.registry, idempotent: result.idempotent,
            planApproval: 'NOT_APPROVED', executionAuthorization: 'NOT_GRANTED' });
        }
      }
      const requirementsRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/requirements$/i);
      if (requirementsRoute) {
        const project = await getProject(requirementsRoute[1]);
        const identity = await createProjectIdentity(project);
        const requirements = new RequirementsStore(dataDirectory, identity);
        await recoverRequirements(project, identity, requirements);
        if (request.method === 'GET') return sendJson(response, 200, { requirements: await requirements.read() });
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        if ((await requirements.read()).requirements.some(item => /^EER-R0[1-9]$/.test(item.requirementId)) ||
            (await requirements.read()).initiatives) throw new Error('GOVERNED_REQUIREMENTS_REVISION_REQUIRED');
        const input = await readJsonBody(request);
        const saved = await requirements.upsert(input, { expectedRevision: input.expectedRevision ?? null });
        return sendJson(response, 200, { requirement: saved, registry: await requirements.read() });
      }
      const reviewRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/task-reconciliation(?:\/(feedback|user-test))?$/i);
      if (reviewRoute) {
        if (request.method !== (reviewRoute[2] ? 'POST' : 'GET')) return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const fields = ['taskId', 'planId', 'planRevision', 'planDigest', 'operationId'];
        const selection = Object.fromEntries(url.searchParams);
        const planKeys = ['planId', 'planRevision', 'planDigest'];
        if ([...url.searchParams.keys()].some(key => !fields.includes(key) || url.searchParams.getAll(key).length !== 1) ||
            !selection.taskId || !/^[a-zA-Z0-9_.-]{1,128}$/.test(selection.taskId) ||
            (selection.operationId != null && !/^[a-f0-9]{64}$/.test(selection.operationId)) ||
            (planKeys.some(key => Object.hasOwn(selection, key)) &&
             (!selection.planId || !/^[1-9][0-9]*$/.test(selection.planRevision) || !/^[a-f0-9]{64}$/.test(selection.planDigest)))) {
          return sendJson(response, 400, { error: 'REVIEW_SELECTION_INVALID' });
        }
        if (selection.planId) selection.planRevision = Number(selection.planRevision);
        try {
          const read = async () => {
            const projects = await reviewProjects();
            const matches = projects.filter(item => item.id === reviewRoute[1]);
            if (matches.length !== 1) throw Error('REVIEW_PROJECT_UNAVAILABLE');
            const configuration = await verifierConfiguration().catch(() => null);
            return readTaskReconciliation({ dataDirectory, project: matches[0], selection, directory: configuration?.operationDirectory });
          };
          const feedbackProfile = async (identity, review) => {
            if (!review.feedbackEligible) return null;
            const architecture = await new ArchitectureDecisionStore(dataDirectory, identity).read();
            if (!review.architecture.every(ref => architecture.decisions.some(item =>
              item.decisionId === ref.decisionId && item.revision === ref.revision && item.proposalDigest === ref.digest))) return null;
            const understanding = await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity: identity });
            return understanding.status === 'CURRENT' ? understanding.profile.integrityDigest : null;
          };
          if (reviewRoute[2]) {
            if (request.headers.origin !== 'http://' + request.headers.host || !request.headers['content-type']?.startsWith('application/json'))
              return sendJson(response, 403, { error: 'FEEDBACK_ORIGIN_REQUIRED' });
            const project = (await reviewProjects()).find(item => item.id === reviewRoute[1]);
            if (!project) return sendJson(response, 404, { error: 'PROJECT_UNAVAILABLE' });
            const identity = await createProjectIdentity(project);
            if (await requiresGitHubRequirementsOwner(project, identity))
              return sendJson(response, 403, { error: 'PROTECTED_PROJECT_OWNER_REQUIRED' });
            const input = await readJsonBody(request);
            const session = requestSession(input);
            const saved = await new EngineeringPlanStore(dataDirectory, identity).withLockedRegistry(async () =>
              new DeliveryFeedbackStore(dataDirectory, identity)[reviewRoute[2] === 'feedback' ? 'recordReviewFeedback' : 'recordUserTest'](input, session.identityDigest, async () => {
                const review = await read();
                return { ...review, profileDigest: await feedbackProfile(identity, review) };
              }), { historicalRead: true });
            return sendJson(response, 200, { requestId: saved.record.feedbackId ?? saved.record.requestId, idempotent: saved.idempotent });
          }
          const first = await read(), reconciliation = await read();
          if (JSON.stringify(first) !== JSON.stringify(reconciliation)) throw Error('REVIEW_STATE_CHANGED');
          const project = (await reviewProjects()).find(item => item.id === reviewRoute[1]);
          const identity = await createProjectIdentity(project);
          return sendJson(response, 200, { reconciliation, feedbackProfileDigest: await feedbackProfile(identity, reconciliation) });
        } catch (error) {
          const codes = ['REVIEW_SELECT_EXACT_PLAN', 'FEEDBACK_REVIEW_STALE', 'FEEDBACK_REPLAY_CONFLICT', 'FEEDBACK_BINDING_INVALID', 'FEEDBACK_INPUT_INVALID', 'FEEDBACK_FIELDS_INVALID', 'DELIVERY_STORE_BUSY'];
          const code = codes.includes(error.message) ? error.message : 'REVIEW_UNAVAILABLE';
          return sendJson(response, 409, { code, error: code });
        }
      }
      const taskContextRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/(task-context|execution-readiness)$/i);
      if (taskContextRoute) {
        if (request.method !== 'GET') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const keys = ['taskId', 'planId', 'planRevision', 'planDigest'];
        if ([...url.searchParams.keys()].some(key => !keys.includes(key) || url.searchParams.getAll(key).length !== 1)) throw new Error('TASK_CONTEXT_SELECTION_INVALID');
        const selection = Object.fromEntries(url.searchParams);
        if (selection.planRevision != null) { if (!/^[1-9][0-9]*$/.test(selection.planRevision)) throw new Error('TASK_CONTEXT_SELECTION_INVALID'); selection.planRevision = Number(selection.planRevision); }
        const project = await getProject(taskContextRoute[1]), identity = await createProjectIdentity(project);
        await recoverRequirements(project, identity, new RequirementsStore(dataDirectory, identity));
        const read = async () => {
          const workspace = await buildProjectWorkspace({ dataDirectory, project });
          return taskContextRoute[2] === 'task-context' ? approvedTaskContext(workspace, selection) : taskExecutionReadiness(workspace, selection);
        };
        const first = await read(), current = await read();
        if (JSON.stringify(first) !== JSON.stringify(current)) throw new Error('TASK_CONTEXT_SNAPSHOT_CHANGED');
        return sendJson(response, 200, taskContextRoute[2] === 'task-context' ? { context: current } : { readiness: current });
      }
      const planningContextRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/planning-context$/i);
      if (planningContextRoute) {
        if (request.method !== 'GET') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const project = await getProject(planningContextRoute[1]), identity = await createProjectIdentity(project);
        await recoverRequirements(project, identity, new RequirementsStore(dataDirectory, identity));
        const context = await readArchitectureContext(dataDirectory, identity, url.searchParams.get('sessionId'));
        const scan = await scanRepository(project.repositoryPath);
        const sources = await collectAssistantSourceContext(project.repositoryPath, scan, { question: context.objective, maxFiles: 12, maxTotalBytes: 20000 });
        const excerpts = sources.files.filter(file => !file.truncated && context.observations.some(item => item.path === file.path && item.digest === crypto.createHash('sha256').update(file.content).digest('hex'))).map(file => ({ path: file.path, content: file.content }));
        // Use the same bounded selector as plan generation. This is a necessary
        // condition only. The domain still determines impact and approval eligibility.
        const discoveryFiles = await collectAssistantSourceContext(project.repositoryPath, scan, { question: context.objective });
        const discoveryPaths = new Set(discoveryFiles.files.map(file => file.path));
        const outsideDiscovery = context.observations.filter(item => item.path && !discoveryPaths.has(item.path)).map(item => item.path);
        const metadata = excerpts.find(file => file.path === 'package.json');
        let verificationCommands = [];
        if (metadata) { try { verificationCommands = Object.keys(JSON.parse(metadata.content).scripts ?? {}).map(name => `npm run ${name}`); } catch {} }
        return sendJson(response, 200, { context: { ...context, excerpts, verificationCommands,
          outsideDiscovery, scopeGuidance: 'Files listed in outsideDiscovery cannot enter this plan. Narrow the scope or revisit discovery. Observations can support architecture without qualifying for edits. Plan candidates must appear in the bounded discovery context and match objective or confirmed clarification terms. Check unresolved items before review. Approved files are a ceiling, not task permission.',
          coverage: 'Bounded, redacted source context; arbitrary secret-content detection and OS snapshot isolation are not qualified.' }, authority: 'RECOMMENDATION_ONLY', executionAuthorization: 'NOT_GRANTED' });
      }
      const architectureDecisionsRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/architecture-decisions$/i);
      if (architectureDecisionsRoute) {
        const project = await getProject(architectureDecisionsRoute[1]);
        const identity = await createProjectIdentity(project);
        const decisions = new ArchitectureDecisionStore(dataDirectory, identity);
        if (request.method === 'GET') return sendJson(response, 200, { architecture: await decisions.read() });
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const input = await readJsonBody(request); const decision = await decisions.upsert(input, { expectedRevision: input.expectedRevision ?? null });
        return sendJson(response, 200, { decision, registry: await decisions.read() });
      }
      const plansRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/engineering-plans(?:\/([0-9a-f-]+)\/(approve|reject|revoke))?$/i);
      const scheduleRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/engineering-plans\/([0-9a-f-]+)\/schedule$/i);
      const admissionRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/execution-admission$/i);
      if (admissionRoute) {
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const project = await getProject(admissionRoute[1]);
        const identity = await createProjectIdentity(project);
        const input = await readJsonBody(request);
        const allowed = ['planId', 'planRevision', 'planDigest', 'taskId', 'scheduleId', 'leaseId', 'workspaceId', 'providerId', 'grantId'];
        if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
            Object.keys(input).some(field => !allowed.includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
        if (typeof input.planId !== 'string' || !input.planId || !Number.isSafeInteger(input.planRevision) ||
            input.planRevision < 1 || typeof input.planDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.planDigest) ||
            typeof input.taskId !== 'string' || !input.taskId || typeof input.scheduleId !== 'string' || !input.scheduleId ||
            input.providerId !== 'codex' || (input.leaseId != null && typeof input.leaseId !== 'string') ||
            (input.workspaceId != null && typeof input.workspaceId !== 'string') ||
            (input.grantId != null && typeof input.grantId !== 'string')) throw new Error('EXECUTION_ADMISSION_REQUEST_INVALID');
        const session = requestSession({});
        let sessionValidated = false;
        try { assertSessionIdentity(session); sessionValidated = true; } catch {}
        const binding = { kind: 'project', installationId: 'local-workspace', projectId: identity.projectId,
          repositoryRoot: identity.repositoryRoot, repositoryIdentity: project.repositoryIdentity ?? identity.repositoryRoot,
          projectIdentityDigest: identity.identityDigest };
        const plans = new EngineeringPlanStore(dataDirectory, identity);
        const resolveAuthoritativeState = async () => {
          assertSessionIdentity(session);
          const registeredProject = await getProject(admissionRoute[1]);
          const registeredIdentity = await createProjectIdentity(registeredProject);
          if (registeredIdentity.projectId !== identity.projectId ||
              registeredIdentity.identityDigest !== identity.identityDigest ||
              registeredIdentity.repositoryRoot !== identity.repositoryRoot ||
              (registeredProject.repositoryIdentity ?? registeredIdentity.repositoryRoot) !== binding.repositoryIdentity) {
            throw new Error('EXECUTION_ADMISSION_PROJECT_CHANGED');
          }
          let registrySnapshot, authView;
          await plans.withLockedRegistry(async registry => {
            registrySnapshot = registry;
            authView = (await new AuthorizationRepository({ dataDirectory, operations: authorizationOperations })
              .transact(binding)).view;
          });
          const latest = registrySnapshot.plans.filter(item => item.planId === input.planId)
            .sort((left, right) => right.planRevision - left.planRevision)[0] ?? null;
          const selected = registrySnapshot.plans.find(item => item.planId === input.planId && item.planRevision === input.planRevision) ?? null;
          const approvalProjection = projectPlanApprovals(registrySnapshot, authView);
          const approvalDecision = approvalProjection.approvalProjection.decisions.find(item =>
            item.planId === input.planId && item.planRevision === input.planRevision);
          const member = authView.state?.members?.[session.identityDigest] ?? null;
          const membershipEvent = [...authView.events].reverse().find(item =>
            (['membership-set', 'membership-revoke'].includes(item.command?.type) &&
              item.command?.payload?.member?.identityDigest === session.identityDigest) ||
            (item.command?.type === 'membership-revoke' &&
              item.command?.payload?.identityDigest === session.identityDigest));
          let schedule = null;
          if (input.scheduleId) schedule = await new TaskOrchestrationStore(dataDirectory, identity).get(input.scheduleId).catch(() => null);
          const expectedScheduleId = selected ? createTaskSchedule({ projectIdentity: identity,
            planIdentity: `${selected.planId}:r${selected.planRevision}`, planDigest: selected.planDigest,
            tasks: selected.tasks.map(item => ({ taskId: item.id, objective: item.objective,
              dependencies: item.dependencies })) }).scheduleId : null;
          const providerRegistry = await new ProviderQualificationStore(dataDirectory, identity).read().catch(() => null);
          const providerQualification = providerRegistry?.records?.find(item => item.providerId === input.providerId) ?? null;
          let workspace = null;
          if (input.workspaceId) {
            const workspaces = new DisposableExecutionWorkspaceStore(dataDirectory, identity);
            try {
              const verified = await workspaces.verifyIntegrity(input.workspaceId);
              workspace = { ...verified.workspace, integrityStatus: 'CURRENT', integrityReceipt: verified.integrityReceipt };
            } catch { workspace = await workspaces.read(input.workspaceId).catch(() => null); }
          }
          const currentSource = await collectGitEvidence({ projectIdentity: registeredIdentity,
            repositoryRoot: registeredIdentity.repositoryRoot }).catch(() => null);
          const grantRecord = input.grantId ? authView.state?.executionGrants?.[input.grantId] ?? null : null;
          const grantIntent = grantRecord?.intent;
          const grant = grantRecord ? { grantId: grantRecord.grantId, status: grantRecord.status,
            expiresAt: grantRecord.expiresAt, projectId: grantIntent?.project?.projectId,
            projectIdentityDigest: grantIntent?.project?.projectIdentityDigest,
            planId: grantIntent?.plan?.planId, planRevision: grantIntent?.plan?.revision,
            planDigest: grantIntent?.plan?.planDigest, taskId: grantIntent?.request?.taskId,
            providerId: grantIntent?.provider?.providerId, workspaceId: grantIntent?.workspace?.workspaceId,
            sandboxQualificationId: grantIntent?.sandbox?.qualificationId ?? null } : null;
          const approvalRecord = approvalDecision?.approval ?? null;
          const approvalMember = approvalRecord?.principalId
            ? authView.state?.githubMembers?.[approvalRecord.principalId]
            : authView.state?.members?.[approvalRecord?.actorIdentityDigest];
          const approvalMembershipEvent = approvalRecord?.eventSequence
            ? [...authView.events].reverse().find(item => item.sequence < approvalRecord.eventSequence &&
              (['membership-set', 'membership-revoke'].includes(item.command?.type) &&
                item.command?.payload?.member?.identityDigest === approvalRecord.actorIdentityDigest ||
               item.command?.type === 'membership-revoke' &&
                item.command?.payload?.identityDigest === approvalRecord.actorIdentityDigest))
            : null;
          const membershipValid = Boolean(approvalRecord && approvalMember &&
            (approvalRecord.principalId
              ? approvalMember.role === approvalRecord.role && approvalMember.sequence === approvalRecord.membershipSequence
              : approvalRecord.schema === 'EC-ARCHAITECT-PROJECT-APPROVAL-V1' &&
                ['OWNER', 'APPROVER'].includes(approvalMember.role) &&
                membershipEvent?.command?.type === 'membership-set' &&
                approvalMembershipEvent?.command?.type === 'membership-set' &&
                membershipEvent.sequence === approvalMembershipEvent.sequence));
          const approval = approvalRecord ? { ...approvalRecord, authority: 'SA-01', active: true, membershipValid,
            scopeDigest: approvalRecord.scopeDigest,
            exclusionsDigest: approvalRecord.exclusionsDigest ?? authorizationDigest(approvalRecord.explicitExclusions ?? []),
            canonicalRepositoryRoot: identity.repositoryRoot, repositoryIdentity: binding.repositoryIdentity } : null;
          const state = {
            expectedProjectIdentityDigest: identity.identityDigest,
            expectedRepositoryIdentity: binding.repositoryIdentity,
            expectedRepositoryRoot: identity.repositoryRoot,
            // Lease ownership is matched to the server-derived local session identity.
            // The request body cannot supply or override this binding.
            expectedLeaseOwnerId: session.identityDigest,
            sourceRevision: currentSource?.gitEvidence?.head ?? null,
            project: { projectId: project.id, projectIdentityDigest: identity.identityDigest,
              repositoryIdentity: binding.repositoryIdentity, canonicalRepositoryRoot: identity.repositoryRoot,
              status: 'REGISTERED' },
            human: { sessionValidated, identityDigest: session.identityDigest, assurance: session.assurance,
              sessionExpiresAt: null, membership: { active: Boolean(member), role: member?.role ?? null,
                sequence: membershipEvent?.sequence ?? null } },
            latestPlanRevision: latest?.planRevision ?? null,
            plan: selected ? { ...selected, planStatus: latest?.planRevision === selected.planRevision ? selected.planStatus : 'superseded' } : null,
            planDigestVerified: Boolean(selected), approvalProjectionStatus: approvalProjection.approvalProjection.status,
            approvalProjection: { status: approvalDecision?.status ?? 'PENDING' }, approval,
            schedule: schedule ? { ...schedule, current: selected != null &&
              schedule.scheduleId === input.scheduleId && input.scheduleId === expectedScheduleId } : null,
            provider: input.providerId ? { providerId: input.providerId } : null,
            providerQualification: providerQualification ? { ...providerQualification,
              projectId: identity.projectId, projectIdentityDigest: identity.identityDigest } : null,
            providerObservation: null, workspace, sandbox: null, grant,
            revisions: { planRegistry: registrySnapshot.revision, authorization: authView.sequence,
              taskSchedule: schedule?.revision ?? null, providerQualification: providerRegistry?.revision ?? null,
              workspace: workspace?.integrityDigest ?? null },
          };
          return state;
        };
        const decision = await evaluateExecutionAdmission({
          request: { admissionRequestId: crypto.randomUUID(), projectId: identity.projectId,
            planId: input.planId, planRevision: input.planRevision, planDigest: input.planDigest,
            taskId: input.taskId, scheduleId: input.scheduleId, leaseId: input.leaseId,
            workspaceId: input.workspaceId, providerId: input.providerId, ...(input.grantId ? { grantId: input.grantId } : {}) },
          resolveAuthoritativeState,
        });
        return sendJson(response, 200, { admission: decision });
      }
      if (scheduleRoute) {
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const project = await getProject(scheduleRoute[1]);
        const identity = await createProjectIdentity(project);
        await recoverRequirements(project, identity, new RequirementsStore(dataDirectory, identity));
        const input = await readJsonBody(request);
        if (Object.keys(input).some(field => !['planRevision', 'planDigest', 'expectedRegistryRevision'].includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
        const session = requestSession(input);
        const plans = new EngineeringPlanStore(dataDirectory, identity);
        const repository = new AuthorizationRepository({ dataDirectory, operations: authorizationOperations });
        const binding = { kind: 'project', installationId: 'local-workspace', projectId: identity.projectId, repositoryRoot: identity.repositoryRoot, repositoryIdentity: project.repositoryIdentity ?? identity.repositoryRoot, projectIdentityDigest: identity.identityDigest };
        let result;
        await plans.withLockedRegistry(async registry => {
          if (registry.revision !== input.expectedRegistryRevision) throw new Error('PLAN_REVISION_CONFLICT');
          const plan = registry.plans.find(item => item.planId === scheduleRoute[2] && item.planRevision === input.planRevision && item.planDigest === input.planDigest);
          if (!plan || plan.planStatus !== 'proposed') throw new Error('PLAN_REVISION_CONFLICT');
          await repository.transact(binding, async ({ current }) => {
            if (!['OWNER', 'APPROVER'].includes(current.state?.members?.[session.identityDigest]?.role)) throw new Error('APPROVAL_ROLE_REQUIRED');
            await ensurePlanRequirementsCurrent(dataDirectory, identity, plan);
            const projection = projectPlanApprovals(registry, current);
            const decision = projection.approvalProjection.decisions.find(item => item.planId === plan.planId && item.planRevision === plan.planRevision);
            if (projection.approvalProjection.status !== 'CURRENT' || decision?.status !== 'APPROVED') throw new Error('PLAN_APPROVAL_REQUIRED');
            const schedule = createTaskSchedule({ projectIdentity: identity, planIdentity: `${plan.planId}:r${plan.planRevision}`, planDigest: plan.planDigest, tasks: plan.tasks.map(task => ({ taskId: task.id, objective: task.objective, dependencies: task.dependencies })) });
            result = await new TaskOrchestrationStore(dataDirectory, identity).create(schedule);
            return null;
          });
        });
        return sendJson(response, result.duplicate ? 200 : 201, result);
      }
      if (plansRoute) {
        const project = await getProject(plansRoute[1]); const identity = await createProjectIdentity(project); const plans = new EngineeringPlanStore(dataDirectory, identity);
        await recoverRequirements(project, identity, new RequirementsStore(dataDirectory, identity));
        if (request.method === 'GET') {
          const projection = await readEngineeringPlanProjection(dataDirectory, project, identity);
          return sendJson(response, projection.record ? 200 : 503, {
            plans: projection.record, approvalProjectionStatus: projection.status, diagnostics: projection.diagnostics,
          });
        }
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const input = await readJsonBody(request);
        if (plansRoute[2]) {
          const session = requestSession(input);
          const lifecycle = await projectApprovalContext(project, identity, session);
          if (plansRoute[3] === 'revoke') return sendJson(response, 200, { approval: await lifecycle.revoke({ session, approvalId: input.approvalId ?? plansRoute[2], reason: input.reason ?? '' }) });
          const planRecord = (await plans.read()).plans.find(item => item.planId === plansRoute[2] && (input.planRevision == null || item.planRevision === input.planRevision));
          if (!planRecord) throw new Error('PLAN_NOT_FOUND');
          await ensurePlanRequirementsCurrent(dataDirectory, identity, planRecord);
          if (input.planDigest != null && input.planDigest !== planRecord.planDigest) throw new Error('PLAN_REVISION_CONFLICT');
          const result = await lifecycle.decide({ session, plan: planRecord, decision: plansRoute[3] === 'reject' ? 'REJECTED' : 'APPROVED', approvalId: input.approvalId, reason: input.reason ?? '', plans, authorizedImplementationScope: input.authorizedImplementationScope, explicitExclusions: input.explicitExclusions, permittedRoutineActions: input.permittedRoutineActions });
          return sendJson(response, 200, { approval: { ...result, envelope: result.decision } });
        }
        const saved = await plans.publish(input, { expectedRevision: input.expectedRevision ?? null }); return sendJson(response, 201, { plan: saved });
      }
      const engineeringRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/engineering\/plan$/i);
      const registeredEngineeringRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/engineering\/plan\/register$/i);
      if (registeredEngineeringRoute && request.method === 'POST') {
        const project = await getProject(registeredEngineeringRoute[1]);
        if (!project.lastScan) throw new Error('SCAN_REQUIRED');
        const input = await readJsonBody(request);
        if (Object.keys(input).some(field => !['objective', 'planId', 'expectedScanAt', 'expectedRevision', 'discoverySessionId', 'confirmedRequirementsRevision', 'tasks', 'architectureDecisionIds', 'authorizedImplementationScope', 'explicitExclusions', 'permittedRoutineActions', 'verificationRequirements', 'deliveryCriteria'].includes(field))) throw new Error('REQUEST_AUTHORITY_FIELDS_REJECTED');
        if (!input.expectedScanAt || input.expectedScanAt !== project.lastScanAt) throw new Error('PROJECT_STATE_STALE');
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error('PLAN_REVISION_CONFLICT');
        if (!input.discoverySessionId || !Number.isSafeInteger(input.confirmedRequirementsRevision)) throw new GuidedDiscoveryError('DISCOVERY_NOT_CONFIRMED');
        const identity = await createProjectIdentity(project);
        const requirementsStore = new RequirementsStore(dataDirectory, identity);
        await recoverRequirements(project, identity, requirementsStore);
        const discoveryStore = new GuidedProjectDiscoveryStore(dataDirectory, identity), discoveryRecord = await discoveryStore.read();
        const session = discoveryRecord.sessions.find(item => item.sessionId === input.discoverySessionId);
        if (!session || session.status !== 'CONFIRMED' || session.confirmedRequirementsRevision !== input.confirmedRequirementsRevision || session.objective !== String(input.objective ?? session.objective).trim()) throw new GuidedDiscoveryError('DISCOVERY_NOT_CONFIRMED');
        if (session.projectId !== identity.projectId || session.projectIdentityDigest !== identity.identityDigest || session.canonicalRepositoryRoot !== identity.repositoryRoot) throw new GuidedDiscoveryError('DISCOVERY_PROJECT_BINDING_MISMATCH');
        const freshScan = await scanRepository(project.repositoryPath), context = await collectAssistantSourceContext(project.repositoryPath, freshScan, { question: session.objective });
        const freshInvestigation = summarizeRepositoryInvestigation({ projectIdentity: identity, project, scan: freshScan, scanAt: project.lastScanAt, context });
        if (session.scanIdentity.scanAt !== project.lastScanAt || session.scanIdentity.scanIdentity !== freshInvestigation.scanIdentity) throw new Error('PROJECT_STATE_STALE');
        const requirements = await requirementsStore.read();
        if (requirements.revision !== session.confirmedRequirementsRevision || session.requirementIds.some(id => !requirements.requirements.some(item => item.requirementId === id && item.status === 'accepted-for-planning'))) throw new GuidedDiscoveryError('DISCOVERY_REQUIREMENTS_STALE');
        const objective = [session.objective, ...session.questions.filter(item => item.resolution === 'answered').map(item => `Confirmed clarification: ${item.response}`)].join('\n');
        const requirementsBinding = `requirements-binding:${JSON.stringify({ revision: session.confirmedRequirementsRevision, ids: session.requirementIds })}`;
        const proposal = await generateBoundedEngineeringPlan({ project, objective, scan: freshScan, context, tasks: input.tasks, requirementIds: session.requirementIds, architectureDecisionIds: input.architectureDecisionIds, authorizedImplementationScope: input.authorizedImplementationScope, explicitExclusions: input.explicitExclusions, permittedRoutineActions: input.permittedRoutineActions, verificationRequirements: input.verificationRequirements ?? [], risks: session.risks, assumptions: session.assumptions, deliveryCriteria: [...(input.deliveryCriteria ?? requirements.requirements.filter(item => session.requirementIds.includes(item.requirementId)).flatMap(item => item.acceptanceCriteria)), requirementsBinding] });
        const plans = new EngineeringPlanStore(dataDirectory, identity);
        const plan = await plans.publish({ ...proposal, ...(input.planId ? { planId: input.planId } : {}) }, { expectedRevision: input.expectedRevision });
        return sendJson(response, 201, { plan, registryRevision: (await plans.read()).revision });
      }
      if (engineeringRoute && request.method === 'POST') {
        const project = await getProject(engineeringRoute[1]);
        if (!project.lastScan) throw new Error('SCAN_REQUIRED');
        const input = await readJsonBody(request);
        const objective = typeof input.objective === 'string' ? input.objective.trim() : '';
        if (!objective || objective.length > 4000) throw new Error('ENGINEERING_OBJECTIVE_REQUIRED');
        const context = await collectAssistantSourceContext(project.repositoryPath, project.lastScan, { question: objective });
        const plan = await generateEngineeringPlan({ project, objective, scan: project.lastScan, context, expectedFiles: input.expectedFiles, verificationRequirements: input.verificationRequirements, tasks: input.tasks, risk: input.risk });
        return sendJson(response, 200, { plan });
      }
      const workspaceRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/workspace(?:\/(agents|sessions|tasks|activity|changes|verification|graph|profile|lifecycle|requirements|architecture-decisions|plans|engineering-plans|planning|delivery|feedback|authorization))?$/i);
      const workspaceImpactRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/workspace\/impact$/i);
      if (workspaceImpactRoute && request.method === 'GET') {
        const project = await getProject(workspaceImpactRoute[1]);
        const identity = await createProjectIdentity(project);
        await recoverRequirements(project, identity, new RequirementsStore(dataDirectory, identity));
        const registry = await registeredProjects();
        const workspace = await buildProjectWorkspace({ dataDirectory, project, registryTasks: registry.tasks ?? [] });
        return sendJson(response, 200, { impact: analyzeTaskImpact({ graph: workspace.graph, taskId: url.searchParams.get('taskId'), component: url.searchParams.get('component') }) });
      }
      const architectureRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/workspace\/architecture$/i);
      if (architectureRoute && request.method === 'GET') {
        const project = await getProject(architectureRoute[1]);
        const scan = project.lastScan ?? await scanRepository(project.repositoryPath);
        const context = await collectAssistantSourceContext(project.repositoryPath, scan, { question: 'architecture components imports APIs services data stores configuration tests', maxFiles: 48, maxTotalBytes: 240_000, maxFileBytes: 20_000 });
        const architecture = await analyzeArchitecture({ project, scan, context });
        const componentId = url.searchParams.get('componentId');
        const repositoryPath = url.searchParams.get('path');
        const impact = componentId || repositoryPath ? analyzeArchitectureImpact({ architecture, componentId, repositoryPath, relationshipType: url.searchParams.get('relationshipType') }) : null;
        const changedFiles = url.searchParams.getAll('changedFile');
        const changes = changedFiles.length ? trackArchitectureChanges(architecture, changedFiles) : null;
        return sendJson(response, 200, { architecture, impact, changes });
      }
      const executionHistoryRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/workspace\/execution-history$/i);
      if (executionHistoryRoute && request.method === 'GET') {
        const project = await getProject(executionHistoryRoute[1]);
        const identity = await createProjectIdentity(project);
        await recoverRequirements(project, identity, new RequirementsStore(dataDirectory, identity));
        const registry = await registeredProjects();
        const workspace = await buildProjectWorkspace({ dataDirectory, project, registryTasks: registry.tasks ?? [], page: { offset: url.searchParams.get('offset'), limit: url.searchParams.get('limit') } });
        return sendJson(response, 200, { executionHistory: workspace.executionHistory, total: workspace.freshness.sourceEventCount, freshness: workspace.freshness });
      }
      if (workspaceRoute && request.method === 'GET') {
        const project = await getProject(workspaceRoute[1]);
        const identity = await createProjectIdentity(project);
        await recoverRequirements(project, identity, new RequirementsStore(dataDirectory, identity));
        const registry = await registeredProjects();
        const workspace = await buildProjectWorkspace({ dataDirectory, project, registryTasks: registry.tasks ?? [], page: { offset: url.searchParams.get('offset'), limit: url.searchParams.get('limit') } });
        const section = projectWorkspaceSection(workspace, workspaceRoute[2]);
        const requirementsConfirmationPolicy = await requiresGitHubRequirementsOwner(project, identity) ? 'GITHUB_OWNER' : 'LOCAL_OS_SESSION';
        if (workspaceRoute[2] === 'planning') return sendJson(response, 200, { ...section, requirementsConfirmationPolicy });
        if (!workspaceRoute[2]) {
          const canRefresh = Boolean(project.ownerIdentityDigest) && requirementsConfirmationPolicy === 'LOCAL_OS_SESSION';
          const session = section.planning?.discovery?.record?.sessions?.at(-1);
          const repositoryStatus = section.engineeringPlans?.status === 'STALE' ||
            (session && session.scanIdentity?.scanAt !== project.lastScanAt)
            ? (await inspectRepositoryUnderstanding({ dataDirectory, projectIdentity: identity })).status : undefined;
          return sendJson(response, 200, { workspace: { ...section, requirementsConfirmationPolicy, canRefresh, repositoryStatus } });
        }
        return sendJson(response, 200, section);
      }
      const taskRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/agent\/tasks(?:\/([0-9a-f-]+)\/(approve|execute))?$/i);
      if (taskRoute) {
        const project = await getProject(taskRoute[1]);
        const registry = await registeredProjects(); registry.tasks = Array.isArray(registry.tasks) ? registry.tasks : [];
        if (request.method === 'GET' && !taskRoute[2]) return sendJson(response, 200, { tasks: registry.tasks.filter(item => item.projectId === project.id) });
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const input = await readJsonBody(request);
        if (!taskRoute[2]) {
          const task = await createTask({ project, objective: input.objective, request: input.request, evidence: input.evidence, expectedFiles: input.expectedFiles, verificationCommands: input.verificationCommands, acceptanceCriteria: input.acceptanceCriteria, planText: input.planText });
          await persistTask(task, dataDirectory); return sendJson(response, 201, { task });
        }
        const task = registry.tasks.find(item => item.id === taskRoute[2] && item.projectId === project.id);
        if (!task) throw new Error('TASK_NOT_FOUND');
        throw new Error('PROVIDER_EXECUTION_REQUIRES_SEPARATE_AUTHORIZATION');
      }
      const pendingRuntimeRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/agent\/runtime\/pending$/i);
      if (pendingRuntimeRoute) {
        if (request.method !== 'GET') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const project = await getProject(pendingRuntimeRoute[1]);
        const limit = Number(url.searchParams.get('limit') ?? 25), offset = Number(url.searchParams.get('offset') ?? 0);
        return sendJson(response, 200, await agentRuntime.listPendingApprovals({ projectId: project.id, limit, offset }));
      }
      const runtimeRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/agent\/runtime(?:\/([0-9a-f-]+)(?:\/(approve|reject|execute|accept|cancel|feedback|replan))?)?$/i);
      if (runtimeRoute) {
        const project = await getProject(runtimeRoute[1]);
        if (request.method === 'GET' && !runtimeRoute[2]) {
          const limit = Number(url.searchParams.get('limit') ?? 25), offset = Number(url.searchParams.get('offset') ?? 0);
          return sendJson(response, 200, await agentRuntime.listPendingApprovals({ projectId: project.id, limit, offset }));
        }
        if (request.method === 'GET' && runtimeRoute[2]) {
          const task = await agentRuntime.load(runtimeRoute[2]);
          if (!task || task.projectIdentity?.projectId !== project.id) throw new Error('AGENT_RUNTIME_NOT_FOUND');
          return sendJson(response, 200, { task });
        }
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const input = await readJsonBody(request);
        if (!runtimeRoute[2]) {
          if (!project.lastScan) throw new Error('AGENT_RUNTIME_SCAN_REQUIRED');
          const objective = typeof input.objective === 'string' ? input.objective.trim() : '';
          if (!objective) throw new Error('ENGINEERING_OBJECTIVE_REQUIRED');
          const context = await collectAssistantSourceContext(project.repositoryPath, project.lastScan, { question: objective });
          const task = await agentRuntime.startRequest({ project, objective, request: input.request ?? objective, scan: project.lastScan, context, expectedFiles: input.expectedFiles, verificationRequirements: input.verificationRequirements, verificationCommands: input.verificationCommands, acceptanceCriteria: input.acceptanceCriteria, tasks: input.tasks, risk: input.risk });
          return sendJson(response, 201, { task });
        }
        const task = await agentRuntime.load(runtimeRoute[2]);
        if (!task || task.projectIdentity?.projectId !== project.id) throw new Error('AGENT_RUNTIME_NOT_FOUND');
        if (runtimeRoute[3] === 'approve' || runtimeRoute[3] === 'execute') throw new Error('PROVIDER_EXECUTION_REQUIRES_SEPARATE_AUTHORIZATION');
        if (runtimeRoute[3] === 'reject') return sendJson(response, 200, { task: await agentRuntime.reject({ runtimeId: runtimeRoute[2], project, reason: input.reason }) });
        if (runtimeRoute[3] === 'accept') return sendJson(response, 200, { task: await agentRuntime.acceptUserTest({ runtimeId: runtimeRoute[2], evidence: input.evidence }) });
        if (runtimeRoute[3] === 'cancel') return sendJson(response, 202, { task: await agentRuntime.cancel({ runtimeId: runtimeRoute[2], reason: input.reason ?? 'user-requested' }) });
        if (runtimeRoute[3] === 'feedback') return sendJson(response, 200, { task: await agentRuntime.receiveFeedback({ runtimeId: runtimeRoute[2], project, feedback: input.feedback }) });
        if (runtimeRoute[3] === 'replan') {
          const objective = typeof input.objective === 'string' && input.objective.trim() ? input.objective.trim() : task.objective;
          const context = await collectAssistantSourceContext(project.repositoryPath, project.lastScan, { question: objective });
          return sendJson(response, 200, { task: await agentRuntime.replan({ runtimeId: runtimeRoute[2], project, objective, scan: project.lastScan, context, expectedFiles: input.expectedFiles ?? [], verificationRequirements: input.verificationRequirements ?? [], verificationCommands: input.verificationCommands ?? [], acceptanceCriteria: input.acceptanceCriteria ?? [], tasks: input.tasks, risk: input.risk }) });
        }
        throw new Error('AGENT_RUNTIME_NOT_FOUND');
      }
      const streamRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/assistant\/stream$/i);
      if (streamRoute && request.method === 'POST') {
        const project = await getProject(streamRoute[1]); const input = await readJsonBody(request); const question = typeof input.question === 'string' ? input.question.trim() : '';
        if (!question || question.length > 4000) throw new Error('QUESTION_REQUIRED');
        const mode = typeof input.mode === 'string' ? input.mode.toUpperCase() : 'ASK'; if (mode === 'IMPLEMENT') throw new Error('IMPLEMENTATION_AUTHORIZATION_REQUIRED'); if (!project.lastScan) throw new Error('SCAN_REQUIRED');
        const context = await collectAssistantSourceContext(project.repositoryPath, project.lastScan, { question }); const controller = new AbortController(); let finished = false;
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff' });
        const send = event => { if (!response.writableEnded) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`); };
        request.on('close', () => { if (!finished) controller.abort(); });
        try { await streamAssistantQuestion({ mode, question, project, scan: project.lastScan, context, provider: await currentProvider(), responseLength: (await loadAssistantSettings()).responseLength, signal: controller.signal, onEvent: send, evidence: mode === 'ASK' ? await questionEvidence(project) : null }); }
        catch (error) { send({ type: 'error', code: error.code || error.message, answer: '', diagnostics: error.diagnostics || {} }); }
        finished = true; if (!response.writableEnded) response.end(); return;
      }
      const projectRoute = url.pathname.match(/^\/api\/projects\/([0-9a-f-]+)(?:\/(scan|document|assistant))?$/i);
      if (projectRoute) {
        const project = await getProject(projectRoute[1]);
        if (request.method === 'GET' && !projectRoute[2]) return sendJson(response, 200, { project: publicProject(project) });
        if (request.method === 'GET' && projectRoute[2] === 'scan') {
          if (!project.lastScan) throw new Error('SCAN_REQUIRED');
          return sendJson(response, 200, { scan: project.lastScan });
        }
        if (request.method === 'POST' && projectRoute[2] === 'scan') {
          const scan = await scanRepository(project.repositoryPath);
          await mutateRegistry(registry => {
            const saved = registry.projects.find(item => item.id === project.id);
            if (!saved) throw new Error('PROJECT_NOT_FOUND');
            saved.lastScanAt = scan.scannedAt; saved.lastScan = scan;
            saved.scanHistory = [...(saved.scanHistory ?? []), { scannedAt: scan.scannedAt, fileCount: scan.totalFilesObserved, languageCount: scan.technologies.languages.length, warningCount: scan.warnings.length }].slice(-12);
          });
          return sendJson(response, 200, { scan });
        }
        if (request.method === 'GET' && projectRoute[2] === 'document') {
          const document = await readProjectDocument(project.repositoryPath, url.searchParams.get('path') ?? '');
          return sendJson(response, 200, document);
        }
        if (request.method === 'POST' && projectRoute[2] === 'assistant') {
          const input = await readJsonBody(request), question = typeof input.question === 'string' ? input.question.trim() : '';
          if (!question || question.length > 4000) throw new Error('QUESTION_REQUIRED');
          const mode = typeof input.mode === 'string' ? input.mode.toUpperCase() : 'ASK';
          if (mode === 'IMPLEMENT') throw new Error('IMPLEMENTATION_AUTHORIZATION_REQUIRED');
          if (!project.lastScan) throw new Error('SCAN_REQUIRED');
          const context = await collectAssistantSourceContext(project.repositoryPath, project.lastScan, { question });
          const result = await answerProjectQuestion({ mode, question, project, scan: project.lastScan, context, provider: await currentProvider(), responseLength: (await loadAssistantSettings()).responseLength, evidence: mode === 'ASK' ? await questionEvidence(project) : null });
          return sendJson(response, 200, result);
        }
      }
      if (request.method === 'GET' && url.pathname.startsWith('/assets/')) {
        const name = path.basename(url.pathname);
        if (!['app.js', 'workhub-model.mjs', 'styles.css', 'brand-mark.svg', 'favicon.svg', 'owner-bootstrap.js'].includes(name)) return sendJson(response, 404, { error: 'NOT_FOUND' });
        const content = await fs.readFile(path.join(publicDirectory, name));
        const contentType = name.endsWith('.css') ? 'text/css; charset=utf-8' : name.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript; charset=utf-8';
        response.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
        return response.end(content);
      }
      if (request.method === 'GET' && url.pathname === '/') {
        const html = await fs.readFile(path.join(publicDirectory, 'index.html'));
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        return response.end(html);
      }
      // Query parameters are ignored for this static page; they do not alter the
      // authentication or authorization checks performed by its API endpoints.
      if (request.method === 'GET' && url.pathname === '/owner-bootstrap') {
        const html = await fs.readFile(path.join(publicDirectory, 'owner-bootstrap.html'));
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        return response.end(html);
      }
      return sendJson(response, 404, { error: 'NOT_FOUND' });
    } catch (error) {
      const [status, message, requestCode] = requestError(error);
      const code = error instanceof AssistantError ? error.code : requestCode;
      return sendJson(response, error instanceof AssistantError ? error.status : status, {
        error: message, code: error instanceof AssistantError ? error.code : code,
        ...(error instanceof AssistantError && error.diagnostics ? { diagnostics: error.diagnostics } : {}),
        ...(code === 'IMPLEMENTATION_AUTHORIZATION_REQUIRED' ? { diagnostics: { changesApplied: false, authorizationRequired: true } } : {}),
      });
    }
  });
  server.once('listening', () => { void recoverVerification(); });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4173);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT_INVALID');
  const githubOptions = {
    clientId: process.env.EC_GITHUB_OAUTH_CLIENT_ID,
    clientSecret: process.env.EC_GITHUB_OAUTH_CLIENT_SECRET,
    redirectUri: process.env.EC_GITHUB_OAUTH_REDIRECT_URI,
  };
  // Workspace subprocesses inherit process.env in existing execution paths.
  delete process.env.EC_GITHUB_OAUTH_CLIENT_SECRET;
  const server = createWorkspaceServer({
    githubOAuth: Object.values(githubOptions).some(value => value !== undefined) ? githubOptions : undefined,
  });
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    process.stdout.write(`EC ArchAItect Workspace running at http://127.0.0.1:${address.port}\n`);
    process.stdout.write(`Project data: ${process.env.AIDF_DATA_DIR || path.join(process.env.HOME ?? '', '.ec-archaitech', 'data')}\n`);
  });
}
