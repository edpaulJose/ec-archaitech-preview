import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CODEX_DISPATCH_GATE, dispatchCodexTask, inspectCodexExecutable,
  prepareCodexExecution } from '../src/codex-execution.mjs';

test('Codex capability inspection pins exact bytes and version without task dispatch',
  { skip: process.platform !== 'darwin' }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ec-codex-inspect-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const executablePath = path.join(root, 'codex-fixture');
    const bytes = '#!/bin/sh\nprintf "codex-cli 0.170.0\\n"\n';
    await writeFile(executablePath, bytes, { mode: 0o700 });
    const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
    const provider = await inspectCodexExecutable({ executablePath, expectedSha256,
      expectedVersion: 'codex-cli 0.170.0' });
    assert.equal(provider.executableSha256, expectedSha256);
    assert.equal(provider.dispatchGate, CODEX_DISPATCH_GATE);
    assert.equal(provider.nativeFilesystemEnforcement, 'NOT_VERIFIED');
    await assert.rejects(inspectCodexExecutable({ executablePath, expectedSha256: 'f'.repeat(64),
      expectedVersion: 'codex-cli 0.170.0' }), /CODEX_EXECUTABLE_DIGEST_MISMATCH/);
    await assert.rejects(inspectCodexExecutable({ executablePath, expectedSha256,
      expectedVersion: 'codex-cli 0.171.0' }), /CODEX_VERSION_MISMATCH/);
  });

test('dry-run receipt binds grant, provider, workspace and task; dispatch remains closed', () => {
  const provider = { providerId: 'codex', version: 'codex-cli 0.170.0',
    executableSha256: 'a'.repeat(64), dispatchGate: CODEX_DISPATCH_GATE };
  const grant = { grantId: 'grant-one', status: 'ISSUED', intent: {
    provider: { version: provider.version, executableSha256: provider.executableSha256 },
    workspace: { workspaceId: 'workspace-one', canonicalRoot: '/tmp/fixture' },
    request: { taskId: 'task-one' },
  } };
  const workspace = { workspaceId: 'workspace-one', workspaceRoot: '/tmp/fixture' };
  const task = { taskId: 'task-one' };
  assert.equal(prepareCodexExecution({ provider, grant, workspace, task }).canDispatch, false);
  assert.throws(() => prepareCodexExecution({ provider, grant, workspace: { ...workspace,
    workspaceId: 'other' }, task }), /CODEX_PREPARATION_BINDING_INVALID/);
  assert.throws(() => dispatchCodexTask(), /CODEX_DISPATCH_GATE_CLOSED/);
});
