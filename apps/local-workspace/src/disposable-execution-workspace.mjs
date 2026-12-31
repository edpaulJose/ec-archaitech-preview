import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

const LEGACY_SCHEMA = 'EC-ARCHAITECT-DISPOSABLE-EXECUTION-WORKSPACE-V1';
const SCHEMA = 'EC-ARCHAITECT-DISPOSABLE-EXECUTION-WORKSPACE-V2';
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const legacyDigest = value => crypto.createHash('sha256').update(JSON.stringify(value, Object.keys(value).sort())).digest('hex');
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function requireId(id) { if (typeof id !== 'string' || !ID.test(id) || id === '.' || id === '..') throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_ID_INVALID'); return id; }
const binding = identity => { const root = identity?.repositoryRoot ?? identity?.canonicalRepositoryRoot; const identityDigest = identity?.identityDigest ?? identity?.projectIdentityDigest; if (!identity?.projectId || !root || !identityDigest) throw new Error('EXECUTION_WORKSPACE_PROJECT_REQUIRED'); return { projectId: String(identity.projectId), projectIdentityDigest: String(identityDigest), canonicalRepositoryRoot: String(root) }; };
const bodyDigest = record => digest(Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'integrityDigest')));
const now = () => new Date().toISOString();
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const safeRelative = value => typeof value === 'string' && value.length > 0 && !value.startsWith('/') &&
  !value.includes('\\') && !value.includes('\0') && !value.split('/').some(part => !part || part === '.' || part === '..' || part === '.git');

function validateAdmissionBinding(value) {
  if (value == null) return null;
  const fields = ['planId', 'planRevision', 'planDigest', 'taskId', 'sourceRevision',
    'approvedFileScope', 'verificationRequirements', 'providerId'];
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== fields.length ||
      fields.some(field => !Object.hasOwn(value, field)) || typeof value.planId !== 'string' || !value.planId ||
      !Number.isSafeInteger(value.planRevision) || value.planRevision < 1 || !SHA.test(value.planDigest) ||
      typeof value.taskId !== 'string' || !value.taskId || !SHA.test(value.sourceRevision) ||
      value.providerId !== 'codex' || !Array.isArray(value.approvedFileScope) || !value.approvedFileScope.length ||
      !value.approvedFileScope.every(safeRelative) || new Set(value.approvedFileScope).size !== value.approvedFileScope.length ||
      !Array.isArray(value.verificationRequirements) || !value.verificationRequirements.length ||
      !value.verificationRequirements.every(item => typeof item === 'string' && item.trim())) {
    throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_ADMISSION_BINDING_INVALID');
  }
  return Object.freeze({ ...value, approvedFileScope: [...value.approvedFileScope].sort(),
    verificationRequirements: [...value.verificationRequirements].sort() });
}

export class DisposableWorkspaceError extends Error { constructor(code) { super(code); this.code = code; } }

