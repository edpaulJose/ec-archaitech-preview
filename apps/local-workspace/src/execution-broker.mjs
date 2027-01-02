import { createHash, verify } from 'node:crypto';
import { authorizationDigest as digest } from './authorization/authorization-repository.mjs';

// This module has no network, provider credentials, worker launch or filesystem
// transport. A qualified host must own the trust anchor and the actual channel.
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const bytes = value => Buffer.byteLength(value, 'utf8');
function requireValue(ok, code) { if (!ok) throw new Error(code); }
function exact(object, fields) {
  return object && Object.getPrototypeOf(object) === Object.prototype &&
    Reflect.ownKeys(object).length === fields.length && fields.every(k => Object.hasOwn(object, k));
}
const positive = value => Number.isSafeInteger(value) && value > 0;
const probes = Object.freeze([
  'sealedInput', 'taskOnlyWrites', 'noRepositoryMetadata', 'noHome', 'noHostDevices',
  'noEngineSocket', 'noSecrets', 'noHostIPC', 'noExternal', 'noPeer', 'noHost',
  'noLoopback', 'noMetadata', 'noDNS', 'brokerOnly', 'unprivileged', 'descendantCleanup',
  'cancellation', 'revocation', 'resourceLimits', 'quarantine', 'recovery'
]);
export const requiredIsolationProbes = probes;

/** The verifier signs the challenge, admission state, measured runtime and
 * probe receipt digests together. A good signature still confers no authority. */
export function verifyIsolationReport({ report, signature, publicKey, expected, at }) {
  requireValue(publicKey?.type === 'public' && publicKey.asymmetricKeyType === 'ed25519' &&
    Buffer.isBuffer(signature) && signature.length === 64 &&
    verify(null, Buffer.from(digest(report), 'hex'), publicKey, signature), 'ISOLATION_SIGNATURE_INVALID');
  const binding = ['challenge', 'stateDigest', 'intentDigest', 'policyDigest', 'runtimeDigest',
    'imageDigest', 'launcherDigest', 'brokerDigest', 'snapshotDigest', 'implementationAuthorizationDigest'];
  requireValue(report.schema === 'EC-ARCHAITECT-CONTROLLED-ISOLATION-V1' &&
    exact(report.binding, binding) && exact(expected, binding) &&
    binding.every(k => hex(expected[k]) && expected[k] === report.binding[k]), 'ISOLATION_BINDING_INVALID');
  requireValue(Number.isSafeInteger(at) && Number.isSafeInteger(report.observedAt) &&
    Number.isSafeInteger(report.expiresAt) && report.observedAt <= at && at < report.expiresAt,
  'ISOLATION_REPORT_STALE');
  requireValue(exact(report.probes, probes) && probes.every(name => {
    const probe = report.probes[name];
    return exact(probe, ['outcome', 'receiptDigest']) && probe.outcome === 'PASS' && hex(probe.receiptDigest);
  }), 'ISOLATION_PROBE_INCOMPLETE');
  return Object.freeze({ reportDigest: digest(report), dispatchGate: 'CLOSED' });
}

// Construct a single-use, in-process review capability. No method accepts a
// destination, headers, tools, secrets or arbitrary provider parameters. The
// worker receives only fixed data, never the host-side review capability.
export function createModelExchangeReview({ profile, intent, intentDigest, signal, now = Date.now }) {
  requireValue(hex(intentDigest) && digest(intent) === intentDigest &&
    intent.network?.toolMode === 'DENY' && intent.network.toolAllowlist?.length === 0 &&
    intent.network.transportProfileDigest === digest(profile) &&
    exact(profile, ['endpoint', 'model', 'maxInputBytes', 'maxCostMinor', 'costCurrency']) &&
    exact(profile.endpoint, ['scheme', 'host', 'port']) && profile.endpoint.scheme === 'https' &&
    intent.network.modelAllowlist.some(endpoint => digest(endpoint) === digest(profile.endpoint)) &&
    typeof profile.model === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(profile.model),
  'BROKER_PROFILE_MISMATCH');
  const limits = structuredClone(intent.limits);
  const { maxInputBytes, maxCostMinor, costCurrency } = profile;
  const { promptDigest } = intent.operations;
  const started = now();
  const expiry = Math.min(Date.parse(intent.expiresAt), started + limits.wallMs);
  requireValue(signal instanceof AbortSignal && Number.isSafeInteger(started) && positive(expiry) &&
    positive(maxInputBytes) && positive(limits.maxOutputBytes) && positive(limits.wallMs) &&
    positive(limits.maxProviderCostMinor) && Number.isSafeInteger(maxCostMinor) && maxCostMinor >= 0 &&
    maxCostMinor <= limits.maxProviderCostMinor && /^[A-Z]{3}$/.test(costCurrency) &&
    costCurrency === limits.costCurrency, 'BROKER_BUDGET_UNVERIFIED');
  let phase = 'REQUEST';
  function advance(required) {
    const previous = phase;
    phase = 'CLOSED';
    requireValue(previous === required, 'BROKER_SEQUENCE_INVALID');
    const at = now();
    requireValue(!signal.aborted && Number.isSafeInteger(at) && started <= at && at < expiry, 'BROKER_EXPIRED_OR_REVOKED');
  }
  return Object.freeze({
    request(frame) {
      advance('REQUEST');
      requireValue(exact(frame, ['prompt']) && typeof frame.prompt === 'string' &&
        frame.prompt.isWellFormed() && frame.prompt.length && bytes(frame.prompt) <= maxInputBytes &&
        createHash('sha256').update(frame.prompt).digest('hex') === promptDigest, 'BROKER_PROMPT_INVALID');
      phase = 'RESPONSE';
      return Object.freeze({ intentDigest, promptDigest, dispatchGate: 'CLOSED' });
    },
    response(frame) {
      advance('RESPONSE');
      requireValue(exact(frame, ['text', 'costMinor', 'costCurrency']) && typeof frame.text === 'string' &&
        frame.text.isWellFormed() && frame.text.length && bytes(frame.text) <= limits.maxOutputBytes &&
        frame.costCurrency === costCurrency && Number.isSafeInteger(frame.costMinor) &&
        frame.costMinor >= 0 && frame.costMinor <= maxCostMinor, 'BROKER_RESPONSE_INVALID');
      return Object.freeze({ intentDigest, responseDigest: digest(frame), costMinor: frame.costMinor,
        costCurrency, disposition: 'QUARANTINED', dispatchGate: 'CLOSED' });
    }
  });
}

export function checkResourceUsage(usage, limits) {
  const fields = { wallMs: 'wallMs', cpuMs: 'cpuMs', memoryBytes: 'memoryBytes',
    processes: 'maxProcesses', outputBytes: 'maxOutputBytes', writtenBytes: 'maxWriteBytes',
    costMinor: 'maxProviderCostMinor' };
  requireValue(exact(usage, [...Object.keys(fields), 'costCurrency']) &&
    /^[A-Z]{3}$/.test(usage.costCurrency) && usage.costCurrency === limits.costCurrency, 'RESOURCE_USAGE_UNKNOWN');
  for (const [field, limit] of Object.entries(fields)) {
    requireValue(positive(limits[limit]) && Number.isSafeInteger(usage[field]) && usage[field] >= 0, 'RESOURCE_USAGE_UNKNOWN');
    requireValue(usage[field] <= limits[limit], 'RESOURCE_LIMIT_EXCEEDED');
  }
  return digest(usage);
}
