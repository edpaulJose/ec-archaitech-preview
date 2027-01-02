import path from 'node:path';
import { authorizationDigest } from './authorization-repository.mjs';
import { PLAN_ENVELOPE_V2, validatePlan } from '../engineering-plan-approval.mjs';
import { scopeDigest } from './approval-lifecycle.mjs';
import { validateAuthorizationRequest } from './authorization-validator.mjs';

export const GRANT_INTENT_SCHEMA = 'EC-ARCHAITECT-EXECUTION-GRANT-V1';
export const GRANT_INTENT_FIELDS = Object.freeze([
  'provider', 'repository', 'workspace', 'plan', 'request', 'filesystem', 'network', 'operations', 'limits', 'expiresAt',
]);

export class GrantConfirmationError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const invalid = () => { throw new GrantConfirmationError('GRANT_INTENT_INVALID'); };

export function exactFields(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) invalid();
  return value;
}

const nonempty = value => typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
  !/[\x00-\x1f\x7f]/u.test(value) && value.isWellFormed();
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const absolute = value => nonempty(value) && path.isAbsolute(value) && path.normalize(value) === value;
const relative = value => nonempty(value) && value === value.normalize('NFC') &&
  value.split('/').every(part => part && !['.', '..', '.git'].includes(part.toLowerCase()) &&
    !/[\\:]/.test(part) && !/[ .]$/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
const positive = value => Number.isSafeInteger(value) && value > 0;

function rules(value, specification) {
  exactFields(value, Object.keys(specification));
  for (const [key, check] of Object.entries(specification)) if (!check(value[key])) invalid();
}

function validatedSet(array, validate, key = item => item) {
  if (!Array.isArray(array) || array.length > 128) invalid();
  const byKey = new Map();
  for (const value of array) {
    validate(value);
    const name = key(value);
    if (byKey.has(name)) invalid();
    byKey.set(name, value);
  }
  return [...byKey.keys()].sort().map(name => byKey.get(name));
}

function paths(values) {
  return validatedSet(values, value => { if (!relative(value)) invalid(); }, value => value.toLowerCase());
}

export function parseGrantIntent(input) {
  exactFields(input, GRANT_INTENT_FIELDS);
  rules(input.provider, { providerId: value => value === 'codex', qualificationId: id, qualificationDigest: digest,
    executableSha256: digest, version: nonempty, platformProfileDigest: digest });
  rules(input.repository, { repositoryIdentity: nonempty, canonicalRoot: absolute, rootInstanceId: nonempty,
    baselineHead: value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value), sourceSnapshotDigest: digest });
  rules(input.workspace, { workspaceId: id, workspaceIdentityDigest: digest, canonicalRoot: absolute,
    rootInstanceId: nonempty, policyDigest: digest, cleanupReceiptId: id });
  rules(input.plan, { planId: id, revision: positive, planDigest: digest });
  rules(input.request, { requestId: id, requestDigest: digest, workflowId: id, taskId: id, taskIdentityDigest: digest,
    taskSpecDigest: digest, scheduleId: id });
  exactFields(input.filesystem, ['readPaths', 'writePaths', 'excludedPaths', 'runtimeReadProfileDigest']);
  const readPaths = paths(input.filesystem.readPaths);
  const writePaths = paths(input.filesystem.writePaths);
  const excludedPaths = paths(input.filesystem.excludedPaths);
  if (!digest(input.filesystem.runtimeReadProfileDigest)) invalid();
  const excluded = candidate => excludedPaths.some(file => {
    const prefix = file.toLowerCase();
    const target = candidate.toLowerCase();
    return target === prefix || target.startsWith(prefix + '/');
  });
  if (writePaths.some(excluded) || readPaths.some(excluded)) invalid();
  exactFields(input.network, ['toolMode', 'toolAllowlist', 'modelAllowlist', 'transportProfileDigest']);
  if (input.network.toolMode !== 'DENY' || !Array.isArray(input.network.toolAllowlist) ||
      input.network.toolAllowlist.length || !digest(input.network.transportProfileDigest)) invalid();
  const modelAllowlist = validatedSet(input.network.modelAllowlist, endpoint => {
    rules(endpoint, { scheme: value => value === 'https', host: value => typeof value === 'string' &&
      value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value),
    port: value => positive(value) && value <= 65535 });
  }, endpoint => `${endpoint.scheme}://${endpoint.host}:${endpoint.port}`);
  if (!modelAllowlist.length) invalid();
  exactFields(input.operations, ['allowedCommands', 'promptDigest']);
  if (!digest(input.operations.promptDigest)) invalid();
  const allowedCommands = validatedSet(input.operations.allowedCommands, command => {
    rules(command, { executable: absolute, executableSha256: digest,
      argv: value => Array.isArray(value) && value.length <= 128 && value.every(nonempty) });
  }, authorizationDigest);
  rules(input.limits, { wallMs: positive, cpuMs: positive, memoryBytes: positive, maxProcesses: positive,
    maxOutputBytes: positive, maxWriteBytes: positive, maxProviderCostMinor: positive,
    costCurrency: value => typeof value === 'string' && /^[A-Z]{3}$/.test(value) });
  const expires = Date.parse(input.expiresAt);
  if (typeof input.expiresAt !== 'string' || !Number.isFinite(expires) ||
      new Date(expires).toISOString() !== input.expiresAt) invalid();
  return { ...input, filesystem: { ...input.filesystem, readPaths, writePaths, excludedPaths },
    network: { ...input.network, modelAllowlist }, operations: { ...input.operations, allowedCommands } };
}

