import { verify } from 'node:crypto';
import { authorizationDigest as digest } from './authorization/authorization-repository.mjs';
import { compareSealedFiles } from './disposable-change-verification.mjs';

// Signature/contract verification is necessary but insufficient. There is no
// independently qualified host, protected ledger or retention root in preview.
export const PROTECTED_VERIFICATION_CAPABILITY = Object.freeze({
  status: 'BLOCKED', code: 'PROTECTED_VERIFICATION_UNQUALIFIED', trustedProofEligible: false
});
export const TASK_RECEIPT_SCHEMA = 'EC-ARCHAITECT-PROTECTED-TASK-RECEIPT-V1';
const DIGESTS = ['projectIdentityDigest', 'workspaceDigest', 'requirementsDigest', 'architectureDigest',
  'planDigest', 'taskDigest', 'scopeDigest', 'beforeDigest', 'afterDigest', 'verificationDigest',
  'policyDigest', 'commandDigest', 'criteriaDigest'];
const IDS = ['projectId', 'planId', 'approvalEventId', 'taskId', 'operationId', 'actorId'];
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value);
const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;

function check(condition, code = 'PROTECTED_RECEIPT_INVALID') {
  if (!condition) throw Object.assign(new Error(code), { code });
}
function exact(value, fields) {
  check(value && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)));
}

function validateBinding(binding, expected) {
  exact(binding, [...IDS, ...DIGESTS, 'planRevision', 'repositoryIdentity', 'actorAssurance']);
  check(IDS.every(key => validId(binding[key])) && DIGESTS.every(key => isHash(binding[key])) &&
    count(binding.planRevision) && binding.planRevision > 0 &&
    typeof binding.repositoryIdentity === 'string' && binding.repositoryIdentity.trim() &&
    ['CLAIMED', 'INDEPENDENTLY_IDENTIFIED'].includes(binding.actorAssurance));
  check(digest(binding) === digest(expected), 'PROTECTED_BINDING_CONFLICT');
}

function snapshot(value, expectedDigest, workspaceDigest) {
  exact(value, ['workspaceDigest', 'volumeId', 'snapshotId', 'generation', 'head', 'files', 'exclusionsDigest']);
  check(validId(value.volumeId) && validId(value.snapshotId) && count(value.generation) &&
    typeof value.head === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.head) &&
    isHash(value.exclusionsDigest) && value.workspaceDigest === workspaceDigest &&
    digest(value) === expectedDigest, 'PROTECTED_SNAPSHOT_CONFLICT');
}

function validateSnapshots({ binding, before, after, verification, scope, changes, commands }) {
  snapshot(before, binding.beforeDigest, binding.workspaceDigest);
  snapshot(after, binding.afterDigest, binding.workspaceDigest);
  snapshot(verification, binding.verificationDigest, binding.workspaceDigest);
  exact(scope, ['files', 'tasks', 'verificationCommands']);
  check(Array.isArray(scope.tasks) && scope.tasks.includes(binding.taskId) &&
    Array.isArray(scope.verificationCommands) && Array.isArray(commands) &&
    digest(commands.map(cmd => cmd.definition.requested)) === digest(scope.verificationCommands) &&
    digest(scope) === binding.scopeDigest &&
    digest(compareSealedFiles(before.files, after.files, scope.files)) === digest(changes), 'PROTECTED_DELTA_CONFLICT');
  // The oracle digest is bound separately. Reproductions must use the complete
  // approved source tree and cannot silently omit a file from the sealed view.
  check(after.files.length > 0 && after.head === verification.head &&
    after.exclusionsDigest === verification.exclusionsDigest &&
    !compareSealedFiles(after.files, verification.files, scope.files).length, 'PROTECTED_COPY_CONFLICT');
}

function validateCommand(definition) {
  exact(definition, ['requested', 'executableDigest', 'argv', 'cwd', 'scriptDigest', 'lockDigest', 'environmentDigest',
    'imageDigest', 'architecture', 'isolationDigest']);
  check(typeof definition.requested === 'string' && definition.requested.trim().length > 0 &&
    ['executableDigest', 'environmentDigest', 'imageDigest', 'isolationDigest'].every(k => isHash(definition[k])) &&
    [definition.scriptDigest, definition.lockDigest].every(value => value === null || isHash(value)) &&
    typeof definition.cwd === 'string' && definition.cwd.startsWith('/') && !/[\0\r\n]/.test(definition.cwd) &&
    validId(definition.architecture) && Array.isArray(definition.argv) && definition.argv.length > 0 &&
    definition.argv.every(arg => typeof arg === 'string' && !arg.includes('\0')));
}

function observedStatus(run) {
  exact(run, ['definition', 'status', 'exitCode', 'signal', 'outputDigest', 'durationMs', 'peakMemoryBytes', 'assertions']);
  validateCommand(run.definition);
  check(['FINISHED', 'CANCELLED', 'TIMEOUT', 'INTERRUPTED', 'INCONCLUSIVE'].includes(run.status) &&
    (run.signal === null || validId(run.signal)) && (run.exitCode === null || count(run.exitCode)) &&
    isHash(run.outputDigest) && count(run.durationMs) && count(run.peakMemoryBytes) && Array.isArray(run.assertions));
  if (run.status !== 'FINISHED' || run.signal !== null || run.exitCode === null) return 'UNVERIFIED';
  return run.exitCode === 0 ? 'PASSED' : 'FAILED';
}

