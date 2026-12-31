import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { invokeCodexImplementation } from './assistant.mjs';
import { defaultDataDirectory, loadRegistry, saveRegistry } from './registry.mjs';
import { assertProjectIdentity, createProjectIdentity } from './platform-contracts.mjs';

const TASK_SCHEMA = 'EC-AIRCHITECT-CONTROLLED-TASK-V1';

function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function now() { return new Date().toISOString(); }

async function canonicalProject(project) {
  let root;
  try { root = await fs.realpath(project.repositoryPath); } catch { throw new Error('PROJECT_ROOT_UNAVAILABLE'); }
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new Error('PROJECT_ROOT_UNAVAILABLE');
  return root;
}

function normalizeFiles(files = []) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('TASK_FILE_SCOPE_REQUIRED');
  const normalized = [...new Set(files)].map(file => String(file).trim()).filter(Boolean);
  if (normalized.some(file => path.isAbsolute(file) || file.includes('\\') || file.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('TASK_FILE_SCOPE_INVALID');
  return normalized.sort();
}

function normalizeCommands(commands = []) {
  if (!Array.isArray(commands)) throw new Error('TASK_VERIFICATION_SCOPE_INVALID');
  return commands.map(command => String(command).trim()).filter(Boolean);
}

export async function createTask({ project, objective, request, evidence = [], expectedFiles, verificationCommands = [], acceptanceCriteria = [], planText = '' }) {
  const root = await canonicalProject(project);
  const projectIdentity = await createProjectIdentity({ ...project, repositoryPath: root });
  if (!objective || !request) throw new Error('TASK_OBJECTIVE_REQUIRED');
  const fileScope = normalizeFiles(expectedFiles);
  const commands = normalizeCommands(verificationCommands);
  const plan = {
    objective: String(objective).trim(), request: String(request).trim(), evidence: evidence.map(String),
    projectId: project.id, projectName: project.name, repositoryPath: root, projectIdentity,
    expectedFiles: fileScope, verificationCommands: commands,
    acceptanceCriteria: acceptanceCriteria.map(String), planText: String(planText),
  };
  return {
    schema: TASK_SCHEMA, id: crypto.randomUUID(), projectId: project.id, projectName: project.name,
    repositoryPath: root, projectIdentity, createdAt: now(), updatedAt: now(), status: 'awaiting-approval',
    plan, planDigest: digest(plan), approval: null, execution: null, history: [{ state: 'awaiting-approval', at: now() }],
  };
}

export async function authorizeTask({ task, project, planDigest, approvedBy = 'human-owner' }) {
  const root = await canonicalProject(project);
  if (task.projectId !== project.id || task.repositoryPath !== root) throw new Error('TASK_PROJECT_BINDING_MISMATCH');
  if (task.projectIdentity) await assertProjectIdentity(task.projectIdentity, { ...project, repositoryPath: root });
  if (task.status !== 'awaiting-approval') throw new Error('TASK_NOT_AWAITING_APPROVAL');
  if (planDigest !== task.planDigest) throw new Error('TASK_PLAN_DIGEST_MISMATCH');
  task.status = 'approved'; task.updatedAt = now();
  task.approval = { approvedBy: String(approvedBy), approvedAt: now(), projectId: project.id, repositoryPath: root, planDigest };
  task.history.push({ state: 'approved', at: task.updatedAt });
  return task;
}

function gitMetadata(root, inspectOnly = false) {
  if (inspectOnly) {
    const read = args => {
      const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, ...args],
        { encoding: 'utf8', timeout: 5000, maxBuffer: 512 * 1024, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' } });
      if (result.status !== 0) throw new Error('REVIEW_GIT_UNAVAILABLE');
      return result.stdout;
    };
    if (read(['rev-parse', '--show-toplevel']).trim() !== root) throw new Error('REVIEW_ROOT_CHANGED');
    // Local clean filters may execute a command during git status. Review
    // cannot opt into them, including through a nested submodule.
    if (/^filter\..*\.(clean|process)$/im.test(read(['config', '--name-only', '--list']))) throw Error('REVIEW_GIT_FILTER');
    return { available: true, head: read(['rev-parse', '--verify', 'HEAD']).trim(),
      status: read(['status', '--ignore-submodules=all', '--porcelain=v1', '--untracked-files=all']),
      staged: read(['diff', '--no-ext-diff', '--cached', '--name-status']) };
  }
  const run = args => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 5000, maxBuffer: 512 * 1024 });
  const status = run(['status', '--porcelain=v1', '--untracked-files=all']);
  const diff = run(['diff', '--name-status']);
  const staged = run(['diff', '--cached', '--name-status']);
  const untracked = (status.stdout ?? '').split('\n').filter(line => line.startsWith('?? ')).map(line => line.slice(3).trim());
  const untrackedDiff = untracked.map(file => run(['diff', '--no-index', '--', '/dev/null', file]).stdout ?? '').filter(Boolean).join('\n');
  return {
    available: status.status === 0, status: status.stdout ?? '', diff: [diff.stdout ?? '', untrackedDiff].filter(Boolean).join('\n'), staged: staged.stdout ?? '',
    paths: [...new Set(`${status.stdout ?? ''}\n${staged.stdout ?? ''}`.split('\n').filter(Boolean).map(line => line.slice(3).trim()))],
  };
}

