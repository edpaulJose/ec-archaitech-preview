import crypto from 'node:crypto';
import { PROVENANCE } from './platform-contracts.mjs';

export const ROLE_CONTRACT_SCHEMA = 'EC-ARCHAITECT-AGENT-ROLE-CONTRACT-V1';
export const HANDOFF_SCHEMA = 'EC-ARCHAITECT-AGENT-HANDOFF-V1';
export const CONFLICT_SCHEMA = 'EC-ARCHAITECT-AGENT-CONFLICT-V1';
export const ROLE_CONTRACT_VERSION = '1.0.0';
export const AGENT_ROLES = Object.freeze(['architect', 'product-owner', 'planner', 'developer']);
export const ROLE_STATUSES = Object.freeze(['PROPOSED', 'READY', 'BLOCKED', 'FAILED', 'COMPLETED', 'UNVERIFIED']);

const ROLE_AUTHORITY = Object.freeze({
  architect: { advisory: true, mayApprove: false, mayAuthorize: false, mayExecute: false, mayVerify: false, mayMutateRepository: false },
  'product-owner': { advisory: true, mayApprove: false, mayAuthorize: false, mayExecute: false, mayVerify: false, mayMutateRepository: false },
  planner: { advisory: true, mayApprove: false, mayAuthorize: false, mayExecute: false, mayVerify: false, mayMutateRepository: false },
  developer: { advisory: false, mayApprove: false, mayAuthorize: false, mayExecute: true, mayVerify: false, mayMutateRepository: false },
});
const ROLE_HANDOFFS = new Set(['product-owner->architect', 'architect->planner', 'planner->developer', 'developer->architect', 'developer->product-owner', 'developer->planner', 'architect->human', 'product-owner->human', 'planner->human', 'developer->human']);

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function digest(value) { return crypto.createHash('sha256').update(canonical(value)).digest('hex'); }
function nonempty(value, code) { if (typeof value !== 'string' || !value.trim()) throw new Error(code); return value.trim(); }
function list(value, code) { if (!Array.isArray(value)) throw new Error(code); return [...new Set(value.map(String).filter(Boolean))].sort(); }
function bindings({ projectIdentity, runtimeId = null, sessionIdentity = null, taskIdentity = null } = {}) {
  if (!projectIdentity?.identityDigest) throw new Error('ROLE_PROJECT_IDENTITY_REQUIRED');
  for (const item of [sessionIdentity, taskIdentity]) if (item && item.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('ROLE_PROJECT_BINDING_MISMATCH');
  return { projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, runtimeId: runtimeId == null ? null : nonempty(String(runtimeId), 'ROLE_RUNTIME_ID_INVALID'), sessionIdentityDigest: sessionIdentity?.identityDigest ?? null, taskIdentityDigest: taskIdentity?.identityDigest ?? null };
}

export function roleAuthority(role) {
  if (!AGENT_ROLES.includes(role)) throw new Error('ROLE_INVALID');
  return { ...ROLE_AUTHORITY[role] };
}

export function createRoleContract({ role, agentId, projectIdentity, runtimeId = null, sessionIdentity = null, taskIdentity = null, inputSchema = `${role}-input-v1`, outputSchema = `${role}-output-v1` } = {}) {
  if (!AGENT_ROLES.includes(role)) throw new Error('ROLE_INVALID');
  const body = { schema: ROLE_CONTRACT_SCHEMA, version: ROLE_CONTRACT_VERSION, role, agentId: nonempty(agentId, 'ROLE_AGENT_ID_REQUIRED'), bindings: bindings({ projectIdentity, runtimeId, sessionIdentity, taskIdentity }), inputSchema: nonempty(inputSchema, 'ROLE_INPUT_SCHEMA_REQUIRED'), outputSchema: nonempty(outputSchema, 'ROLE_OUTPUT_SCHEMA_REQUIRED'), authority: roleAuthority(role) };
  return Object.freeze({ ...body, contractId: digest(body) });
}

export function validateRoleContract(contract, expected = {}) {
  if (!contract || contract.schema !== ROLE_CONTRACT_SCHEMA || contract.version !== ROLE_CONTRACT_VERSION || !AGENT_ROLES.includes(contract.role)) throw new Error('ROLE_CONTRACT_INVALID');
  if (contract.contractId !== digest({ schema: contract.schema, version: contract.version, role: contract.role, agentId: contract.agentId, bindings: contract.bindings, inputSchema: contract.inputSchema, outputSchema: contract.outputSchema, authority: contract.authority })) throw new Error('ROLE_CONTRACT_DIGEST_MISMATCH');
  if (expected.projectIdentityDigest && contract.bindings.projectIdentityDigest !== expected.projectIdentityDigest) throw new Error('ROLE_PROJECT_BINDING_MISMATCH');
  if (expected.role && contract.role !== expected.role) throw new Error('ROLE_CONTRACT_ROLE_MISMATCH');
  return contract;
}

export function validateRoleInput({ contract, input } = {}) {
  validateRoleContract(contract);
  if (!input || input.schema !== contract.inputSchema) throw new Error('ROLE_INPUT_SCHEMA_INVALID');
  if (input.projectIdentityDigest !== contract.bindings.projectIdentityDigest || input.projectId !== contract.bindings.projectId) throw new Error('ROLE_INPUT_PROJECT_MISMATCH');
  if (contract.bindings.runtimeId && input.runtimeId !== contract.bindings.runtimeId) throw new Error('ROLE_INPUT_RUNTIME_MISMATCH');
  if (contract.bindings.taskIdentityDigest && input.taskIdentityDigest !== contract.bindings.taskIdentityDigest) throw new Error('ROLE_INPUT_TASK_MISMATCH');
  if (!input.payload || typeof input.payload !== 'object') throw new Error('ROLE_INPUT_PAYLOAD_INVALID');
  return input;
}

export function createRoleInput({ contract, payload, evidence = [], memoryReferences = [], status = 'READY' } = {}) {
  validateRoleContract(contract); if (!ROLE_STATUSES.includes(status)) throw new Error('ROLE_STATUS_INVALID');
  return { schema: contract.inputSchema, version: 1, projectId: contract.bindings.projectId, projectIdentityDigest: contract.bindings.projectIdentityDigest, runtimeId: contract.bindings.runtimeId, sessionIdentityDigest: contract.bindings.sessionIdentityDigest, taskIdentityDigest: contract.bindings.taskIdentityDigest, payload: payload && typeof payload === 'object' ? payload : (() => { throw new Error('ROLE_INPUT_PAYLOAD_INVALID'); })(), evidence: list(evidence, 'ROLE_INPUT_EVIDENCE_INVALID'), memoryReferences: list(memoryReferences, 'ROLE_INPUT_MEMORY_INVALID'), status };
}

export function createRoleOutput({ contract, output, claims = [], evidence = [], status = 'PROPOSED', planDigest = null, verificationRequestId = null, proposalId = null, taskId = null, taskIdentityDigest = null, requestId = null, inputIdentity = null } = {}) {
  validateRoleContract(contract); if (!ROLE_STATUSES.includes(status)) throw new Error('ROLE_STATUS_INVALID');
  if (!output || typeof output !== 'object') throw new Error('ROLE_OUTPUT_PAYLOAD_INVALID');
  const normalizedClaims = claims.map(claim => { if (!claim?.id || !PROVENANCE.includes(claim.provenance)) throw new Error('ROLE_OUTPUT_CLAIM_INVALID'); if (['observed', 'inferred'].includes(claim.provenance) && (claim.evidence ?? evidence).length === 0) throw new Error('ROLE_OUTPUT_EVIDENCE_REQUIRED'); return { id: String(claim.id), description: nonempty(claim.description, 'ROLE_OUTPUT_CLAIM_INVALID'), provenance: claim.provenance, evidence: list(claim.evidence ?? evidence, 'ROLE_OUTPUT_EVIDENCE_INVALID'), confidence: String(claim.confidence ?? 'unknown'), missingInformation: list(claim.missingInformation ?? [], 'ROLE_OUTPUT_MISSING_INFORMATION_INVALID') }; });
  const body = { schema: contract.outputSchema, version: 1, role: contract.role, agentId: contract.agentId, projectId: contract.bindings.projectId, projectIdentityDigest: contract.bindings.projectIdentityDigest, runtimeId: contract.bindings.runtimeId, sessionIdentityDigest: contract.bindings.sessionIdentityDigest, taskId: taskId == null ? null : String(taskId), taskIdentityDigest: taskIdentityDigest ?? contract.bindings.taskIdentityDigest, proposalId: proposalId == null ? null : String(proposalId), requestId: requestId == null ? null : String(requestId), inputIdentity: inputIdentity == null ? null : String(inputIdentity), status, output, claims: normalizedClaims, evidence: list(evidence, 'ROLE_OUTPUT_EVIDENCE_INVALID'), planDigest: planDigest == null ? null : String(planDigest), verificationRequestId: verificationRequestId == null ? null : String(verificationRequestId), authority: roleAuthority(contract.role) };
  if (contract.role === 'developer' && output.verified === true) throw new Error('ROLE_DEVELOPER_CANNOT_SELF_VERIFY');
  return Object.freeze({ ...body, outputId: digest(body) });
}

export function validateRoleOutput({ contract, output } = {}) {
  validateRoleContract(contract); if (!output || output.schema !== contract.outputSchema) throw new Error('ROLE_OUTPUT_INVALID');
  if (output.projectIdentityDigest !== contract.bindings.projectIdentityDigest || output.projectId !== contract.bindings.projectId || output.role !== contract.role || output.agentId !== contract.agentId) throw new Error('ROLE_OUTPUT_BINDING_MISMATCH');
  if (output.outputId !== digest(Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'outputId')))) throw new Error('ROLE_OUTPUT_INVALID');
  if (!ROLE_STATUSES.includes(output.status) || !output.authority || JSON.stringify(output.authority) !== JSON.stringify(roleAuthority(contract.role))) throw new Error('ROLE_OUTPUT_AUTHORITY_INVALID');
  if (!Array.isArray(output.claims) || !Array.isArray(output.evidence)) throw new Error('ROLE_OUTPUT_ENVELOPE_INVALID');
  if (contract.role === 'developer' && output.output?.verified === true) throw new Error('ROLE_DEVELOPER_CANNOT_SELF_VERIFY');
  for (const claim of output.claims) { if (!claim?.id || !claim.description || !PROVENANCE.includes(claim.provenance) || !Array.isArray(claim.evidence)) throw new Error('ROLE_OUTPUT_CLAIM_INVALID'); if (['observed', 'inferred'].includes(claim.provenance) && claim.evidence.length === 0) throw new Error('ROLE_OUTPUT_EVIDENCE_REQUIRED'); }
  return output;
}

