import test from 'node:test';
import assert from 'node:assert/strict';
import { assertProviderCapability, createProviderContract, providerCapabilities, providerPermissionStates } from '../src/provider-integration-contract.mjs';

const binding = { projectId: 'project-one', projectIdentityDigest: 'a'.repeat(64) };

test('provider contract is project-bound and exposes explicit states', () => {
  const contract = createProviderContract({ providerId: 'macos', ...binding, capabilities: { readOnlyInspection: true }, permissionState: { commandExecution: 'denied', networkScope: 'unsupported' } });
  assert.equal(contract.capabilities.readOnlyInspection.state, 'available');
  assert.equal(contract.capabilities.commandExecution.state, 'denied');
  assert.equal(contract.capabilities.networkScope.state, 'unsupported');
  assert.deepEqual(providerCapabilities().length, 8);
  assert.ok(providerPermissionStates().includes('unavailable'));
  assertProviderCapability(contract, 'readOnlyInspection', binding);
  assert.throws(() => assertProviderCapability(contract, 'commandExecution', binding), /PROVIDER_CAPABILITY_UNAVAILABLE/);
  assert.throws(() => assertProviderCapability(contract, 'readOnlyInspection', { ...binding, projectId: 'project-two' }), /PROVIDER_PROJECT_BINDING_MISMATCH/);
});

test('invalid provider states and unknown capabilities fail closed', () => {
  assert.throws(() => createProviderContract({ providerId: 'x', ...binding, permissionState: { commandExecution: 'maybe' } }), /PROVIDER_PERMISSION_STATE_INVALID/);
  const contract = createProviderContract({ providerId: 'x', ...binding });
  assert.throws(() => assertProviderCapability(contract, 'shell', binding), /PROVIDER_CAPABILITY_UNKNOWN/);
});