function terminateChildProcess(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode) return;
  if (process.platform !== 'win32' && child.pid) { try { process.kill(-child.pid, signal); } catch {} }
  try { child.kill(signal); } catch {}
}

async function snapshotFiles(root) {
  const files = new Map();
  const ambiguousPaths = new Set();
  let rootIdentity = null;
  try { const stat = await fs.lstat(root); rootIdentity = { dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o7777, type: stat.isDirectory() ? 'directory' : 'other' }; } catch { ambiguousPaths.add('.'); }
  async function visit(relativeDirectory) {
    const absoluteDirectory = path.join(root, relativeDirectory);
    let directoryBefore;
    try { const stat = await fs.lstat(absoluteDirectory); directoryBefore = { dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o7777, type: stat.isDirectory() ? 'directory' : 'other' }; if (directoryBefore.type !== 'directory') { ambiguousPaths.add(relativeDirectory || '.'); return; } } catch { ambiguousPaths.add(relativeDirectory || '.'); return; }
    let entries;
    try { entries = await fs.readdir(absoluteDirectory, { withFileTypes: true }); }
    catch { ambiguousPaths.add(relativeDirectory || '.'); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (relativeDirectory === '' && entry.name === '.git') continue;
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const absolute = path.join(root, relative);
      let stat;
      try { stat = await fs.lstat(absolute); } catch { ambiguousPaths.add(relative); continue; }
      if (stat.isSymbolicLink()) {
        let target = null;
        try { target = await fs.readlink(absolute); } catch { ambiguousPaths.add(relative); }
        files.set(relative, { type: 'symlink', target, mode: stat.mode & 0o7777, dev: stat.dev, ino: stat.ino });
        ambiguousPaths.add(relative);
        continue;
      }
      if (stat.isDirectory()) {
        // Directory identity is part of the snapshot, while mutable directory
        // timestamps are intentionally excluded so normal child edits do not
        // appear as unrelated mutations. Replacement of a directory is still
        // detected through its device/inode identity.
        files.set(relative, { type: 'directory', mode: stat.mode & 0o7777, dev: stat.dev, ino: stat.ino });
        await visit(relative);
        continue;
      }
      if (stat.isFile()) {
        try {
          const content = await fs.readFile(absolute);
          const afterRead = await fs.lstat(absolute);
          const identityChanged = !afterRead.isFile() || afterRead.dev !== stat.dev || afterRead.ino !== stat.ino || afterRead.size !== stat.size || afterRead.mtimeMs !== stat.mtimeMs || afterRead.ctimeMs !== stat.ctimeMs;
          files.set(relative, { type: 'file', digest: crypto.createHash('sha256').update(content).digest('hex'), size: stat.size, mode: stat.mode & 0o7777, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
          if (identityChanged) ambiguousPaths.add(relative);
        } catch { ambiguousPaths.add(relative); }
        continue;
      }
      files.set(relative, { type: 'special', mode: stat.mode & 0o7777, dev: stat.dev, ino: stat.ino });
      ambiguousPaths.add(relative);
    }
    try { const stat = await fs.lstat(absoluteDirectory); if (stat.dev !== directoryBefore.dev || stat.ino !== directoryBefore.ino || (stat.mode & 0o7777) !== directoryBefore.mode || !stat.isDirectory()) ambiguousPaths.add(relativeDirectory || '.'); } catch { ambiguousPaths.add(relativeDirectory || '.'); }
  }
  await visit('');
  try { const stat = await fs.lstat(root); if (!rootIdentity || stat.dev !== rootIdentity.dev || stat.ino !== rootIdentity.ino || (stat.mode & 0o7777) !== rootIdentity.mode || !stat.isDirectory()) ambiguousPaths.add('.'); } catch { ambiguousPaths.add('.'); }
  return { files, ambiguousPaths };
}

export function computeSnapshotDigest(snapshot) {
  const records = Object.entries(snapshot?.files ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash('sha256').update(JSON.stringify({ files: records, git: { status: snapshot?.status ?? '', staged: snapshot?.staged ?? '' } })).digest('hex');
}

export async function captureRepositorySnapshot(root, { inspectOnly = false } = {}) {
  const metadata = gitMetadata(root, inspectOnly);
  const { files, ambiguousPaths } = await snapshotFiles(root);
  const records = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([file, record]) => [file, record]);
  const snapshotDigest = computeSnapshotDigest({ files: Object.fromEntries(records), ...metadata });
  return { ...metadata, files: Object.fromEntries(records), ambiguousPaths: [...ambiguousPaths].sort(), snapshotDigest };
}

export function compareRepositorySnapshots(before, after, approvedFiles = []) {
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changedPaths = [...paths].filter(file => JSON.stringify(before.files[file] ?? null) !== JSON.stringify(after.files[file] ?? null)).sort();
  const preExistingPaths = new Set(before.paths);
  const approved = new Set(approvedFiles);
  const unauthorizedPaths = changedPaths.filter(file => !approved.has(file));
  const deletions = changedPaths.filter(file => before.files[file] && !after.files[file]);
  const ambiguousMutations = [...new Set([...before.ambiguousPaths, ...after.ambiguousPaths].filter(file => changedPaths.includes(file)))].sort();
  const statusLines = `${after.status}\n${after.staged}`.split('\n').filter(Boolean);
  const renames = statusLines.filter(line => /^R./.test(line)).map(line => line.slice(3).trim()).filter(Boolean);
  return { changedPaths, preExistingChangedPaths: changedPaths.filter(file => preExistingPaths.has(file)), preExistingUnchangedPaths: [...preExistingPaths].filter(file => !changedPaths.includes(file)).sort(), authorizedChangedPaths: changedPaths.filter(file => approved.has(file)), unauthorizedPaths, deletions, renames, ambiguousMutations };
}

async function gitState(root) { return captureRepositorySnapshot(root); }

export async function runIndependentVerification({ task, project, before, after, executionId, signal, onProcessStart = null }) {
  const request = {
    schema: 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-REQUEST-V1',
    projectIdentity: task.projectIdentity,
    taskId: task.id,
    taskIdentityDigest: digest({ schema: 'EC-ARCHAITECT-TASK-IDENTITY-V1', taskId: task.id, projectId: task.projectIdentity.projectId, projectIdentityDigest: task.projectIdentity.identityDigest, planDigest: task.planDigest }),
    executionId,
    instructionDigest: task.planDigest,
    approvalDigest: task.approval?.planDigest,
    approvedScope: task.plan.expectedFiles,
    beforeSnapshotDigest: before.snapshotDigest,
    beforeSnapshot: before,
    afterSnapshotDigest: after.snapshotDigest,
    repositoryRoot: before.files ? task.repositoryPath : project.repositoryPath,
    verificationCommands: task.plan.verificationCommands,
    policy: 'EC-ARCHAITECT-VERIFICATION-POLICY-V1',
    timeoutMs: 120_000,
  };
  const worker = fileURLToPath(new URL('./independent-verifier.mjs', import.meta.url));
  return await new Promise(resolve => {
    const child = spawn(process.execPath, [worker], { cwd: task.repositoryPath, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    Promise.resolve(onProcessStart?.({ pid: child.pid ?? null, processStartedAt: new Date().toISOString(), executionId })).catch(() => {});
    let stdout = ''; let settled = false; let timer;
    const finish = result => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    child.stdout.on('data', chunk => { stdout += chunk.toString(); if (stdout.length > 128 * 1024) { terminateChildProcess(child, 'SIGTERM'); finish({ schema: 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-RESULT-V1', status: 'INCONCLUSIVE', requestAccepted: false, failure: { code: 'VERIFICATION_OUTPUT_TOO_LARGE' }, executionId, taskId: task.id, exitCode: null }); } });
    child.on('error', error => finish({ schema: 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-RESULT-V1', status: 'INCONCLUSIVE', requestAccepted: false, failure: { code: error.code ?? error.message }, executionId, taskId: task.id, exitCode: null }));
    child.on('close', code => { try { const parsed = JSON.parse(stdout); finish({ ...parsed, executionId: parsed.executionId ?? executionId, taskId: parsed.taskId ?? task.id, exitCode: parsed.status === 'VERIFIED' ? 0 : parsed.exitCode ?? 1 }); } catch { finish({ schema: 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-RESULT-V1', status: 'INCONCLUSIVE', requestAccepted: false, failure: { code: 'VERIFICATION_RESULT_INVALID' }, executionId, taskId: task.id, exitCode: code }); } });
    timer = setTimeout(() => { terminateChildProcess(child, 'SIGTERM'); setTimeout(() => { if (!settled) terminateChildProcess(child, 'SIGKILL'); }, 500); finish({ schema: 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-RESULT-V1', status: 'INCONCLUSIVE', requestAccepted: true, failure: { code: 'VERIFICATION_TIMEOUT' }, executionId, taskId: task.id, exitCode: null }); }, 120_000);
    if (signal) {
      if (signal.aborted) { terminateChildProcess(child, 'SIGTERM'); finish({ schema: 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-RESULT-V1', status: 'CANCELLED', requestAccepted: true, failure: { code: 'VERIFICATION_CANCELLED' }, executionId, taskId: task.id, exitCode: null }); }
      else signal.addEventListener('abort', () => { terminateChildProcess(child, 'SIGTERM'); finish({ schema: 'EC-ARCHAITECT-INDEPENDENT-VERIFICATION-RESULT-V1', status: 'CANCELLED', requestAccepted: true, failure: { code: 'VERIFICATION_CANCELLED' }, executionId, taskId: task.id, exitCode: null }); }, { once: true });
    }
    child.stdin.end(JSON.stringify(request));
  });
}

export async function executeTask({ task, project, provider, runVerificationCommands = true, signal, implementation = invokeCodexImplementation, executionId = crypto.randomUUID(), onProviderProcessStart = null, onProviderProcessActivity = null, onVerificationProcessStart = null, beforeVerification = null }) {
  const root = await canonicalProject(project);
  if (task.projectId !== project.id || task.repositoryPath !== root) throw new Error('TASK_PROJECT_BINDING_MISMATCH');
  if (task.projectIdentity) await assertProjectIdentity(task.projectIdentity, { ...project, repositoryPath: root });
  if (task.status !== 'approved' || task.approval?.planDigest !== task.planDigest) throw new Error('TASK_APPROVAL_REQUIRED');
  let before;
  try { before = await gitState(root); } catch (error) {
    task.status = 'failed'; task.updatedAt = now(); task.execution = { projectId: project.id, taskId: task.id, projectIdentity: task.projectIdentity, instructionDigest: task.planDigest, error: 'EXECUTION_SNAPSHOT_UNAVAILABLE', failureReason: error.code ?? error.message }; task.history.push({ state: 'failed', at: task.updatedAt, evidence: ['before-snapshot-failed'] }); return task;
  }
  if (before.ambiguousPaths.length) {
    task.status = 'failed'; task.updatedAt = now(); task.execution = { projectId: project.id, taskId: task.id, projectIdentity: task.projectIdentity, instructionDigest: task.planDigest, before, error: 'EXECUTION_SNAPSHOT_AMBIGUOUS', ambiguousPaths: before.ambiguousPaths }; task.history.push({ state: 'failed', at: task.updatedAt, evidence: ['ambiguous-filesystem-state'] }); return task;
  }
  task.status = 'implementing'; task.updatedAt = now(); task.history.push({ state: 'implementing', at: task.updatedAt });
  const prompt = [
    'You are executing one explicitly approved EC ArchAItect task.',
    'Modify only the exact authorized files listed below. Do not modify any other file, install dependencies, commit, push, deploy, or run migrations.',
    `Project: ${project.name}`, `Repository root: ${root}`, `Objective: ${task.plan.objective}`,
    `Request: ${task.plan.request}`, `Evidence: ${task.plan.evidence.join(' | ') || '(none)'}`,
    `Authorized files: ${task.plan.expectedFiles.join(', ')}`,
    `Acceptance criteria: ${task.plan.acceptanceCriteria.join(' | ') || '(see request)'}`,
    'Preserve unrelated user changes. After editing, report the exact files changed and stop. Do not run verification commands; the host will run the approved verification list separately.',
  ].join('\n\n');
  let result;
  try { result = await implementation({ projectRoot: root, prompt, provider, signal, executionId, onProcessStart: onProviderProcessStart, onProcessActivity: onProviderProcessActivity }); }
  catch (error) {
    task.status = error.code === 'AI_PROVIDER_CANCELLED' ? 'cancelled' : 'failed'; task.updatedAt = now(); let afterFailure = null; let failureMutation = null;
    try { afterFailure = await gitState(root); failureMutation = compareRepositorySnapshots(before, afterFailure, task.plan.expectedFiles); } catch (snapshotError) { afterFailure = { error: 'EXECUTION_SNAPSHOT_UNAVAILABLE', failureReason: snapshotError.code ?? snapshotError.message }; }
    task.execution = { projectId: project.id, taskId: task.id, projectIdentity: task.projectIdentity, instructionDigest: task.planDigest, before, after: afterFailure, ...(failureMutation ?? {}), provider: provider?.label, error: error.code ?? error.message, diagnostics: error.diagnostics ?? null };
    task.history.push({ state: task.status, at: task.updatedAt }); return task;
  }
  let after;
  try { after = await gitState(root); } catch (error) {
    task.status = 'failed'; task.updatedAt = now(); task.execution = { projectId: project.id, taskId: task.id, projectIdentity: task.projectIdentity, instructionDigest: task.planDigest, before, provider: provider?.label, error: 'EXECUTION_SNAPSHOT_UNAVAILABLE', failureReason: error.code ?? error.message }; task.history.push({ state: 'failed', at: task.updatedAt, evidence: ['after-snapshot-failed'] }); return task;
  }
  const mutation = compareRepositorySnapshots(before, after, task.plan.expectedFiles);
  if (after.ambiguousPaths.length) mutation.ambiguousMutations = after.ambiguousPaths;
  const { changedPaths, unauthorizedPaths } = mutation;
  const ambiguousMutations = mutation.ambiguousMutations;
  task.status = 'reviewing-changes'; task.updatedAt = now(); task.history.push({ state: 'reviewing-changes', at: task.updatedAt });
  let verification = [];
  if (!unauthorizedPaths.length && !ambiguousMutations.length && runVerificationCommands) {
    await beforeVerification?.({ task, project, before, after, executionId });
    task.status = 'verifying'; task.updatedAt = now(); task.history.push({ state: 'verifying', at: task.updatedAt });
    const independent = await runIndependentVerification({ task, project, before, after, executionId: crypto.randomUUID(), signal, onProcessStart: onVerificationProcessStart });
    verification = [independent];
  }
  // A provider's success response is not completion evidence. Completion requires
  // at least one explicitly approved verification command and a passing result.
  const verificationPassed = verification.length > 0 && verification.every(item => item.status === 'VERIFIED' && item.exitCode === 0);
  task.status = result.diagnostics.exitCode === 0 && !unauthorizedPaths.length && !ambiguousMutations.length && verificationPassed ? 'completed' : 'failed';
  task.updatedAt = now();
  task.execution = { projectId: project.id, taskId: task.id, projectIdentity: task.projectIdentity, instructionDigest: task.planDigest, before, after, ...mutation, changedPaths, unauthorizedPaths, ambiguousMutations, provider: provider?.label, response: result.answer, diagnostics: result.diagnostics, verification, completionEvidence: verification.length ? 'approved-verification-results' : 'missing-approved-verification' };
  task.history.push({ state: task.status, at: task.updatedAt });
  return task;
}

export async function persistTask(task, dataDirectory = defaultDataDirectory()) {
  const registry = await loadRegistry(dataDirectory); registry.tasks = Array.isArray(registry.tasks) ? registry.tasks : [];
  const index = registry.tasks.findIndex(item => item.id === task.id);
  if (index >= 0) registry.tasks[index] = task; else registry.tasks.push(task);
  await saveRegistry(registry, dataDirectory); return task;
}

export { canonicalProject, digest, gitState };
