import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicRecordWrite, clearCommittedTransaction, commitTransaction, commitConfirmationTransaction, commitInitiativeTransaction, prepareConfirmationTransaction, prepareInitiativeTransaction, readCommittedTransaction, readRequirementsTransaction } from './requirements-transaction.mjs';

export const REQUIREMENTS_SCHEMA = 'EC-ARCHAITECT-REQUIREMENTS-REGISTRY-V1';
export const REQUIREMENT_CLASSIFICATIONS = Object.freeze(['functional', 'non-functional']);
export const REQUIREMENT_STATUSES = Object.freeze(['proposed', 'clarification-required', 'accepted-for-planning', 'stale', 'contradictory', 'superseded']);

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const canonicalJson = value => JSON.stringify(canonicalize(value));
const now = () => new Date().toISOString();
const unique = values => [...new Set((values ?? []).map(value => String(value).trim()).filter(Boolean))].sort();
const binding = identity => {
  const root = identity?.repositoryRoot ?? identity?.canonicalRepositoryRoot;
  const digest = identity?.identityDigest ?? identity?.projectIdentityDigest;
  if (!identity?.projectId || !root || !digest) throw new Error('REQUIREMENTS_PROJECT_IDENTITY_REQUIRED');
  return { projectId: String(identity.projectId), projectIdentityDigest: String(digest), canonicalRepositoryRoot: String(root) };
};
const recordDigest = record => sha256(canonicalJson(Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'integrityDigest'))));
const inputFields = ['requirementId', 'classification', 'text', 'status', 'priority', 'assumptions', 'constraints', 'ambiguities', 'exclusions', 'acceptanceCriteria', 'sourceReferences', 'evidence', 'unresolvedQuestions', 'dependencies', 'securityImplications'];
const requestDigest = value => sha256(canonicalJson(value));
const confirmationRequestId = confirmationId => `requirements-confirm-${confirmationId}`;
const coreIds = Object.freeze(Array.from({ length: 12 }, (_, index) => `CORE-SDLC-R${String(index + 1).padStart(2, '0')}`));
const eerIds = Object.freeze(Array.from({ length: 9 }, (_, index) => `EER-R${String(index + 1).padStart(2, '0')}`));
// Transcribed from the owner-reviewed Core SDLC requirements proposal.
export const REVIEWED_CORE_REQUIREMENTS = Object.freeze([
  {
    "requirementId": "CORE-SDLC-R01",
    "title": "Project identity and repository integrity",
    "description": "Bind work to the registered project, its canonical published repository, and a separately authorized development workspace.",
    "acceptanceCriteria": [
      "Project reads preserve project ID, identity digest, canonical repository identity, and published repository root.",
      "A persisted OWNER-authorized workspace enrollment binds workspace realpath, Git common directory, origin, baseline and current commits, branch or detached state, and a complete working-tree inventory digest.",
      "Repository or workspace substitution is rejected; enrolling the recovery checkout does not rebind the project.",
      "A changed commit or inventory marks captured evidence **STALE** until revalidated.",
      "A cross-project or cross-repository workspace reference is rejected."
    ],
    "dependencies": [],
    "verification": "direct project/Git read-back, canonical inventory reconstruction, substitution fixtures, and restart read-back."
  },
  {
    "requirementId": "CORE-SDLC-R02",
    "title": "Engineering objective and guided discovery",
    "description": "Support new objectives, continuation, and project improvement with persistent clarification context.",
    "acceptanceCriteria": [
      "Each objective type starts a session bound to the selected project.",
      "Questions, answers, deferred assumptions, risks, and unresolved questions survive refresh and restart.",
      "Another project cannot read or advance that session.",
      "Repository observations are distinguished from assumptions in persisted data and Workhub."
    ],
    "dependencies": [
      "CORE-SDLC-R01"
    ],
    "verification": "disposable discovery sessions, browser review, and fresh-process read-back."
  },
  {
    "requirementId": "CORE-SDLC-R03",
    "title": "Requirements governance",
    "description": "Maintain traceable, revisioned requirements with an explicit human confirmation boundary.",
    "acceptanceCriteria": [
      "Each requirement has a stable ID, source references, discrete acceptance criteria, and acyclic dependencies.",
      "Governed publication advances the registry once and binds discovery to the same revision and digest.",
      "Stale or conflicting publication fails; an identical retry is idempotent.",
      "The registered project requires a current GitHub-authenticated OWNER session, active membership, and valid CSRF for confirmation.",
      "Confirmation has its own authoritative SA-01 event and is distinct from plan approval."
    ],
    "dependencies": [
      "CORE-SDLC-R02"
    ],
    "verification": "transaction, concurrency, authorization, replay, and restart fixtures; reconstruct the registry digest and inspect SA-01."
  },
  {
    "requirementId": "CORE-SDLC-R04",
    "title": "Architecture intelligence",
    "description": "Record decisions, alternatives, trade-offs, constraints, traceability, and unresolved choices.",
    "acceptanceCriteria": [
      "Each decision cites the requirements and repository evidence it addresses.",
      "Alternatives and trade-offs appear in review.",
      "Unresolved decisions remain explicitly unresolved.",
      "A changed source requirement flags dependent decisions for review."
    ],
    "dependencies": [
      "CORE-SDLC-R03"
    ],
    "verification": "persisted decision records, stale-reference tests, and browser review."
  },
  {
    "requirementId": "CORE-SDLC-R05",
    "title": "Engineering planning",
    "description": "Produce a dependency-aware, reviewable plan from confirmed requirements and genuine repository evidence.",
    "acceptanceCriteria": [
      "Work packages and tasks map to requirements and acceptance criteria.",
      "Dependencies are acyclic and drive ready/blocked states.",
      "File scope and verification commands cite actual repository observations.",
      "Material scope changes alter the immutable plan revision or canonical digest.",
      "OWNER approval binds the exact revision and digest without granting implementation or execution authority."
    ],
    "dependencies": [
      "CORE-SDLC-R03",
      "CORE-SDLC-R04"
    ],
    "verification": "plan/digest reconstruction, stale-plan tests, persisted schedule inspection, and browser review."
  },
  {
    "requirementId": "CORE-SDLC-R06",
    "title": "Controlled coding-agent execution",
    "description": "Admit and supervise only a specifically authorized task, with truthful provider provenance.",
    "acceptanceCriteria": [
      "Admission requires separate implementation authorization and a valid, task-specific, single-use execution grant.",
      "Files, commands, project, plan, task, and repository snapshot match the approved scope.",
      "Execution uses an isolated workspace and supervised process with recorded cancellation and recovery.",
      "Observed provider identity and activity are distinguished from a claimed label.",
      "Actual dispatch remains **DISABLED** until SDLC-02 independently qualifies OS-level filesystem, process, network, credential, provider-identity, cancellation, and recovery boundaries."
    ],
    "dependencies": [
      "CORE-SDLC-R05",
      "CORE-SDLC-R10",
      "CORE-SDLC-R11"
    ],
    "verification": "grant/admission tests and independent disposable OS-level adversarial qualification. Unit tests do not satisfy criterion 5."
  },
  {
    "requirementId": "CORE-SDLC-R07",
    "title": "Independent verification",
    "description": "Report actual checks against the changed implementation and applicable criteria.",
    "acceptanceCriteria": [
      "Evidence binds before/after snapshots and the changed-file inventory.",
      "Every claimed test result records the actual command, environment, exit code, and output reference.",
      "Each criterion is `VERIFIED`, failed, or unverified based on its evidence.",
      "Failed commands, incomplete evidence, or verification-workspace changes cannot produce `VERIFIED`.",
      "An implementing actor’s self-report is distinct from independent reproduction."
    ],
    "dependencies": [
      "CORE-SDLC-R05",
      "CORE-SDLC-R06"
    ],
    "verification": "successful and failing disposable runs, independent hash reconstruction, and source-diff inspection."
  },
  {
    "requirementId": "CORE-SDLC-R08",
    "title": "Delivery and feedback",
    "description": "Present delivery evidence for a **separate human delivery decision** and preserve feedback.",
    "acceptanceCriteria": [
      "Delivery readiness binds the exact project, approved plan ID/revision/digest, implementation snapshot, and verification evidence digest.",
      "A current authenticated OWNER with active membership may explicitly **ACCEPT** or **REJECT** that delivery; plan approval is insufficient.",
      "A stable request ID makes an identical decision retry idempotent; a conflicting retry fails.",
      "The authoritative decision is append-only, preserves earlier decisions, and survives fresh-process read-back.",
      "Rejection or requested changes remain visible and link to a follow-up without rewriting the earlier decision.",
      "Missing or contradictory verification evidence yields a conflict or blocked projection, never silent acceptance."
    ],
    "dependencies": [
      "CORE-SDLC-R07"
    ],
    "verification": "OWNER/CSRF/membership tests, exact-binding and replay tests, interruption/restart fixtures, and Workhub read-back. The proposed authority contract appears below."
  },
  {
    "requirementId": "CORE-SDLC-R09",
    "title": "Workhub and agent visibility",
    "description": "Show one truthful lifecycle and the next decision requiring attention.",
    "acceptanceCriteria": [
      "Workhub displays persisted requirements, plan, schedule, runtime, verification, and delivery states with source and timestamp.",
      "Scheduled tasks remain visually distinct from runtime execution records.",
      "Blockers and stale evidence agree with authoritative records after refresh and restart.",
      "Disabled providers are not represented as active.",
      "Read-only agent context retrieval cannot mutate governance records."
    ],
    "dependencies": [
      "CORE-SDLC-R03",
      "CORE-SDLC-R05",
      "CORE-SDLC-R06",
      "CORE-SDLC-R07",
      "CORE-SDLC-R08"
    ],
    "verification": "persisted fixture/read-model comparison, browser acceptance, and MCP read-only checks."
  },
  {
    "requirementId": "CORE-SDLC-R10",
    "title": "Security and containment",
    "description": "Enforce project isolation and fail closed on unqualified authority or execution.",
    "acceptanceCriteria": [
      "Registered-project OWNER confirmation policy derives from trusted project registration; changing the server checkout path cannot demote it to local-session confirmation.",
      "Missing canonical project data fails closed and cannot select unrelated legacy `.ec-airchitect/data`.",
      "Cross-project identity, membership, requirements, plan, task, and workspace substitutions are rejected.",
      "Membership revocation racing an OWNER decision cannot result in an authorized confirmation or acceptance.",
      "Provider inputs and evidence exclude application credentials unless specifically authorized; secrets are not exposed through inherited environment or logs.",
      "An unavailable or failed containment qualification leaves provider dispatch disabled.",
      "**Both identified P0 policy/data-root findings are corrected and independently tested before controlled provider execution.**"
    ],
    "dependencies": [
      "CORE-SDLC-R01"
    ],
    "verification": "checkout-path, storage-root, cross-project, membership-race, credential, and disabled-dispatch adversarial tests."
  },
  {
    "requirementId": "CORE-SDLC-R11",
    "title": "Reliability and recovery",
    "description": "Recover consistent authoritative state without duplicate decisions or work.",
    "acceptanceCriteria": [
      "Projections agree with their authoritative records after restart.",
      "Identical retries are idempotent; conflicting retries and stale revisions fail.",
      "Concurrent publication or admission yields at most one valid decision.",
      "Supported interrupted-transaction checkpoints recover consistently.",
      "Any untested in-flight browser interruption or physical crash behavior remains explicitly unverified."
    ],
    "dependencies": [
      "CORE-SDLC-R01",
      "CORE-SDLC-R03"
    ],
    "verification": "disposable concurrency/checkpoint fixtures followed by fresh-process and browser comparisons."
  },
  {
    "requirementId": "CORE-SDLC-R12",
    "title": "Product quality and maintainability",
    "description": "Keep the journey accessible, understandable, and compatible with the supported runtime.",
    "acceptanceCriteria": [
      "Chrome at 1440, 768, 375, and 320 px has no page-level horizontal overflow or clipped essential controls.",
      "Keyboard focus, accessible control names, and reduced-motion behavior are verified.",
      "Focused regressions, the full relevant suite, applicable production build, and browser acceptance run on **Node 26.13.0** before a supported-runtime pass is claimed.",
      "One authoritative source governs each lifecycle fact; parallel views identify their distinct meanings.",
      "Cleanup occurs only after call sites, persisted compatibility, and relevant tests have been assessed."
    ],
    "dependencies": [
      "CORE-SDLC-R09"
    ],
    "verification": "recorded `node --version`, commands and exit codes, Chrome evidence, and a bounded cleanup review. Earlier Node 23 results are historical only."
  }
].map(item => Object.freeze({ ...item, acceptanceCriteria: Object.freeze(item.acceptanceCriteria),
  dependencies: Object.freeze(item.dependencies) })));
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
async function processIsAlive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }

