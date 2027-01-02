import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DELIVERY_SCHEMA = 'DELIVERY_READINESS-V1';
export const FEEDBACK_SCHEMA = 'USER-FEEDBACK-V1';
export const DELIVERY_STATUSES = Object.freeze(['NOT_READY', 'READY_FOR_USER_TESTING', 'USER_TESTING', 'DELIVERED', 'UNAVAILABLE']);
export const FEEDBACK_CLASSES = Object.freeze(['DEFECT', 'CLARIFICATION', 'SCOPE_CHANGE']);

const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
const now = () => new Date().toISOString();
const binding = identity => {
  const projectId = identity?.projectId, projectIdentityDigest = identity?.identityDigest ?? identity?.projectIdentityDigest, canonicalRepositoryRoot = identity?.repositoryRoot ?? identity?.canonicalRepositoryRoot;
  if (!projectId || !projectIdentityDigest || !canonicalRepositoryRoot) throw new DeliveryContractError('DELIVERY_PROJECT_IDENTITY_REQUIRED');
  return { projectId: String(projectId), projectIdentityDigest: String(projectIdentityDigest), canonicalRepositoryRoot: String(canonicalRepositoryRoot) };
};
const withoutDigest = value => Object.fromEntries(Object.entries(value).filter(([key]) => !['integrityDigest', 'feedbackDigest'].includes(key)));
const recordDigest = value => digest(withoutDigest(value));
const unique = values => [...new Set((values ?? []).map(String).filter(Boolean))].sort();

export class DeliveryContractError extends Error { constructor(code, details = {}) { super(code); this.name = 'DeliveryContractError'; this.code = code; Object.assign(this, details); } }

function strictKeys(value, allowed, code) { if (!value || typeof value !== 'object' || Object.keys(value).some(key => !allowed.includes(key))) throw new DeliveryContractError(code); }
function evidence(value, expected) {
  if (!Array.isArray(value)) throw new DeliveryContractError('DELIVERY_EVIDENCE_INVALID');
  return value.map(item => {
    strictKeys(item, ['reference', 'kind', 'digest', 'status', 'observedAt', 'projectId', 'projectIdentityDigest'], 'DELIVERY_EVIDENCE_UNKNOWN_FIELD');
    if (!item.reference || !item.kind) throw new DeliveryContractError('DELIVERY_EVIDENCE_INVALID');
    if (item.projectId != null && String(item.projectId) !== expected.projectId || item.projectIdentityDigest != null && String(item.projectIdentityDigest) !== expected.projectIdentityDigest) throw new DeliveryContractError('DELIVERY_EVIDENCE_PROJECT_MISMATCH');
    const status = item.status ?? 'UNVERIFIED';
    if (!['CURRENT', 'STALE', 'CONTRADICTORY', 'UNAVAILABLE', 'UNVERIFIED'].includes(status)) throw new DeliveryContractError('DELIVERY_EVIDENCE_STATUS_INVALID');
    return { reference: String(item.reference), kind: String(item.kind), digest: item.digest == null ? null : String(item.digest), status, observedAt: item.observedAt == null ? null : String(item.observedAt), projectId: expected.projectId, projectIdentityDigest: expected.projectIdentityDigest };
  });
}

export function validateDeliveryReadiness(record, projectIdentity) {
  const expected = binding(projectIdentity);
  strictKeys(record, ['schema', 'deliveryId', 'deliveryRevision', 'projectId', 'projectIdentityDigest', 'canonicalRepositoryRoot', 'planRevision', 'planDigest', 'implementationSnapshot', 'verificationResults', 'scopeComplianceEvidence', 'startupInstructions', 'knownLimitations', 'unresolvedIssues', 'artifactReferences', 'status', 'evidence', 'createdAt', 'updatedAt', 'integrityDigest'], 'DELIVERY_RECORD_UNKNOWN_FIELD');
  if (record.schema !== DELIVERY_SCHEMA || record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || record.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot) throw new DeliveryContractError('DELIVERY_PROJECT_BINDING_MISMATCH');
  if (!record.deliveryId || !Number.isInteger(record.deliveryRevision) || !DELIVERY_STATUSES.includes(record.status) || !record.planDigest || !record.planRevision) throw new DeliveryContractError('DELIVERY_RECORD_INVALID');
  if (record.integrityDigest !== recordDigest(record)) throw new DeliveryContractError('DELIVERY_INTEGRITY_INVALID');
  evidence(record.evidence, expected);
  return record;
}