export function createHandoff({ sourceContract, destinationRole, output, handoffType = 'RECOMMENDATION', lifecycleState = 'PROPOSED' } = {}) {
  validateRoleContract(sourceContract); if (!AGENT_ROLES.includes(destinationRole) && destinationRole !== 'human') throw new Error('HANDOFF_DESTINATION_INVALID'); validateRoleOutput({ contract: sourceContract, output });
  const route = `${sourceContract.role}->${destinationRole}`; if (!ROLE_HANDOFFS.has(route)) throw new Error('HANDOFF_ROUTE_INVALID');
  const body = { schema: HANDOFF_SCHEMA, version: 1, handoffType, route, sourceRole: sourceContract.role, destinationRole, sourceAgentId: sourceContract.agentId, sourceOutputId: output.outputId, ...sourceContract.bindings, lifecycleState, createdAt: new Date().toISOString() };
  return Object.freeze({ ...body, handoffId: digest(body) });
}

export function validateHandoff({ handoff, output, projectIdentityDigest, sourceRole = null, destinationRole = null } = {}) {
  if (!handoff || handoff.schema !== HANDOFF_SCHEMA || !handoff.handoffId || handoff.handoffId !== digest(Object.fromEntries(Object.entries(handoff).filter(([key]) => key !== 'handoffId')))) throw new Error('HANDOFF_INVALID');
  if (projectIdentityDigest && handoff.projectIdentityDigest !== projectIdentityDigest) throw new Error('HANDOFF_PROJECT_MISMATCH');
  if (sourceRole && handoff.sourceRole !== sourceRole || destinationRole && handoff.destinationRole !== destinationRole) throw new Error('HANDOFF_ROUTE_INVALID');
  if (output && output.outputId !== handoff.sourceOutputId) throw new Error('HANDOFF_OUTPUT_MISMATCH');
  return handoff;
}