function policyDigest(policy) { return digest(policy); }
function validate(record, identity, expectedRoot, workspaceId) {
  const expected = binding(identity);
  if (!record || ![SCHEMA, LEGACY_SCHEMA].includes(record.schema) || record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || record.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_IDENTITY_INVALID');
  const { integrityDigest, ...body } = record;
  if (record.workspaceId !== workspaceId || record.workspaceRoot !== expectedRoot ||
      integrityDigest !== (record.schema === LEGACY_SCHEMA ? legacyDigest(body) : bodyDigest(record))) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_INTEGRITY_INVALID');
  if (!record.policy || record.policy.projectIdentityDigest !== expected.projectIdentityDigest || record.policyDigest !== policyDigest(record.policy)) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_POLICY_INVALID');
  if (!['CREATED', 'ACTIVE', 'CLEANUP_PENDING', 'CLEANED', 'RECOVERY_REQUIRED', 'BLOCKED'].includes(record.status)) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_STATE_INVALID');
  if (record.schema === LEGACY_SCHEMA) return { ...record, integrityQualification: 'HISTORICAL_UNQUALIFIED' };
  if (record.integrityVersion !== 2 || record.ownerUid !== process.getuid?.() || !/^\d+:\d+$/.test(record.rootInstanceId)) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_INTEGRITY_INVALID');
  validateAdmissionBinding(record.admissionBinding);
  return record;
}

async function atomicWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const temp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`; const handle = await fs.open(temp, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temp, file); try { await fs.chmod(file, 0o600); } catch {};
}

export function createWorkspacePolicy({ projectIdentity, providerQualificationId = null, filesystem = 'workspace-only', network = 'deny', process = 'provider-native', secrets = 'deny', maxRuntimeMs = 300_000 } = {}) {
  const expected = binding(projectIdentity); if (!['workspace-only'].includes(filesystem) || !['deny', 'provider-native'].includes(network) || process !== 'provider-native' || secrets !== 'deny' || !Number.isSafeInteger(maxRuntimeMs) || maxRuntimeMs < 1) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_POLICY_INVALID');
  return Object.freeze({ schema: 'EC-ARCHAITECT-DISPOSABLE-POLICY-V1', ...expected, providerQualificationId: providerQualificationId == null ? null : String(providerQualificationId), filesystem, network, process, secrets, maxRuntimeMs, executionAuthorization: 'not-granted', targetRepositoryWrites: 'disposable-workspace-only' });
}

export class DisposableExecutionWorkspaceStore {
  constructor(dataDirectory, projectIdentity) {
    this.dataDirectory = path.resolve(dataDirectory); this.projectIdentity = binding(projectIdentity);
    requireId(this.projectIdentity.projectId);
  }
  async #directory(create = false) {
    if (create) await fs.mkdir(this.dataDirectory, { recursive: true, mode: 0o700 });
    const dataRoot = await fs.realpath(this.dataDirectory);
    let current = dataRoot;
    for (const part of ['disposable-workspaces', this.projectIdentity.projectId]) {
      current = path.join(current, part);
      if (create) await fs.mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || await fs.realpath(current) !== current)
        throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_ROOT_INVALID');
    }
    return current;
  }
  async #lock(directory, id) {
    const file = path.join(directory, `${id}.lock`);
    const handle = await fs.open(file, 'wx', 0o600).catch(error => { if (error.code === 'EEXIST') throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_BUSY'); throw error; });
    return async () => { await handle.close(); await fs.rm(file, { force: true }); };
  }
  async create({ policy, workspaceId = crypto.randomUUID(), admissionBinding = null } = {}) {
    requireId(workspaceId);
    if (!policy || policy.projectId !== this.projectIdentity.projectId || policy.projectIdentityDigest !== this.projectIdentity.projectIdentityDigest || policy.canonicalRepositoryRoot !== this.projectIdentity.canonicalRepositoryRoot || policy.executionAuthorization !== 'not-granted' || policy.targetRepositoryWrites !== 'disposable-workspace-only') throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_POLICY_INVALID');
    const normalizedAdmissionBinding = validateAdmissionBinding(admissionBinding);
    const directory = await this.#directory(true), release = await this.#lock(directory, workspaceId);
    try {
      const file = path.join(directory, `${workspaceId}.json`), root = path.join(directory, workspaceId);
      if (await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_ALREADY_EXISTS');
      await fs.mkdir(root, { mode: 0o700 }).catch(error => { if (error.code === 'EEXIST') throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_ALREADY_EXISTS'); throw error; });
      const real = await fs.realpath(root), stat = await fs.lstat(root);
      if (real !== root || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_ROOT_INVALID');
      const record = { schema: SCHEMA, integrityVersion: 2, ...this.projectIdentity, workspaceId,
        workspaceRoot: real, ownerUid: stat.uid, rootInstanceId: `${stat.dev}:${stat.ino}`, admissionBinding: normalizedAdmissionBinding,
        policy, policyDigest: policyDigest(policy), status: 'ACTIVE', createdAt: now(), updatedAt: now(), cleanup: null };
      record.integrityDigest = bodyDigest(record); await atomicWrite(file, record); return record;
    } finally { await release(); }
  }
  async read(workspaceId) {
    requireId(workspaceId);
    try {
      const directory = await this.#directory(), file = path.join(directory, `${workspaceId}.json`);
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 1024 * 1024) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_PERSISTENCE_INVALID');
        return validate(JSON.parse(await handle.readFile('utf8')), this.projectIdentity, path.join(directory, workspaceId), workspaceId);
      } finally { await handle.close(); }
    } catch (error) {
      if (error.code === 'ENOENT') throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_NOT_FOUND');
      if (error instanceof SyntaxError) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_PERSISTENCE_INVALID');
      throw error;
    }
  }
  async verifyIntegrity(workspaceId) {
    const record = await this.read(workspaceId);
    if (record.schema !== SCHEMA) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_LEGACY_UNQUALIFIED');
    const real = await fs.realpath(record.workspaceRoot).catch(() => { throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_INTEGRITY_UNVERIFIED'); });
    const stat = await fs.lstat(record.workspaceRoot).catch(() => { throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_INTEGRITY_UNVERIFIED'); });
    if (real !== record.workspaceRoot || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== record.ownerUid ||
        (stat.mode & 0o077) !== 0 || record.rootInstanceId !== `${stat.dev}:${stat.ino}`)
      throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_INTEGRITY_UNVERIFIED');
    return { workspace: record, integrityReceipt: { status: 'CURRENT', workspaceId,
      integrityVerified: true, rootInstanceId: record.rootInstanceId, integrityVersion: 2 } };
  }
  async assertPath(workspaceId, candidate) {
    const { workspace: record } = await this.verifyIntegrity(workspaceId);
    const resolved = path.resolve(record.workspaceRoot, candidate);
    if (resolved !== record.workspaceRoot && !resolved.startsWith(`${record.workspaceRoot}${path.sep}`)) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_PATH_ESCAPE');
    let probe = path.dirname(resolved), parent;
    for (;;) { try { parent = await fs.realpath(probe); break; } catch (error) { if (error.code !== 'ENOENT' || probe === record.workspaceRoot) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_PATH_UNAVAILABLE'); probe = path.dirname(probe); } }
    if (parent !== record.workspaceRoot && !parent.startsWith(`${record.workspaceRoot}${path.sep}`)) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_SYMLINK_ESCAPE');
    return resolved;
  }
  async cleanup(workspaceId) {
    requireId(workspaceId);
    const directory = await this.#directory(), release = await this.#lock(directory, workspaceId);
    try {
      const record = await this.read(workspaceId);
      if (record.schema !== SCHEMA) throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_LEGACY_UNQUALIFIED');
      if (record.status === 'CLEANED') return record;
      await this.verifyIntegrity(workspaceId);
      const file = path.join(directory, `${workspaceId}.json`), updated = { ...record, status: 'CLEANUP_PENDING', updatedAt: now() };
      updated.integrityDigest = bodyDigest(updated); await atomicWrite(file, updated);
      try {
        // Recheck the actual owned directory immediately before deletion. This is
        // defensive identity validation, not hostile same-user snapshot isolation.
        await this.verifyIntegrity(workspaceId);
        await fs.rm(record.workspaceRoot, { recursive: true, force: false });
      } catch (error) {
        const blocked = { ...updated, status: 'RECOVERY_REQUIRED', cleanup: { error: error.code ?? error.message } };
        blocked.integrityDigest = bodyDigest(blocked); await atomicWrite(file, blocked); throw error;
      }
      const cleaned = { ...updated, status: 'CLEANED', cleanup: { completedAt: now() }, updatedAt: now() };
      cleaned.integrityDigest = bodyDigest(cleaned); await atomicWrite(file, cleaned); return cleaned;
    } finally { await release(); }
  }
}

export function assertNetworkPolicy(policy, providerContract = null) { if (policy?.network === 'deny') return true; if (policy?.network !== 'provider-native' || !providerContract || providerContract.capabilities?.networkScope?.state !== 'available') throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_NETWORK_UNAVAILABLE'); throw new DisposableWorkspaceError('EXECUTION_WORKSPACE_PROVIDER_AUTH_REQUIRED'); }
