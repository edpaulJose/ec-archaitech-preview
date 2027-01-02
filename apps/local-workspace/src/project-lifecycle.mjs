import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const PROJECT_LIFECYCLE_SCHEMA = 'EC-ARCHAITECT-PROJECT-LIFECYCLE-V1';
export const PROJECT_INTENTS = Object.freeze(['new', 'continue', 'improve']);
export const PROJECT_LIFECYCLE_STATES = Object.freeze([
  'INTENT_RECEIVED', 'THINKING', 'ARCHITECTING', 'PLANNING', 'AWAITING_PLAN_REVIEW',
  'PLAN_APPROVED', 'BUILDING', 'VERIFYING', 'READY_FOR_USER_TESTING', 'USER_TESTING',
  'FEEDBACK_RECEIVED', 'IMPROVEMENT_PLANNING', 'REVERIFYING', 'DELIVERED', 'BLOCKED',
  'FAILED', 'RECOVERING', 'UNAVAILABLE',
]);

export const PROJECT_LIFECYCLE_TRANSITIONS = Object.freeze({
  INTENT_RECEIVED: ['THINKING', 'BLOCKED', 'UNAVAILABLE'],
  THINKING: ['ARCHITECTING', 'BLOCKED', 'UNAVAILABLE'],
  ARCHITECTING: ['PLANNING', 'BLOCKED', 'UNAVAILABLE'],
  PLANNING: ['AWAITING_PLAN_REVIEW', 'BLOCKED', 'UNAVAILABLE'],
  AWAITING_PLAN_REVIEW: ['PLAN_APPROVED', 'PLANNING', 'BLOCKED'],
  PLAN_APPROVED: ['BUILDING', 'BLOCKED'],
  BUILDING: ['VERIFYING', 'FAILED', 'BLOCKED', 'RECOVERING'],
  VERIFYING: ['READY_FOR_USER_TESTING', 'FAILED', 'BLOCKED', 'RECOVERING'],
  READY_FOR_USER_TESTING: ['USER_TESTING', 'BLOCKED'],
  USER_TESTING: ['FEEDBACK_RECEIVED', 'BLOCKED'],
  FEEDBACK_RECEIVED: ['IMPROVEMENT_PLANNING', 'BLOCKED'],
  IMPROVEMENT_PLANNING: ['AWAITING_PLAN_REVIEW', 'BLOCKED', 'RECOVERING'],
  REVERIFYING: ['DELIVERED', 'FAILED', 'BLOCKED'],
  RECOVERING: ['BLOCKED', 'BUILDING', 'VERIFYING', 'IMPROVEMENT_PLANNING'],
  DELIVERED: [], FAILED: [], UNAVAILABLE: [], BLOCKED: ['RECOVERING', 'PLANNING'],
});

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const canonicalize = value => Array.isArray(value)
  ? value.map(canonicalize)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]))
    : value;
const canonicalJson = value => JSON.stringify(canonicalize(value));
const digest = value => sha256(canonicalJson(value));
const now = () => new Date().toISOString();

export class ProjectLifecycleError extends Error {
  constructor(code, details = {}) { super(code); this.name = 'ProjectLifecycleError'; this.code = code; Object.assign(this, details); }
}

function binding(projectIdentity) {
  const root = projectIdentity?.repositoryRoot ?? projectIdentity?.canonicalRepositoryRoot;
  const digestValue = projectIdentity?.identityDigest ?? projectIdentity?.projectIdentityDigest;
  if (!projectIdentity?.projectId || !digestValue || !root) throw new ProjectLifecycleError('LIFECYCLE_PROJECT_IDENTITY_REQUIRED');
  return { projectId: String(projectIdentity.projectId), projectIdentityDigest: String(digestValue), canonicalRepositoryRoot: String(root) };
}

function eventDigest(event) { return digest(Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'eventDigest'))); }
function recordDigest(record) { return digest(Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'integrityDigest'))); }

export function validateProjectLifecycle(record, projectIdentity) {
  const expected = binding(projectIdentity);
  if (!record || record.schema !== PROJECT_LIFECYCLE_SCHEMA) throw new ProjectLifecycleError('LIFECYCLE_SCHEMA_INVALID');
  if (record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || record.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot) throw new ProjectLifecycleError('LIFECYCLE_PROJECT_BINDING_MISMATCH');
  if (!PROJECT_INTENTS.includes(record.intent?.kind) || typeof record.intent?.objective !== 'string' || !record.intent.objective.trim()) throw new ProjectLifecycleError('LIFECYCLE_INTENT_INVALID');
  if (!PROJECT_LIFECYCLE_STATES.includes(record.state) || !Number.isInteger(record.revision) || record.revision < 1 || !Array.isArray(record.history) || !record.lifecycleId) throw new ProjectLifecycleError('LIFECYCLE_RECORD_INVALID');
  if (record.history.length !== record.revision) throw new ProjectLifecycleError('LIFECYCLE_HISTORY_INVALID');
  for (const event of record.history) {
    if (!event.eventId || event.projectId !== expected.projectId || event.projectIdentityDigest !== expected.projectIdentityDigest || !PROJECT_LIFECYCLE_STATES.includes(event.to) || event.eventDigest !== eventDigest(event)) throw new ProjectLifecycleError('LIFECYCLE_EVENT_INVALID');
  }
  if (record.history.at(-1)?.to !== record.state || record.integrityDigest !== recordDigest(record)) throw new ProjectLifecycleError('LIFECYCLE_INTEGRITY_INVALID');
  return record;
}

