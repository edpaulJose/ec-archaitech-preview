import { DeliveryFeedbackStore, correctionSource } from './delivery-feedback-contracts.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCommittedTransaction } from './requirements-transaction.mjs';

export const GUIDED_DISCOVERY_SCHEMA = 'EC-ARCHAITECT-GUIDED-PROJECT-DISCOVERY-V1';
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const canonicalJson = value => JSON.stringify(canonicalize(value));
const digest = value => sha256(canonicalJson(value));
const now = () => new Date().toISOString();

export class GuidedDiscoveryError extends Error {
  constructor(code, details = {}) { super(code); this.name = 'GuidedDiscoveryError'; this.code = code; Object.assign(this, details); }
}

function projectBinding(identity) {
  const root = identity?.repositoryRoot ?? identity?.canonicalRepositoryRoot;
  const identityDigest = identity?.identityDigest ?? identity?.projectIdentityDigest;
  if (!identity?.projectId || !root || !identityDigest) throw new GuidedDiscoveryError('DISCOVERY_PROJECT_IDENTITY_REQUIRED');
  return { projectId: String(identity.projectId), projectIdentityDigest: String(identityDigest), canonicalRepositoryRoot: String(root) };
}

export function createDiscoveryScanIdentity({ projectIdentity, project, scan, scanAt, context }) {
  const binding = projectBinding(projectIdentity);
  if (!scan || !scanAt || project?.id !== binding.projectId || typeof project.repositoryPath !== 'string') throw new GuidedDiscoveryError('DISCOVERY_SCAN_REQUIRED');
  return digest({ projectId: binding.projectId, projectIdentityDigest: binding.projectIdentityDigest, repositoryRoot: binding.canonicalRepositoryRoot, scanAt, git: scan.git ?? null, totalFilesObserved: scan.totalFilesObserved ?? null, technologies: scan.technologies ?? null, files: (scan.files ?? []).slice().sort(), relevantEvidence: (context?.files ?? []).map(file => ({ path: file.path, digest: sha256(String(file.content ?? '')) })).sort((a, b) => a.path.localeCompare(b.path)) });
}

function question(id, text, dimension) { return { questionId: `Q-${digest({ id, text }).slice(0, 12)}`, text, dimension, required: true, response: null, resolution: 'open' }; }

export function buildAdaptiveDiscoveryQuestions(objective) {
  const text = String(objective ?? '').trim();
  if (!text) throw new GuidedDiscoveryError('DISCOVERY_OBJECTIVE_REQUIRED');
  const notification = /\b(notifications?|notify|alerts?|in[- ]app inbox|inbox messages?)\b/i.test(text);
  const lower = text.toLowerCase();
  const questions = [];
  const complex = notification || /\b(authentication|authorization|roles?|permissions?|payment|billing|integration|third.party|migration|import|export|notifications?|retention|privacy|multi.?tenant|real.?time|sync|external api|webhook|data model)\b/i.test(text);
  const vague = /\b(improve|better|modernize|clean up|fix it|make it work|optimi[sz]e)\b/i.test(text) || text.split(/\s+/).length < 6;
  if (vague) questions.push(question('outcome', 'What should a user be able to do when this change is complete?', 'behavior'));
  if (complex && /\b(authentication|authorization|roles?|permissions?|multi.?tenant)\b/i.test(lower)) questions.push(question('access', 'Who should be able to use this, and what should each role be allowed to see or change?', 'security'));
  if (complex && (notification || /\b(payment|billing|integration|third.party|migration|import|export|notifications?|retention|privacy|sync|webhook|data model)\b/i.test(lower))) questions.push(question('data-integration', 'Which data or external systems are in scope, and are there retention, privacy, or failure-handling constraints?', 'data-and-integrations'));
  if (complex) questions.push(question('edge-cases', notification && !/\b(dedup\w*|duplicates?|replay\w*|idempoten\w*)\b/i.test(text)
    ? 'How should repeated events be identified, and when should a second alert be suppressed?' : 'Which edge case or failure should the acceptance tests cover first?', 'acceptance'));
  if (!questions.length && /\b(search|filter|export|import|notification|report|dashboard|upload|delete|archive)\b/i.test(lower)) questions.push(question('expected-behavior', 'What result should the user see after this action, including any important edge case?', 'behavior'));
  if (notification && !(/\b(recipient|buyer|customer|user|member)s?\b/i.test(text) && /\b(in[- ]app|email|sms)\b/i.test(text) && /\b(when|on|after)\b/i.test(text))) questions.push(question('notification-delivery', 'What event should trigger a notification, who receives it, and which delivery channel is in scope?', 'notification-behavior'));
  if (/\b(trim|whitespace|blank|validat(?:e|ion)|invalid input)\b/i.test(text)) questions.push(question('input-errors', 'Which valid and invalid inputs matter, and what existing error behavior must be preserved or explicitly decided?', 'input-validation'));
  if ((complex || /\b(trim|whitespace|blank|validat(?:e|ion))\b/i.test(text)) && !questions.some(item => item.dimension === 'verification')) questions.push(question('verification', 'What observable results and existing verification commands should establish success? Do not report checks as passed before they run.', 'verification'));
  return questions;
}

