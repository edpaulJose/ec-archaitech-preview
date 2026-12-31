const CAPABILITIES = Object.freeze([
  'readOnlyInspection', 'commandExecution', 'filesystemScope', 'networkScope',
  'permissionPrompt', 'cancellation', 'timeouts', 'managedWrites',
]);
const STATES = Object.freeze(['available', 'unsupported', 'denied', 'unavailable']);

function fail(code) { throw new Error(code); }
function string(value, code) { if (typeof value !== 'string' || value.length === 0) fail(code); return value; }

export function createProviderContract({ providerId, projectId, projectIdentityDigest, capabilities = {}, permissionState = {} }) {
  string(providerId, 'PROVIDER_ID_INVALID');
  string(projectId, 'PROVIDER_PROJECT_INVALID');
  string(projectIdentityDigest, 'PROVIDER_PROJECT_DIGEST_INVALID');
  const normalized = {};
  for (const name of CAPABILITIES) {
    const state = permissionState[name] ?? (capabilities[name] ? 'available' : 'unsupported');
    if (!STATES.includes(state)) fail('PROVIDER_PERMISSION_STATE_INVALID');
    normalized[name] = Object.freeze({ supported: state !== 'unsupported', state });
  }
  return Object.freeze({
    schema: 'EC-ARCHAITECT-PROVIDER-CONTRACT-V1', providerId, projectId, projectIdentityDigest,
    capabilities: Object.freeze(normalized), executionAuthority: 'PROVIDER_ONLY',
    targetRepositoryWrites: normalized.managedWrites.state === 'available',
  });
}

export function assertProviderCapability(contract, capability, { projectId, projectIdentityDigest, requirePermission = true } = {}) {
  if (!contract || contract.schema !== 'EC-ARCHAITECT-PROVIDER-CONTRACT-V1') fail('PROVIDER_CONTRACT_INVALID');
  if (contract.projectId !== projectId || contract.projectIdentityDigest !== projectIdentityDigest) fail('PROVIDER_PROJECT_BINDING_MISMATCH');
  if (!CAPABILITIES.includes(capability)) fail('PROVIDER_CAPABILITY_UNKNOWN');
  const result = contract.capabilities[capability];
  if (!result || result.state !== 'available' || (requirePermission && !result.supported)) fail('PROVIDER_CAPABILITY_UNAVAILABLE');
  return true;
}

export function providerCapabilities() { return [...CAPABILITIES]; }
export function providerPermissionStates() { return [...STATES]; }

export const PROVIDER_CAPABILITIES = CAPABILITIES;
export const PROVIDER_PERMISSION_STATES = STATES;