async function atomicWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  await fs.rename(temporary, file);
  try { await fs.chmod(file, 0o600); } catch {}
  const directory = await fs.open(path.dirname(file), 'r');
  try { await directory.sync(); } catch {} finally { await directory.close(); }
}

async function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export class ProjectLifecycleStore {
  constructor(dataDirectory, projectIdentity, { lockTimeoutMs = 30_000 } = {}) { this.dataDirectory = dataDirectory; this.projectIdentity = binding(projectIdentity); this.lockTimeoutMs = lockTimeoutMs; }
  #file() { return path.join(this.dataDirectory, 'project-lifecycles', `${this.projectIdentity.projectId}.json`); }
  #lockFile() { return `${this.#file()}.lock`; }

  async #acquireLock() {
    await fs.mkdir(path.dirname(this.#file()), { recursive: true, mode: 0o700 });
    const file = this.#lockFile();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const owner = { token: crypto.randomUUID(), pid: process.pid, processStartIdentity: `${process.pid}:${process.uptime()}`, createdAt: now() };
      try {
        const handle = await fs.open(file, 'wx', 0o600); await handle.writeFile(`${JSON.stringify(owner)}\n`, 'utf8'); await handle.sync(); await handle.close();
        return async () => {
          try { const current = JSON.parse(await fs.readFile(file, 'utf8')); if (current.token === owner.token) await fs.rm(file, { force: true }); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let stale = false;
        try {
          const current = JSON.parse(await fs.readFile(file, 'utf8'));
          stale = !(await processIsAlive(Number(current.pid))) || (Date.now() - Date.parse(current.createdAt) > this.lockTimeoutMs);
        } catch { stale = false; }
        if (stale) { try { await fs.rm(file, { force: true }); } catch {} }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    throw new ProjectLifecycleError('LIFECYCLE_BUSY');
  }

  async read() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.#file(), 'utf8'));
      return validateProjectLifecycle(parsed, this.projectIdentity);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof SyntaxError) throw new ProjectLifecycleError('LIFECYCLE_PERSISTENCE_INVALID');
      throw error;
    }
  }

  async create({ intent, objective }) {
    if (!PROJECT_INTENTS.includes(intent) || typeof objective !== 'string' || !objective.trim()) throw new ProjectLifecycleError('LIFECYCLE_INTENT_INVALID');
    const release = await this.#acquireLock();
    try {
      const existing = await this.read();
      if (existing) {
        if (existing.intent.kind === intent && existing.intent.objective === objective.trim()) return { record: existing, idempotent: true };
        throw new ProjectLifecycleError('LIFECYCLE_CONFLICT');
      }
      const at = now();
      const event = { eventId: crypto.randomUUID(), projectId: this.projectIdentity.projectId, projectIdentityDigest: this.projectIdentity.projectIdentityDigest, canonicalRepositoryRoot: this.projectIdentity.canonicalRepositoryRoot, from: null, to: 'INTENT_RECEIVED', actor: 'system', authority: 'system', evidence: ['project-intent'], observedAt: at, revision: 1 };
      event.eventDigest = eventDigest(event);
      const record = { schema: PROJECT_LIFECYCLE_SCHEMA, lifecycleId: crypto.randomUUID(), ...this.projectIdentity, intent: { kind: intent, objective: objective.trim() }, state: 'INTENT_RECEIVED', revision: 1, history: [event], createdAt: at, updatedAt: at };
      record.integrityDigest = recordDigest(record); await atomicWrite(this.#file(), record); return { record, idempotent: false };
    } finally { await release(); }
  }

  async transition({ nextState, expectedRevision, actor = 'system', authority = actor, evidence = [] }) {
    if (!PROJECT_LIFECYCLE_STATES.includes(nextState)) throw new ProjectLifecycleError('LIFECYCLE_STATE_INVALID');
    if (!Number.isInteger(expectedRevision)) throw new ProjectLifecycleError('LIFECYCLE_REVISION_REQUIRED');
    const release = await this.#acquireLock();
    try {
      const record = await this.read();
      if (!record) throw new ProjectLifecycleError('LIFECYCLE_NOT_FOUND');
      if (record.revision !== expectedRevision) throw new ProjectLifecycleError('LIFECYCLE_REVISION_CONFLICT', { currentRevision: record.revision });
      if (!PROJECT_LIFECYCLE_TRANSITIONS[record.state]?.includes(nextState)) throw new ProjectLifecycleError('LIFECYCLE_TRANSITION_INVALID');
      if (!Array.isArray(evidence)) throw new ProjectLifecycleError('LIFECYCLE_EVIDENCE_INVALID');
      const at = now(); const event = { eventId: crypto.randomUUID(), projectId: record.projectId, projectIdentityDigest: record.projectIdentityDigest, canonicalRepositoryRoot: record.canonicalRepositoryRoot, from: record.state, to: nextState, actor: String(actor), authority: String(authority), evidence: evidence.map(String).filter(Boolean).sort(), observedAt: at, revision: record.revision + 1 };
      event.eventDigest = eventDigest(event);
      const next = { ...record, state: nextState, revision: record.revision + 1, history: [...record.history, event], updatedAt: at }; next.integrityDigest = recordDigest(next); await atomicWrite(this.#file(), next); return next;
    } finally { await release(); }
  }
}

export const lifecycleDigest = recordDigest;

// A user report describes what someone tried. It cannot clear an independent
// verification gate or convert a historical DELIVERED state into acceptance.
export function recoveryAction(code) {
  return ({
    PROJECT_NOT_FOUND: 'Register this repository with ec-archaitech init.',
    TASK_CONTEXT_REPOSITORY_STALE: 'Run ec-archaitech projects refresh, then reopen the review.',
    PROJECT_STATE_STALE: 'Refresh repository understanding and review the changed source.',
    TASK_CONTEXT_DISCOVERY_STALE: 'Review the objective and answers against the updated repository.',
    TASK_CONTEXT_REQUIREMENTS_STALE: 'Compare the changed requirements with the confirmed revision.',
    TASK_CONTEXT_ARCHITECTURE_STALE: 'Review architecture alternatives against the latest source and requirements.',
    TASK_CONTEXT_PLANNING_STALE: 'Review the plan against current requirements and architecture. Revise affected tasks before requesting a new approval.',
    TASK_CONTEXT_PLAN_SUBSTITUTION: 'Select the latest plan and check its approval. An earlier approval cannot authorize a replacement.',
    TASK_CONTEXT_PLAN_REQUIRED: 'Prepare a plan from confirmed requirements.',
    TASK_CONTEXT_APPROVAL_REQUIRED: 'Ask the owner to review the proposed plan.',
    ACCEPTANCE_BLOCKED: 'Qualified evidence and a separate owner decision are required for acceptance.'
  })[code];
}

export function deliveryReviewState({ attempts, requiredCommands, criterionChecks, evidence, decision, feedbackEligible }) {
  const latest = attempts.filter(item => item.startOrder === 'LATEST');
  const attempt = latest.length === 1 ? latest[0] : null;
  const checks = requiredCommands.map(command => {
    const matches = attempt?.commands.filter(item => item.requested === command) ?? [];
    let outcome = 'INCONCLUSIVE';
    if (evidence === 'CONFLICT' || attempt?.snapshot === 'CONFLICT') outcome = 'CONFLICT';
    else if (!attempt) outcome = attempts.length ? 'INCONCLUSIVE' : 'MISSING';
    else if (attempt.snapshot !== 'MATCHED') outcome = attempt.snapshot === 'STALE' ? 'STALE' : 'INCONCLUSIVE';
    else if (!matches.length) outcome = 'MISSING';
    else if (!command.includes('[private') && matches.length === 1 && Number.isInteger(matches[0].exitCode)) {
      if (matches[0].exitCode > 0) outcome = 'FAILED';
      else if (matches[0].exitCode === 0 && attempt.outcome === 'PASSED' && attempt.scope === 'WITHIN_SCOPE')
        outcome = 'PASSED';
    }
    return { command, outcome };
  });
  const reasons = [];
  if (decision !== 'APPROVED' || !feedbackEligible) reasons.push('Review the current approved plan and its requirements.');
  if (evidence === 'CONFLICT') reasons.push('Resolve the conflicting verification records.');
  if (attempt?.scope === 'OUT_OF_SCOPE') reasons.push('Review unexpected changes against the approved file scope.');
  if (checks.some(check => check.outcome === 'FAILED')) reasons.push('Correct the failing check and run it again.');
  if (checks.some(check => check.outcome === 'STALE')) reasons.push('Refresh the source and repeat verification.');
  if (!checks.length || checks.some(check => ['INCONCLUSIVE', 'MISSING'].includes(check.outcome)))
    reasons.push('Obtain an independent check against the current source.');
  if (!criterionChecks.length || criterionChecks.some(check => check.outcome !== 'VERIFIED'))
    reasons.push('Individual criteria still need independent evidence.');
  return { checks, reasons, authority: 'REVIEW_ONLY', acceptance: 'BLOCKED',
    nextAction: reasons[0] ?? recoveryAction('ACCEPTANCE_BLOCKED') };
}
