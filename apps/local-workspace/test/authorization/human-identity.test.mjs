import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assertSessionIdentity, resolveLocalSessionIdentity } from '../../src/authorization/human-identity.mjs';

test('local session identity is derived from the current OS session', () => {
  const identity = resolveLocalSessionIdentity({ sessionId: 'session-one' });
  assert.equal(identity.assurance, 'LOCAL_OS_SESSION');
  assert.doesNotThrow(() => assertSessionIdentity(identity));
  assert.throws(() => assertSessionIdentity({ ...identity, osUser: 'other' }), /SESSION_IDENTITY_MISMATCH/);
});

test('a caller cannot elevate local session assurance by recomputing its digest', () => {
  const { identityDigest, ...identity } = resolveLocalSessionIdentity({ sessionId: 'local-session' });
  for (const changes of [{ assurance: 'VERIFIED_HUMAN' }, { sessionId: '' }]) {
    const modified = { ...identity, ...changes };
    const recomputed = createHash('sha256').update(JSON.stringify(modified)).digest('hex');
    assert.notEqual(recomputed, identityDigest);
    assert.throws(() => assertSessionIdentity({ ...modified, identityDigest: recomputed }), /SESSION_IDENTITY_MISMATCH/);
  }
});
