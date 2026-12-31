import { assertProviderCapability, createProviderContract } from './provider-integration-contract.mjs';
import { inspectCodexExecutable } from './codex-execution.mjs';

export function createProviderAdapter({ providerId, projectId, projectIdentityDigest, capabilities, permissionState, inspect = null, execute = null }) {
  const contract = createProviderContract({ providerId, projectId, projectIdentityDigest, capabilities, permissionState });
  return Object.freeze({
    contract,
    async inspect(request = {}) {
      assertProviderCapability(contract, 'readOnlyInspection', { projectId, projectIdentityDigest });
      if (typeof inspect !== 'function') throw new Error('PROVIDER_INSPECTION_UNAVAILABLE');
      return inspect(Object.freeze({ ...request, projectId, projectIdentityDigest }));
    },
    async execute() {
      assertProviderCapability(contract, 'commandExecution', { projectId, projectIdentityDigest });
      if (typeof execute !== 'function') throw new Error('PROVIDER_EXECUTION_UNAVAILABLE');
      throw new Error('PROVIDER_EXECUTION_REQUIRES_SEPARATE_AUTHORIZATION');
    },
  });
}

export function createCodexAdapter(binding, options = {}) {
  return createProviderAdapter({ providerId: 'codex', ...binding,
    capabilities: options.capabilities ?? { readOnlyInspection: true },
    permissionState: options.permissionState,
    inspect: options.inspect ?? (() => inspectCodexExecutable(options.qualification ?? {})) });
}

export function createClaudeCodeAdapter(binding, options = {}) {
  return createProviderAdapter({ providerId: 'claude-code', ...binding, capabilities: options.capabilities ?? { readOnlyInspection: true }, permissionState: options.permissionState, inspect: options.inspect });
}
