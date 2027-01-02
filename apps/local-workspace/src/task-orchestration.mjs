import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCHEMA = 'EC-ARCHAITECT-TASK-ORCHESTRATION-V1';
const now = () => new Date().toISOString();
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}` : JSON.stringify(value);
const digest = value => crypto.createHash('sha256').update(stable(value)).digest('hex');
const identity = project => {
  const identityDigest = project?.identityDigest ?? project?.projectIdentityDigest;
  if (!project?.projectId || !identityDigest) throw new Error('TASK_ORCHESTRATION_PROJECT_REQUIRED');
  return { projectId: String(project.projectId), projectIdentityDigest: String(identityDigest) };
};
const processStart = pid => { try { const r = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000 }); return r.status === 0 ? r.stdout.trim() || null : null; } catch { return null; } };
const bodyDigest = value => digest(Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'integrityDigest')));

function validateTasks(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) throw new Error('TASK_ORCHESTRATION_TASKS_REQUIRED');
  const ids = new Set();
  for (const task of tasks) {
    if (!task?.taskId || ids.has(String(task.taskId))) throw new Error('TASK_ORCHESTRATION_TASK_INVALID');
    ids.add(String(task.taskId));
  }
  for (const task of tasks) for (const dependency of task.dependencies ?? []) if (!ids.has(String(dependency))) throw new Error('TASK_ORCHESTRATION_DEPENDENCY_MISSING');
  const visiting = new Set(), visited = new Set();
  const visit = id => { if (visiting.has(id)) throw new Error('TASK_ORCHESTRATION_DEPENDENCY_CYCLE'); if (visited.has(id)) return; visiting.add(id); const task = tasks.find(item => String(item.taskId) === id); for (const dep of task.dependencies ?? []) visit(String(dep)); visiting.delete(id); visited.add(id); };
  for (const id of ids) visit(id);
}

export function createTaskSchedule({ projectIdentity, planIdentity, planDigest, tasks } = {}) {
  const project = identity(projectIdentity);
  if (!planIdentity || !/^[a-f0-9]{64}$/i.test(String(planDigest))) throw new Error('TASK_ORCHESTRATION_PLAN_REQUIRED');
  validateTasks(tasks);
  const at = now();
  const normalized = tasks.map(task => ({ taskId: String(task.taskId), objective: String(task.objective ?? ''), dependencies: [...new Set((task.dependencies ?? []).map(String))].sort(), capabilityRequirements: [...new Set((task.capabilityRequirements ?? []).map(String))].sort(), status: 'READY' }));
  const scheduleId = digest({ project, planIdentity: String(planIdentity), planDigest: String(planDigest) });
  const record = { schema: SCHEMA, version: 1, ...project, scheduleId, planIdentity: String(planIdentity), planDigest: String(planDigest), tasks: normalized, leases: [], history: [{ event: 'SCHEDULE_CREATED', at, actor: 'coordinator' }], revision: 0, createdAt: at, updatedAt: at };
  record.integrityDigest = bodyDigest(record); return record;
}

function validate(record, project) {
  const expected = identity(project);
  if (!record || record.schema !== SCHEMA || record.version !== 1 || record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || !record.scheduleId || !Array.isArray(record.tasks) || !Array.isArray(record.leases) || !Array.isArray(record.history) || record.integrityDigest !== bodyDigest(record)) throw new Error('TASK_ORCHESTRATION_INTEGRITY_INVALID');
  if (record.scheduleId !== digest({ project: expected, planIdentity: record.planIdentity, planDigest: record.planDigest }))
    throw new Error('TASK_ORCHESTRATION_PLAN_MISMATCH');
  validateTasks(record.tasks); return record;
}

async function atomicWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temp, file);
}

// A pure dependency calculation. The store deliberately supplies no external
// acceptances until independent proof and a protected authority are available.
// Never copy acceptance into runtime status or manufacture a completion lease.
export function eligibleTaskIds(schedule, acceptedPredecessors = new Set()) {
  validateTasks(schedule.tasks);
  const byId = new Map(schedule.tasks.map(task => [task.taskId, task]));
  const satisfied = new Map();
  function complete(id) {
    if (!satisfied.has(id)) {
      const task = byId.get(id);
      const completed = task.status === 'COMPLETED' ||
        (task.status === 'READY' && acceptedPredecessors.has(id));
      satisfied.set(id, completed && task.dependencies.every(complete));
    }
    return satisfied.get(id);
  }
  return schedule.tasks.filter(task => task.status === 'READY' &&
    !acceptedPredecessors.has(task.taskId) && task.dependencies.every(complete))
    .map(task => task.taskId).sort();
}

export class TaskOrchestrationStore {
  constructor(dataDirectory, projectIdentity) { if (!dataDirectory) throw new Error('TASK_ORCHESTRATION_INPUT_INVALID'); this.dataDirectory = dataDirectory; this.projectIdentity = identity(projectIdentity); }
  #file(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('TASK_ORCHESTRATION_SCHEDULE_INVALID');
    return path.join(this.dataDirectory, 'task-orchestration', this.projectIdentity.projectId, `${id}.json`);
  }
  async #lock(file) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const lock = `${file}.lock`;
    for (let i = 0; i < 200; i += 1) {
      try { const handle = await fs.open(lock, 'wx', 0o600); const token = crypto.randomUUID(); await handle.writeFile(JSON.stringify({ token, pid: process.pid, processStartedAt: processStart(process.pid), acquiredAt: now() })); await handle.close(); return async () => { try { const current = JSON.parse(await fs.readFile(lock, 'utf8')); if (current.token === token) await fs.rm(lock, { force: true }); } catch {} }; }
      catch (error) { if (error.code !== 'EEXIST') throw error; let owner; try { owner = JSON.parse(await fs.readFile(lock, 'utf8')); } catch {} if (owner?.pid && (!processStart(owner.pid) || (owner.processStartedAt && processStart(owner.pid) !== owner.processStartedAt))) { await fs.rm(lock, { force: true }); continue; } await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    throw new Error('TASK_ORCHESTRATION_BUSY');
  }
  async create(schedule) { validate(schedule, this.projectIdentity); const file = this.#file(schedule.scheduleId), release = await this.#lock(file); try { try { const existing = await this.get(schedule.scheduleId); const definitions = tasks => tasks.map(({ taskId, objective, dependencies, capabilityRequirements }) => ({ taskId, objective, dependencies, capabilityRequirements })); if (existing.planIdentity !== schedule.planIdentity || existing.planDigest !== schedule.planDigest || digest(definitions(existing.tasks)) !== digest(definitions(schedule.tasks))) throw new Error('TASK_ORCHESTRATION_SCHEDULE_CONFLICT'); return { duplicate: true, schedule: existing }; } catch (error) { if (error.code !== 'ENOENT' && error.message !== 'TASK_ORCHESTRATION_NOT_FOUND') throw error; } await atomicWrite(file, schedule); return { duplicate: false, schedule }; } finally { await release(); } }
  async get(id) {
    try {
      const schedule = validate(JSON.parse(await fs.readFile(this.#file(id), 'utf8')), this.projectIdentity);
      if (schedule.scheduleId !== id) throw new Error('TASK_ORCHESTRATION_SCHEDULE_CONFLICT');
      return schedule;
    } catch (error) { if (error.code === 'ENOENT') throw Object.assign(new Error('TASK_ORCHESTRATION_NOT_FOUND'), { code: 'TASK_ORCHESTRATION_NOT_FOUND' }); if (error instanceof SyntaxError) throw new Error('TASK_ORCHESTRATION_PERSISTENCE_INVALID'); throw error; } }
  async #mutate(id, fn) { const file = this.#file(id), release = await this.#lock(file); try { const current = await this.get(id); const result = await fn(current); result.revision += 1; result.updatedAt = now(); result.integrityDigest = bodyDigest(result); await atomicWrite(file, result); return result; } finally { await release(); } }
  async ready(id) { return eligibleTaskIds(await this.get(id)); }

  async acquire(id, taskId, { ownerId = crypto.randomUUID(), leaseMs = 300_000 } = {}) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error('TASK_ORCHESTRATION_LEASE_INVALID');
    const schedule = await this.#mutate(id, current => {
      const task = current.tasks.find(item => item.taskId === String(taskId));
      if (!task) throw new Error('TASK_ORCHESTRATION_TASK_NOT_FOUND');
      if (!eligibleTaskIds(current).includes(task.taskId)) throw new Error('TASK_ORCHESTRATION_NOT_READY');
      if (current.leases.some(lease => lease.taskId === task.taskId && lease.status === 'ACTIVE'))
        throw new Error('TASK_ORCHESTRATION_ALREADY_LEASED');
      const at = Date.now();
      const lease = {
        leaseId: crypto.randomUUID(), taskId: task.taskId, ownerId: String(ownerId), ownerPid: process.pid,
        acquiredAt: new Date(at).toISOString(), expiresAt: new Date(at + leaseMs).toISOString(), status: 'ACTIVE',
        projectId: current.projectId, projectIdentityDigest: current.projectIdentityDigest, planDigest: current.planDigest,
      };
      task.status = 'IN_PROGRESS';
      current.leases.push(lease);
      current.history.push({ event: 'TASK_LEASE_ACQUIRED', leaseId: lease.leaseId, taskId: task.taskId,
        ownerId: lease.ownerId, at: lease.acquiredAt });
      return current;
    });
    return { schedule, lease: schedule.leases.at(-1) };
  }
  async complete(id, taskId, leaseId, { ownerId, outcome = 'COMPLETED' } = {}) { if (!ownerId || outcome !== 'COMPLETED') throw new Error('TASK_ORCHESTRATION_COMPLETION_INVALID'); return this.#mutate(id, schedule => { const lease = schedule.leases.find(item => item.leaseId === String(leaseId) && item.taskId === String(taskId)); const task = schedule.tasks.find(item => item.taskId === String(taskId)); if (!lease || !task || lease.status !== 'ACTIVE' || lease.ownerId !== String(ownerId) || new Date(lease.expiresAt).getTime() <= Date.now()) throw new Error('TASK_ORCHESTRATION_STALE_OWNER'); task.status = 'COMPLETED'; lease.status = 'COMPLETED'; lease.completedAt = now(); schedule.history.push({ event: 'TASK_COMPLETED', leaseId: lease.leaseId, taskId: task.taskId, at: lease.completedAt }); return schedule; }); }
  async reclaimExpired(id) { return this.#mutate(id, schedule => { const at = Date.now(); for (const lease of schedule.leases.filter(item => item.status === 'ACTIVE' && new Date(item.expiresAt).getTime() <= at)) { lease.status = 'EXPIRED'; lease.expiredAt = now(); const task = schedule.tasks.find(item => item.taskId === lease.taskId); if (task?.status === 'IN_PROGRESS') task.status = 'READY'; schedule.history.push({ event: 'TASK_LEASE_EXPIRED', leaseId: lease.leaseId, taskId: lease.taskId, at: lease.expiredAt }); } return schedule; }); }
}

export const taskOrchestrationPolicy = Object.freeze({ schema: 'EC-ARCHAITECT-TASK-ORCHESTRATION-POLICY-V1', providerExecution: 'separately-authorized', developerExecution: 'separately-authorized', targetRepositoryWrites: 'not-authorized', network: 'provider-native-or-deny', staleOwnerMutation: 'rejected' });
