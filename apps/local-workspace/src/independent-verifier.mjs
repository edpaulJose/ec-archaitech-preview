import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectOfflineOperation, offlineBlocked, resolveOfflineCommand, createOfflineBinding, createOfflineFixtureArchive, createLocalDockerTransport, runOfflineCandidate, recoverOfflineOperations, recoverLocalDockerResource } from './execution-containment.mjs';
import { assertProjectIdentity, createProjectIdentity } from './platform-contracts.mjs';
import { loadRegistry } from './registry.mjs';
import { buildProjectWorkspace, readEngineeringPlanProjection } from './workspace-read-models.mjs';
import { authorizationDigest } from './authorization/authorization-repository.mjs';
import { approvedTaskContext } from './engineering-plan-approval.mjs';
import { captureRepositorySnapshot, compareRepositorySnapshots, computeSnapshotDigest } from './agent-engine.mjs';

export const VERIFICATION_REQUEST_SCHEMA = 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-REQUEST-V1';
export const VERIFICATION_RESULT_SCHEMA = 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-RESULT-V1';
export const VERIFICATION_POLICY = 'EC-ARCHAITECT-VERIFICATION-POLICY-V1';
const MAX_OUTPUT = 16 * 1024;
const MAX_TIMEOUT = 120_000;
const WORKSPACE_PARENT_NAME = 'ec-archaitech-verification';

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (code, detail = null) => ({ code, detail });

function terminateChild(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode) return;
  if (process.platform !== 'win32' && child.pid) { try { process.kill(-child.pid, signal); } catch {} }
  try { child.kill(signal); } catch {}
}

function validDigest(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function validRelativePath(value) {
  return typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) && !value.includes('\\') && !value.split('/').some(part => !part || part === '.' || part === '..');
}

function validateRequest(request) {
  if (!request || request.schema !== VERIFICATION_REQUEST_SCHEMA) return failure('VERIFICATION_REQUEST_INVALID');
  if (!request.executionId || !request.taskId || !request.projectIdentity?.identityDigest || !validDigest(request.taskIdentityDigest)) return failure('VERIFICATION_REQUEST_IDENTITY_MISSING');
  if (!validDigest(request.instructionDigest) || !validDigest(request.approvalDigest)) return failure('VERIFICATION_REQUEST_DIGEST_INVALID');
  if (request.approvalDigest !== request.instructionDigest) return failure('VERIFICATION_REQUEST_APPROVAL_MISMATCH');
  const expectedTaskIdentityDigest = digest({ schema: 'EC-ARCHAITECT-TASK-IDENTITY-V1', taskId: request.taskId, projectId: request.projectIdentity.projectId, projectIdentityDigest: request.projectIdentity.identityDigest, planDigest: request.instructionDigest });
  if (request.taskIdentityDigest !== expectedTaskIdentityDigest) return failure('VERIFICATION_REQUEST_TASK_MISMATCH');
  if (!validDigest(request.beforeSnapshotDigest) || !request.beforeSnapshot?.files) return failure('VERIFICATION_REQUEST_SNAPSHOT_MISSING');
  if (!validDigest(request.afterSnapshotDigest)) return failure('VERIFICATION_REQUEST_RESULT_SNAPSHOT_MISSING');
  if (request.beforeSnapshotDigest !== request.beforeSnapshot.snapshotDigest || computeSnapshotDigest(request.beforeSnapshot) !== request.beforeSnapshotDigest) return failure('VERIFICATION_REQUEST_SNAPSHOT_MISMATCH');
  if (typeof request.repositoryRoot !== 'string' || !request.repositoryRoot || request.repositoryRoot !== request.projectIdentity.repositoryRoot) return failure('VERIFICATION_REQUEST_ROOT_MISMATCH');
  if (!Array.isArray(request.approvedScope) || request.approvedScope.length === 0 || request.approvedScope.some(file => !validRelativePath(file))) return failure('VERIFICATION_REQUEST_SCOPE_INVALID');
  if (!Array.isArray(request.verificationCommands)) return failure('VERIFICATION_REQUEST_COMMANDS_INVALID');
  if (request.verificationCommands.length === 0 || request.verificationCommands.some(command => typeof command !== 'string' || !command.trim())) return failure('VERIFICATION_REQUEST_COMMANDS_INVALID');
  if (request.policy !== VERIFICATION_POLICY) return failure('VERIFICATION_REQUEST_POLICY_UNSUPPORTED');
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > MAX_TIMEOUT) return failure('VERIFICATION_REQUEST_TIMEOUT_INVALID');
  return null;
}