function resolveCriteria({ criteria, commands, binding }) {
  check(Array.isArray(commands) && commands.length && Array.isArray(criteria) && criteria.length);
  const statuses = commands.map(observedStatus);
  check(digest(commands.map(run => run.definition)) === binding.commandDigest &&
    digest(criteria) === binding.criteriaDigest, 'PROTECTED_CHECK_CONFLICT');
  const refs = new Set(), pins = new Map();
  for (const item of criteria) {
    exact(item, ['requirementId', 'criterionIndex', 'criterionDigest', 'oracleDigest', 'commandIndex']);
    const ref = JSON.stringify([item.requirementId, item.criterionIndex]);
    check(validId(item.requirementId) && count(item.criterionIndex) && isHash(item.criterionDigest) &&
      isHash(item.oracleDigest) && count(item.commandIndex) && item.commandIndex < commands.length &&
      !refs.has(ref), 'PROTECTED_CRITERION_INVALID');
    refs.add(ref);
    pins.set(digest(item), item.commandIndex);
  }
  const assertions = new Map();
  for (const [index, run] of commands.entries()) {
    for (const assertion of run.assertions) {
      exact(assertion, ['pin', 'outcome', 'resultDigest']);
      check(isHash(assertion.pin) && pins.get(assertion.pin) === index && !assertions.has(assertion.pin) &&
        isHash(assertion.resultDigest) && ['PASSED', 'FAILED', 'UNVERIFIED'].includes(assertion.outcome),
      'PROTECTED_ORACLE_CONFLICT');
      assertions.set(assertion.pin, assertion.outcome);
    }
  }
  const rows = criteria.map(item => {
    const result = assertions.get(digest(item));
    const status = statuses[item.commandIndex];
    const outcome = status === 'UNVERIFIED' ? 'UNVERIFIED' : result === 'FAILED' ? 'FAILED' :
      status === 'PASSED' && result === 'PASSED' ? 'VERIFIED' : 'UNVERIFIED';
    return { ...item, outcome };
  });
  const outcome = statuses.includes('FAILED') || rows.some(row => row.outcome === 'FAILED') ? 'FAILED' :
    statuses.every(status => status === 'PASSED') && rows.every(row => row.outcome === 'VERIFIED') ? 'VERIFIED' : 'INCONCLUSIVE';
  return { criteria: rows, outcome };
}

// Only host-controlled expected state and a pinned public key are meaningful.
// This function accepts no selected backend, key or policy from receipt data.
// Its result can never authorize publication, acceptance or execution.
export function inspectProtectedReceipt(envelope, expectedBinding, policy) {
  const receiptDigest = digest(envelope); // rejects non-JSON objects and accessors
  exact(envelope, ['receipt', 'signature']);
  const { receipt, signature } = envelope;
  exact(receipt, ['schema', 'binding', 'reviewerId', 'keyId', 'sequence', 'issuedAt', 'expiresAt',
    'retainUntil', 'before', 'after', 'verification', 'scope', 'changes', 'commands', 'criteria']);
  check(receipt.schema === TASK_RECEIPT_SCHEMA && policy?.key?.type === 'public' &&
    policy.key.asymmetricKeyType === 'ed25519' && validId(policy.keyId) && receipt.keyId === policy.keyId &&
    typeof signature === 'string' && Buffer.from(signature, 'base64').toString('base64') === signature &&
    verify(null, Buffer.from(digest(receipt), 'hex'), policy.key, Buffer.from(signature, 'base64')),
  'PROTECTED_SIGNATURE_INVALID');
  const { binding, reviewerId, sequence, issuedAt, expiresAt, retainUntil } = receipt;
  validateBinding(binding, expectedBinding);
  check(validId(reviewerId) && reviewerId === policy.reviewerId && reviewerId !== binding.actorId &&
    policy.policyDigest === binding.policyDigest && count(sequence) && sequence > 0 && sequence === policy.sequence &&
    [issuedAt, expiresAt, retainUntil, policy.now, policy.minimumRetentionMs, policy.maxAgeMs].every(count) &&
    issuedAt <= policy.now && policy.now < expiresAt && policy.now - issuedAt <= policy.maxAgeMs &&
    retainUntil >= expiresAt && policy.minimumRetentionMs > 0 && retainUntil - issuedAt >= policy.minimumRetentionMs,
  'PROTECTED_RECEIPT_STALE');
  validateSnapshots(receipt);
  const { criteria, outcome } = resolveCriteria(receipt);
  return { receiptDigest, binding: { ...binding }, criteria, outcome,
    assurance: outcome === 'INCONCLUSIVE' ? 'INCONCLUSIVE' : 'INDEPENDENTLY_REPRODUCED', trustedProofEligible: false };
}