// Project a bound SA-01 record back onto its original review fields so
// issuance and preflight share the same strict path, limit and network policy.
export function parseBoundGrantIntent(intent) {
  const input = Object.fromEntries(GRANT_INTENT_FIELDS.map(field => [field, intent?.[field]]));
  input.plan = { planId: intent?.plan?.planId, revision: intent?.plan?.revision, planDigest: intent?.plan?.planDigest };
  return parseGrantIntent(input);
}

export function bindGrantIntent({ candidate, binding, current, plan, approver, grantId, confirmationId }) {
  const { repository, request } = candidate;
  if (repository.repositoryIdentity !== binding.repositoryIdentity || repository.canonicalRoot !== binding.repositoryRoot) {
    throw new GrantConfirmationError('GRANT_REPOSITORY_MISMATCH', 409);
  }
  if (!plan || plan.planId !== candidate.plan.planId || plan.planStatus !== 'proposed' ||
      plan.planRevision !== candidate.plan.revision || plan.planDigest !== candidate.plan.planDigest) {
    throw new GrantConfirmationError('GRANT_PLAN_UNAVAILABLE', 409);
  }
  try {
    validatePlan(plan, { projectId: binding.projectId, projectIdentityDigest: binding.projectIdentityDigest,
      repositoryRoot: binding.repositoryRoot });
    validateAuthorizationRequest({
      context: { ...binding, canonicalRepositoryRoot: binding.repositoryRoot, sessionIdentityDigest: approver.sessionIdentityDigest },
      plan, expectedPlanRevision: candidate.plan.revision, expectedPlanDigest: candidate.plan.planDigest,
    });
  } catch {
    throw new GrantConfirmationError('GRANT_PLAN_UNAVAILABLE', 409);
  }
  // The registered V2 envelope describes a planning-only confirmation contract.
  // Its OWNER approval does not confer provider or execution authority.
  if (plan.schema === PLAN_ENVELOPE_V2) {
    throw new GrantConfirmationError('GRANT_EXECUTION_EXCLUDED', 409);
  }
  const { files, tasks } = plan.authorizedImplementationScope;
  if (!files.length || !plan.authorizedImplementationScope.verificationCommands.length ||
      plan.explicitExclusions.some(item => /\b(?:provider|codex|developer|coding.agent) execution\b|\bexecution grants?\b/i.test(item)) ||
      !tasks.includes(request.taskId) || !plan.tasks.some(task => task.id === request.taskId) ||
      candidate.filesystem.writePaths.some(file => !files.includes(file))) {
    throw new GrantConfirmationError('GRANT_SCOPE_MISMATCH', 409);
  }
  const approved = Object.values(current.state?.approvals ?? {}).find(record =>
    record.status === 'ACTIVE' && record.decision === 'APPROVED' && record.planId === plan.planId &&
    record.planRevision === plan.planRevision && record.planDigest === plan.planDigest &&
    record.projectId === binding.projectId && record.projectIdentityDigest === binding.projectIdentityDigest &&
    record.canonicalRepositoryRoot === binding.repositoryRoot &&
    record.scopeDigest === scopeDigest(plan.authorizedImplementationScope) &&
    authorizationDigest(record.authorizedImplementationScope) === authorizationDigest(plan.authorizedImplementationScope) &&
    authorizationDigest(record.explicitExclusions) === authorizationDigest(plan.explicitExclusions));
  const event = approved && current.events.find(item => item.command.type === 'approval-decision' &&
    item.command.payload.record?.approvalId === approved.approvalId &&
    item.command.payload.record?.decision === 'APPROVED');
  if (!event) throw new GrantConfirmationError('GRANT_PLAN_APPROVAL_REQUIRED', 409);

  return {
    ...candidate, schema: GRANT_INTENT_SCHEMA, grantId, purpose: 'ONE_TIME_CODEX_QUALIFICATION', maxUses: 1,
    project: { installationId: binding.installationId, projectId: binding.projectId,
      projectIdentityDigest: binding.projectIdentityDigest },
    approver: { ...approver, confirmationId },
    plan: { ...candidate.plan, approvalId: approved.approvalId, approvalEventId: event.eventId,
      approvedScopeDigest: approved.scopeDigest },
    evidencePolicy: { appendOnlyAudit: true, independentObservation: true, boundedRedactedDiagnostics: true, cleanupRequired: true },
  };
}
