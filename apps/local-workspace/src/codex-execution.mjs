import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SHA256 = /^[a-f0-9]{64}$/;
const VERSION = /^codex-cli \d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
export const CODEX_DISPATCH_GATE = 'CLOSED_PENDING_INDEPENDENT_CONTAINMENT_QUALIFICATION_AND_OWNER_REVIEW';

export class CodexExecutionError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function deny(code) { throw new CodexExecutionError(code); }

/** Inspect the installed tool without starting an engineering task or reading its credentials. */
export async function inspectCodexExecutable({ executablePath, expectedSha256, expectedVersion }) {
  if (process.platform !== 'darwin') deny('CODEX_PLATFORM_NOT_QUALIFIED');
  if (typeof executablePath !== 'string' || !path.isAbsolute(executablePath) ||
      path.normalize(executablePath) !== executablePath || !SHA256.test(expectedSha256) ||
      !VERSION.test(expectedVersion)) deny('CODEX_EXECUTABLE_CONFIGURATION_INVALID');
  const resolvedExecutablePath = await fs.realpath(executablePath)
    .catch(() => deny('CODEX_EXECUTABLE_UNAVAILABLE'));
  const handle = await fs.open(resolvedExecutablePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => deny('CODEX_EXECUTABLE_UNAVAILABLE'));
  let stat;
  let observedSha256;
  try {
    stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o111) === 0 ||
        stat.size <= 0 || stat.size > 512 * 1024 * 1024) deny('CODEX_EXECUTABLE_UNTRUSTED');
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    observedSha256 = hash.digest('hex');
  } finally {
    await handle.close();
  }
  if (observedSha256 !== expectedSha256) deny('CODEX_EXECUTABLE_DIGEST_MISMATCH');
  const result = await run(resolvedExecutablePath, ['--version'], {
    cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 3000, maxBuffer: 1024,
    windowsHide: true,
  }).catch(() => deny('CODEX_VERSION_PROBE_FAILED'));
  const version = String(result.stdout).trim();
  if (version !== expectedVersion || result.stderr) deny('CODEX_VERSION_MISMATCH');
  const after = await fs.lstat(resolvedExecutablePath).catch(() => deny('CODEX_EXECUTABLE_UNAVAILABLE'));
  if (!after.isFile() || after.dev !== stat.dev || after.ino !== stat.ino ||
      after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) deny('CODEX_EXECUTABLE_CHANGED');
  return Object.freeze({ providerId: 'codex', executablePath: resolvedExecutablePath,
    configuredPath: executablePath, version, executableSha256: observedSha256,
    platform: process.platform, dispatchGate: CODEX_DISPATCH_GATE,
    nativeFilesystemEnforcement: 'NOT_VERIFIED', nativeNetworkEnforcement: 'NOT_VERIFIED' });
}

/** A typed preparation receipt. It cannot be converted into a process launch by this module. */
export function prepareCodexExecution({ provider, grant, workspace, task }) {
  if (provider?.providerId !== 'codex' || provider.dispatchGate !== CODEX_DISPATCH_GATE ||
      !provider.executableSha256 || !grant || grant.status !== 'ISSUED' ||
      grant.intent?.provider?.executableSha256 !== provider.executableSha256 ||
      grant.intent?.provider?.version !== provider.version ||
      workspace?.workspaceId !== grant.intent?.workspace?.workspaceId ||
      workspace?.workspaceRoot !== grant.intent?.workspace?.canonicalRoot ||
      task?.taskId !== grant.intent?.request?.taskId) deny('CODEX_PREPARATION_BINDING_INVALID');
  return Object.freeze({ providerId: 'codex', grantId: grant.grantId, taskId: task.taskId,
    workspaceId: workspace.workspaceId, executableSha256: provider.executableSha256,
    dispatchGate: CODEX_DISPATCH_GATE, canDispatch: false });
}

export function dispatchCodexTask() { deny('CODEX_DISPATCH_GATE_CLOSED'); }
