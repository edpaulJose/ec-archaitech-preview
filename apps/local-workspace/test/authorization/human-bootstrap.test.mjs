import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuthorizationRepository } from '../../src/authorization/authorization-repository.mjs';
import { bootstrapOperations, HumanBootstrap } from '../../src/authorization/human-bootstrap.mjs';

const fixtureHash = 'f'.repeat(64);
// Public P-256 generator point. No fixture signing key is generated or stored.
const publicKey = Buffer.from(
  '3059301306072a8648ce3d020106082a8648ce3d03010703420004' +
  '6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296' +
  '4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5', 'hex',
);
const fingerprint = createHash('sha256').update(publicKey).digest('hex');
const makeCandidate = () => ({
  keyId: randomUUID(), subjectId: randomUUID(), fingerprint, publicKeySpki: publicKey.toString('base64'),
  keyExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
});

async function fixture(t, verifyCeremony = () => true) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-hib01-bootstrap-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const installationId = randomUUID();
  const repository = new AuthorizationRepository({ dataDirectory: root, operations: bootstrapOperations });
  return {
    root, repository, installationId,
    bootstrap: new HumanBootstrap({ repository, installationId, verifyCeremony }),
    binding: { kind: 'host', installationId },
  };
}

test('empty storage and no trusted maintenance authority cannot enroll an owner', async t => {
  const { bootstrap, repository, installationId } = await fixture(t, () => false);
  assert.throws(() => new HumanBootstrap({ repository, installationId }), /AUTHORITY_REQUIRED/);
  await assert.rejects(bootstrap.commission(fixtureHash), /INITIALIZATION_DENIED/);
  await assert.rejects(bootstrap.begin({
    candidate: makeCandidate(), ceremonyId: randomUUID(), authorizationDigest: fixtureHash,
  }), /STATE_INDETERMINATE/);
});

test('witnessed candidate starts an exact expiring challenge with zero active enrollments', async t => {
  const candidate = makeCandidate();
  const seen = [];
  const { bootstrap, repository, binding, root } = await fixture(t, operation => {
    seen.push(operation);
    return operation.operation === 'commission' || operation.candidate.fingerprint === fingerprint;
  });
  await bootstrap.commission(fixtureHash);
  const ceremonyId = randomUUID();
  const { challenge, intent } = await bootstrap.begin({ candidate, ceremonyId, authorizationDigest: fixtureHash });
  const json = JSON.parse(intent.toString().split('\n')[1]);
  assert.equal(json.fingerprint, candidate.fingerprint);
  assert.equal(json.nonce, challenge.nonce);
  assert.equal(json.installationId, binding.installationId);
  assert.equal(Date.parse(challenge.expiresAt) - Date.parse(challenge.issuedAt), 300_000);
  const file = path.join(root, 'authorization', 'host.json');
  const before = await fs.readFile(file);
  await assert.rejects(bootstrap.begin({ candidate, ceremonyId: randomUUID(), authorizationDigest: fixtureHash }),
    /BOOTSTRAP_PENDING/);
  await assert.rejects(bootstrap.complete({
    requestId: randomUUID(), challengeId: randomUUID(), expectedSequence: 1, signature: 'x',
  }), /BOOTSTRAP_CHALLENGE_INVALID/);
  // Minimal DER for two nonzero integers is structurally valid but cannot
  // establish possession of the witnessed key for the signed challenge.
  await assert.rejects(bootstrap.complete({
    requestId: randomUUID(), challengeId: challenge.challengeId, expectedSequence: 1,
    signature: 'MAYCAQECAQE=',
  }), /BOOTSTRAP_SIGNATURE_INVALID/);
  assert.deepEqual(await fs.readFile(file), before);
  assert.equal(seen[1].operation, 'begin');
  const restarted = await repository.transact(binding);
  assert.equal(restarted.view.state.bootstrapState, 'PENDING');
  assert.equal(restarted.view.state.enrollment, undefined);
  assert.equal(restarted.view.sequence, 1);
});

test('candidate substitution rejects without publishing a bootstrap challenge', async t => {
  const { bootstrap, repository, binding } = await fixture(t, operation =>
    operation.operation === 'commission' || operation.candidate.fingerprint === fingerprint);
  await bootstrap.commission(fixtureHash);
  await assert.rejects(bootstrap.begin({
    candidate: { ...makeCandidate(), fingerprint: 'e'.repeat(64) },
    ceremonyId: randomUUID(), authorizationDigest: fixtureHash,
  }), /BOOTSTRAP_AUTHORITY_REQUIRED/);
  assert.equal((await repository.transact(binding)).view.sequence, 0);
});