export class RequirementsError extends Error { constructor(code, details = {}) { super(code); this.name = 'RequirementsError'; this.code = code; Object.assign(this, details); } }

function validateEvidence(evidence, expected) {
  if (!Array.isArray(evidence)) throw new RequirementsError('REQUIREMENT_EVIDENCE_INVALID');
  return evidence.map(item => {
    if (!item || typeof item !== 'object' || !item.reference || !item.kind) throw new RequirementsError('REQUIREMENT_EVIDENCE_INVALID');
    if (item.projectId != null && String(item.projectId) !== expected.projectId) throw new RequirementsError('REQUIREMENT_EVIDENCE_PROJECT_MISMATCH');
    if (item.projectIdentityDigest != null && String(item.projectIdentityDigest) !== expected.projectIdentityDigest) throw new RequirementsError('REQUIREMENT_EVIDENCE_PROJECT_MISMATCH');
    const status = item.status ?? 'UNVERIFIED';
    if (!['CURRENT', 'STALE', 'CONTRADICTORY', 'UNAVAILABLE', 'UNVERIFIED'].includes(status)) throw new RequirementsError('REQUIREMENT_EVIDENCE_STATUS_INVALID');
    return { reference: String(item.reference), kind: String(item.kind), digest: item.digest == null ? null : String(item.digest), status, observedAt: item.observedAt == null ? null : String(item.observedAt), projectId: expected.projectId, projectIdentityDigest: expected.projectIdentityDigest };
  });
}

export function validateRequirementRecord(record, projectIdentity) {
  const expected = binding(projectIdentity);
  if (!record || record.schema !== REQUIREMENTS_SCHEMA) throw new RequirementsError('REQUIREMENTS_SCHEMA_INVALID');
  if (record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || record.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot) throw new RequirementsError('REQUIREMENTS_PROJECT_BINDING_MISMATCH');
  if (!Array.isArray(record.requirements) || !Number.isInteger(record.revision) || record.revision < 1) throw new RequirementsError('REQUIREMENTS_RECORD_INVALID');
  const ids = new Set();
  for (const requirement of record.requirements) {
    if (!requirement.requirementId || ids.has(requirement.requirementId) || !REQUIREMENT_CLASSIFICATIONS.includes(requirement.classification) || !REQUIREMENT_STATUSES.includes(requirement.status)) throw new RequirementsError('REQUIREMENT_RECORD_INVALID');
    ids.add(requirement.requirementId);
    if (!Array.isArray(requirement.acceptanceCriteria) || !requirement.acceptanceCriteria.length || !Array.isArray(requirement.history) || !requirement.history.length) throw new RequirementsError('REQUIREMENT_RECORD_INVALID');
    validateEvidence(requirement.evidence, expected);
  }
  if (record.initiatives != null) {
    if (!Array.isArray(record.initiatives) || record.initiatives.length !== 2 ||
        new Set(record.initiatives.map(item => item.initiativeId)).size !== 2) throw new RequirementsError('REQUIREMENTS_INITIATIVES_INVALID');
    const eer = record.initiatives.find(item => item.initiativeId === 'EER');
    const core = record.initiatives.find(item => item.initiativeId === 'CORE-SDLC');
    if (!eer || !core || eer.status !== 'DEFERRED' || !['PROPOSED', 'CONFIRMED'].includes(core.status) ||
        eer.digestKind !== 'registry-record-v1' || core.digestKind !== 'initiative-requirements-v1' ||
        !Array.isArray(eer.requirements) || !Array.isArray(core.requirements) ||
        eer.requirements.length !== 9 || core.requirements.length !== 12 ||
        eer.requirements.map(item => item.requirementId).sort().join(',') !== [...eerIds].sort().join(',') ||
        !eer.historicalRegistry || eer.historicalRegistry.integrityDigest !== eer.requirementsDigest ||
        eer.historicalRegistry.revision !== eer.requirementsRevision || eer.historicalRegistry.initiatives != null ||
        recordDigest(eer.historicalRegistry) !== eer.requirementsDigest ||
        !eer.historicalDiscovery || eer.historicalDiscovery.revision !== eer.discoveryRevision ||
        eer.historicalDiscovery.integrityDigest !== eer.discoveryDigest ||
        recordDigest(eer.historicalDiscovery) !== eer.discoveryDigest ||
        canonicalJson(eer.historicalRegistry.requirements) !== canonicalJson(eer.requirements) ||
        core.requirements.map(item => item.requirementId).sort().join(',') !== [...coreIds].sort().join(',') ||
        canonicalJson(core.requirements) !== canonicalJson(record.requirements) ||
        core.requirementsRevision !== record.revision || core.requirementsDigest !== sha256(canonicalJson(core.requirements)) ||
        !Number.isSafeInteger(core.discoveryRevision) || core.discoveryRevision <= eer.discoveryRevision ||
        record.requirements.some(item => item.status !== (core.status === 'PROPOSED' ? 'proposed' : 'accepted-for-planning')) ||
        !/^[a-f0-9]{64}$/.test(eer.requirementsDigest) ||
        !uuidV4.test(eer.discoverySessionId) || !uuidV4.test(core.discoverySessionId) ||
        !uuidV4.test(record.lastInitiativeTransition?.transitionId)) throw new RequirementsError('REQUIREMENTS_INITIATIVES_INVALID');
    validateRequirementRecord(eer.historicalRegistry, projectIdentity);
  }
  if (record.integrityDigest !== recordDigest(record)) throw new RequirementsError('REQUIREMENTS_INTEGRITY_INVALID');
  return record;
}