export function validateFeedback(record, projectIdentity) {
  const expected = binding(projectIdentity);
  strictKeys(record, ['schema', 'feedbackId', 'deliveryId', 'projectId', 'projectIdentityDigest', 'canonicalRepositoryRoot', 'actorReference', 'observedBehavior', 'expectedBehavior', 'classification', 'evidence', 'observedAt', 'proposedPlanRevision', 'feedbackDigest'], 'FEEDBACK_RECORD_UNKNOWN_FIELD');
  if (record.schema !== FEEDBACK_SCHEMA || !record.feedbackId || !record.deliveryId || record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || record.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot || !FEEDBACK_CLASSES.includes(record.classification)) throw new DeliveryContractError('FEEDBACK_RECORD_INVALID');
  evidence(record.evidence, expected);
  if (record.feedbackDigest !== recordDigest(record)) throw new DeliveryContractError('FEEDBACK_INTEGRITY_INVALID');
  return record;
}

async function atomicWrite(file, value, recheck) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`; const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(value) + '\n', 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    if (recheck) await recheck();
    await fs.rename(temp, file);
    const directory = await fs.open(path.dirname(file), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await fs.rm(temp, { force: true }); }
}

function validateTestInput(input) {
  if (!['PASSED', 'FAILED', 'INCONCLUSIVE'].includes(input.outcome) ||
      !/^[a-f0-9-]{36}$/.test(input.requestId) ||
      ![input.reviewDigest, input.profileDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
      typeof input.observedBehavior !== 'string' || !input.observedBehavior.trim() || input.observedBehavior.length > 1200)
    throw new DeliveryContractError('FEEDBACK_INPUT_INVALID');
}

function validateTest(record, identity) {
  strictKeys(record, ['requestId', 'profileDigest', 'reviewDigest', 'outcome', 'observedBehavior', 'projectId',
    'projectIdentityDigest', 'canonicalRepositoryRoot', 'deliveryId', 'requestDigest', 'actorReference', 'observedAt',
    'assurance', 'planId', 'planRevision', 'planDigest', 'taskId', 'integrityDigest'], 'DELIVERY_RECORD_UNKNOWN_FIELD');
  validateTestInput(record);
  if (record.assurance !== 'USER_REPORTED' || !record.actorReference ||
      record.deliveryId !== digest([identity.projectId, record.planId, record.planRevision, record.planDigest, record.taskId]) ||
      Object.entries(identity).some(([key, value]) => record[key] !== value) || recordDigest(record) !== record.integrityDigest)
    throw new DeliveryContractError('DELIVERY_STORE_INTEGRITY_INVALID');
}

// Link by immutable feedback identity, never by matching words in a proposed objective.
export function correctionSource(history, requestId) {
  const entry = history.feedback.find(item => item.feedbackId === requestId);
  if (!entry || !requestId) throw new DeliveryContractError('FEEDBACK_BINDING_INVALID');
  const ref = kind => entry.evidence.find(item => item.kind === kind);
  const plan = ref('plan'), parts = plan?.reference.split('@');
  const taskId = ref('task')?.reference, requirementId = ref('requirement')?.reference;
  if (!taskId || !requirementId || !ref('review')?.digest || parts?.length !== 2 ||
      entry.deliveryId !== digest([history.projectId, parts[0], Number(parts[1]), plan.digest, taskId]))
    throw new DeliveryContractError('FEEDBACK_BINDING_INVALID');
  return { requestId, feedbackDigest: entry.feedbackDigest, requirementId, taskId,
    planId: parts[0], planRevision: Number(parts[1]), planDigest: plan.digest, reviewDigest: ref('review').digest };
}

// Reassessment is another attributable feedback event. Its parent is immutable.
export function requireCurrentFeedback(review, source) {
  const entry = review.feedback.find(item => item.requestId === source.requestId);
  if (!review.feedbackEligible || !review.profileDigest || review.decision !== 'APPROVED' ||
      !entry?.current || entry.feedbackDigest !== source.feedbackDigest ||
      entry.reviewedDigest !== source.reviewDigest || entry.requirementId !== source.requirementId ||
      !review.requirementIds.includes(source.requirementId) || entry.replacedBy ||
      ['taskId', 'planId', 'planRevision', 'planDigest'].some(key => review[key] !== source[key]))
    throw new DeliveryContractError('FEEDBACK_REVIEW_STALE');
  return entry;
}

export class DeliveryFeedbackStore {
  constructor(dataDirectory, projectIdentity) { this.dataDirectory = dataDirectory; this.projectIdentity = binding(projectIdentity); }
  #file() { return path.join(this.dataDirectory, 'delivery-feedback', `${this.projectIdentity.projectId}.json`); }
  async withLockedFeedback(action) {
    const release = await this.#lock();
    try { return await action(await this.read()); }
    finally { await release(); }
  }
  async #lock() {
    const file = this.#file();
    const legacy = file + '.lock';
    // The kernel releases this transaction lock if a writer exits. The JSON
    // file remains the sole record store. Older writers respect the marker.
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const { DatabaseSync } = await import('node:sqlite');
    const guard = new DatabaseSync(file + '.writer.sqlite');
    const marker = 'delivery-feedback-writer-v1';
    try {
      for (let attempt = 0; ; attempt++) {
        try { guard.exec('BEGIN IMMEDIATE'); break; }
        catch (error) {
          if (error.errcode !== 5) throw error;
          if (attempt >= 99) throw new DeliveryContractError('DELIVERY_STORE_BUSY');
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      }
      try { await fs.symlink(marker, legacy); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // Only this protocol creates this symlink. A regular legacy lock
        // has unknown ownership and must be left intact.
        if (await fs.readlink(legacy).catch(() => null) !== marker)
          throw new DeliveryContractError('DELIVERY_STORE_BUSY');
      }
      return async () => {
        try { await fs.unlink(legacy); } finally { guard.close(); }
      };
    } catch (error) { guard.close(); throw error; }
  }
  async read() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.#file(), 'utf8'));
      if (Object.entries(this.projectIdentity).some(([key, value]) => parsed[key] !== value))
        throw new DeliveryContractError('DELIVERY_PROJECT_BINDING_MISMATCH');
      if (parsed.schema !== 'EC-ARCHAITECT-DELIVERY-FEEDBACK-STORE-V1' ||
          !Array.isArray(parsed.deliveries) || !Array.isArray(parsed.feedback) ||
          (Object.hasOwn(parsed, 'userTests') && !Array.isArray(parsed.userTests)) ||
          parsed.integrityDigest !== recordDigest(parsed)) throw new DeliveryContractError('DELIVERY_STORE_INTEGRITY_INVALID');
      const revisions = new Map();
      for (const item of parsed.deliveries) {
        validateDeliveryReadiness(item, this.projectIdentity);
        // Older stores retained only the most recent revision.
        if (revisions.has(item.deliveryId) && revisions.get(item.deliveryId) + 1 !== item.deliveryRevision)
          throw new DeliveryContractError('DELIVERY_STORE_INTEGRITY_INVALID');
        revisions.set(item.deliveryId, item.deliveryRevision);
      }
      const parents = new Map(), superseded = new Set();
      const keys = new Set();
      for (const item of parsed.feedback) {
        validateFeedback(item, this.projectIdentity);
        if (keys.has(item.feedbackId)) throw new DeliveryContractError('DELIVERY_STORE_INTEGRITY_INVALID');
        for (const ref of item.evidence.filter(ref => ref.kind === 'reassesses')) {
          const parent = parents.get(ref.reference);
          if (!parent || parent.deliveryId !== item.deliveryId || parent.feedbackDigest !== ref.digest || superseded.has(ref.reference))
            throw new DeliveryContractError('DELIVERY_STORE_INTEGRITY_INVALID');
          superseded.add(ref.reference);
        }
        parents.set(item.feedbackId, item);
        keys.add(item.feedbackId);
      }
      for (const item of parsed.userTests ?? []) {
        validateTest(item, this.projectIdentity);
        if (keys.has(item.requestId)) throw new DeliveryContractError('DELIVERY_STORE_INTEGRITY_INVALID');
        keys.add(item.requestId);
      }
      return parsed;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const empty = { schema: 'EC-ARCHAITECT-DELIVERY-FEEDBACK-STORE-V1', ...this.projectIdentity,
          revision: 0, deliveries: [], feedback: [] };
        return { ...empty, integrityDigest: recordDigest(empty) };
      }
      if (error instanceof SyntaxError) throw new DeliveryContractError('DELIVERY_STORE_INVALID');
      throw error;
    }
  }
  async publishDelivery(input, { expectedRevision = null } = {}) { const release = await this.#lock(); try { const current = await this.read(); if (expectedRevision != null && current.revision !== expectedRevision) throw new DeliveryContractError('DELIVERY_REVISION_CONFLICT'); const prior = current.deliveries.filter(item => item.deliveryId === input.deliveryId).sort((a, b) => b.deliveryRevision - a.deliveryRevision)[0]; const record = { schema: DELIVERY_SCHEMA, deliveryId: String(input.deliveryId ?? crypto.randomUUID()), deliveryRevision: (prior?.deliveryRevision ?? 0) + 1, ...this.projectIdentity, planRevision: String(input.planRevision ?? ''), planDigest: String(input.planDigest ?? ''), implementationSnapshot: input.implementationSnapshot ?? null, verificationResults: input.verificationResults ?? [], scopeComplianceEvidence: input.scopeComplianceEvidence ?? [], startupInstructions: unique(input.startupInstructions), knownLimitations: unique(input.knownLimitations), unresolvedIssues: unique(input.unresolvedIssues), artifactReferences: unique(input.artifactReferences), status: input.status ?? 'UNAVAILABLE', evidence: evidence(input.evidence ?? [], this.projectIdentity), createdAt: prior?.createdAt ?? now(), updatedAt: now() }; record.integrityDigest = recordDigest(record); validateDeliveryReadiness(record, this.projectIdentity); const next = { ...current, revision: current.revision + 1, deliveries: [...current.deliveries, record], updatedAt: now() }; next.integrityDigest = recordDigest(next); await atomicWrite(this.#file(), next); return record; } finally { await release(); } }
  async recordUserTest(input, actorReference, readReview) {
    return this.#recordReview(input, actorReference, readReview, true);
  }

  async recordReviewFeedback(input, actorReference, readReview) {
    return this.#recordReview(input, actorReference, readReview, false);
  }

  async #recordReview(input, actorReference, readReview, userTest) {
    if (userTest) {
      strictKeys(input, ['requestId', 'profileDigest', 'reviewDigest', 'outcome', 'observedBehavior'], 'FEEDBACK_FIELDS_INVALID');
      validateTestInput(input);
    } else {
      strictKeys(input, ['requestId', 'profileDigest', 'reviewDigest', 'requirementId', 'observedBehavior', 'expectedBehavior', 'classification', 'reassesses'], 'FEEDBACK_FIELDS_INVALID');
      if (!/^[a-f0-9]{64}$/.test(input.profileDigest) || !/^[a-f0-9-]{36}$/.test(input.requestId) || !/^[a-f0-9]{64}$/.test(input.reviewDigest) ||
        ![input.observedBehavior, input.expectedBehavior].every(text => typeof text === 'string' && text.trim() && text.length <= 1200))
      throw new DeliveryContractError('FEEDBACK_INPUT_INVALID');
    }
    if (!actorReference) throw new DeliveryContractError('FEEDBACK_BINDING_INVALID');
    const release = await this.#lock();
    try {
      const current = await this.read();
      const review = await readReview();
      if (review.projectId !== this.projectIdentity.projectId || (!userTest && !review.requirementIds.includes(input.requirementId)))
        throw new DeliveryContractError('FEEDBACK_BINDING_INVALID');
      const deliveryId = digest([review.projectId, review.planId, review.planRevision, review.planDigest, review.taskId]);
      const requestDigest = digest([deliveryId, actorReference, input]);
      const tests = current.userTests ?? [];
      const existing = tests.find(item => item.requestId === input.requestId);
      if (existing) {
        if (!userTest || existing.requestDigest !== requestDigest) throw new DeliveryContractError('FEEDBACK_REPLAY_CONFLICT');
        return { record: existing, idempotent: true };
      }
      const prior = current.feedback.find(item => item.feedbackId === input.requestId);
      if (prior) {
        if (userTest || prior.deliveryId !== deliveryId || !prior.evidence.some(item => item.kind === 'request' && item.digest === requestDigest))
          throw new DeliveryContractError('FEEDBACK_REPLAY_CONFLICT');
        return { record: prior, idempotent: true };
      }
      const recheck = async () => {
        const fresh = await readReview();
        if (!fresh.feedbackEligible || fresh.decision !== 'APPROVED' ||
            fresh.projectId !== this.projectIdentity.projectId || fresh.profileDigest !== input.profileDigest ||
            fresh.reviewDigest !== input.reviewDigest ||
            deliveryId !== digest([fresh.projectId, fresh.planId, fresh.planRevision, fresh.planDigest, fresh.taskId]))
          throw new DeliveryContractError('FEEDBACK_REVIEW_STALE');
      };
      if (review.profileDigest !== input.profileDigest || review.reviewDigest !== input.reviewDigest || review.decision !== 'APPROVED' || review.feedbackEligible !== true)
        throw new DeliveryContractError('FEEDBACK_REVIEW_STALE');
      let parent;
      if (Object.hasOwn(input, 'reassesses')) {
        parent = current.feedback.find(item => item.feedbackId === input.reassesses);
        const priorReview = review.feedback?.find(item => item.requestId === input.reassesses);
        if (!parent || parent.deliveryId !== deliveryId || priorReview?.current !== false ||
            priorReview.feedbackDigest !== parent.feedbackDigest ||
            priorReview.requirementId !== input.requirementId || priorReview.followUps.length ||
            current.feedback.some(item => item.evidence.some(ref =>
              ref.kind === 'reassesses' && ref.reference === parent.feedbackId)))
          throw new DeliveryContractError('FEEDBACK_REPLAY_CONFLICT');
      }
      if (userTest) {
        const record = { ...input, ...this.projectIdentity, deliveryId, requestDigest, actorReference,
          observedAt: now(), assurance: 'USER_REPORTED', planId: review.planId, planRevision: review.planRevision,
          planDigest: review.planDigest, taskId: review.taskId };
        record.integrityDigest = recordDigest(record);
        validateTest(record, this.projectIdentity);
        const next = { ...current, revision: current.revision + 1, userTests: [...tests, record], updatedAt: now() };
        next.integrityDigest = recordDigest(next);
        await atomicWrite(this.#file(), next, recheck);
        return { record, idempotent: false };
      }
      const record = { schema: FEEDBACK_SCHEMA, ...this.projectIdentity, feedbackId: input.requestId, deliveryId,
        classification: input.classification ?? 'DEFECT', actorReference, observedBehavior: input.observedBehavior,
        expectedBehavior: input.expectedBehavior, observedAt: now(), proposedPlanRevision: null,
        evidence: evidence([
          ...(parent ? [{ kind: 'reassesses', reference: parent.feedbackId, digest: parent.feedbackDigest }] : []),
          { kind: 'request', reference: input.requestId, digest: requestDigest },
          { kind: 'repository-profile', reference: review.projectId, digest: input.profileDigest },
          { kind: 'requirement', reference: input.requirementId },
          { kind: 'task', reference: review.taskId },
          { kind: 'plan', reference: review.planId + '@' + review.planRevision, digest: review.planDigest },
          { kind: 'review', reference: review.taskId, digest: review.reviewDigest },
          ...review.attempts.map(item => ({ kind: 'verification-operation', reference: item.operationId }))
        ], this.projectIdentity) };
      record.feedbackDigest = recordDigest(record);
      validateFeedback(record, this.projectIdentity);
      const next = { ...current, revision: current.revision + 1, feedback: [...current.feedback, record], updatedAt: now() };
      next.integrityDigest = recordDigest(next);
      await atomicWrite(this.#file(), next, recheck);
      return { record, idempotent: false };
    } finally { await release(); }
  }
  async appendFeedback(input, { expectedRevision = null } = {}) { const release = await this.#lock(); try { const current = await this.read(); if (expectedRevision != null && current.revision !== expectedRevision) throw new DeliveryContractError('FEEDBACK_REVISION_CONFLICT'); if (current.userTests?.some(item => item.requestId === input.feedbackId)) throw new DeliveryContractError('FEEDBACK_REPLAY_CONFLICT'); const existing = current.feedback.find(item => item.feedbackId === input.feedbackId); if (existing) { const candidate = { ...existing }; if (JSON.stringify(candidate) !== JSON.stringify(input)) throw new DeliveryContractError('FEEDBACK_REPLAY_CONFLICT'); return { record: existing, idempotent: true }; } const record = { schema: FEEDBACK_SCHEMA, feedbackId: String(input.feedbackId ?? crypto.randomUUID()), deliveryId: String(input.deliveryId ?? ''), ...this.projectIdentity, actorReference: String(input.actorReference ?? ''), observedBehavior: String(input.observedBehavior ?? ''), expectedBehavior: String(input.expectedBehavior ?? ''), classification: input.classification, evidence: evidence(input.evidence ?? [], this.projectIdentity), observedAt: input.observedAt ?? now(), proposedPlanRevision: input.proposedPlanRevision == null ? null : String(input.proposedPlanRevision) }; record.feedbackDigest = recordDigest(record); validateFeedback(record, this.projectIdentity); const next = { ...current, revision: current.revision + 1, feedback: [...current.feedback, record], updatedAt: now() }; next.integrityDigest = recordDigest(next); await atomicWrite(this.#file(), next); return { record, idempotent: false }; } finally { await release(); } }
}
