import test from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeCodeAdapter, createCodexAdapter, createProviderAdapter } from '../src/provider-adapters.mjs';

const binding = { projectId: 'project-one', projectIdentityDigest: 'b'.repeat(64) };

test('adapter performs only explicitly available read-only inspection', async () => {
  const seen = [];
  const adapter = createProviderAdapter({ providerId: 'linux', ...binding, capabilities: { readOnlyInspection: true }, inspect: async request => { seen.push(request); return { status: 'observed' }; } });
  assert.deepEqual(await adapter.inspect({ path: 'src' }), { status: 'observed' });
  assert.deepEqual(seen[0], { path: 'src', ...binding });
  await assert.rejects(adapter.execute(), /PROVIDER_CAPABILITY_UNAVAILABLE/);
});

test('provider execution cannot be enabled by adapter callback alone', async () => {
  const adapter = createProviderAdapter({ providerId: 'windows', ...binding, capabilities: { commandExecution: true }, execute: async () => ({ executed: true }) });
  await assert.rejects(adapter.execute(), /PROVIDER_EXECUTION_REQUIRES_SEPARATE_AUTHORIZATION/);
});

test('missing inspection implementation reports unavailable', async () => {
  const adapter = createProviderAdapter({ providerId: 'macos', ...binding, capabilities: { readOnlyInspection: true } });
  await assert.rejects(adapter.inspect(), /PROVIDER_INSPECTION_UNAVAILABLE/);
});

test('Codex and Claude adapters expose provider-specific identities without enabling execution', async () => {
  const codex = createCodexAdapter(binding);
  const claude = createClaudeCodeAdapter(binding);
  assert.equal(codex.contract.providerId, 'codex');
  assert.equal(claude.contract.providerId, 'claude-code');
  await assert.rejects(codex.execute(), /PROVIDER_CAPABILITY_UNAVAILABLE/);
  await assert.rejects(codex.inspect(), /CODEX_EXECUTABLE_CONFIGURATION_INVALID|CODEX_PLATFORM_NOT_QUALIFIED/);
  await assert.rejects(claude.execute(), /PROVIDER_CAPABILITY_UNAVAILABLE/);
});