async function atomicWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temporary, file); try { await fs.chmod(file, 0o600); } catch {}
  const directory = await fs.open(path.dirname(file), 'r'); try { await directory.sync(); } catch {} finally { await directory.close(); }
}

export class RequirementsStore {
  #checkpoint;
  #offlineVerifierConfig;
  #protection;
  constructor(dataDirectory, projectIdentity, { checkpoint = null,
    offlineVerifierConfig = process.env.EC_OFFLINE_VERIFIER_CONFIG, protection } = {}) {
    this.#offlineVerifierConfig = offlineVerifierConfig;
    this.#protection = protection;
    if (checkpoint !== null && typeof checkpoint !== 'function') throw new RequirementsError('REQUIREMENTS_CONFIGURATION_INVALID');
    this.dataDirectory = dataDirectory; this.projectIdentity = binding(projectIdentity); this.#checkpoint = checkpoint;
  }
  #file() { return path.join(this.dataDirectory, 'requirements', `${this.projectIdentity.projectId}.json`); }
  async #lock() {
    const lock = `${this.#file()}.lock`; await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const owner = { token: crypto.randomUUID(), pid: process.pid, createdAt: now() };
      try {
        const handle = await fs.open(lock, 'wx', 0o600);
        try { await handle.writeFile(JSON.stringify(owner)); await handle.sync(); } finally { await handle.close(); }
        return async () => { try { const current = JSON.parse(await fs.readFile(lock, 'utf8')); if (current.token === owner.token) await fs.rm(lock, { force: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try { const current = JSON.parse(await fs.readFile(lock, 'utf8')); if (!(await processIsAlive(Number(current.pid))) && Date.now() - Date.parse(current.createdAt) > 30_000) await fs.rm(lock, { force: true }); } catch {}
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    throw new RequirementsError('REQUIREMENTS_BUSY');
  }
  async read() {
    const committed = await readCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
    if (committed) return validateRequirementRecord(committed.nextRequirements, this.projectIdentity);
    try { return validateRequirementRecord(JSON.parse(await fs.readFile(this.#file(), 'utf8')), this.projectIdentity); }
    catch (error) { if (error.code === 'ENOENT') return { schema: REQUIREMENTS_SCHEMA, ...this.projectIdentity, revision: 0, requirements: [], createdAt: null, updatedAt: null, integrityDigest: recordDigest({ schema: REQUIREMENTS_SCHEMA, ...this.projectIdentity, revision: 0, requirements: [], createdAt: null, updatedAt: null }) }; if (error instanceof SyntaxError) throw new RequirementsError('REQUIREMENTS_PERSISTENCE_INVALID'); throw error; }
  }
  async upsert(input, { expectedRevision = null } = {}) {
    const requirementId = String(input?.requirementId ?? '').trim();
    if (!requirementId) throw new RequirementsError('REQUIREMENT_ID_REQUIRED');
    if (!REQUIREMENT_CLASSIFICATIONS.includes(input.classification)) throw new RequirementsError('REQUIREMENT_CLASSIFICATION_INVALID');
    if (!REQUIREMENT_STATUSES.includes(input.status ?? 'proposed')) throw new RequirementsError('REQUIREMENT_STATUS_INVALID');
    if (!Array.isArray(input.acceptanceCriteria) || input.acceptanceCriteria.length === 0 || input.acceptanceCriteria.some(item => !String(item).trim())) throw new RequirementsError('REQUIREMENT_ACCEPTANCE_REQUIRED');
    await this.recover();
    const release = await this.#lock();
    try {
      if (await readCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId)) throw new RequirementsError('REQUIREMENTS_RECOVERY_REQUIRED');
      const current = await this.read();
      if (current.initiatives) throw new RequirementsError('REQUIREMENTS_GOVERNED_INITIATIVE_REQUIRED');
      if (expectedRevision != null && current.revision !== expectedRevision) throw new RequirementsError('REQUIREMENTS_REVISION_CONFLICT', { currentRevision: current.revision });
      const evidence = validateEvidence(input.evidence ?? [], this.projectIdentity);
      const at = now(); const prior = current.requirements.find(item => item.requirementId === requirementId);
      const nextRequirement = {
        requirementId, classification: input.classification, text: String(input.text ?? '').trim(), status: input.status ?? 'proposed', priority: input.priority == null ? null : String(input.priority), assumptions: unique(input.assumptions), constraints: unique(input.constraints), ambiguities: unique(input.ambiguities), exclusions: unique(input.exclusions), acceptanceCriteria: input.acceptanceCriteria.map(String), sourceReferences: unique(input.sourceReferences), evidence, unresolvedQuestions: unique(input.unresolvedQuestions), dependencies: unique(input.dependencies), securityImplications: unique(input.securityImplications), revision: (prior?.revision ?? 0) + 1, history: [...(prior?.history ?? []), { revision: (prior?.revision ?? 0) + 1, at, status: input.status ?? 'proposed', evidenceStatuses: evidence.map(item => item.status), sourceReferences: unique(input.sourceReferences) }], updatedAt: at,
      };
      const next = { schema: REQUIREMENTS_SCHEMA, ...this.projectIdentity, revision: current.revision + 1, requirements: [...current.requirements.filter(item => item.requirementId !== requirementId), nextRequirement].sort((a, b) => a.requirementId.localeCompare(b.requirementId)), createdAt: current.createdAt ?? at, updatedAt: at };
      next.integrityDigest = recordDigest(next); await atomicWrite(this.#file(), next); return nextRequirement;
    } finally { await release(); }
  }

  async transitionToCoreInitiative({ transitionId, reason, requirements: proposed, objective,
    investigation, expectedRevision, expectedDigest, expectedDiscoveryRevision,
    expectedDiscoveryDigest, repositoryIdentity, authorizeDeferral, readAuthorization,
    requireSession = () => {} }) {
    if (!uuidV4.test(String(transitionId ?? '')) || typeof reason !== 'string' || !reason.trim() ||
        reason.length > 2000 || !Array.isArray(proposed) || proposed.length !== 12 ||
        typeof objective !== 'string' || !objective.trim() || objective.length > 4000 ||
        !/^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repositoryIdentity ?? '') ||
        typeof authorizeDeferral !== 'function' || typeof readAuthorization !== 'function') {
      throw new RequirementsError('REQUIREMENTS_INITIATIVE_INPUT_INVALID');
    }
    const ids = proposed.map(item => item?.requirementId);
    if (ids.slice().sort().join(',') !== [...coreIds].sort().join(',') ||
        new Set(ids).size !== 12 || proposed.some(item => !item || typeof item !== 'object' ||
          Array.isArray(item) || Object.keys(item).some(key => !inputFields.includes(key))))
      throw new RequirementsError('REQUIREMENTS_INITIATIVE_SET_INVALID');
    const byId = new Map(proposed.map(item => [item.requirementId, item]));
    const visiting = new Set(), visited = new Set();
    const visit = id => {
      if (visiting.has(id)) throw new RequirementsError('REQUIREMENTS_DEPENDENCY_CYCLE');
      if (visited.has(id)) return;
      const deps = byId.get(id)?.dependencies;
      if (!Array.isArray(deps) || new Set(deps).size !== deps.length || deps.some(dep => !byId.has(dep) || dep === id))
        throw new RequirementsError('REQUIREMENTS_DEPENDENCY_INVALID');
      visiting.add(id); for (const dep of deps) visit(dep); visiting.delete(id); visited.add(id);
    };
    for (const id of ids) visit(id);
    if (REVIEWED_CORE_REQUIREMENTS.some(reviewed => {
      const item = proposed.find(value => value.requirementId === reviewed.requirementId);
      return !item || item.text !== `${reviewed.title} — ${reviewed.description}` ||
        canonicalJson(item.acceptanceCriteria) !== canonicalJson(reviewed.acceptanceCriteria) ||
        canonicalJson(item.dependencies) !== canonicalJson(reviewed.dependencies);
    })) throw new RequirementsError('REQUIREMENTS_REVIEWED_PROPOSAL_MISMATCH');
    if (investigation?.projectId !== this.projectIdentity.projectId ||
        investigation?.projectIdentityDigest !== this.projectIdentity.projectIdentityDigest ||
        investigation?.canonicalRepositoryRoot !== this.projectIdentity.canonicalRepositoryRoot ||
        !/^[a-f0-9]{64}$/.test(investigation?.scanIdentity ?? '')) {
      throw new RequirementsError('REQUIREMENTS_INITIATIVE_INVESTIGATION_INVALID');
    }
    const requestId = `requirements-defer-${transitionId}`;
    const fingerprint = requestDigest({ transitionId, reason: reason.trim(), proposed, objective: objective.trim(),
      investigation, expectedRevision, expectedDigest, expectedDiscoveryRevision, expectedDiscoveryDigest });
    await this.recover({ readAuthorization });
    const release = await this.#lock();
    try {
      const { GuidedProjectDiscoveryStore } = await import('./guided-project-discovery.mjs');
      const discovery = new GuidedProjectDiscoveryStore(this.dataDirectory, this.projectIdentity);
      return await discovery.withLock(async () => {
        requireSession();
        if (await readRequirementsTransaction(this.dataDirectory, this.projectIdentity.projectId))
          throw new RequirementsError('REQUIREMENTS_RECOVERY_REQUIRED');
        const current = await this.read(), currentDiscovery = await discovery.read();
        if (current.lastInitiativeTransition?.requestId === requestId) {
          if (current.lastInitiativeTransition.fingerprint !== fingerprint)
            throw new RequirementsError('REQUIREMENTS_INITIATIVE_CONFLICT');
          const authority = await readAuthorization();
          const view = authority?.view ?? authority;
          const event = view?.events?.find(item => item.command?.requestId === requestId);
          if (!event || event.command.type !== 'github-owner-requirements-deferred-v1' ||
              event.command.payload?.record?.coreRequirementsDigest !== current.integrityDigest ||
              event.command.payload?.record?.coreDiscoveryDigest !== currentDiscovery.integrityDigest)
            throw new RequirementsError('REQUIREMENTS_AUTHORITY_CONFLICT');
          const authorized = await authorizeDeferral({ deferral: event.command.payload.record, requestId, replay: true });
          return { registry: current, discovery: currentDiscovery, idempotent: true,
            authorization: { ...authorized, event } };
        }
        if (current.revision !== expectedRevision || current.integrityDigest !== expectedDigest)
          throw new RequirementsError('REQUIREMENTS_REVISION_CONFLICT');
        if (currentDiscovery.revision !== expectedDiscoveryRevision || currentDiscovery.integrityDigest !== expectedDiscoveryDigest)
          throw new RequirementsError('DISCOVERY_REVISION_CONFLICT');
        if (current.initiatives || current.requirements.length !== 9 ||
            current.requirements.some(item => item.status !== 'proposed') ||
            current.requirements.map(item => item.requirementId).sort().join(',') !== [...eerIds].sort().join(','))
          throw new RequirementsError('REQUIREMENTS_EER_STATE_INVALID');
        const eerSession = currentDiscovery.sessions.find(item => item.requirementsRevision === current.revision &&
          item.requirementsDigest === current.integrityDigest &&
          item.requirementIds.slice().sort().join(',') === [...eerIds].sort().join(','));
        if (!eerSession || eerSession.status !== 'REQUIREMENTS_REVIEW' ||
            eerSession.questions.some(item => item.resolution === 'open'))
          throw new RequirementsError('REQUIREMENTS_EER_DISCOVERY_INVALID');
        const at = now(), coreSessionId = crypto.randomUUID();
        const nextRequirements = proposed.map(item => {
          if (item.status !== 'proposed' || !REQUIREMENT_CLASSIFICATIONS.includes(item.classification) ||
              !String(item.text ?? '').trim() || !Array.isArray(item.acceptanceCriteria) ||
              !item.acceptanceCriteria.length || item.acceptanceCriteria.some(value => !String(value).trim()) ||
              new Set(item.acceptanceCriteria.map(value => String(value).trim())).size !== item.acceptanceCriteria.length)
            throw new RequirementsError('REQUIREMENTS_INITIATIVE_SET_INVALID');
          const evidence = validateEvidence(item.evidence ?? [], this.projectIdentity);
          const references = unique(item.sourceReferences);
          if (!evidence.some(value => value.kind === 'user-objective' && value.status === 'CURRENT') ||
              !evidence.some(value => value.kind === 'repository-source' && value.status === 'CURRENT' ||
                value.kind === 'repository-scan' && value.status === 'CURRENT' && value.digest === investigation.scanIdentity) ||
              evidence.some(value => !references.includes(value.reference)))
            throw new RequirementsError('REQUIREMENTS_TRACEABILITY_REQUIRED');
          return { requirementId: item.requirementId, classification: item.classification,
            text: String(item.text).trim(), status: 'proposed', priority: item.priority == null ? null : String(item.priority),
            assumptions: unique(item.assumptions), constraints: unique(item.constraints),
            ambiguities: unique(item.ambiguities), exclusions: unique(item.exclusions),
            acceptanceCriteria: item.acceptanceCriteria.map(String), sourceReferences: references,
            evidence, unresolvedQuestions: unique(item.unresolvedQuestions), dependencies: unique(item.dependencies),
            securityImplications: unique(item.securityImplications), revision: 1,
            history: [{ revision: 1, at, status: 'proposed', evidenceStatuses: evidence.map(value => value.status),
              sourceReferences: unique(item.sourceReferences) }], updatedAt: at };
        }).sort((a, b) => a.requirementId.localeCompare(b.requirementId));
        const eerSnapshot = structuredClone(current.requirements);
        const next = { ...current, revision: current.revision + 1, requirements: nextRequirements,
          initiatives: [
            { initiativeId: 'EER', name: 'External Evidence Reconciliation', purpose: 'Preserved and deferred',
              status: 'DEFERRED', digestKind: 'registry-record-v1',
              requirementsRevision: current.revision, requirementsDigest: current.integrityDigest,
              discoverySessionId: eerSession.sessionId, discoveryRevision: currentDiscovery.revision,
              discoveryDigest: currentDiscovery.integrityDigest, requirements: eerSnapshot,
              historicalRegistry: structuredClone(current), historicalDiscovery: structuredClone(currentDiscovery),
              history: [{ revision: current.revision, digest: current.integrityDigest, status: 'PROPOSED' },
                { revision: current.revision, digest: current.integrityDigest, status: 'DEFERRED', requestId }] },
            { initiativeId: 'CORE-SDLC', name: 'Core SDLC End-to-End Demonstration',
              purpose: 'Complete governed SDLC journey', status: 'PROPOSED',
              digestKind: 'initiative-requirements-v1',
              requirementsRevision: current.revision + 1, requirementsDigest: sha256(canonicalJson(nextRequirements)),
              discoverySessionId: coreSessionId, discoveryRevision: currentDiscovery.revision + 1,
              requirements: nextRequirements, history: [{ revision: current.revision + 1,
                digest: sha256(canonicalJson(nextRequirements)), status: 'PROPOSED' }] },
          ], lastInitiativeTransition: { transitionId, requestId, fingerprint, at }, updatedAt: at };
        next.integrityDigest = recordDigest(next);
        const coreSession = { sessionId: coreSessionId, initiativeId: 'CORE-SDLC',
          projectId: this.projectIdentity.projectId, projectIdentityDigest: this.projectIdentity.projectIdentityDigest,
          canonicalRepositoryRoot: this.projectIdentity.canonicalRepositoryRoot, intent: 'improve',
          objective: objective.trim(), objectiveDigest: sha256(objective.trim()),
          scanIdentity: { scanAt: investigation.scanAt ?? at, scanIdentity: investigation.scanIdentity },
          investigation, questions: [], responses: [], requirementIds: nextRequirements.map(item => item.requirementId),
          requirementsRevision: next.revision, requirementsDigest: next.integrityDigest,
          confirmedAt: null, status: 'REQUIREMENTS_REVIEW', assumptions: [], risks: [], createdAt: at, updatedAt: at };
        const nextDiscovery = { ...currentDiscovery, revision: currentDiscovery.revision + 1,
          sessions: [...currentDiscovery.sessions.map(item => item.sessionId === eerSession.sessionId ?
            { ...item, initiativeId: 'EER', status: 'DEFERRED', deferredAt: at, deferralRequestId: requestId, updatedAt: at } : item),
          coreSession], updatedAt: at };
        nextDiscovery.integrityDigest = recordDigest(nextDiscovery);
        const deferral = { schema: 'EC-ARCHAITECT-GITHUB-OWNER-REQUIREMENTS-DEFERRAL-V1', requestId,
          projectId: this.projectIdentity.projectId, projectIdentityDigest: this.projectIdentity.projectIdentityDigest,
          canonicalRepositoryRoot: this.projectIdentity.canonicalRepositoryRoot, repositoryIdentity,
          eerInitiativeId: 'EER', eerRequirementsRevision: current.revision,
          eerRequirementsDigest: current.integrityDigest, eerDiscoverySessionId: eerSession.sessionId,
          eerDiscoveryRevision: currentDiscovery.revision, eerDiscoveryDigest: currentDiscovery.integrityDigest,
          coreInitiativeId: 'CORE-SDLC', coreDiscoverySessionId: coreSessionId,
          coreRequirementsRevision: next.revision, coreRequirementsDigest: next.integrityDigest,
          coreDiscoveryRevision: nextDiscovery.revision, coreDiscoveryDigest: nextDiscovery.integrityDigest,
          reason: reason.trim(), decision: 'DEFERRED', requestedAt: at };
        let transaction = await prepareInitiativeTransaction(this.dataDirectory, this.projectIdentity.projectId, {
          requestId, fingerprint, deferral, previousRequirementsDigest: current.integrityDigest,
          previousDiscoveryDigest: currentDiscovery.integrityDigest, nextRequirements: next, nextDiscovery });
        await this.#checkpoint?.('after-initiative-prepared');
        let authorized;
        try {
          requireSession();
          authorized = await authorizeDeferral({ deferral, requestId, replay: false });
        } catch (error) {
          const authority = await readAuthorization().catch(() => null);
          const event = (authority?.view ?? authority)?.events?.find(item => item.command?.requestId === requestId);
          if (!event) {
            if (authority) await clearCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
            throw error;
          }
          if (event.command.type !== 'github-owner-requirements-deferred-v1' ||
              Object.entries(deferral).some(([key, value]) => event.command.payload?.record?.[key] !== value))
            throw new RequirementsError('REQUIREMENTS_AUTHORITY_CONFLICT');
          authorized = { event, duplicate: true, view: authority?.view ?? authority };
        }
        const event = authorized?.event;
        if (event?.command?.type !== 'github-owner-requirements-deferred-v1' ||
            event.command.requestId !== requestId ||
            Object.entries(deferral).some(([key, value]) => event.command.payload?.record?.[key] !== value))
          throw new RequirementsError('REQUIREMENTS_AUTHORITY_CONFLICT');
        await this.#checkpoint?.('after-initiative-authority');
        transaction = await commitInitiativeTransaction(this.dataDirectory, this.projectIdentity.projectId, transaction, event);
        await this.#checkpoint?.('after-initiative-marker');
        await atomicRecordWrite(this.#file(), transaction.nextRequirements);
        await this.#checkpoint?.('after-initiative-requirements');
        await atomicRecordWrite(path.join(this.dataDirectory, 'guided-discovery', `${this.projectIdentity.projectId}.json`), transaction.nextDiscovery);
        await this.#checkpoint?.('after-initiative-discovery');
        await clearCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
        return { registry: next, discovery: nextDiscovery, idempotent: Boolean(authorized.duplicate), authorization: authorized };
      });
    } finally { await release(); }
  }

  async recover({ readAuthorization = null } = {}) {
    if (!(await readRequirementsTransaction(this.dataDirectory, this.projectIdentity.projectId))) return false;
    const release = await this.#lock();
    try {
      const { GuidedProjectDiscoveryStore, validateGuidedDiscoveryRecord } = await import('./guided-project-discovery.mjs');
      const discovery = new GuidedProjectDiscoveryStore(this.dataDirectory, this.projectIdentity);
      return await discovery.withLock(async () => {
        let committed = await readRequirementsTransaction(this.dataDirectory, this.projectIdentity.projectId);
        if (!committed) return false;
        if (['EC-ARCHAITECT-REQUIREMENTS-CONFIRMATION-TRANSACTION-V1', 'EC-ARCHAITECT-REQUIREMENTS-INITIATIVE-TRANSACTION-V1'].includes(committed.schema) && committed.phase === 'PREPARED') {
          if (typeof readAuthorization !== 'function') throw new RequirementsError('REQUIREMENTS_RECOVERY_REQUIRED');
          const observed = await readAuthorization();
          const view = observed?.view ?? observed;
          if (!Array.isArray(view?.events)) throw new RequirementsError('REQUIREMENTS_AUTHORITY_UNAVAILABLE');
          const matches = view.events.filter(event => event.command?.requestId === committed.requestId);
          if (matches.length > 1) throw new RequirementsError('REQUIREMENTS_AUTHORITY_CONFLICT');
          if (!matches.length) {
            await clearCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
            return false;
          }
          const event = matches[0], record = event.command?.payload?.record;
          const initiative = committed.schema === 'EC-ARCHAITECT-REQUIREMENTS-INITIATIVE-TRANSACTION-V1';
          const bound = initiative ? committed.deferral : committed.confirmation;
          if (event.command.type !== (initiative ? 'github-owner-requirements-deferred-v1' : 'github-owner-requirements-confirmed-v1') ||
              event.command.payload == null || Object.keys(event.command.payload).length !== 1 ||
              !record || Object.entries(bound).some(([key, value]) => record[key] !== value) ||
              (initiative ? record.requestId !== committed.nextRequirements.lastInitiativeTransition?.requestId :
                record.confirmationId !== committed.nextRequirements.lastGovernedConfirmation?.confirmationId)) {
            throw new RequirementsError('REQUIREMENTS_AUTHORITY_CONFLICT');
          }
          committed = initiative ?
            await commitInitiativeTransaction(this.dataDirectory, this.projectIdentity.projectId, committed, event) :
            await commitConfirmationTransaction(this.dataDirectory, this.projectIdentity.projectId, committed, event);
        }
        if (committed.schema === 'EC-ARCHAITECT-REQUIREMENTS-INITIATIVE-TRANSACTION-V1') {
          if (typeof readAuthorization !== 'function') throw new RequirementsError('REQUIREMENTS_RECOVERY_REQUIRED');
          const observed = await readAuthorization();
          const view = observed?.view ?? observed;
          const event = view?.events?.find(item => item.command?.requestId === committed.requestId);
          if (!event || event.command.type !== 'github-owner-requirements-deferred-v1' ||
              event.eventId !== committed.event?.eventId || event.sequence !== committed.event?.sequence ||
              event.eventHash !== committed.event?.eventHash ||
              Object.entries(committed.deferral).some(([key, value]) => event.command.payload?.record?.[key] !== value))
            throw new RequirementsError('REQUIREMENTS_AUTHORITY_CONFLICT');
        }
        validateRequirementRecord(committed.nextRequirements, this.projectIdentity);
        validateGuidedDiscoveryRecord(committed.nextDiscovery, this.projectIdentity);
        const requirementFile = this.#file();
        const discoveryFile = path.join(this.dataDirectory, 'guided-discovery', `${this.projectIdentity.projectId}.json`);
        let currentRequirements;
        try { currentRequirements = validateRequirementRecord(JSON.parse(await fs.readFile(requirementFile, 'utf8')), this.projectIdentity); }
        catch (error) {
          if (error.code !== 'ENOENT' || committed.previousRequirementsDigest !== recordDigest({ schema: REQUIREMENTS_SCHEMA, ...this.projectIdentity, revision: 0, requirements: [], createdAt: null, updatedAt: null })) throw error;
          currentRequirements = { integrityDigest: committed.previousRequirementsDigest };
        }
        const currentDiscovery = validateGuidedDiscoveryRecord(JSON.parse(await fs.readFile(discoveryFile, 'utf8')), this.projectIdentity);
        if (![committed.previousRequirementsDigest, committed.nextRequirements.integrityDigest].includes(currentRequirements.integrityDigest) || ![committed.previousDiscoveryDigest, committed.nextDiscovery.integrityDigest].includes(currentDiscovery.integrityDigest)) throw new RequirementsError('REQUIREMENTS_RECOVERY_CONFLICT');
        if (currentRequirements.integrityDigest !== committed.nextRequirements.integrityDigest) await atomicRecordWrite(requirementFile, committed.nextRequirements);
        if (currentDiscovery.integrityDigest !== committed.nextDiscovery.integrityDigest) await atomicRecordWrite(discoveryFile, committed.nextDiscovery);
        await clearCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
        return true;
      });
    } finally { await release(); }
  }

  async reviseWithDiscovery({ sessionId, requirements: proposed, expectedRevision, expectedDigest,
    expectedDiscoveryRevision, expectedDiscoveryDigest, sessionAssumptions, sessionRisks, correctionDigest }) {
    if (!Array.isArray(proposed) || ![2, 9, 12].includes(proposed.length) || new Set(proposed.map(item => item.requirementId)).size !== proposed.length) throw new RequirementsError('REQUIREMENTS_SET_INVALID');
    if ([9, 12].includes(proposed.length)) {
      const ids = new Set(proposed.map(item => item.requirementId));
      const expectedIds = proposed.length === 9 ? eerIds : coreIds;
      if ([...ids].some(id => !expectedIds.includes(id)) ||
          proposed.some(item => !Array.isArray(item.dependencies) ||
            new Set(item.dependencies).size !== item.dependencies.length ||
            item.dependencies.some(dep => !ids.has(dep) || dep === item.requirementId))) throw new RequirementsError('REQUIREMENTS_DEPENDENCY_INVALID');
      const visiting = new Set(), visited = new Set();
      const visit = id => { if (visiting.has(id)) throw new RequirementsError('REQUIREMENTS_DEPENDENCY_CYCLE'); if (visited.has(id)) return; visiting.add(id); for (const dep of proposed.find(item => item.requirementId === id).dependencies) visit(dep); visiting.delete(id); visited.add(id); };
      for (const id of ids) visit(id);
    }
    const fingerprint = requestDigest({ sessionId, ...(correctionDigest ? { correctionDigest } : {}), proposed: proposed.map(item => Object.fromEntries(inputFields.map(field => [field, item[field] ?? null]))).sort((a, b) => a.requirementId.localeCompare(b.requirementId)), expectedRevision, expectedDigest, expectedDiscoveryRevision, expectedDiscoveryDigest, sessionAssumptions: sessionAssumptions == null ? null : unique(sessionAssumptions), sessionRisks: sessionRisks == null ? null : unique(sessionRisks) });
    await this.recover();
    const { GuidedProjectDiscoveryStore } = await import('./guided-project-discovery.mjs');
    const discovery = new GuidedProjectDiscoveryStore(this.dataDirectory, this.projectIdentity);
    // The unlocked read only selects lock order. Check the actual session again
    // under lock. No lock is held across recovery or reacquired by the route.
    const correction = correctionDigest !== undefined ||
      Boolean((await discovery.read()).sessions.find(item => item.sessionId === sessionId)?.correction);
    const revise = async () => {
      const release = await this.#lock();
      try {
        return await discovery.withLock(async () => {
          if (await readCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId)) throw new RequirementsError('REQUIREMENTS_RECOVERY_REQUIRED');
          const current = await this.read(), currentDiscovery = await discovery.read();
          if (current.revision === expectedRevision + 1 && current.lastGovernedRevision?.fingerprint === fingerprint && currentDiscovery.sessions.some(item => item.sessionId === sessionId && item.requirementsRevision === current.revision && item.requirementsDigest === current.integrityDigest)) return { registry: current, discovery: currentDiscovery, idempotent: true };
          if (current.revision !== expectedRevision || current.integrityDigest !== expectedDigest) throw new RequirementsError('REQUIREMENTS_REVISION_CONFLICT');
          if (currentDiscovery.revision !== expectedDiscoveryRevision || currentDiscovery.integrityDigest !== expectedDiscoveryDigest) throw new RequirementsError('DISCOVERY_REVISION_CONFLICT');
          const session = currentDiscovery.sessions.find(item => item.sessionId === sessionId);
          // Starting a correction is distinct from editing a pending draft. The
          // previous confirmed pair remains readable on its discovery session.
          if (session?.correction && !correction) throw new RequirementsError('DISCOVERY_REVISION_CONFLICT');
          let predecessor;
          if (correctionDigest !== undefined) {
            const source = session?.correction;
            predecessor = currentDiscovery.sessions.find(item => item.sessionId === current.lastLocalConfirmation?.sessionId);
            if (!source || source.feedbackDigest !== correctionDigest || session.intent !== 'improve' ||
                currentDiscovery.sessions.at(-1) !== session || session.requirementIds.length || session.requirementsRevision != null ||
                current.initiatives || predecessor?.status !== 'CONFIRMED' || predecessor.requirementsDigest !== current.integrityDigest ||
                predecessor.requirementsRevision !== current.revision || current.requirements.length !== 2 || proposed.length !== 2 ||
                !current.requirements.some(item => item.requirementId === source.requirementId) ||
                current.requirements.some(item => item.status !== 'accepted-for-planning' || !predecessor.requirementIds.includes(item.requirementId)) ||
                proposed.some(item => !item.sourceReferences?.includes(`feedback:${source.requestId}:${correctionDigest}`)))
              throw new RequirementsError('REQUIREMENTS_SESSION_INVALID');
          }
          const initial = [2, 9].includes(proposed.length) && current.revision === 0 && current.requirements.length === 0 && session?.requirementIds.length === 0 && session?.requirementsRevision == null;
          if (!session || session.status !== 'REQUIREMENTS_REVIEW' || (!initial && !predecessor && (session.requirementsRevision !== current.revision || session.requirementIds.length !== proposed.length || current.requirements.length !== proposed.length)) || session.questions.some(item => item.resolution === 'open')) throw new RequirementsError('REQUIREMENTS_SESSION_INVALID');
          if (proposed.some(item => (!initial && !(predecessor ?? session).requirementIds.includes(item.requirementId)) || item.status !== 'proposed' || !REQUIREMENT_CLASSIFICATIONS.includes(item.classification) || !Array.isArray(item.acceptanceCriteria) || !item.acceptanceCriteria.length || item.acceptanceCriteria.some(value => !String(value).trim()))) throw new RequirementsError('REQUIREMENTS_SET_INVALID');
          const at = now();
          const nextRequirements = proposed.map(item => {
            const prior = current.requirements.find(value => value.requirementId === item.requirementId);
            if ((!prior && !initial) || (prior && prior.classification !== item.classification)) throw new RequirementsError('REQUIREMENTS_SET_INVALID');
            const evidence = validateEvidence(item.evidence ?? [], this.projectIdentity);
            if (!String(item.text ?? '').trim() || new Set(item.acceptanceCriteria.map(value => String(value).trim())).size !== item.acceptanceCriteria.length) throw new RequirementsError('REQUIREMENTS_SET_INVALID');
            const objectiveTrace = evidence.some(value => value.kind === 'user-objective' && value.status === 'CURRENT');
            const repositoryTrace = evidence.some(value => value.kind === 'repository-source' && value.status === 'CURRENT') ||
              evidence.some(value => value.kind === 'repository-scan' && value.status === 'CURRENT' && value.digest === session.scanIdentity.scanIdentity);
            if ((!initial && !predecessor && (canonicalJson(evidence) !== canonicalJson(prior.evidence) || canonicalJson(unique(item.sourceReferences)) !== canonicalJson(prior.sourceReferences))) || !objectiveTrace || !repositoryTrace) throw new RequirementsError('REQUIREMENTS_TRACEABILITY_REQUIRED');
            const revision = (prior?.revision ?? 0) + 1;
            return { ...prior, requirementId: item.requirementId, classification: item.classification, text: String(item.text ?? '').trim(), status: 'proposed', priority: item.priority == null ? null : String(item.priority), assumptions: unique(item.assumptions), constraints: unique(item.constraints), ambiguities: unique(item.ambiguities), exclusions: unique(item.exclusions), acceptanceCriteria: item.acceptanceCriteria.map(String), sourceReferences: unique(item.sourceReferences), evidence, unresolvedQuestions: unique(item.unresolvedQuestions), dependencies: unique(item.dependencies), securityImplications: unique(item.securityImplications), revision, history: [...(prior?.history ?? []), { revision, at, status: 'proposed', evidenceStatuses: evidence.map(value => value.status), sourceReferences: unique(item.sourceReferences) }], updatedAt: at };
          });
          nextRequirements.sort((a, b) => a.requirementId.localeCompare(b.requirementId));
          const next = { ...current, revision: current.revision + 1, requirements: nextRequirements,
            ...(current.initiatives ? { initiatives: current.initiatives.map(item => item.initiativeId === 'CORE-SDLC' ?
              { ...item, requirementsRevision: current.revision + 1, discoveryRevision: currentDiscovery.revision + 1,
                requirementsDigest: sha256(canonicalJson(nextRequirements)), requirements: nextRequirements,
                history: [...item.history, { revision: current.revision + 1,
                  digest: sha256(canonicalJson(nextRequirements)), status: 'PROPOSED' }] } : item) } : {}),
            updatedAt: at, lastGovernedRevision: { sessionId, fingerprint } };
          next.integrityDigest = recordDigest(next);
          const nextDiscovery = { ...currentDiscovery, revision: currentDiscovery.revision + 1, sessions: currentDiscovery.sessions.map(item =>
            item === predecessor ? { ...item, supersededRequirements: current, supersededBy: sessionId } :
            item.sessionId === sessionId ? { ...item, requirementIds: next.requirements.map(value => value.requirementId), requirementsRevision: next.revision, requirementsDigest: next.integrityDigest, ...(sessionAssumptions == null ? {} : { assumptions: unique(sessionAssumptions) }), ...(sessionRisks == null ? {} : { risks: unique(sessionRisks) }), updatedAt: at } : item), updatedAt: at };
          nextDiscovery.integrityDigest = recordDigest(nextDiscovery);
          const publish = async () => {
            await commitTransaction(this.dataDirectory, this.projectIdentity.projectId, { fingerprint, previousRequirementsDigest: current.integrityDigest, previousDiscoveryDigest: currentDiscovery.integrityDigest, nextRequirements: next, nextDiscovery });
          };
          if (session.correction) {
            await this.#publishCorrection(session, publish);
            await this.#checkpoint?.('after-correction-publication');
          } else await publish();
          await atomicRecordWrite(this.#file(), next);
          await atomicRecordWrite(path.join(this.dataDirectory, 'guided-discovery', `${this.projectIdentity.projectId}.json`), nextDiscovery);
          await clearCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
          return { registry: next, discovery: nextDiscovery, idempotent: false };
        });
      } finally { await release(); }
    };
    if (!correction) return revise();
    // Plan -> requirements -> discovery -> feedback -> SA-01 read.
    const { EngineeringPlanStore } = await import('./engineering-plan-approval.mjs');
    return new EngineeringPlanStore(this.dataDirectory, this.projectIdentity)
      .withLockedRegistry(revise, { historicalRead: true });
  }

  async #publishCorrection(session, publish) {
    const { DeliveryFeedbackStore, correctionSource, requireCurrentFeedback } = await import('./delivery-feedback-contracts.mjs');
    const { readReviewProjects, readTaskReconciliation, readVerifierConfiguration } = await import('./workspace-read-models.mjs');
    const { installationBinding } = await import('./authorization/owner-bootstrap.mjs');
    const { createProjectIdentity } = await import('./platform-contracts.mjs');
    const store = new DeliveryFeedbackStore(this.dataDirectory, this.projectIdentity);
    return store.withLockedFeedback(async history => {
      const validate = async () => {
        try {
          const source = correctionSource(history, session.correction.requestId);
          if (canonicalJson(source) !== canonicalJson(session.correction)) throw Error('FEEDBACK_BINDING_INVALID');
          const protection = this.#protection ?? installationBinding(process.env.EC_PROTECTED_INSTALLATION, this.dataDirectory);
          const matches = (await readReviewProjects(this.dataDirectory, protection))
            .filter(item => item.id === this.projectIdentity.projectId);
          const [project] = matches;
          if (matches.length !== 1 || project.repositoryIdentity || protection?.projectId === project.id ||
              canonicalJson(binding(await createProjectIdentity(project))) !== canonicalJson(this.projectIdentity))
            throw Error('REVIEW_PROJECT_UNAVAILABLE');
          const config = await readVerifierConfiguration(this.dataDirectory, this.#offlineVerifierConfig);
          const review = await readTaskReconciliation({ dataDirectory: this.dataDirectory, project,
            selection: source, directory: config?.operationDirectory, correctionSessionId: session.sessionId });
          requireCurrentFeedback(review, source);
        } catch (cause) {
          throw new RequirementsError('PROJECT_STATE_STALE', { cause });
        }
      };
      await validate();
      await this.#checkpoint?.('before-correction-publication');
      await validate();
      return publish();
    });
  }

  async confirmLocalWithDiscovery({ sessionId, expectedRevision, expectedDiscoveryRevision }) {
    await this.recover();
    const fingerprint = requestDigest({ sessionId, expectedRevision, expectedDiscoveryRevision });
    const release = await this.#lock();
    try {
      const { GuidedProjectDiscoveryStore } = await import('./guided-project-discovery.mjs');
      const discovery = new GuidedProjectDiscoveryStore(this.dataDirectory, this.projectIdentity);
      return await discovery.withLock(async () => {
        const current = await this.read(), guided = await discovery.read();
        const session = guided.sessions.find(item => item.sessionId === sessionId);
        if (current.lastLocalConfirmation?.fingerprint === fingerprint && session?.status === 'CONFIRMED' &&
            session.requirementsDigest === current.integrityDigest) return { registry: current, discovery: guided, idempotent: true };
        if (current.revision !== expectedRevision || guided.revision !== expectedDiscoveryRevision)
          throw new RequirementsError('REQUIREMENTS_REVISION_CONFLICT');
        if (current.initiatives || current.requirements.length !== 2 || !session || session.status !== 'REQUIREMENTS_REVIEW' ||
            session.requirementsRevision !== current.revision || session.requirementsDigest !== current.integrityDigest ||
            session.requirementIds.length !== 2 || new Set(session.requirementIds).size !== 2 ||
            session.questions.some(item => item.resolution === 'open') ||
            current.requirements.some(item => !session.requirementIds.includes(item.requirementId) || item.status !== 'proposed' || item.unresolvedQuestions.length))
          throw new RequirementsError('REQUIREMENTS_CONFIRMATION_INVALID');
        const at = now();
        const next = { ...current, revision: current.revision + 1, updatedAt: at,
          lastLocalConfirmation: { sessionId, fingerprint },
          requirements: current.requirements.map(item => ({ ...item, status: 'accepted-for-planning',
            revision: item.revision + 1, updatedAt: at, history: [...item.history, { revision: item.revision + 1,
              at, status: 'accepted-for-planning', evidenceStatuses: item.evidence.map(value => value.status), sourceReferences: item.sourceReferences }] })) };
        next.integrityDigest = recordDigest(next);
        const nextDiscovery = { ...guided, revision: guided.revision + 1, updatedAt: at,
          sessions: guided.sessions.map(item => item.sessionId === sessionId ? { ...item, status: 'CONFIRMED',
            requirementsRevision: next.revision, confirmedRequirementsRevision: next.revision,
            requirementsDigest: next.integrityDigest, confirmedAt: at, updatedAt: at } : item) };
        nextDiscovery.integrityDigest = recordDigest(nextDiscovery);
        await this.#checkpoint?.('before-local-publication');
        await commitTransaction(this.dataDirectory, this.projectIdentity.projectId, { fingerprint, sessionId,
          previousRequirementsDigest: current.integrityDigest, previousDiscoveryDigest: guided.integrityDigest,
          nextRequirements: next, nextDiscovery });
        await this.#checkpoint?.('after-local-publication');
        await atomicRecordWrite(this.#file(), next);
        await this.#checkpoint?.('after-local-requirements');
        await atomicRecordWrite(path.join(this.dataDirectory, 'guided-discovery', `${this.projectIdentity.projectId}.json`), nextDiscovery);
        await this.#checkpoint?.('after-local-discovery');
        await clearCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
        return { registry: next, discovery: nextDiscovery, idempotent: false };
      });
    } finally { await release(); }
  }

  async confirmWithDiscovery({ sessionId, confirmationId, expectedRevision, expectedDigest,
    expectedDiscoveryRevision, expectedDiscoveryDigest, repositoryIdentity,
    authorizeConfirmation, readAuthorization, requireSession = () => {} }) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(confirmationId ?? '')) ||
        typeof repositoryIdentity !== 'string' || !/^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repositoryIdentity) ||
        typeof authorizeConfirmation !== 'function' || typeof readAuthorization !== 'function') {
      throw new RequirementsError('REQUIREMENTS_CONFIRMATION_AUTHORIZATION_REQUIRED');
    }
    const fingerprint = requestDigest({ sessionId, confirmationId, expectedRevision, expectedDigest,
      expectedDiscoveryRevision, expectedDiscoveryDigest });
    await this.recover({ readAuthorization });
    // Lock order is fixed: requirements registry -> guided discovery -> SA-01
    // host aggregate -> SA-01 project aggregate. No authorization callback may
    // acquire either requirements lock in reverse order.
    const release = await this.#lock();
    try {
      const { GuidedProjectDiscoveryStore } = await import('./guided-project-discovery.mjs');
      const discovery = new GuidedProjectDiscoveryStore(this.dataDirectory, this.projectIdentity);
      return await discovery.withLock(async () => {
        requireSession();
        if (await readRequirementsTransaction(this.dataDirectory, this.projectIdentity.projectId)) throw new RequirementsError('REQUIREMENTS_RECOVERY_REQUIRED');
        const current = await this.read(), currentDiscovery = await discovery.read();
        const session = currentDiscovery.sessions.find(item => item.sessionId === sessionId);
        if (current.lastGovernedConfirmation?.confirmationId === confirmationId) {
          if (current.lastGovernedConfirmation.fingerprint !== fingerprint || current.lastGovernedConfirmation.sessionId !== sessionId) throw new RequirementsError('REQUIREMENTS_CONFIRMATION_CONFLICT');
          const authority = await readAuthorization();
          const view = authority?.view ?? authority;
          const event = view?.events?.find(item => item.command?.requestId === confirmationRequestId(confirmationId));
          const record = event?.command?.payload?.record;
          const confirmedSession = currentDiscovery.sessions.find(item => item.sessionId === sessionId);
          if (!event || event.command.type !== 'github-owner-requirements-confirmed-v1' || !record ||
              record.confirmationId !== confirmationId || record.projectId !== this.projectIdentity.projectId ||
              record.projectIdentityDigest !== this.projectIdentity.projectIdentityDigest ||
              record.canonicalRepositoryRoot !== this.projectIdentity.canonicalRepositoryRoot ||
              record.requirementsRevision !== expectedRevision || record.requirementsDigest !== expectedDigest ||
              record.discoverySessionId !== sessionId || record.discoveryRevision !== expectedDiscoveryRevision ||
              record.discoveryDigest !== expectedDiscoveryDigest ||
              record.confirmedRequirementsRevision !== current.revision ||
              record.confirmedRequirementsDigest !== current.integrityDigest ||
              record.confirmedDiscoveryRevision !== currentDiscovery.revision ||
              record.confirmedDiscoveryDigest !== currentDiscovery.integrityDigest ||
              confirmedSession?.status !== 'CONFIRMED' || confirmedSession.confirmationId !== confirmationId ||
              confirmedSession.confirmedRequirementsRevision !== current.revision ||
              confirmedSession.confirmedDiscoveryRevision !== currentDiscovery.revision ||
              confirmedSession.requirementsDigest !== current.integrityDigest ||
              confirmedSession.confirmationSourceRequirementsDigest !== expectedDigest ||
              confirmedSession.confirmationSourceDiscoveryDigest !== expectedDiscoveryDigest) {
            throw new RequirementsError('REQUIREMENTS_AUTHORITY_CONFLICT');
          }
          const authorized = await authorizeConfirmation({ confirmation: record, requestId: confirmationRequestId(confirmationId), replay: true });
          return { registry: current, discovery: currentDiscovery, idempotent: true,
            authorization: { ...authorized, event } };
        }
        if (current.revision !== expectedRevision || current.integrityDigest !== expectedDigest ||
            currentDiscovery.revision !== expectedDiscoveryRevision || currentDiscovery.integrityDigest !== expectedDiscoveryDigest) throw new RequirementsError('REQUIREMENTS_REVISION_CONFLICT');
        if (!session || session.status !== 'REQUIREMENTS_REVIEW' || session.projectId !== this.projectIdentity.projectId ||
            session.projectIdentityDigest !== this.projectIdentity.projectIdentityDigest ||
            session.canonicalRepositoryRoot !== this.projectIdentity.canonicalRepositoryRoot ||
            session.requirementsRevision !== current.revision || session.requirementsDigest !== current.integrityDigest ||
            !((session.requirementIds.length === 9 && session.requirementIds.every(id => eerIds.includes(id)) && !current.initiatives) ||
              (session.requirementIds.length === 12 && session.requirementIds.every(id => coreIds.includes(id)) &&
                current.initiatives?.find(item => item.initiativeId === 'CORE-SDLC')?.status === 'PROPOSED')) ||
            session.questions.some(item => item.resolution === 'open') || current.requirements.length !== session.requirementIds.length ||
            current.requirements.some(item => item.status !== 'proposed' || item.unresolvedQuestions.length)) {
          throw new RequirementsError('REQUIREMENTS_CONFIRMATION_INVALID');
        }
        const at = now();
        const confirmation = {
          schema: 'EC-ARCHAITECT-GITHUB-OWNER-REQUIREMENTS-CONFIRMATION-V1',
          confirmationId, projectId: this.projectIdentity.projectId,
          projectIdentityDigest: this.projectIdentity.projectIdentityDigest,
          canonicalRepositoryRoot: this.projectIdentity.canonicalRepositoryRoot, repositoryIdentity,
          requirementsRevision: current.revision, requirementsDigest: current.integrityDigest,
          discoverySessionId: sessionId, discoveryRevision: currentDiscovery.revision,
          discoveryDigest: currentDiscovery.integrityDigest,
          discoveryRequirementsRevision: session.requirementsRevision,
          discoveryRequirementsDigest: session.requirementsDigest,
          discoveryObjectiveDigest: session.objectiveDigest,
          discoveryScanIdentity: session.scanIdentity.scanIdentity,
          decision: 'CONFIRMED', requestedAt: at,
        };
        const confirmedRequirements = current.requirements.map(item => ({ ...item, status: 'accepted-for-planning',
          revision: item.revision + 1, history: [...item.history, { revision: item.revision + 1, at,
            status: 'accepted-for-planning', evidenceStatuses: item.evidence.map(value => value.status),
            sourceReferences: item.sourceReferences }], updatedAt: at }));
        const next = { ...current, revision: current.revision + 1,
          requirements: confirmedRequirements,
          ...(current.initiatives ? { initiatives: current.initiatives.map(item => item.initiativeId === 'CORE-SDLC' ?
            { ...item, status: 'CONFIRMED', requirementsRevision: current.revision + 1,
              discoveryRevision: currentDiscovery.revision + 1,
              requirementsDigest: sha256(canonicalJson(confirmedRequirements)), requirements: confirmedRequirements,
              history: [...item.history, { revision: current.revision + 1,
                digest: sha256(canonicalJson(confirmedRequirements)), status: 'CONFIRMED' }] } : item) } : {}), updatedAt: at,
          lastGovernedConfirmation: { confirmationId, fingerprint, sessionId, eventType: 'github-owner-requirements-confirmed-v1', at,
            confirmedRequirementsRevision: current.revision + 1,
            confirmedDiscoveryRevision: currentDiscovery.revision + 1 } };
        next.integrityDigest = recordDigest(next);
        const nextDiscovery = { ...currentDiscovery, revision: currentDiscovery.revision + 1,
          sessions: currentDiscovery.sessions.map(item => item.sessionId === sessionId ? { ...item,
            status: 'CONFIRMED', confirmationId, requirementsRevision: next.revision,
            confirmedRequirementsRevision: next.revision, confirmedDiscoveryRevision: currentDiscovery.revision + 1,
            confirmationSourceRequirementsRevision: current.revision,
            confirmationSourceRequirementsDigest: current.integrityDigest,
            confirmationSourceDiscoveryRevision: currentDiscovery.revision,
            confirmationSourceDiscoveryDigest: currentDiscovery.integrityDigest,
            requirementsDigest: next.integrityDigest,
            confirmedAt: at, updatedAt: at } : item), updatedAt: at };
        nextDiscovery.integrityDigest = recordDigest(nextDiscovery);
        Object.assign(confirmation, { confirmedRequirementsRevision: next.revision,
          confirmedRequirementsDigest: next.integrityDigest, confirmedDiscoveryRevision: nextDiscovery.revision,
          confirmedDiscoveryDigest: nextDiscovery.integrityDigest });
        const requestId = confirmationRequestId(confirmationId);
        let transaction = await prepareConfirmationTransaction(this.dataDirectory, this.projectIdentity.projectId, {
          requestId, fingerprint, confirmation,
          previousRequirementsDigest: current.integrityDigest,
          previousDiscoveryDigest: currentDiscovery.integrityDigest,
          nextRequirements: next, nextDiscovery,
        });
        // PREPARED is a fail-closed recovery barrier. Readers refuse both old
        // and new projections until SA-01 is read and this marker is resolved.
        await this.#checkpoint?.('after-prepared-publication');
        let authorized;
        try {
          requireSession();
          authorized = await authorizeConfirmation({ confirmation, requestId, replay: false });
        } catch (error) {
          try {
            const authority = await readAuthorization();
            const view = authority?.view ?? authority;
            const event = view?.events?.find(item => item.command?.requestId === requestId);
            if (!event) {
              await clearCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
              throw error;
            }
            const record = event.command.payload?.record;
            if (!record || Object.entries(confirmation).some(([key, value]) => record[key] !== value)) throw new RequirementsError('REQUIREMENTS_CONFIRMATION_CONFLICT');
            authorized = { event, duplicate: true, view };
          } catch (recoveryError) {
            if (recoveryError === error) throw error;
            if (recoveryError instanceof RequirementsError) throw recoveryError;
            throw new RequirementsError('REQUIREMENTS_RECOVERY_REQUIRED');
          }
        }
        const event = authorized?.event;
        const record = event?.command?.payload?.record;
        if (!event || event.command.type !== 'github-owner-requirements-confirmed-v1' ||
            event.command.requestId !== requestId || !record ||
            Object.entries(confirmation).some(([key, value]) => record[key] !== value) ||
            record.confirmationId !== confirmationId) throw new RequirementsError('REQUIREMENTS_AUTHORITY_CONFLICT');
        await this.#checkpoint?.('after-authority-publication');
        transaction = await commitConfirmationTransaction(this.dataDirectory, this.projectIdentity.projectId, transaction, event);
        await this.#checkpoint?.('after-confirmation-marker');
        await atomicRecordWrite(this.#file(), transaction.nextRequirements);
        await this.#checkpoint?.('after-requirements-projection');
        await atomicRecordWrite(path.join(this.dataDirectory, 'guided-discovery', `${this.projectIdentity.projectId}.json`), transaction.nextDiscovery);
        await this.#checkpoint?.('after-discovery-projection');
        await clearCommittedTransaction(this.dataDirectory, this.projectIdentity.projectId);
        return { registry: transaction.nextRequirements, discovery: transaction.nextDiscovery,
          idempotent: Boolean(authorized.duplicate), authorization: authorized };
      });
    } finally { await release(); }
  }
}
