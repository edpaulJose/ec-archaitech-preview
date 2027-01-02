import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { authorizationDigest as digest } from '../src/authorization/authorization-repository.mjs';
import { requiredIsolationProbes, verifyIsolationReport, createModelExchangeReview, checkResourceUsage } from '../src/execution-broker.mjs';

const limits = { wallMs: 50, maxProcesses: 2, cpuMs: 20, memoryBytes: 2048, maxProviderCostMinor: 1,
  costCurrency: 'USD', maxOutputBytes: 12, maxWriteBytes: 200 };
const endpoint = { scheme: 'https', host: 'synthetic.invalid', port: 443 };
const profile = { endpoint, model: 'test', maxInputBytes: 40, maxCostMinor: 0, costCurrency: 'USD' };
const prompt = 'review synthetic changes';
function open({ signal = new AbortController().signal, now = () => 10, policy = profile } = {}) {
  const intent = { network: { modelAllowlist: [endpoint], transportProfileDigest: digest(profile), toolMode: 'DENY', toolAllowlist: [] },
    limits, operations: { promptDigest: createHash('sha256').update(prompt).digest('hex') }, expiresAt: new Date(100).toISOString() };
  return createModelExchangeReview({ profile: policy, intent, intentDigest: digest(intent), now, signal });
}
test('one-shot exchange accepts only the reviewed prompt and quarantines bounded text without dispatch', () => {
  const session = open();
  assert.equal(session.request({ prompt }).dispatchGate, 'CLOSED');
  const frame = { text: 'fixture', costMinor: 0, costCurrency: 'USD' };
  const result = session.response(frame);
  assert.equal(result.disposition, 'QUARANTINED');
  assert(!JSON.stringify(result).includes('fixture'));
  assert.throws(() => session.response(frame), /SEQUENCE/);
});
test('credential, tool, endpoint, cost and output substitutions fail closed', () => {
  for (const extra of [{ headers: {} }, { endpoint: { ...endpoint, host: 'other.invalid' } }])
    assert.throws(() => open({ policy: { ...profile, ...extra } }), /PROFILE/);
  for (const extra of [{ prompt: 'escalate' }, { tool: 'shell' }, { headers: {} }, { credential: 'requested' }])
    assert.throws(() => open().request({ prompt, ...extra }), /PROMPT/);
  for (const patch of [{ text: '🙂'.repeat(4) }, { costMinor: 1 }, { costMinor: null }, { tool: 'write' }, { text: '' }]) {
    const session = open();
    session.request({ prompt });
    assert.throws(() => session.response({ text: 'test', costMinor: 0, costCurrency: 'USD', ...patch }), /RESPONSE/);
  }
});
test('revocation and deadline interrupt a pending exchange', () => {
  for (const revoke of [true, false]) {
    let tick = 10;
    const controller = new AbortController();
    const session = open({ now: () => tick, signal: controller.signal });
    session.request({ prompt });
    if (revoke) controller.abort();
    else tick += limits.wallMs;
    assert.throws(() => session.response({ text: 'OK', costMinor: 0, costCurrency: 'USD' }), /EXPIRED_OR_REVOKED/);
  }
});
test('each missing or exceeded meter independently disqualifies resource usage', () => {
  const usage = { wallMs: 5, cpuMs: 2, processes: 1, memoryBytes: 120, outputBytes: 4, writtenBytes: 4, costMinor: 0, costCurrency: 'USD' };
  assert.equal(checkResourceUsage(usage, limits), digest(usage));
  for (const field of Object.keys(usage)) {
    for (const invalid of [undefined, Number.MAX_SAFE_INTEGER, -1]) {
      assert.throws(() => checkResourceUsage({ ...usage, [field]: invalid }, limits), /RESOURCE/);
    }
  }
});
test('signed isolation report rejects stale, incomplete and substituted measurements', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const expected = Object.fromEntries(['challenge', 'stateDigest', 'intentDigest', 'policyDigest', 'runtimeDigest',
    'imageDigest', 'launcherDigest', 'brokerDigest', 'snapshotDigest', 'implementationAuthorizationDigest'].map(k => [k, digest(k)]));
  const report = { schema: 'EC-ARCHAITECT-CONTROLLED-ISOLATION-V1', binding: expected, observedAt: 1, expiresAt: 3,
    probes: Object.fromEntries(requiredIsolationProbes.map(k => [k, { outcome: 'PASS', receiptDigest: digest(k) }])) };
  const signed = body => sign(null, Buffer.from(digest(body), 'hex'), privateKey);
  const input = { report, signature: signed(report), expected, at: 2, publicKey };
  assert.equal(verifyIsolationReport(input).dispatchGate, 'CLOSED');
  assert.throws(() => verifyIsolationReport({ ...input, at: 3 }), /STALE/);
  assert.throws(() => verifyIsolationReport({ ...input, signature: Buffer.alloc(64) }), /SIGNATURE/);
  for (const key of Object.keys(expected))
    assert.throws(() => verifyIsolationReport({ ...input, expected: { ...expected, [key]: digest('other') } }), /BINDING/);
  for (const name of requiredIsolationProbes) {
    const incomplete = structuredClone(report);
    delete incomplete.probes[name];
    assert.throws(() => verifyIsolationReport({ ...input, report: incomplete, signature: signed(incomplete) }), /PROBE/);
  }
});
