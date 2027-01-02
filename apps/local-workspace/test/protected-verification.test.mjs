import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { authorizationDigest as digest } from '../src/authorization/authorization-repository.mjs';
import { taskReceiptResolver } from '../src/authorization/evidence-resolver.mjs';
import {
  inspectProtectedReceipt, PROTECTED_VERIFICATION_CAPABILITY, TASK_RECEIPT_SCHEMA
} from '../src/protected-verification.mjs';
import { compareSealedFiles } from '../src/disposable-change-verification.mjs';

function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const policy = { key: publicKey, keyId: 'key-1', reviewerId: 'verifier', policyDigest: digest('policy'),
    now: 1100, minimumRetentionMs: 3000, maxAgeMs: 500, sequence: 42 };
  const file = { path: 'src/index.mjs', mode: 0o644, sha256: digest('input') };
  const before = { workspaceDigest: digest('enrollment'), volumeId: 'v1', snapshotId: 'base', generation: 5,
    head: 'a'.repeat(40), files: [file], exclusionsDigest: digest([]) };
  const after = { ...before, snapshotId: 'changed', generation: 6, files: [{ ...file, sha256: digest('changed') }] };
  const verification = { ...after, snapshotId: 'copy', generation: 7 };
  const scope = { tasks: ['T1'], files: [file.path], verificationCommands: ['node --test test.mjs'] };
  const changes = compareSealedFiles(before.files, after.files, scope.files);
  const criteria = [0, 1, 2].map(criterionIndex => ({
    criterionIndex, requirementId: 'R1', criterionDigest: digest(['R1', criterionIndex, 'text']),
    oracleDigest: digest(['assert', criterionIndex]), commandIndex: 0
  }));
  const definition = { requested: scope.verificationCommands[0], executableDigest: digest('exe'), argv: ['--test', 'test.mjs'], cwd: '/workspace',
    scriptDigest: null, lockDigest: null, environmentDigest: digest('environment'), imageDigest: digest('pinned'),
    architecture: 'arm64', isolationDigest: digest('limits') };
  const commands = [{ definition, status: 'FINISHED', exitCode: 0, signal: null, outputDigest: digest('sanitized'),
    durationMs: 123, peakMemoryBytes: 1024, assertions: criteria.map(item => ({
      pin: digest(item), outcome: 'PASSED', resultDigest: digest(['assertion', item.criterionIndex]) })) }];
  const binding = { projectId: 'p1', projectIdentityDigest: digest('identity'), repositoryIdentity: 'local:fixture',
    workspaceDigest: before.workspaceDigest, requirementsDigest: digest('requirements'), architectureDigest: digest('architecture'),
    planId: 'plan', planRevision: 1, planDigest: digest('plan'), approvalEventId: 'event', taskId: 'T1',
    taskDigest: digest('task'), scopeDigest: digest(scope), beforeDigest: digest(before), afterDigest: digest(after),
    verificationDigest: digest(verification), policyDigest: policy.policyDigest, commandDigest: digest([definition]),
    criteriaDigest: digest(criteria), operationId: 'op1', actorId: 'developer', actorAssurance: 'CLAIMED' };
  const receipt = { schema: TASK_RECEIPT_SCHEMA, binding: { ...binding }, reviewerId: policy.reviewerId,
    keyId: policy.keyId, sequence: policy.sequence, issuedAt: 1000, expiresAt: 2000, retainUntil: 4000,
    scope, changes, before, after, verification, commands, criteria };
  const seal = () => ({ receipt, signature: sign(null, Buffer.from(digest(receipt), 'hex'), privateKey).toString('base64') });
  return { receipt, binding, policy, seal, read: () => inspectProtectedReceipt(seal(), binding, policy) };
}

test('authenticated fixture assertions are separate from trusted product evidence and from command exits', () => {
  const { read, receipt } = fixture();
  const run = receipt.commands[0];
  assert.equal(read().outcome, 'VERIFIED');
  assert.equal(read().trustedProofEligible, false);
  assert.equal(PROTECTED_VERIFICATION_CAPABILITY.status, 'BLOCKED');
  run.assertions.pop();
  run.assertions[1].outcome = 'FAILED';
  assert.deepEqual(read().criteria.map(c => c.outcome), ['VERIFIED', 'FAILED', 'UNVERIFIED']);
  assert.equal(read().outcome, 'FAILED');
  run.exitCode = 1;
  assert.equal(read().criteria[0].outcome, 'UNVERIFIED');
  for (const status of ['CANCELLED', 'TIMEOUT', 'INCONCLUSIVE', 'INTERRUPTED']) {
    run.status = status;
    assert.equal(read().outcome, 'INCONCLUSIVE');
    assert(read().criteria.every(c => c.outcome === 'UNVERIFIED'));
  }
});