function parseAllowedCommand(commandText) {
  const text = String(commandText).trim();
  if (text === 'node --version') return { command: 'node', args: ['--version'] };
  if (text === 'pnpm run validate:foundation') return { command: 'pnpm', args: ['run', 'validate:foundation'] };
  const match = text.match(/^node --test (.+)$/);
  if (!match) throw new Error('VERIFICATION_COMMAND_NOT_ALLOWED');
  const args = match[1].match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(part => part.replace(/^['"]|['"]$/g, '')) ?? [];
  if (!args.length || args.some(arg => !validRelativePath(arg) || /[;&|$`<>]/.test(arg))) throw new Error('VERIFICATION_COMMAND_NOT_ALLOWED');
  return { command: 'node', args: ['--test', ...args] };
}

function appendOutput(current, chunk) {
  const next = `${current}${chunk}`;
  return next.length > MAX_OUTPUT ? next.slice(-MAX_OUTPUT) : next;
}

function excludedFromWorkspace(relative) {
  const parts = relative.split('/');
  const name = parts.at(-1) ?? '';
  return parts.includes('.git') || parts.includes('node_modules') || parts.includes('dist') || /^\.env(?:\.|$)/i.test(name) || /(?:credential|secret|token|password|private[-_.]?key)/i.test(name) || /\.(?:pem|key|p12|pfx)$/i.test(name);
}

async function createVerificationWorkspace(root, afterSnapshot, executionId) {
  const parent = path.join(os.tmpdir(), WORKSPACE_PARENT_NAME);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const parentReal = await fs.realpath(parent);
  const workspace = await fs.mkdtemp(path.join(parentReal, `${executionId}-`));
  const workspaceReal = await fs.realpath(workspace);
  if (!workspaceReal.startsWith(`${parentReal}${path.sep}`)) throw new Error('VERIFICATION_WORKSPACE_PATH_INVALID');
  const ownerFile = `${workspaceReal}.owner`;
  await fs.writeFile(ownerFile, `${executionId}\n`, { mode: 0o600 });
  const metrics = { filesCopied: 0, bytesCopied: 0, excludedPaths: [], startedAt: Date.now() };
  async function copyDirectory(relativeDirectory) {
    const sourceDirectory = path.join(root, relativeDirectory);
    const targetDirectory = path.join(workspaceReal, relativeDirectory);
    await fs.mkdir(targetDirectory, { recursive: true, mode: 0o700 });
    try { const directoryStat = await fs.stat(sourceDirectory); await fs.chmod(targetDirectory, directoryStat.mode & 0o7777); } catch {}
    const entries = await fs.readdir(sourceDirectory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (excludedFromWorkspace(relative)) { metrics.excludedPaths.push(relative); continue; }
      const source = path.join(root, relative); const target = path.join(workspaceReal, relative); const stat = await fs.lstat(source);
      if (stat.isSymbolicLink() || stat.isDirectory() && entry.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new Error(`VERIFICATION_WORKSPACE_UNSAFE_FILE:${relative}`);
      if (stat.isDirectory()) { await copyDirectory(relative); continue; }
      await fs.copyFile(source, target); try { await fs.chmod(target, stat.mode & 0o7777); } catch {}
      metrics.filesCopied += 1; metrics.bytesCopied += stat.size;
    }
  }
  await copyDirectory('');
  metrics.durationMs = Date.now() - metrics.startedAt;
  const workspaceIdentity = { schema: 'EC-ARCHAITECT-VERIFICATION-WORKSPACE-V1', executionId, workspaceRoot: workspaceReal, identityDigest: digest({ executionId, workspaceRoot: workspaceReal }) };
  return { workspaceRoot: workspaceReal, ownerFile, workspaceIdentity, metrics, sourceSnapshot: afterSnapshot };
}

async function compareWorkspaceContent(workspaceSnapshot, sourceSnapshot, excludedPaths) {
  const excluded = new Set(excludedPaths);
  const sourceFiles = Object.entries(sourceSnapshot.files).filter(([file]) => !excluded.has(file));
  const expected = new Set(sourceFiles.map(([file]) => file));
  const equivalent = (actual, expectedRecord) => {
    if (!actual || actual.type !== expectedRecord.type || actual.mode !== expectedRecord.mode) return false;
    if (expectedRecord.type === 'file') return actual.digest === expectedRecord.digest && actual.size === expectedRecord.size;
    return true;
  };
  const missing = sourceFiles.filter(([file, record]) => !equivalent(workspaceSnapshot.files[file], record)).map(([file]) => file);
  const unexpected = Object.keys(workspaceSnapshot.files).filter(file => file !== '.verification-owner' && !expected.has(file));
  return { matches: missing.length === 0 && unexpected.length === 0, missing, unexpected, comparedFiles: sourceFiles.length };
}

async function cleanupVerificationWorkspace(info, executionId) {
  if (!info) return { status: 'not-created' };
  if (process.env.AIDF_RETAIN_VERIFICATION_WORKSPACE === '1') return { status: 'retained', path: info.workspaceRoot };
  try {
    const parent = await fs.realpath(path.dirname(info.workspaceRoot)); const workspace = await fs.realpath(info.workspaceRoot);
    if (!workspace.startsWith(`${parent}${path.sep}`)) throw new Error('VERIFICATION_CLEANUP_PATH_INVALID');
    const owner = await fs.readFile(info.ownerFile, 'utf8'); if (owner.trim() !== executionId) throw new Error('VERIFICATION_CLEANUP_OWNER_MISMATCH');
    await fs.rm(workspace, { recursive: true, force: false }); await fs.rm(info.ownerFile, { force: false });
    return { status: 'removed' };
  } catch (error) { return { status: 'failed', error: error.code ?? error.message, path: info.workspaceRoot }; }
}

async function runApprovedCommand(commandText, cwd, timeoutMs) {
  let parsed;
  try { parsed = parseAllowedCommand(commandText); } catch (error) { return { command: commandText, status: 'blocked', exitCode: null, timedOut: false, durationMs: 0, output: '', error: error.message }; }
  const started = Date.now();
  return await new Promise(resolve => {
    const commandEnvironment = { ...process.env }; delete commandEnvironment.NODE_TEST_CONTEXT;
    const child = spawn(parsed.command, parsed.args, { cwd, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: commandEnvironment });
    let output = ''; let settled = false; let timedOut = false;
    const finish = result => { if (settled) return; settled = true; clearTimeout(timer); resolve({ command: commandText, ...result, durationMs: Date.now() - started, output }); };
    child.stdout.on('data', chunk => { output = appendOutput(output, chunk.toString()); });
    child.stderr.on('data', chunk => { output = appendOutput(output, chunk.toString()); });
    child.on('error', error => finish({ status: 'failed', exitCode: null, timedOut, error: error.code ?? error.message }));
    child.on('close', code => finish({ status: code === 0 ? 'passed' : 'failed', exitCode: code, timedOut, error: code === 0 ? null : 'VERIFICATION_COMMAND_FAILED' }));
    const timer = setTimeout(() => { timedOut = true; terminateChild(child, 'SIGTERM'); setTimeout(() => { if (!settled) terminateChild(child, 'SIGKILL'); }, 500); }, timeoutMs);
  });
}

export async function verifyRequest(request) {
  const started = Date.now();
  const invalid = validateRequest(request);
  if (invalid) return { schema: VERIFICATION_RESULT_SCHEMA, status: 'BLOCKED', requestAccepted: false, failure: invalid, executionId: request?.executionId ?? null, taskId: request?.taskId ?? null, durationMs: Date.now() - started };
  // An explicit isolation request can never downgrade to the compatibility executor.
  if (Object.hasOwn(request, 'isolation')) {
    const blocked = reason => ({ schema: VERIFICATION_RESULT_SCHEMA, requestAccepted: false, executionId: request.executionId, taskId: request.taskId, ...offlineBlocked(reason) });
    const plan = request.isolation;
    if (!plan || plan.planDigest !== request.instructionDigest || !validDigest(plan.planDigest) || !Number.isSafeInteger(plan.planRevision) || plan.planRevision < 1 || typeof plan.planId !== 'string' || !plan.planId.trim()) return blocked('OFFLINE_PLAN_BINDING_INVALID');
    try {
      const root = await fs.realpath(request.repositoryRoot);
      if (root !== request.repositoryRoot) return blocked('VERIFICATION_ROOT_INVALID');
      await assertProjectIdentity(request.projectIdentity, { id: request.projectIdentity.projectId, repositoryPath: root });
      const snapshot = await captureRepositorySnapshot(root);
      if (snapshot.snapshotDigest !== request.afterSnapshotDigest) return blocked('VERIFICATION_RESULT_DIGEST_MISMATCH');
      const mutation = compareRepositorySnapshots(request.beforeSnapshot, snapshot, request.approvedScope);
      if (mutation.unauthorizedPaths.length || mutation.ambiguousMutations.length || snapshot.ambiguousPaths.length) return blocked('OFFLINE_SCOPE_OR_SNAPSHOT_INVALID');
      for (const command of request.verificationCommands) await resolveOfflineCommand(command, root, snapshot);
      return blocked();
    } catch (error) { return blocked(error.message); }
  }
  let root; let workspaceInfo = null; let output = null;
  try {
    root = await fs.realpath(request.repositoryRoot);
    if (root !== request.repositoryRoot) throw new Error('VERIFICATION_ROOT_NOT_CANONICAL');
    await assertProjectIdentity(request.projectIdentity, { id: request.projectIdentity.projectId, repositoryPath: root });
  } catch (error) {
    return { schema: VERIFICATION_RESULT_SCHEMA, status: 'BLOCKED', requestAccepted: false, failure: { code: error.message === 'PROJECT_IDENTITY_MISMATCH' ? error.message : 'VERIFICATION_ROOT_INVALID' }, executionId: request.executionId, taskId: request.taskId, durationMs: Date.now() - started };
  }
  try {
    let originalBeforeVerification;
    try { originalBeforeVerification = await captureRepositorySnapshot(root); } catch (error) { output = { schema: VERIFICATION_RESULT_SCHEMA, status: 'INCONCLUSIVE', requestAccepted: true, repositoryInspection: { status: 'failed', failure: 'VERIFICATION_SNAPSHOT_UNAVAILABLE' }, failure: { code: error.code ?? error.message }, executionId: request.executionId, taskId: request.taskId }; return output; }
    if (originalBeforeVerification.snapshotDigest !== request.afterSnapshotDigest) { output = { schema: VERIFICATION_RESULT_SCHEMA, status: 'FAILED', requestAccepted: true, repositoryInspection: { status: 'failed', failure: 'VERIFICATION_RESULT_CHANGED_BEFORE_WORKSPACE' }, failure: { code: 'VERIFICATION_RESULT_DIGEST_MISMATCH' }, executionId: request.executionId, taskId: request.taskId }; return output; }
    const mutation = compareRepositorySnapshots(request.beforeSnapshot, originalBeforeVerification, request.approvedScope);
    if (originalBeforeVerification.ambiguousPaths.length) mutation.ambiguousMutations = [...new Set([...mutation.ambiguousMutations, ...originalBeforeVerification.ambiguousPaths])].sort();
    if (mutation.unauthorizedPaths.length || mutation.ambiguousMutations.length) { output = { schema: VERIFICATION_RESULT_SCHEMA, status: 'FAILED', requestAccepted: true, repositoryInspection: { status: 'passed', beforeSnapshotDigest: request.beforeSnapshotDigest, afterSnapshotDigest: originalBeforeVerification.snapshotDigest }, scope: mutation, commands: [], evidenceComplete: true, failure: { code: mutation.ambiguousMutations.length ? 'VERIFICATION_AMBIGUOUS_MUTATION' : 'VERIFICATION_UNAUTHORIZED_MUTATION' }, executionId: request.executionId, taskId: request.taskId }; return output; }
    try { workspaceInfo = await createVerificationWorkspace(root, originalBeforeVerification, request.executionId); } catch (error) { output = { schema: VERIFICATION_RESULT_SCHEMA, status: 'BLOCKED', requestAccepted: true, workspace: { creation: 'failed' }, failure: { code: error.code ?? error.message }, executionId: request.executionId, taskId: request.taskId }; return output; }
    const workspaceBefore = await captureRepositorySnapshot(workspaceInfo.workspaceRoot);
    const content = await compareWorkspaceContent(workspaceBefore, originalBeforeVerification, workspaceInfo.metrics.excludedPaths);
    if (!content.matches) { output = { schema: VERIFICATION_RESULT_SCHEMA, status: 'FAILED', requestAccepted: true, workspace: { identity: workspaceInfo.workspaceIdentity, creation: 'passed', content }, failure: { code: 'VERIFICATION_WORKSPACE_CONTENT_MISMATCH' }, executionId: request.executionId, taskId: request.taskId }; return output; }
    const commands = [];
    for (const command of request.verificationCommands) { const result = await runApprovedCommand(command, workspaceInfo.workspaceRoot, request.timeoutMs); commands.push(result); if (result.status !== 'passed') break; }
    const workspaceAfter = await captureRepositorySnapshot(workspaceInfo.workspaceRoot);
    const commandMutation = compareRepositorySnapshots(workspaceBefore, workspaceAfter, []);
    const originalAfterVerification = await captureRepositorySnapshot(root);
    const originalIntegrity = originalAfterVerification.snapshotDigest === originalBeforeVerification.snapshotDigest;
    const commandMutationDetected = commandMutation.changedPaths.length > 0 || commandMutation.ambiguousMutations.length > 0;
    const commandFailed = commands.length !== request.verificationCommands.length || commands.some(item => item.status !== 'passed');
    const status = !originalIntegrity ? 'FAILED' : commandMutationDetected ? 'FAILED' : commandFailed ? (commands.some(item => item.timedOut) ? 'INCONCLUSIVE' : 'FAILED') : 'VERIFIED';
    output = { schema: VERIFICATION_RESULT_SCHEMA, status, requestAccepted: true, repositoryInspection: { status: 'passed', beforeSnapshotDigest: request.beforeSnapshotDigest, afterSnapshotDigest: originalBeforeVerification.snapshotDigest }, workspace: { identity: workspaceInfo.workspaceIdentity, creation: 'passed', content, metrics: workspaceInfo.metrics, integrityBefore: workspaceBefore.snapshotDigest, integrityAfter: workspaceAfter.snapshotDigest }, scope: mutation, commands, commandMutation, originalRepositoryIntegrity: { before: originalBeforeVerification.snapshotDigest, after: originalAfterVerification.snapshotDigest, unchanged: originalIntegrity }, evidenceComplete: originalIntegrity && !commandMutationDetected, failure: status === 'VERIFIED' ? null : { code: !originalIntegrity ? 'VERIFICATION_ORIGINAL_REPOSITORY_MUTATED' : commandMutationDetected ? 'VERIFICATION_WORKSPACE_MUTATED' : commands.at(-1)?.error ?? 'VERIFICATION_COMMAND_FAILED' }, executionId: request.executionId, taskId: request.taskId, durationMs: Date.now() - started };
    return output;
  } catch (error) {
    output = { schema: VERIFICATION_RESULT_SCHEMA, status: 'INCONCLUSIVE', requestAccepted: true, failure: { code: error.code ?? error.message }, executionId: request.executionId, taskId: request.taskId };
    return output;
  } finally {
    const cleanup = await cleanupVerificationWorkspace(workspaceInfo, request.executionId);
    if (output) {
      output.verificationMode = 'COMPATIBILITY_SUBPROCESS';
      output.qualification = 'NOT_VERIFIED';
      output.trustedProofEligible = false;
      output.cleanup = cleanup;
      if (output.status === 'VERIFIED' && cleanup.status === 'failed') { output.status = 'INCONCLUSIVE'; output.failure = { code: 'VERIFICATION_WORKSPACE_CLEANUP_FAILED', detail: cleanup.error }; }
    }
  }
}

// Explicit local verifier startup. Ordinary worker invocation remains compatible
// and does not load Docker or any offline configuration.
export async function recoverOfflineVerification(configuration) {
  return recoverOfflineOperations(configuration.operationDirectory, (binding, resource, checkpoint) => {
    if (digest(binding.backend) !== digest(configuration.backend)) throw new Error('OFFLINE_RUNTIME_BINDING_MISMATCH');
    return recoverLocalDockerResource(binding, resource, configuration.transport, checkpoint);
  });
}

const baselineKey = (projectId, executionId) => digest([projectId, executionId]);
async function baselineDirectory(directory) {
  if (!path.isAbsolute(directory ?? '')) throw new Error('OFFLINE_BASELINE_DIRECTORY_INVALID');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) || await fs.realpath(directory) !== directory) throw new Error('OFFLINE_BASELINE_DIRECTORY_INVALID');
  return directory;
}
async function projectFor(configuration, id) {
  const registry = await loadRegistry(configuration.dataDirectory);
  const project = registry.projects.find(p => p.id === id);
  if (!project) throw new Error('OFFLINE_PROJECT_NOT_REGISTERED');
  return project;
}
const baselineDigest = record => { const { integrityDigest, ...body } = record; return digest(body); };

// Repeat the existing complete capture and reject an ambiguous pass even
// when its digest matches. No claim of atomic host filesystem isolation.
async function stableCapture(root, options) {
  const directory = await fs.lstat(root);
  if (!directory.isDirectory() || await fs.realpath(root) !== root) throw new Error('OFFLINE_ROOT_INVALID');
  const first = await captureRepositorySnapshot(root, options);
  const second = await captureRepositorySnapshot(root, options);
  const current = await fs.lstat(root);
  if (!first.available || !second.available || first.ambiguousPaths.length || second.ambiguousPaths.length ||
      first.head !== second.head || first.snapshotDigest !== second.snapshotDigest || current.dev !== directory.dev || current.ino !== directory.ino ||
      await fs.realpath(root) !== root) throw new Error('OFFLINE_UNSTABLE_SNAPSHOT');
  return second;
}

// Capture the complete baseline while the authoritative task is current, before
// external edits. This records context only and grants no task/implementation authority.
export async function prepareOfflineBaseline(configuration, { projectId, executionId, selection }) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(executionId ?? '')) throw new Error('OFFLINE_EXECUTION_ID_REQUIRED');
  const project = await projectFor(configuration, projectId);
  const identity = await createProjectIdentity(project);
  const before = await stableCapture(identity.repositoryRoot);
  const context = approvedTaskContext(await buildProjectWorkspace({ dataDirectory: configuration.dataDirectory, project }), selection);
  if (context.task.state !== 'READY' || before.ambiguousPaths.length || (await stableCapture(identity.repositoryRoot)).snapshotDigest !== before.snapshotDigest) throw new Error('OFFLINE_BASELINE_NOT_CURRENT');
  for (const [file, hash] of Object.entries(context.repository.observations)) if (before.files[file]?.digest !== hash) throw new Error('OFFLINE_BASELINE_EVIDENCE_MISMATCH');
  const record = { schema: 'EC-ARCHAITECT-OFFLINE-BASELINE-V1', executionId, identity, context, before };
  record.integrityDigest = baselineDigest(record);
  const root = await baselineDirectory(configuration.operationDirectory);
  const handle = await fs.open(path.join(root, `baseline-${baselineKey(projectId, executionId)}.json`), 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
  const parent = await fs.open(root, 'r'); try { await parent.sync(); } finally { await parent.close(); }
  return { executionId, baselineDigest: record.integrityDigest, snapshotDigest: before.snapshotDigest, context };
}

async function loadOfflineBaseline(configuration, request) {
  const root = await baselineDirectory(configuration.operationDirectory);
  const baseline = await readBaseline(root, `baseline-${baselineKey(request.projectIdentity.projectId, request.executionId)}.json`);
  if (baseline.executionId !== request.executionId || baseline.identity.identityDigest !== request.projectIdentity.identityDigest || baseline.identity.repositoryRoot !== request.repositoryRoot || baseline.identity.projectId !== request.projectIdentity.projectId || baseline.before.snapshotDigest !== request.beforeSnapshotDigest || computeSnapshotDigest(baseline.before) !== request.beforeSnapshotDigest || baseline.context.task.taskId !== request.taskId || baseline.context.plan.planId !== request.isolation.planId || baseline.context.plan.revision !== request.isolation.planRevision || baseline.context.plan.digest !== request.isolation.planDigest || JSON.stringify([...baseline.context.scope.files].sort()) !== JSON.stringify([...request.approvedScope].sort()) || JSON.stringify([...baseline.context.verification.commands].sort()) !== JSON.stringify([...request.verificationCommands].sort())) throw new Error('OFFLINE_BASELINE_BINDING_MISMATCH');
  return baseline;
}

async function readBaseline(root, name) {
  const { constants } = await import('node:fs');
  const handle = await fs.open(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 16 * 1024 * 1024) throw new Error('OFFLINE_BASELINE_INVALID');
    const baseline = JSON.parse(await handle.readFile('utf8'));
    if (baseline.schema !== 'EC-ARCHAITECT-OFFLINE-BASELINE-V1' || baseline.integrityDigest !== baselineDigest(baseline)) throw new Error('OFFLINE_BASELINE_INVALID');
    return baseline;
  } finally { await handle.close(); }
}

async function validateHistoricalAuthority(configuration, baseline) {
  const project = await projectFor(configuration, baseline.identity.projectId);
  await assertProjectIdentity(baseline.identity, project);
  const projection = await readEngineeringPlanProjection(configuration.dataDirectory, project, baseline.identity);
  const plan = projection.record?.plans?.findLast(p => p.planStatus === 'proposed');
  const decision = projection.record?.approvalProjection?.decisions?.find(p => p.planId === baseline.context.plan.planId && p.planRevision === baseline.context.plan.revision && p.planDigest === baseline.context.plan.digest);
  const workspace = await buildProjectWorkspace({ dataDirectory: configuration.dataDirectory, project });
  const prior = baseline.context.snapshot;
  if (projection.record?.approvalProjection?.status !== 'CURRENT' || decision?.status !== 'APPROVED' || decision.approval?.eventId !== baseline.context.plan.approval.eventId || decision.approval?.bindingStatus !== 'EXACT' || decision.approval?.decisionStatus !== 'ACTIVE' || plan?.planDigest !== baseline.context.plan.digest || projection.record.revision !== prior.planRegistryRevision || workspace.authorization?.sequence !== prior.authorizationSequence || workspace.planning.requirements.record?.integrityDigest !== prior.requirementsDigest || workspace.planning.discovery.record?.integrityDigest !== prior.discoveryDigest || workspace.planning.architecture.record?.integrityDigest !== prior.architectureDigest) throw new Error('OFFLINE_AUTHORITY_CHANGED');
}

// Local opt-in qualification entry point. Uses the genuine baseline and current
// historical plan authority. A passed command still cannot accept external work.
export async function qualifyOfflineVerification(configuration, request, { signal } = {}) {
  const invalid = validateRequest(request);
  if (invalid || !request.isolation) return offlineBlocked(invalid?.code ?? 'OFFLINE_PLAN_BINDING_INVALID');
  try {
    request = structuredClone(request);
    configuration = structuredClone(configuration);
    const baseline = await loadOfflineBaseline(configuration, request);
    const recovered = await recoverOfflineVerification(configuration);
    if (recovered.some(item => ['BLOCKED', 'RECOVERY_REQUIRED', 'ACTIVE_OR_PID_REUSED'].includes(item.status))) return offlineBlocked('OFFLINE_RECOVERY_REQUIRED');
    await validateHistoricalAuthority(configuration, baseline);
    const root = baseline.identity.repositoryRoot;
    const after = await stableCapture(root);
    if (after.snapshotDigest !== request.afterSnapshotDigest || after.ambiguousPaths.length) return offlineBlocked('VERIFICATION_RESULT_DIGEST_MISMATCH');
    const scope = compareRepositorySnapshots(baseline.before, after, request.approvedScope);
    if (scope.unauthorizedPaths.length || scope.ambiguousMutations.length) return offlineBlocked('OFFLINE_SCOPE_OR_SNAPSHOT_INVALID');
    const commands = await Promise.all(request.verificationCommands.map(command => resolveOfflineCommand(command, root, after)));
    const inputFiles = configuration.inputFiles;
    if (!Array.isArray(inputFiles) || inputFiles.some(file => !baseline.context.repository.observations[file] && !request.approvedScope.includes(file)) || scope.changedPaths.some(file => after.files[file]?.type === 'file' && !inputFiles.includes(file))) return offlineBlocked('OFFLINE_FIXTURE_INPUT_INVALID');
    for (const command of commands) {
      if ((command.scriptDigest && !inputFiles.includes('package.json')) ||
          command.argv.slice(1).some(file => !inputFiles.includes(file))) return offlineBlocked('OFFLINE_COMMAND_INPUT_MISSING');
    }
    const { archive, archiveDigest } = await createOfflineFixtureArchive(root, after, inputFiles);
    if ((await stableCapture(root)).snapshotDigest !== after.snapshotDigest) return offlineBlocked('OFFLINE_SNAPSHOT_CHANGED');
    await validateHistoricalAuthority(configuration, baseline);
    const invoke = await createLocalDockerTransport(configuration.transport);
    const validateAfter = async () => {
      const current = await loadOfflineBaseline(configuration, request);
      if (current.integrityDigest !== baseline.integrityDigest) throw new Error('OFFLINE_BASELINE_CHANGED');
      await validateHistoricalAuthority(configuration, baseline);
      const final = await stableCapture(root);
      if (final.snapshotDigest !== after.snapshotDigest ||
          (await createOfflineFixtureArchive(root, final, inputFiles)).archiveDigest !== archiveDigest) throw new Error('OFFLINE_SNAPSHOT_CHANGED_DURING_VERIFICATION');
    };
    // Start means admission to the offline runner, before its first durable
    // checkpoint. The binding digest and operation receipt cover this time.
    const binding = createOfflineBinding(request, after, {
      ...scope, baselineDigest: baseline.integrityDigest, approvedFiles: baseline.context.scope.files,
      inputFiles: [...inputFiles].sort(), snapshotFiles: after.files, verifierStartedAt: new Date().toISOString()
    }, commands, configuration.backend, archiveDigest);
    const result = await runOfflineCandidate({ binding, archive, archiveDigest, invoke, signal, operationDirectory: configuration.operationDirectory, validateAfter });
    return result;
  } catch (error) { return offlineBlocked(error.message); }
}

async function main() {
  if (process.argv[2] === '--recover-offline') {
    const configuration = JSON.parse(await fs.readFile(process.argv[3], 'utf8'));
    process.stdout.write(JSON.stringify(await recoverOfflineVerification(configuration)));
    return;
  }

  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  let request;
  try { request = JSON.parse(input); } catch { process.stdout.write(JSON.stringify({ schema: VERIFICATION_RESULT_SCHEMA, status: 'BLOCKED', requestAccepted: false, failure: { code: 'VERIFICATION_REQUEST_JSON_INVALID' } })); return; }
  if (process.argv[2] === '--qualify-offline' || process.argv[2] === '--prepare-offline') {
    const configuration = JSON.parse(await fs.readFile(process.argv[3], 'utf8'));
    const result = process.argv[2] === '--prepare-offline' ? await prepareOfflineBaseline(configuration, request) : await qualifyOfflineVerification(configuration, request);
    process.stdout.write(JSON.stringify(result));
    return;
  }
  process.stdout.write(JSON.stringify(await verifyRequest(request)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stdout.write(JSON.stringify({ schema: VERIFICATION_RESULT_SCHEMA, status: 'INCONCLUSIVE', requestAccepted: false, failure: { code: error.code ?? error.message } })); process.exitCode = 1; });

// Compare verifier clock readings only. A tie has no implied order, and
// a partial view cannot establish a latest start across the task.
export function orderVerificationAttempts(attempts, complete = true) {
  const times = new Map();
  for (const attempt of attempts) {
    const time = attempt.startedAt;
    if (!time) continue;
    times.set(time, (times.get(time) ?? 0) + 1);
  }
  if (!times.size) return attempts;
  const ordered = [...attempts].sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
  const latestKnown = complete && ordered.every(item => item.startedAt);
  return ordered.map((item, index) => {
    if (!item.startedAt) return item;
    const tied = times.get(item.startedAt) > 1;
    return { ...item, startOrder: tied ? 'TIED' : latestKnown && index === 0 ? 'LATEST' : 'DATED' };
  });
}

function verifiedStart(scope) {
  if (!Object.hasOwn(scope, 'verifierStartedAt')) return;
  const time = scope.verifierStartedAt;
  if (typeof time !== 'string' || !/^\d{4}-/.test(time) || !Number.isFinite(Date.parse(time)) ||
      new Date(time).toISOString() !== time) throw Error('REVIEW_START_INVALID');
  return time;
}

// Only project records already checked by inspectOfflineOperation.
export function verificationObservation({ binding, state, result }) {
  const startedAt = verifiedStart(binding.scope);
  let outcome = 'INCOMPLETE';
  let commands = [];
  if (state === 'INTERRUPTED') outcome = 'INTERRUPTED';
  if (state === 'FINISHED') {
    outcome = result.executionObserved === true ? result.observedOutcome :
      result.status === 'CANCELLED' ? 'CANCELLED' : 'INCONCLUSIVE';
    commands = result.commands.map(({ command, exitCode }) => ({ requested: command.requested, exitCode }));
  }
  return { ...(startedAt ? { startedAt } : {}), outcome, commands, trustedProofEligible: false };
}

// Join immutable handoff facts to local qualification observations. This path
// never calls baselineDirectory, recovery, or a verification transport.
export async function inspectTaskAttempts({ directory, identity, plan, task, approval, operationId }) {
  if (!directory && operationId) throw Error('REVIEW_OPERATION_UNAVAILABLE');
  if (!directory) return { status: 'UNAVAILABLE', attempts: [] };
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077 ||
      await fs.realpath(directory) !== directory) throw new Error('REVIEW_DIRECTORY_INVALID');
  const names = (await fs.readdir(directory)).filter(name => /^baseline-[a-f0-9]{64}\.json$/.test(name)).sort();
  const attempts = [];
  let complete = !operationId;
  let current;
  for (const name of names) {
    let baseline;
    try { baseline = await readBaseline(directory, name); }
    catch { complete = false; continue; } // An unreadable baseline cannot be attributed to a project.
    const { before, context, executionId } = baseline;
    if (baseline.identity?.projectId !== identity.projectId || context?.task?.taskId !== task.id ||
        context.plan?.planId !== plan.planId || context.plan.revision !== plan.planRevision) continue;
    const id = digest([identity.identityDigest, executionId]);
    if (operationId && operationId !== id) continue;
    try {
      const { contextDigest, ...packet } = context;
      const expected = plan.authorizedImplementationScope;
      if (name !== `baseline-${baselineKey(identity.projectId, executionId)}.json` ||
          !/^[a-zA-Z0-9_-]{1,128}$/.test(executionId) || contextDigest !== authorizationDigest(packet) ||
          context.schema !== 'EC-ARCHAITECT-APPROVED-TASK-CONTEXT-V1' || context.authority !== 'CONTEXT_ONLY' ||
          context.scope.kind !== 'PLAN_WIDE_CEILING' || context.plan.approval.status !== 'APPROVED' ||
          context.requirements.digest !== context.snapshot.requirementsDigest || !validDigest(context.snapshot.requirementsDigest) ||
          context.repository.status !== 'CURRENT' || !before.available ||
          Object.entries(context.repository.observations).some(([file, hash]) => !validDigest(hash) || before.files[file]?.digest !== hash) ||
          digest(context.scope.exclusions) !== digest(plan.explicitExclusions) ||
          digest(context.requirements.references) !== digest(plan.requirementIds) ||
          digest(context.task.acceptanceCriteria) !== digest(task.acceptanceCriteria) ||
          digest(context.verification.requirements) !== digest(task.verificationRequirements) ||
          context.project.projectId !== identity.projectId || context.project.identityDigest !== identity.identityDigest ||
          context.project.repositoryRoot !== identity.repositoryRoot || baseline.identity.identityDigest !== identity.identityDigest ||
          baseline.identity.repositoryRoot !== identity.repositoryRoot || before.ambiguousPaths.length ||
          computeSnapshotDigest(before) !== before.snapshotDigest || context.plan.digest !== plan.planDigest ||
          context.plan.approval.eventId !== approval.eventId || context.plan.approval.approvalId !== approval.approvalId ||
          context.task.objective !== task.objective || context.task.state !== 'READY' ||
          digest(context.task.dependencies) !== digest(task.dependencies) ||
          digest(context.task.requirementIds) !== digest(task.requirementIds) ||
          digest(context.scope.files) !== digest(expected.files) ||
          digest(context.verification.commands) !== digest(expected.verificationCommands)) throw new Error('REVIEW_CONTEXT_CONFLICT');
      if (current === undefined) current = await stableCapture(identity.repositoryRoot, { inspectOnly: true }).catch(() => null);
      const changes = current && compareRepositorySnapshots(before, current, expected.files);
      if (changes) {
        changes.added = changes.changedPaths.filter(file => !Object.hasOwn(before.files, file));
        changes.modified = changes.changedPaths.filter(file => !changes.added.includes(file) && !changes.deletions.includes(file));
      }
      const attempt = { operationId: id, beforeDigest: before.snapshotDigest, contextDigest,
        requirementsDigest: context.snapshot.requirementsDigest, changes, snapshot: 'UNAVAILABLE',
        outcome: 'UNAVAILABLE', commands: [], trustedProofEligible: false };
      let record;
      try { record = await inspectOfflineOperation(directory, identity, executionId); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        attempts.push(attempt);
        continue;
      }
      const { binding } = record;
      const taskDigest = digest({ schema: 'EC-ARCHAITECT-TASK-IDENTITY-V1', taskId: task.id, projectId: identity.projectId,
        projectIdentityDigest: identity.identityDigest, planDigest: plan.planDigest });
      if (binding.taskId !== task.id || binding.taskIdentityDigest !== taskDigest ||
          binding.plan.planId !== plan.planId || binding.plan.planRevision !== plan.planRevision ||
          binding.plan.planDigest !== plan.planDigest || binding.approvalDigest !== plan.planDigest ||
          binding.beforeSnapshotDigest !== before.snapshotDigest || binding.scope.baselineDigest !== baseline.integrityDigest ||
          !validDigest(binding.afterSnapshotDigest) || !validDigest(binding.archiveDigest) ||
          digest(binding.scope.approvedFiles) !== digest(expected.files) ||
          digest(binding.commands.map(item => item.requested)) !== digest(expected.verificationCommands) ||
          binding.commands.some(item => item.executable !== '/usr/local/bin/node' ||
            (item.requested === 'npm run test' ? !validDigest(item.scriptDigest) ||
              item.scriptDigest !== binding.scope.snapshotFiles['package.json']?.digest : item.requested !== ['node', ...item.argv].join(' ')))) throw new Error('REVIEW_OPERATION_CONFLICT');
      const recorded = compareRepositorySnapshots(before, { files: binding.scope.snapshotFiles, ambiguousPaths: [] }, expected.files);
      const inputs = binding.scope.inputFiles;
      if (recorded.unauthorizedPaths.length || binding.scope.unauthorizedPaths.length || binding.scope.ambiguousMutations.length ||
          !inputs.length || new Set(inputs).size !== inputs.length ||
          inputs.some(file => binding.scope.snapshotFiles[file]?.type !== 'file' ||
            (!Object.hasOwn(context.repository.observations, file) && !expected.files.includes(file))) ||
          recorded.changedPaths.some(file => binding.scope.snapshotFiles[file]?.type === 'file' && !inputs.includes(file)) ||
          binding.commands.some(command => command.argv.slice(1).some(file => !inputs.includes(file)) ||
            (command.scriptDigest && !inputs.includes('package.json'))) ||
          ['changedPaths', 'deletions', 'authorizedChangedPaths', 'preExistingChangedPaths', 'preExistingUnchangedPaths']
            .some(field => digest(recorded[field]) !== digest(binding.scope[field]))) throw new Error('REVIEW_SCOPE_CONFLICT');
      attempt.recordedChanges = recorded.changedPaths;
      attempt.receiptDigest = record.integrityDigest;
      attempt.afterDigest = binding.afterSnapshotDigest;
      if (current) {
        const matches = current.snapshotDigest === binding.afterSnapshotDigest &&
          digest(current.files) === digest(binding.scope.snapshotFiles) &&
          current.head === context.repository.gitHead;
        attempt.snapshot = matches ? 'MATCHED' : 'STALE';
      }
      attempts.push({ ...attempt, ...verificationObservation(record) });
    } catch {
      attempts.push({ operationId: id, snapshot: 'CONFLICT', outcome: 'UNAVAILABLE', commands: [], trustedProofEligible: false });
    }
  }
  if (operationId && !attempts.length) throw new Error('REVIEW_OPERATION_UNAVAILABLE');
  return { status: attempts.some(item => item.snapshot === 'CONFLICT') ? 'CONFLICT' : attempts.length ? 'AVAILABLE' : 'UNAVAILABLE', attempts: orderVerificationAttempts(attempts, complete) };
}