export function createConflict({ projectIdentity, runtimeId = null, taskIdentity = null, subject, positions = [], resolution = 'HUMAN_REVIEW_REQUIRED' } = {}) {
  if (!Array.isArray(positions) || positions.length < 2) throw new Error('ROLE_CONFLICT_POSITIONS_REQUIRED');
  const normalized = positions.map(position => ({ role: nonempty(position.role, 'ROLE_CONFLICT_ROLE_REQUIRED'), outputId: nonempty(position.outputId, 'ROLE_CONFLICT_OUTPUT_REQUIRED'), conclusion: nonempty(position.conclusion, 'ROLE_CONFLICT_CONCLUSION_REQUIRED'), evidence: list(position.evidence ?? [], 'ROLE_CONFLICT_EVIDENCE_INVALID'), provenance: PROVENANCE.includes(position.provenance) ? position.provenance : (() => { throw new Error('ROLE_CONFLICT_PROVENANCE_INVALID'); })() }));
  const body = { schema: CONFLICT_SCHEMA, version: 1, projectId: projectIdentity?.projectId, projectIdentityDigest: projectIdentity?.identityDigest, runtimeId, taskIdentityDigest: taskIdentity?.identityDigest ?? null, subject: nonempty(subject, 'ROLE_CONFLICT_SUBJECT_REQUIRED'), positions: normalized, resolution, resolutionAuthority: 'human-project-owner' };
  bindings({ projectIdentity, runtimeId, taskIdentity });
  return Object.freeze({ ...body, conflictId: digest(body) });
}

export const roleContractPolicy = Object.freeze({ schema: ROLE_CONTRACT_SCHEMA, version: ROLE_CONTRACT_VERSION, roles: AGENT_ROLES, handoffRoutes: [...ROLE_HANDOFFS].sort(), authority: ROLE_AUTHORITY, selfVerification: 'forbidden', autonomousApproval: false, autonomousQuorum: false });