export function correctionCriteria(prior, session) {
  const seen = new Set();
  const additions = [session.objective, ...session.questions.filter(q => q.resolution === 'answered').map(q => q.response)];
  const clean = text => text.split(/\n(?:Observed:|Follow up on feedback )/i)[0].trim();
  const acceptanceCriteria = [...prior.acceptanceCriteria, ...additions.map(clean)].filter(line => {
    const key = line.toLowerCase().replace(/[.\s]+$/, '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const target = clean(session.objective);
  if (!target) throw new GuidedDiscoveryError('DISCOVERY_OBJECTIVE_REQUIRED');
  return { text: prior.text.includes(target) ? prior.text : prior.text + '\n' + target, acceptanceCriteria };
}

export function summarizeRepositoryInvestigation({ projectIdentity, project, scan, scanAt, context }) {
  const binding = projectBinding(projectIdentity);
  const scanIdentity = createDiscoveryScanIdentity({ projectIdentity, project, scan, scanAt, context });
  const evidence = (context.files ?? []).map(file => ({ path: String(file.path), digest: sha256(String(file.content ?? '')), relevance: Number(file.relevance ?? 0), truncated: file.truncated === true })).sort((a, b) => b.relevance - a.relevance || a.path.localeCompare(b.path));
  return {
    projectId: binding.projectId, projectIdentityDigest: binding.projectIdentityDigest,
    canonicalRepositoryRoot: binding.canonicalRepositoryRoot, scanAt, scanIdentity,
    status: 'CURRENT', observed: {
      fileCount: Number(scan.totalFilesObserved ?? (scan.files ?? []).length),
      languages: (scan.technologies?.languages ?? []).map(item => item.name).filter(Boolean),
      frameworks: (scan.technologies?.frameworks ?? []).filter(Boolean),
      gitBranch: scan.git?.branch ?? null, gitHead: scan.git?.head ?? null, dirty: scan.git?.dirty ?? null,
      relevantFiles: evidence, relationships: (context.relationships ?? []).map(edge => ({ from: edge.from, to: edge.to, kind: edge.kind, provenance: 'observed' })),
      omittedRelevantFiles: (context.selection?.omittedRelevant ?? []).slice(0, 20),
      verificationScripts: scan.packageScripts ?? scan.scripts ?? [],
    },
  };
}

function recordBody(record) { const { integrityDigest, ...body } = record; return body; }
export function validateGuidedDiscoveryRecord(record, identity) {
  const binding = projectBinding(identity);
  if (!record || record.schema !== GUIDED_DISCOVERY_SCHEMA) throw new GuidedDiscoveryError('DISCOVERY_SCHEMA_INVALID');
  if (record.projectId !== binding.projectId || record.projectIdentityDigest !== binding.projectIdentityDigest || record.canonicalRepositoryRoot !== binding.canonicalRepositoryRoot) throw new GuidedDiscoveryError('DISCOVERY_PROJECT_BINDING_MISMATCH');
  if (!Number.isSafeInteger(record.revision) || record.revision < 0 || !Array.isArray(record.sessions)) throw new GuidedDiscoveryError('DISCOVERY_RECORD_INVALID');
  const ids = new Set();
  for (const session of record.sessions) {
    if (!session.sessionId || ids.has(session.sessionId) || session.projectId !== binding.projectId || session.projectIdentityDigest !== binding.projectIdentityDigest || session.canonicalRepositoryRoot !== binding.canonicalRepositoryRoot || !['new', 'continue', 'improve'].includes(session.intent) || !session.objectiveDigest || !session.scanIdentity?.scanIdentity || !['QUESTIONING', 'REQUIREMENTS_REVIEW', 'CONFIRMED', 'DEFERRED'].includes(session.status) || !Array.isArray(session.questions) || !Array.isArray(session.requirementIds) || !Array.isArray(session.assumptions) || !Array.isArray(session.risks)) throw new GuidedDiscoveryError('DISCOVERY_SESSION_INVALID');
    ids.add(session.sessionId);
    if (session.initiativeId != null && !['EER', 'CORE-SDLC'].includes(session.initiativeId)) throw new GuidedDiscoveryError('DISCOVERY_INITIATIVE_INVALID');
    if (session.status === 'DEFERRED' && (session.initiativeId !== 'EER' || !session.deferralRequestId || !session.deferredAt)) throw new GuidedDiscoveryError('DISCOVERY_DEFERRAL_INVALID');
    if (session.status === 'CONFIRMED' && (!session.confirmedAt || !Number.isSafeInteger(session.requirementsRevision) || !session.requirementIds.length)) throw new GuidedDiscoveryError('DISCOVERY_CONFIRMATION_INVALID');
    if (session.requirementsDigest != null && !/^[a-f0-9]{64}$/.test(session.requirementsDigest)) throw new GuidedDiscoveryError('DISCOVERY_REQUIREMENTS_DIGEST_INVALID');
  }
  if (record.integrityDigest !== digest(recordBody(record))) throw new GuidedDiscoveryError('DISCOVERY_INTEGRITY_INVALID');
  return record;
}

async function atomicWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  await fs.rename(temporary, file);
  const directory = await fs.open(path.dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

async function processIsAlive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }

export class GuidedProjectDiscoveryStore {
  constructor(dataDirectory, identity, { lockTimeoutMs = 30_000 } = {}) { this.dataDirectory = dataDirectory; this.binding = projectBinding(identity); this.lockTimeoutMs = lockTimeoutMs; }
  #file() { return path.join(this.dataDirectory, 'guided-discovery', `${this.binding.projectId}.json`); }
  async #lock() {
    const file = `${this.#file()}.lock`;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const owner = { token: crypto.randomUUID(), pid: process.pid, createdAt: now() };
      try { const handle = await fs.open(file, 'wx', 0o600); await handle.writeFile(JSON.stringify(owner)); await handle.sync(); await handle.close(); return async () => { try { const current = JSON.parse(await fs.readFile(file, 'utf8')); if (current.token === owner.token) await fs.rm(file, { force: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; } }; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try { const current = JSON.parse(await fs.readFile(file, 'utf8')); if (!(await processIsAlive(Number(current.pid))) && Date.now() - Date.parse(current.createdAt) > this.lockTimeoutMs) await fs.rm(file, { force: true }); } catch {}
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    throw new GuidedDiscoveryError('DISCOVERY_BUSY');
  }
  async read() {
    const committed = await readCommittedTransaction(this.dataDirectory, this.binding.projectId);
    if (committed) return validateGuidedDiscoveryRecord(committed.nextDiscovery, this.binding);
    try { return validateGuidedDiscoveryRecord(JSON.parse(await fs.readFile(this.#file(), 'utf8')), this.binding); }
    catch (error) { if (error.code === 'ENOENT') return { schema: GUIDED_DISCOVERY_SCHEMA, ...this.binding, revision: 0, sessions: [], createdAt: null, updatedAt: null, integrityDigest: digest({ schema: GUIDED_DISCOVERY_SCHEMA, ...this.binding, revision: 0, sessions: [], createdAt: null, updatedAt: null }) }; if (error instanceof SyntaxError) throw new GuidedDiscoveryError('DISCOVERY_PERSISTENCE_INVALID'); throw error; }
  }
  async #mutate(expectedRevision, mutate) {
    if (await readCommittedTransaction(this.dataDirectory, this.binding.projectId)) {
      const { RequirementsStore } = await import('./requirements-registry.mjs');
      await new RequirementsStore(this.dataDirectory, this.binding).recover();
    }
    const release = await this.#lock();
    try {
      if (await readCommittedTransaction(this.dataDirectory, this.binding.projectId)) throw new GuidedDiscoveryError('DISCOVERY_RECOVERY_REQUIRED');
      const current = await this.read();
      if (expectedRevision !== current.revision) throw new GuidedDiscoveryError('DISCOVERY_REVISION_CONFLICT', { currentRevision: current.revision });
      const at = now(), next = mutate(current, at);
      next.revision = current.revision + 1; next.createdAt = current.createdAt ?? at; next.updatedAt = at; next.integrityDigest = digest(recordBody(next));
      await atomicWrite(this.#file(), next); return next;
    } finally { await release(); }
  }
  async withLock(callback) { const release = await this.#lock(); try { return await callback(); } finally { await release(); } }
  async begin({ intent = 'continue', objective, investigation, questions, expectedRevision, feedbackId }) {
    const text = String(objective ?? '').trim();
    if (!text || text.length > 4000) throw new GuidedDiscoveryError('DISCOVERY_OBJECTIVE_REQUIRED');
    if (!['new', 'continue', 'improve'].includes(intent)) throw new GuidedDiscoveryError('DISCOVERY_INTENT_INVALID');
    if (investigation?.projectId !== this.binding.projectId || investigation?.projectIdentityDigest !== this.binding.projectIdentityDigest || investigation?.canonicalRepositoryRoot !== this.binding.canonicalRepositoryRoot || !investigation?.scanIdentity || !Array.isArray(questions)) throw new GuidedDiscoveryError('DISCOVERY_INVESTIGATION_INVALID');
    const current = await this.read();
    let correction;
    if (feedbackId !== undefined) {
      if (intent !== 'improve' || typeof feedbackId !== 'string') throw new GuidedDiscoveryError('DISCOVERY_SESSION_INVALID');
      const history = await new DeliveryFeedbackStore(this.dataDirectory, this.binding).read();
      try { correction = correctionSource(history, feedbackId); }
      catch { throw new GuidedDiscoveryError('DISCOVERY_SESSION_INVALID'); }
    }
    const existing = current.sessions.findLast(item => item.correction?.requestId === feedbackId && item.objective === text && item.scanIdentity.scanIdentity === investigation.scanIdentity);
    if (existing) return { record: current, session: existing, idempotent: true };
    const record = await this.#mutate(expectedRevision, (previous, at) => {
      const session = { ...(correction ? { correction } : {}), sessionId: crypto.randomUUID(), projectId: this.binding.projectId, projectIdentityDigest: this.binding.projectIdentityDigest, canonicalRepositoryRoot: this.binding.canonicalRepositoryRoot, intent, objective: text, objectiveDigest: sha256(text), scanIdentity: { scanAt: investigation.scanAt, scanIdentity: investigation.scanIdentity }, investigation, questions: questions.map(item => ({ ...item })), responses: [], requirementIds: [], requirementsRevision: null, confirmedAt: null, status: questions.length ? 'QUESTIONING' : 'REQUIREMENTS_REVIEW', assumptions: [], risks: [], createdAt: at, updatedAt: at };
      return { ...previous, sessions: [...previous.sessions, session] };
    });
    return { record, session: record.sessions.at(-1), idempotent: false };
  }
  async answer({ sessionId, questionId, response = '', defer = false, expectedRevision }) {
    const record = await this.#mutate(expectedRevision, (previous, at) => {
      let found;
      const sessions = previous.sessions.map(session => {
        if (session.sessionId !== sessionId) return session;
        if (['CONFIRMED', 'DEFERRED'].includes(session.status)) throw new GuidedDiscoveryError('DISCOVERY_SESSION_CLOSED');
        const target = session.questions.find(item => item.questionId === questionId);
        if (!target) throw new GuidedDiscoveryError('DISCOVERY_QUESTION_NOT_FOUND');
        const text = String(response).trim();
        if (!defer && (!text || text.length > 4000)) throw new GuidedDiscoveryError('DISCOVERY_RESPONSE_REQUIRED');
        const updated = { ...target, response: defer ? null : text, resolution: defer ? 'deferred' : 'answered' };
        found = { ...session, status: 'QUESTIONING', questions: session.questions.map(item => item.questionId === questionId ? updated : item), responses: [...session.responses.filter(item => item.questionId !== questionId), { questionId, response: updated.response, resolution: updated.resolution, updatedAt: at }], requirementIds: [], requirementsRevision: null, confirmedAt: null, updatedAt: at };
        if (found.questions.every(item => item.resolution !== 'open')) found.status = 'REQUIREMENTS_REVIEW';
        return found;
      });
      if (!found) throw new GuidedDiscoveryError('DISCOVERY_SESSION_NOT_FOUND');
      return { ...previous, sessions };
    });
    return { record, session: record.sessions.find(item => item.sessionId === sessionId) };
  }
  async addClarification({ sessionId, response, expectedRevision }) {
    const text = String(response ?? '').trim();
    if (!text || text.length > 4000) throw new GuidedDiscoveryError('DISCOVERY_RESPONSE_REQUIRED');
    const record = await this.#mutate(expectedRevision, (previous, at) => {
      let found = false;
      const sessions = previous.sessions.map(session => {
        if (session.sessionId !== sessionId) return session;
        if (['CONFIRMED', 'DEFERRED'].includes(session.status)) throw new GuidedDiscoveryError('DISCOVERY_SESSION_CLOSED');
        const questionId = `Q-${digest({ sessionId, text, count: session.questions.length }).slice(0, 12)}`;
        const item = { questionId, text: 'Additional context supplied during requirements review', dimension: 'user-correction', required: false, response: text, resolution: 'answered' };
        found = true;
        return { ...session, status: 'REQUIREMENTS_REVIEW', questions: [...session.questions, item], responses: [...session.responses, { questionId, response: text, resolution: 'answered', updatedAt: at }], requirementIds: [], requirementsRevision: null, confirmedAt: null, updatedAt: at };
      });
      if (!found) throw new GuidedDiscoveryError('DISCOVERY_SESSION_NOT_FOUND');
      return { ...previous, sessions };
    });
    return { record, session: record.sessions.find(item => item.sessionId === sessionId) };
  }
  async setRequirements({ sessionId, requirementIds, requirementsRevision, assumptions = [], risks = [], expectedRevision }) {
    const ids = [...new Set((requirementIds ?? []).map(String))];
    if (!ids.length || !Number.isSafeInteger(requirementsRevision) || requirementsRevision < 1) throw new GuidedDiscoveryError('DISCOVERY_REQUIREMENTS_INVALID');
    const record = await this.#mutate(expectedRevision, previous => {
      let found = false;
      const sessions = previous.sessions.map(session => {
        if (session.sessionId !== sessionId) return session;
        if (session.status !== 'REQUIREMENTS_REVIEW' || session.questions.some(item => item.resolution === 'open')) throw new GuidedDiscoveryError('DISCOVERY_QUESTIONS_UNRESOLVED');
        found = true; return { ...session, requirementIds: ids, requirementsRevision, assumptions: [...new Set(assumptions.map(String))], risks: [...new Set(risks.map(String))], updatedAt: now() };
      });
      if (!found) throw new GuidedDiscoveryError('DISCOVERY_SESSION_NOT_FOUND');
      return { ...previous, sessions };
    });
    return { record, session: record.sessions.find(item => item.sessionId === sessionId) };
  }
  async confirm({ sessionId, requirementsRevision, requirementsDigest = null, priorRequirementsRevision = requirementsRevision, scanIdentity, expectedRevision }) {
    const record = await this.#mutate(expectedRevision, (previous, at) => {
      let found = false;
      const sessions = previous.sessions.map(session => {
        if (session.sessionId !== sessionId) return session;
        if (session.status !== 'REQUIREMENTS_REVIEW' || !session.requirementIds.length || session.requirementsRevision !== priorRequirementsRevision || requirementsRevision < priorRequirementsRevision || session.scanIdentity.scanIdentity !== scanIdentity || session.questions.some(item => item.resolution === 'open')) throw new GuidedDiscoveryError('DISCOVERY_CONFIRMATION_INVALID');
        found = true; return { ...session, status: 'CONFIRMED', requirementsRevision, requirementsDigest: requirementsDigest ?? session.requirementsDigest ?? null, confirmedAt: at, confirmedRequirementsRevision: requirementsRevision, updatedAt: at };
      });
      if (!found) throw new GuidedDiscoveryError('DISCOVERY_SESSION_NOT_FOUND');
      return { ...previous, sessions };
    });
    return { record, session: record.sessions.find(item => item.sessionId === sessionId) };
  }
}
