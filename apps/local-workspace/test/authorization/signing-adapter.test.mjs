import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { MacHumanSigningAdapter, verifyHumanSignature } from '../../src/authorization/human-signing-adapter.mjs';

const executable = process.env.EC_HIB01_SIGNER_PATH;
const hash = process.env.EC_HIB01_SIGNER_SHA256;
const nativeRun = process.env.EC_HIB01_SUPERVISED_RUN === '1';

test('production signer rejects test-key deletion before invoking the executable', async () => {
  const adapter = new MacHumanSigningAdapter({ executable: '/must-not-run', sha256: '0'.repeat(64) });
  await assert.rejects(adapter.deleteDisposableKey({}), /IDENTITY_TEST_PERMISSION_REQUIRED/);
});

test('malformed signatures and key material fail before becoming proof', () => {
  assert.throws(() => verifyHumanSignature(Buffer.from('message'), 'not-base64', {
    publicKeySpki: 'AA==', fingerprint: '0'.repeat(64),
  }), /IDENTITY_SIGNER_PROTOCOL_INVALID/);
});

test('native helper capability and binary verification', { skip: !executable && 'native build path required' }, async () => {
  const adapter = new MacHumanSigningAdapter({ executable, sha256: hash });
  const result = await adapter.capability();
  assert.equal(result.protection, 'secure-enclave-required');
  assert.equal(typeof result.accountAuthenticationAvailable, 'boolean');
  const wrong = new MacHumanSigningAdapter({ executable, sha256: '0'.repeat(64) });
  await assert.rejects(wrong.capability(), /IDENTITY_SIGNER_UNTRUSTED/);
});

test('supervised disposable Keychain creation, signing and exact cleanup', {
  skip: !nativeRun && 'requires live console supervision',
  timeout: 370_000,
}, async t => {
  assert.ok(executable && hash && process.env.EC_HIB01_RUN_ROOT);
  const root = await fs.realpath(process.env.EC_HIB01_RUN_ROOT);
  const owner = await fs.stat(root);
  assert.equal(owner.uid, process.getuid());
  assert.equal(owner.mode & 0o077, 0);
  assert.match(path.basename(root), /^ec-hib01-qualification\./);
  assert.equal(path.dirname(executable), root);
  const runId = randomUUID();
  const keyId = randomUUID();
  const ceremonyId = randomUUID();
  const adapter = new MacHumanSigningAdapter({ executable, sha256: hash, testRunId: runId });
  const record = path.join(root, 'qualification-receipt.json');
  const pending = path.join(root, 'qualification-pending.json');
  const writeEvidence = async (file, body) => {
    const handle = await fs.open(file, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(body));
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
  await writeEvidence(pending, { runId, keyId, ceremonyId, startedAt: new Date().toISOString() });
  const key = await adapter.createProtectedKey({ keyId, ceremonyId });
  await writeEvidence(record, { key, createdAt: new Date().toISOString() });
  try {
    const intent = Buffer.from('EC-ARCHAITECT-HUMAN-INTENT-V1\n' + JSON.stringify({
      installationId: 'TEST_ONLY-' + runId, keyId, nonce: randomBytes(32).toString('hex'), operation: 'TEST_ONLY',
    }));
    const signature = await adapter.signIntent(key, intent);
    assert.equal(verifyHumanSignature(intent, signature, key), true);
    assert.equal(verifyHumanSignature(Buffer.concat([intent, Buffer.from('alteration')]), signature, key), false);
    t.diagnostic('Public test fingerprint ' + key.fingerprint);
  } finally {
    await writeEvidence(path.join(root, 'qualification-revoked.json'), {
      runId, keyId, fingerprint: key.fingerprint, revokedAt: new Date().toISOString(),
    });
    const result = await adapter.deleteDisposableKey(key);
    assert.equal(result.absent, true);
    await writeEvidence(path.join(root, 'qualification-cleanup.json'), { runId, keyId, absent: true });
  }
});
