import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ProviderQualificationError } from './provider-qualification.mjs';

const SCHEMA = 'EC-ARCHAITECT-EXECUTION-COORDINATION-V1';
const now = () => new Date().toISOString();
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}` : JSON.stringify(value);
const digest = value => crypto.createHash('sha256').update(stable(value)).digest('hex');
const identity = project => { const projectIdentityDigest = project?.identityDigest ?? project?.projectIdentityDigest; if (!project?.projectId || !projectIdentityDigest) throw new Error('EXECUTION_COORDINATOR_PROJECT_REQUIRED'); return { projectId: String(project.projectId), projectIdentityDigest: String(projectIdentityDigest) }; };
const bodyDigest = record => digest(Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'integrityDigest')));
const safePath = value => { const text = String(value ?? ''); if (!text || text.startsWith('/') || text.includes('\\') || text.split('/').includes('..')) throw new Error('EXECUTION_COORDINATOR_SCOPE_INVALID'); return text; };

export function createExecutionRequest({ projectIdentity, workflowId, taskId, planDigest, workspace, approvedFileScope = [], verificationRequirements = [], commands = [] } = {}) {
  const project = identity(projectIdentity);
  if (!workflowId || !taskId || !/^[a-f0-9]{64}$/i.test(String(planDigest))) throw new Error('EXECUTION_COORDINATOR_BINDING_REQUIRED');
  if (!workspace?.workspaceId || workspace.projectId !== project.projectId || workspace.projectIdentityDigest !== project.projectIdentityDigest || workspace.status !== 'ACTIVE') throw new Error('EXECUTION_COORDINATOR_WORKSPACE_INVALID');
  const scope = [...new Set(approvedFileScope.map(safePath))].sort();
  const allowedCommands = commands.map(command => { const value = String(command); if (!/^(npm|pnpm|yarn|node)\s+/.test(value)) throw new Error('EXECUTION_COORDINATOR_COMMAND_NOT_ALLOWLISTED'); return value; }).sort();
  const at = now(); const record = { schema: SCHEMA, version: 1, ...project, requestId: crypto.randomUUID(), workflowId: String(workflowId), taskId: String(taskId), planDigest: String(planDigest), workspaceId: String(workspace.workspaceId), approvedFileScope: scope, verificationRequirements: [...new Set(verificationRequirements.map(String))].sort(), commands: allowedCommands, status: 'READY_FOR_PROVIDER', executionAuthorization: 'not-granted', providerExecution: 'disabled', targetRepositoryWrites: 'not-authorized', evidence: [], history: [{ event: 'REQUEST_CREATED', at, actor: 'coordinator' }], createdAt: at, updatedAt: at };
  record.integrityDigest = bodyDigest(record); return record;
}

export function validateExecutionRequest(record, projectIdentity) {
  const project = identity(projectIdentity);
  if (!record || record.schema !== SCHEMA || record.version !== 1 || record.projectId !== project.projectId || record.projectIdentityDigest !== project.projectIdentityDigest || !record.requestId || record.executionAuthorization !== 'not-granted' || record.providerExecution !== 'disabled' || record.targetRepositoryWrites !== 'not-authorized' || record.integrityDigest !== bodyDigest(record)) throw new Error('EXECUTION_COORDINATOR_INTEGRITY_INVALID');
  return record;
}

export function recordObservedEvidence(record, { changedFiles = [], commandResults = [], verification = [] } = {}, projectIdentity) {
  validateExecutionRequest(record, projectIdentity);
  const scope = new Set(record.approvedFileScope); const changed = [...new Set(changedFiles.map(safePath))].sort(); if (changed.some(file => !scope.has(file))) throw new Error('EXECUTION_COORDINATOR_SCOPE_VIOLATION');
  if (!Array.isArray(commandResults) || commandResults.some(item => !item || typeof item.exitCode !== 'number')) throw new Error('EXECUTION_COORDINATOR_EVIDENCE_INVALID');
  // This API has no authoritative process/verification collector. A caller's
  // output, labels, hashes or successful exit claim cannot establish observation.
  // Retain the compatibility entrypoint, but publish nothing and mutate nothing.
  throw new Error('EXECUTION_COORDINATOR_COLLECTOR_UNAVAILABLE');
}

export function assessExecutionEvidence(record) {
  return (record?.evidence ?? []).map(item => ({ evidenceId: item.evidenceId ?? null,
    claimedProvenance: item.provenance ?? 'unverified',
    assurance: item.provenance === 'independently-observed' ? 'HISTORICAL_UNQUALIFIED' : 'REPORTED_UNVERIFIED',
    trusted: false, verificationStatus: 'UNVERIFIED', runtimeAuthority: 'NONE' }));
}

export function assertProviderExecutionUnavailable(provider = null) { if (!provider?.executionAuthorization || provider.executionAuthorization !== 'granted') throw new ProviderQualificationError('EXECUTION_COORDINATOR_PROVIDER_AUTH_REQUIRED'); if (typeof provider.execute !== 'function') throw new ProviderQualificationError('EXECUTION_COORDINATOR_PROVIDER_EXECUTOR_UNAVAILABLE'); throw new ProviderQualificationError('EXECUTION_COORDINATOR_PROVIDER_EXECUTION_NOT_ENABLED'); }

async function atomicWrite(file, value) { await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const temp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`; const handle = await fs.open(temp, 'wx', 0o600); try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); } await fs.rename(temp, file); }

export class ExecutionCoordinatorStore {
  constructor(dataDirectory, projectIdentity) { if (!dataDirectory) throw new Error('EXECUTION_COORDINATOR_INPUT_INVALID'); this.dataDirectory = dataDirectory; this.projectIdentity = identity(projectIdentity); }
  #file(id) { return path.join(this.dataDirectory, 'execution-coordination', this.projectIdentity.projectId, `${id}.json`); }
  async create(record) { validateExecutionRequest(record, this.projectIdentity); const file = this.#file(record.requestId); try { return { duplicate: true, request: await this.get(record.requestId) }; } catch (error) { if (error.code !== 'ENOENT' && error.message !== 'EXECUTION_COORDINATOR_NOT_FOUND') throw error; } await atomicWrite(file, record); return { duplicate: false, request: record }; }
  async get(id) { try { return validateExecutionRequest(JSON.parse(await fs.readFile(this.#file(id), 'utf8')), this.projectIdentity); } catch (error) { if (error.code === 'ENOENT') throw Object.assign(new Error('EXECUTION_COORDINATOR_NOT_FOUND'), { code: 'EXECUTION_COORDINATOR_NOT_FOUND' }); if (error instanceof SyntaxError) throw new Error('EXECUTION_COORDINATOR_PERSISTENCE_INVALID'); throw error; } }
}

export const executionCoordinatorPolicy = Object.freeze({ providerExecution: 'separately-authorized', developerExecution: 'separately-authorized', targetRepositoryWrites: 'not-authorized', evidenceAuthority: 'unavailable-without-authoritative-collector', unsupportedProvider: 'fail-closed' });