test('rejects changes to a signed receipt and to every authoritative binding independently', () => {
  const { seal, binding, policy } = fixture();
  const envelope = seal();
  for (const key of Object.keys(binding)) {
    const value = key === 'planRevision' ? 2 : 'different';
    assert.throws(() => inspectProtectedReceipt(envelope, { ...binding, [key]: value }, policy), /BINDING_CONFLICT/);
  }
  envelope.receipt.commands[0].exitCode = 1;
  assert.throws(() => inspectProtectedReceipt(envelope, binding, policy), /SIGNATURE_INVALID/);
});

test('independently rejects a signed malformed, substituted or stale verification', () => {
  for (const mutate of [
    f => { f.receipt.commands[0].definition.argv.push('unknown'); },
    f => { f.receipt.changes.length = 0; },
    f => { f.receipt.scope.tasks = ['other']; },
    f => { f.receipt.scope.verificationCommands = []; },
    f => { f.receipt.before.files[0].path = '.git/config'; },
    f => { f.receipt.verification.files = []; },
    f => { f.receipt.criteria[0].oracleDigest = digest('different'); },
    f => { f.receipt.commands[0].assertions[1].pin = digest(f.receipt.criteria[0]); },
    f => { f.receipt.trustedProofEligible = true; },
    f => { f.receipt.before.files[0].mode = 0o755; },
    f => { f.policy.key = generateKeyPairSync('ed25519').publicKey; },
    f => { f.policy.now = 1501; },
    f => { f.policy.now = 999; },
    f => { f.policy.sequence++; },
    f => { f.policy.minimumRetentionMs++; },
    f => { f.policy.reviewerId = f.receipt.reviewerId = f.binding.actorId; }
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(f.read, /PROTECTED_/);
  }
});

test('sealed manifest compares executable mode, deletion and addition and rejects unsupported entries', () => {
  const a = { path: 'a', mode: 0o644, sha256: digest('a') };
  const b = { ...a, path: 'b' }, c = { ...a, path: 'c' };
  const delta = compareSealedFiles([a, b], [{ ...a, mode: 0o755 }, c], ['a', 'b', 'c']);
  assert.deepEqual(delta.map(d => d.path), ['a', 'b', 'c']);
  assert.equal(delta[1].after, null);
  assert.equal(delta[2].before, null);
  assert.throws(() => compareSealedFiles([a], [], ['b']), /OUTSIDE_SCOPE/);
  for (const bad of [[a, a], [{ ...a, path: '../x' }], [{ ...a, path: '.git/x' }],
    [{ ...a, type: 'symlink' }], [a, { ...a, path: 'a/b' }]]) {
    assert.throws(() => compareSealedFiles(bad, [], ['a']), /FILES_INVALID/);
  }
});

test('interrupted durable commit recovers through read-back without another write or trust escalation', async () => {
  const { seal, policy, binding } = fixture();
  const envelope = seal(), address = digest(envelope);
  await assert.rejects(taskReceiptResolver().publish(envelope), /UNAVAILABLE/);
  let saved, writes = 0;
  const custody = {
    async commitExclusive(key, bytes) {
      ++writes;
      if (saved) throw Error('already committed');
      saved = { seal: key, bytes };
      throw Error('response lost');
    },
    async readRetained() { return saved; }
  };
  const open = () => taskReceiptResolver({ custody, resolveCurrent: () => ({ policy, binding }) });
  await assert.rejects(open().publish(envelope), /response lost/);
  assert.equal((await open().resolve(address)).receiptDigest, address);
  assert.equal((await open().resolve(address)).trustedProofEligible, false);
  assert.equal(writes, 1);
  saved.seal.sequence++;
  await assert.rejects(open().resolve(address), /RETENTION_CONFLICT/);
  saved.bytes[0] ^= 1;
  await assert.rejects(open().resolve(address), /ARTIFACT_UNAVAILABLE/);
});

test('concurrent exclusive publication, changed current state and missing evidence fail safely', async () => {
  const { seal, policy, binding } = fixture();
  const envelope = seal();
  let saved;
  const custody = {
    async commitExclusive(key, bytes) {
      if (saved) throw Error('conflict');
      saved = { seal: key, bytes };
    },
    async readRetained() { return saved; }
  };
  const resolver = taskReceiptResolver({ custody, resolveCurrent: () => ({ policy, binding }) });
  await assert.rejects(resolver.resolve(digest(envelope)), /UNAVAILABLE/);
  const results = await Promise.allSettled([resolver.publish(envelope), resolver.publish(envelope)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  binding.taskId = 'other';
  await assert.rejects(resolver.resolve(digest(envelope)), /BINDING_CONFLICT/);
});
