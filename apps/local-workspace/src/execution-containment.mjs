import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const OFFLINE_POLICY = Object.freeze({ version: 2, network: 'none', ipc: 'none', user: '65534:65534', memoryBytes: 256 * 1024 * 1024, cpus: 1, pids: 32, outputBytes: 16384, writableBytes: 16 * 1024 * 1024, readOnlyRoot: true, inputTransfer: 'anonymous-seed-read-only' });
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const relative = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(value) && !value.split('/').some(part => !part || part === '.' || part === '..' || part === '.git');
const fail = code => { throw new Error(code); };

// The exact command comes from verified snapshot bytes, never from a shell.
export async function resolveOfflineCommand(command, root, snapshot) {
  let scriptDigest = null;
  let text = command;
  if (command === 'npm run test') {
    const target = path.join(root, 'package.json');
    if (await fs.realpath(target) !== target) fail('OFFLINE_SCRIPT_STALE');
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > OFFLINE_POLICY.writableBytes) fail('OFFLINE_SCRIPT_STALE');
      bytes = await handle.readFile();
    } finally { await handle.close(); }
    if (sha(bytes) !== snapshot.files['package.json']?.digest) fail('OFFLINE_SCRIPT_STALE');
    scriptDigest = sha(bytes);
    text = JSON.parse(bytes).scripts?.test;
  }
  if (typeof text !== 'string') fail('OFFLINE_COMMAND_UNSUPPORTED');
  const parts = text.split(' ');
  if (parts[0] !== 'node' || (parts[1] !== '--test' && text !== 'node --version')) fail('OFFLINE_COMMAND_UNSUPPORTED');
  if (parts[1] === '--test' && (parts.length < 3 || parts.slice(2).some(file => !relative(file) || !/\.(?:mjs|js|cjs)$/.test(file) || snapshot.files[file]?.type !== 'file'))) fail('OFFLINE_COMMAND_UNSUPPORTED');
  return { requested: command, executable: '/usr/local/bin/node', argv: parts.slice(1), scriptDigest };
}

export function createOfflineBinding(request, snapshot, scope, commands, backend, archiveDigest = null) {
  const plan = request.isolation;
  const identity = request.projectIdentity;
  const taskIdentity = { schema: 'EC-ARCHAITECT-TASK-IDENTITY-V1', taskId: request.taskId, projectId: identity?.projectId, projectIdentityDigest: identity?.identityDigest, planDigest: request.instructionDigest };
  if (typeof identity?.projectId !== 'string' || !hex(identity.identityDigest) || typeof identity.repositoryRoot !== 'string' || !path.isAbsolute(identity.repositoryRoot) || typeof request.taskId !== 'string' || !request.taskId || request.taskIdentityDigest !== sha(JSON.stringify(taskIdentity))) fail('OFFLINE_TASK_BINDING_INVALID');
  if (!hex(request.beforeSnapshotDigest) || !hex(snapshot?.snapshotDigest) || request.afterSnapshotDigest !== snapshot.snapshotDigest || request.approvalDigest !== request.instructionDigest) fail('OFFLINE_SNAPSHOT_OR_APPROVAL_BINDING_INVALID');
  if (!Array.isArray(scope?.unauthorizedPaths) || !Array.isArray(scope?.ambiguousMutations) || scope.unauthorizedPaths.length || scope.ambiguousMutations.length || !Array.isArray(commands) || !commands.length || !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 120000) fail('OFFLINE_SCOPE_OR_COMMAND_BINDING_INVALID');
  if (!plan || !hex(plan.planDigest) || plan.planDigest !== request.instructionDigest || !Number.isSafeInteger(plan.planRevision) || plan.planRevision < 1 || typeof plan.planId !== 'string' || !plan.planId.trim()) fail('OFFLINE_PLAN_BINDING_INVALID');
  if (!backend || !/^sha256:[a-f0-9]{64}$/.test(backend.imageId ?? '') || !/^node@sha256:[a-f0-9]{64}$/.test(backend.image ?? '') || !hex(backend.launcherSha256) || typeof backend.runtimeVersion !== 'string' || !backend.runtimeVersion || backend.platform !== 'linux/arm64') fail('OFFLINE_BACKEND_IDENTITY_REQUIRED');
  if (archiveDigest !== null && !hex(archiveDigest)) fail('OFFLINE_FIXTURE_ARCHIVE_INVALID');
  const binding = { executionId: request.executionId ?? null, archiveDigest, schema: 'EC-ARCHAITECT-OFFLINE-VERIFICATION-V1', projectIdentity: request.projectIdentity, taskId: request.taskId, taskIdentityDigest: request.taskIdentityDigest, plan, approvalDigest: request.approvalDigest, beforeSnapshotDigest: request.beforeSnapshotDigest, afterSnapshotDigest: snapshot.snapshotDigest, scope, commands, backend, policy: OFFLINE_POLICY, timeoutMs: request.timeoutMs };
  return { ...binding, bindingDigest: sha(JSON.stringify(binding)) };
}

function validOfflineCommand(command) {
  return command.executable === '/usr/local/bin/node' && Array.isArray(command.argv) &&
    (JSON.stringify(command.argv) === '["--version"]' || (command.argv[0] === '--test' && command.argv.length > 1 &&
      command.argv.slice(1).every(file => relative(file) && /\.(?:mjs|js|cjs)$/.test(file))));
}

// Construct only a private, offline candidate invocation. Rootfs writes and host
// mounts are prohibited; bounded tmpfs is the only writable container storage.
export function offlineCreateArguments({ name, imageId, command, owner = null, seedId = null, seed = false }) {
  if (!/^ec-verify-[a-f0-9]{32}$/.test(name) || !/^sha256:[a-f0-9]{64}$/.test(imageId) || !validOfflineCommand(command)) fail('OFFLINE_LAUNCH_ARGUMENT_INVALID');
  if (owner !== null && !hex(owner)) fail('OFFLINE_LAUNCH_ARGUMENT_INVALID');
  if (seed && (!owner || seedId || JSON.stringify(command.argv) !== '["--version"]')) fail('OFFLINE_LAUNCH_ARGUMENT_INVALID');
  if (!seed && owner && !hex(seedId)) fail('OFFLINE_LAUNCH_ARGUMENT_INVALID');
  const storage = seed ? ['--mount', 'type=volume,target=/workspace,volume-nocopy'] : ['--volumes-from', seedId + ':ro'];
  return ['create', '--pull=never', '--name', name, '--network=none', '--ipc=none', '--user', OFFLINE_POLICY.user, ...(!seed ? ['--read-only'] : []), '--cap-drop=ALL', '--security-opt=no-new-privileges', '--memory=256m', '--memory-swap=256m', '--cpus=1', '--pids-limit=32', '--ulimit', 'fsize=16777216:16777216', '--ulimit', 'core=0:0', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777', '--log-driver=none', '--workdir=/workspace', '--env', 'HOME=/tmp', ...(owner ? ['--label', 'ec.verifier.owner=' + owner, ...storage] : []), '--entrypoint', command.executable, imageId, ...command.argv];
}

// Qualification requires a separately reviewed runtime/image and observed
// enforcement. No caller-supplied assertion of CURRENT/qualified can authorize
// a launch. Until the independent qualification mechanism exists, return a
// diagnostic rather than transferring repository contents to a container.
export function offlineBlocked(reason = 'OFFLINE_BACKEND_NOT_QUALIFIED', binding = null) {
  return { status: 'BLOCKED', verificationMode: 'ISOLATED_REQUIRED', qualification: 'NOT_VERIFIED', trustedProofEligible: false, executionObserved: false, binding, commands: [], failure: { code: reason } };
}

// Candidate transport is exercised independently from the production verifier.
// The harness must supply a reviewed image/runtime, an immutable fixture archive
// and a transport that uses the exact pinned local engine. Its result is always
// qualification-only, even when the command succeeds.
export async function runOfflineCandidate({ binding, archive, archiveDigest, invoke, signal, operationDirectory = null, validateAfter = null }) {
  const base = { verificationMode: 'ISOLATED_QUALIFICATION_ONLY', qualification: 'NOT_VERIFIED', trustedProofEligible: false, executionObserved: false, bindingDigest: binding?.bindingDigest ?? null };
  if (!binding || !Buffer.isBuffer(archive) || !hex(archiveDigest) || sha(archive) !== archiveDigest || archive.length > OFFLINE_POLICY.writableBytes || typeof invoke !== 'function') return { ...base, status: 'BLOCKED', failure: { code: 'OFFLINE_FIXTURE_ARCHIVE_INVALID' } };
  const { bindingDigest, ...body } = binding;
  if (binding.archiveDigest !== archiveDigest || sha(JSON.stringify(body)) !== bindingDigest || JSON.stringify(binding.policy) !== JSON.stringify(OFFLINE_POLICY)) return { ...base, status: 'BLOCKED', failure: { code: 'OFFLINE_BINDING_INVALID' } };
  archive = Buffer.from(archive);
  binding = structuredClone(binding);
  const transport = realTransports.get(invoke);
  if (signal?.aborted) return { ...base, status: 'CANCELLED' };
  try {
    if (realTransports.has(invoke)) {
      if (binding.backend.imageId !== PINNED_IMAGE || binding.backend.image !== 'node@' + PINNED_IMAGE || binding.backend.launcherSha256 !== transport.launcherSha256 || !binding.backend.engineId) fail('OFFLINE_ENGINE_ID_REQUIRED');
      const observedEngine = await invoke(['info', '--format', '{{.ID}}'], { timeoutMs: 10000, outputBytes: 256, signal });
      if (observedEngine.exitCode !== 0 || observedEngine.stdout.trim() !== binding.backend.engineId) fail('OFFLINE_ENGINE_IDENTITY_MISMATCH');
    }
    const engine = await invoke(['version', '--format', '{{json .Server}}'], { timeoutMs: 10000, outputBytes: 8192, signal });
    const runtime = JSON.parse(engine.stdout);
    if (engine.exitCode !== 0 || engine.truncated || engine.timedOut || runtime.Version !== binding.backend.runtimeVersion || `${runtime.Os}/${runtime.Arch}` !== binding.backend.platform) fail('OFFLINE_RUNTIME_MISMATCH');
    const inspected = await invoke(['image', 'inspect', '--format', '{{json .}}', binding.backend.imageId], { timeoutMs: 10000, outputBytes: 16384, signal });
    const image = JSON.parse(inspected.stdout);
    if (inspected.exitCode !== 0 || inspected.truncated || inspected.timedOut || image.Id !== binding.backend.imageId || `${image.Os}/${image.Architecture}` !== binding.backend.platform || !image.RepoDigests?.includes(binding.backend.image) || Object.keys(image.Config?.Volumes ?? {}).length) fail('OFFLINE_IMAGE_MISMATCH');
  } catch (error) { return { ...base, status: 'BLOCKED', failure: { code: error.message } }; }
  let operation = null;
  if (operationDirectory) {
    try { operation = await prepareOfflineOperation(operationDirectory, binding); }
    catch (error) { return { ...base, status: 'BLOCKED', failure: { code: error.message } }; }
  } else if (realTransports.has(invoke)) return { ...base, status: 'BLOCKED', failure: { code: 'OFFLINE_OPERATION_RECEIPT_REQUIRED' } };
  const commands = [];
  let cleanup = 'NOT_CREATED';
  let recovery = null;
  let failure = null;
  for (const command of binding.commands) {
    const name = `ec-verify-${crypto.randomBytes(16).toString('hex')}`;
    let id, seedId;
    const seedName = 'ec-verify-' + crypto.randomBytes(16).toString('hex');
    const nonce = crypto.randomUUID();
    const owner = sha(JSON.stringify([binding.bindingDigest, name, seedName, nonce]));
    recovery = { name, id: null, seedName, seedId: null, volume: null, command, owner, nonce, phase: 'SEED_INTENT' };
    if (operation) operation.resources.push(recovery);
    const checkpoint = async () => {
      if (operation) await persistOfflineOperation(operationDirectory, operation);
    };
    await checkpoint();
    try {
      if (signal?.aborted) fail('OFFLINE_CANCELLED');
      const seeded = await invoke(offlineCreateArguments({ name: seedName, imageId: binding.backend.imageId,
        command: { executable: '/usr/local/bin/node', argv: ['--version'] }, owner, seed: true }), { timeoutMs: 10000, outputBytes: 256 });
      seedId = seeded.stdout?.trim();
      if (seeded.exitCode !== 0 || seeded.timedOut || seeded.truncated || !hex(seedId)) { seedId = null; fail('OFFLINE_SEED_CREATE_UNCERTAIN'); }
      recovery.seedId = seedId;
      if (transport) await inspectOwned(binding, recovery, transport);
      recovery.phase = 'SEED_READY';
      await checkpoint();
      const copied = await invoke(['cp', '-', `${seedId}:/workspace`], { input: archive, timeoutMs: 10000, outputBytes: 1024 });
      if (copied.exitCode !== 0 || copied.timedOut || copied.truncated) fail('OFFLINE_COPY_FAILED');
      if (signal?.aborted) fail('OFFLINE_CANCELLED');
      recovery.phase = 'WORKER_INTENT';
      await checkpoint();
      const created = await invoke(offlineCreateArguments({ name, imageId: binding.backend.imageId, command, owner, seedId }), { timeoutMs: 10000, outputBytes: 256 });
      id = created.stdout?.trim();
      if (created.exitCode !== 0 || created.timedOut || created.truncated || !hex(id)) { id = null; fail('OFFLINE_CREATE_UNCERTAIN'); }
      recovery.id = id;
      if (transport) await verifyStagedInputs(binding, recovery, transport);
      recovery.phase = 'WORKER_READY';
      await checkpoint();
      if (signal?.aborted) fail('OFFLINE_CANCELLED');
      if (transport) await validateAfter();
      const observed = await invoke(['start', '--attach', id], { timeoutMs: binding.timeoutMs, outputBytes: OFFLINE_POLICY.outputBytes, signal });
      const state = await invoke(['inspect', '--format', '{{json .State}}', id], { timeoutMs: 10000, outputBytes: 4096 });
      if (state.exitCode !== 0 || state.timedOut || state.truncated) fail('OFFLINE_STATE_UNAVAILABLE');
      const parsed = JSON.parse(state.stdout);
      if (parsed.Running !== false || !Number.isInteger(parsed.ExitCode) || parsed.ExitCode !== observed.exitCode || observed.timedOut || observed.truncated || signal?.aborted) fail('OFFLINE_RESULT_INCONCLUSIVE');
      if (transport) await verifyStagedInputs(binding, recovery, transport);
      commands.push({ command, exitCode: parsed.ExitCode, output: String(observed.stdout ?? '').slice(0, OFFLINE_POLICY.outputBytes), status: parsed.ExitCode === 0 ? 'passed' : 'failed' });
      if (parsed.ExitCode !== 0) failure = 'OFFLINE_COMMAND_FAILED';
    } catch (error) { failure = error.message; }
    finally {
      try {
        if (transport) {
          cleanup = (await recoverLocalDockerResource(binding, recovery, transport, checkpoint)).status;
        } else {
          // Test transports have no daemon resources. Exercise the same removal order.
          cleanup = 'REMOVED';
          for (const container of [id, seedId].filter(Boolean)) {
            const result = await invoke(['rm', '--force', '--volumes', container], { timeoutMs: 10000, outputBytes: 1024 });
            if (result.exitCode !== 0 || result.timedOut || result.truncated) fail('OFFLINE_CLEANUP_UNCERTAIN');
          }
        }
      } catch { cleanup = 'RECOVERY_REQUIRED'; }
    }
    if (cleanup === 'REMOVED') { if (operation) { recovery.removed = true; await persistOfflineOperation(operationDirectory, operation); } recovery = null; }
    if (failure || cleanup !== 'REMOVED') break;
  }
  const result = { ...base, status: signal?.aborted && cleanup !== 'RECOVERY_REQUIRED' ? 'CANCELLED' : failure === 'OFFLINE_COMMAND_FAILED' && cleanup === 'REMOVED' ? 'FAILED' : 'INCONCLUSIVE', commands, cleanup, recovery, failure: { code: cleanup === 'RECOVERY_REQUIRED' ? 'OFFLINE_CLEANUP_UNCERTAIN' : failure ?? 'OFFLINE_INDEPENDENT_QUALIFICATION_REQUIRED' } };
  if (typeof validateAfter === 'function') {
    try {
      await validateAfter();
      // Only the concrete local transport plus durable receipt and successful
      // authority/snapshot revalidation can report an observed command outcome.
      if (operation && realTransports.has(invoke) && cleanup === 'REMOVED' && commands.length && ['OFFLINE_INDEPENDENT_QUALIFICATION_REQUIRED', 'OFFLINE_COMMAND_FAILED'].includes(result.failure.code)) {
        result.executionObserved = true;
        result.observedOutcome = commands.every(command => command.status === 'passed') ? 'PASSED' : 'FAILED';
      }
    } catch (error) { result.status = 'INCONCLUSIVE'; result.failure = { code: error.message }; }
  }
  if (operation) { operation.state = cleanup === 'RECOVERY_REQUIRED' ? 'RECOVERY_REQUIRED' : 'FINISHED'; operation.result = result; await persistOfflineOperation(operationDirectory, operation); }
  return result;
}

// Produce a regular-file-only archive from a specifically enumerated fixture.
// The archive contains verified bytes, never host mount paths or link entries.
// This helper does not establish filesystem snapshot isolation against a hostile
// same-user process; the caller must qualify the snapshot boundary separately.
export async function createOfflineFixtureArchive(root, snapshot, inputFiles) {
  if (snapshot.ambiguousPaths?.length || await fs.realpath(root) !== root || !Array.isArray(inputFiles) || !inputFiles.length || new Set(inputFiles).size !== inputFiles.length) fail('OFFLINE_FIXTURE_INPUT_INVALID');
  const chunks = [];
  let total = 1024;
  for (const file of [...inputFiles].sort()) {
    if (!relative(file) || Buffer.byteLength(file) > 100 || /(?:^|\/)(?:node_modules|\.env[^/]*|[^/]*(?:secret|credential|password|token|private[-_.]?key)[^/]*)(?:\/|$)|\.(?:pem|key|p12|pfx)$/i.test(file)) fail('OFFLINE_FIXTURE_INPUT_INVALID');
    const expected = snapshot.files[file];
    if (expected?.type !== 'file' || !hex(expected.digest) || !Number.isSafeInteger(expected.size) || expected.size < 0 || expected.size > OFFLINE_POLICY.writableBytes) fail('OFFLINE_FIXTURE_INPUT_INVALID');
    const target = path.join(root, file);
    if (await fs.realpath(target) !== target) fail('OFFLINE_FIXTURE_LINK_REJECTED');
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size !== expected.size || before.ino !== expected.ino || before.dev !== expected.dev ||
          (expected.mtimeMs !== undefined && before.mtimeMs !== expected.mtimeMs) ||
          (expected.ctimeMs !== undefined && before.ctimeMs !== expected.ctimeMs) ||
          (expected.mode !== undefined && (before.mode & 0o7777) !== expected.mode)) fail('OFFLINE_FIXTURE_SNAPSHOT_STALE');
      bytes = Buffer.alloc(expected.size);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const after = await handle.stat();
      if (bytesRead !== expected.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || sha(bytes) !== expected.digest || await fs.realpath(target) !== target) fail('OFFLINE_FIXTURE_SNAPSHOT_STALE');
      const current = await fs.lstat(target);
      if (current.ino !== before.ino || current.dev !== before.dev || current.nlink !== 1) fail('OFFLINE_FIXTURE_SNAPSHOT_STALE');
    } finally { await handle.close(); }
    const padding = (512 - bytes.length % 512) % 512;
    total += 512 + bytes.length + padding;
    if (total > OFFLINE_POLICY.writableBytes) fail('OFFLINE_FIXTURE_SIZE_LIMIT');
    const header = Buffer.alloc(512);
    header.write(file, 0, 100); header.write('0000444\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136);
    header.fill(32, 148, 156); header.write('0', 156); header.write('ustar\0', 257); header.write('00', 263);
    const sum = header.reduce((a, b) => a + b, 0); header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, bytes, Buffer.alloc(padding));
  }
  for (const file of inputFiles) {
    const current = await fs.lstat(path.join(root, file));
    const expected = snapshot.files[file];
    if (!current.isFile() || current.nlink !== 1 || current.ino !== expected.ino || current.dev !== expected.dev ||
        (expected.ctimeMs !== undefined && current.ctimeMs !== expected.ctimeMs) ||
        await fs.realpath(path.join(root, file)) !== path.join(root, file)) fail('OFFLINE_FIXTURE_SNAPSHOT_STALE');
  }
  const archive = Buffer.concat([...chunks, Buffer.alloc(1024)]);
  return { archive, archiveDigest: sha(archive) };
}

// Only a caller explicitly constructing a disposable qualification transport
// can use this function. The production verifier never constructs one.
const PINNED_IMAGE = 'sha256:067b2d425f1204b5a898ae3d3145f7524c1425a4096a62b0f67dd4344a494440';
const realTransports = new WeakMap();
export async function createLocalDockerTransport({ executable, launcherSha256, socket, configurationDirectory }) {
  if (!path.isAbsolute(executable ?? '') || !hex(launcherSha256) || !path.isAbsolute(socket ?? '') || !path.isAbsolute(configurationDirectory ?? '')) fail('OFFLINE_TRANSPORT_CONFIGURATION_INVALID');
  const launcher = await fs.realpath(executable);
  if ((await fs.lstat(configurationDirectory)).isSymbolicLink() || await fs.realpath(configurationDirectory) !== configurationDirectory || (await fs.readdir(configurationDirectory)).length) fail('OFFLINE_TRANSPORT_CONFIGURATION_INVALID');
  if (!(await fs.stat(socket)).isSocket()) fail('OFFLINE_BACKEND_UNAVAILABLE');
  const env = { PATH: '/usr/bin:/bin', HOME: configurationDirectory, DOCKER_CONFIG: configurationDirectory, DOCKER_HOST: `unix://${socket}` };
  const owned = new Map();

  const transport = async (args, { timeoutMs, outputBytes, input, signal } = {}) => {
    if (!Array.isArray(args)) fail('OFFLINE_TRANSPORT_COMMAND_INVALID');
    const op = args[0];
    let createdSeed = false;
    if (op === 'create') {
      const imageIndex = args.indexOf('--entrypoint') + 2;
      const owner = args[args.indexOf('--label') + 1]?.split('=')[1];
      if (!hex(owner)) fail('OFFLINE_TRANSPORT_OWNER_INVALID');
      createdSeed = args.includes('--mount');
      const seedId = createdSeed ? null : args[args.indexOf('--volumes-from') + 1]?.split(':')[0];
      if (!createdSeed && owned.get(seedId)?.seedOwner !== owner) fail('OFFLINE_TRANSPORT_VOLUME_NOT_OWNED');
      const expected = offlineCreateArguments({ name: args[args.indexOf('--name') + 1], imageId: PINNED_IMAGE,
        command: { executable: args[imageIndex - 1], argv: args.slice(imageIndex + 1) }, owner, seedId, seed: createdSeed });
      if (JSON.stringify(args) !== JSON.stringify(expected)) fail('OFFLINE_TRANSPORT_COMMAND_INVALID');
    } else if (op === 'info') {
      if (JSON.stringify(args) !== '["info","--format","{{.ID}}"]') fail('OFFLINE_TRANSPORT_COMMAND_INVALID');
    } else if (op === 'version') {
      if (JSON.stringify(args) !== '["version","--format","{{json .Server}}"]') fail('OFFLINE_TRANSPORT_COMMAND_INVALID');
    } else if (op === 'image') {
      if (args.length !== 5 || args[1] !== 'inspect' || args[2] !== '--format' || args[3] !== '{{json .}}' || !/^sha256:[a-f0-9]{64}$/.test(args[4])) fail('OFFLINE_TRANSPORT_COMMAND_INVALID');
    } else {
      const id = op === 'cp' ? args[2]?.split(':')[0] : args.at(-1);
      if (!owned.has(id) || (op === 'start' && owned.get(id).seedOwner) || (op === 'cp' && !owned.get(id).seedOwner)) fail('OFFLINE_TRANSPORT_CONTAINER_NOT_OWNED');
      const expected = { cp: ['cp', '-', `${id}:/workspace`], start: ['start', '--attach', id], inspect: ['inspect', '--format', '{{json .State}}', id] }[op];
      if (!expected || JSON.stringify(expected) !== JSON.stringify(args)) fail('OFFLINE_TRANSPORT_COMMAND_INVALID');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 || !Number.isSafeInteger(outputBytes) || outputBytes < 1 || outputBytes > OFFLINE_POLICY.outputBytes) fail('OFFLINE_TRANSPORT_LIMIT_INVALID');
    if (await fs.realpath(executable) !== launcher || sha(await fs.readFile(launcher)) !== launcherSha256) fail('OFFLINE_LAUNCHER_IDENTITY_CHANGED');
    if (signal?.aborted) fail('OFFLINE_CANCELLED');
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, { env, cwd: configurationDirectory, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
      let output = Buffer.alloc(0), timedOut = false, truncated = false;
      const stop = () => child.kill('SIGKILL');
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      const collect = bytes => { if (output.length + bytes.length > outputBytes) { truncated = true; stop(); } output = Buffer.concat([output, bytes.subarray(0, Math.max(0, outputBytes - output.length))]); };
      child.stdout.on('data', collect); child.stderr.on('data', collect);
      child.stdin.on('error', () => {}); child.stdin.end(input);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); };
      signal?.addEventListener('abort', stop, { once: true });
      child.once('error', error => { cleanup(); reject(error); });
      child.once('close', exitCode => {
        cleanup();
        const stdout = output.toString();
        if (op === 'create' && exitCode === 0 && !truncated && hex(stdout.trim())) owned.set(stdout.trim(), {
          seedOwner: createdSeed ? args[args.indexOf('--label') + 1].split('=')[1] : null
        });
        resolve({ exitCode, stdout, timedOut, truncated });
      });
    });
  };
  realTransports.set(transport, { executable, launcherSha256, socket, configurationDirectory });
  return transport;
}

const OPERATION_SCHEMA = 'EC-ARCHAITECT-OFFLINE-OPERATION-V1';
const operationKey = binding => sha(JSON.stringify([binding.projectIdentity.identityDigest, binding.executionId]));
function receiptDigest(record) { const { integrityDigest, ...body } = record; return sha(JSON.stringify(body)); }
async function operationRoot(directory, create = false) {
  if (!path.isAbsolute(directory ?? '')) fail('OFFLINE_OPERATION_DIRECTORY_INVALID');
  if (create) await fs.mkdir(directory, { mode: 0o700, recursive: true });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(directory) !== directory || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) fail('OFFLINE_OPERATION_DIRECTORY_INVALID');
  return directory;
}
async function syncDirectory(directory) { const handle = await fs.open(directory, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
async function writeReceipt(file, record, initial = false) {
  record.integrityDigest = receiptDigest(record);
  const target = initial ? file : `${file}.pending-${crypto.randomUUID()}`;
  const handle = await fs.open(target, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
  if (!initial) await fs.rename(target, file);
  await syncDirectory(path.dirname(file));
}
async function prepareOfflineOperation(directory, binding) {
  const root = await operationRoot(directory, true);
  if (typeof binding.executionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(binding.executionId)) fail('OFFLINE_EXECUTION_ID_REQUIRED');
  const id = operationKey(binding);
  const record = { schema: OPERATION_SCHEMA, id, binding, ownerPid: process.pid, state: 'PREPARED', resources: [], result: null };
  try { await writeReceipt(path.join(root, `${id}.json`), record, true); }
  catch (error) { if (error.code === 'EEXIST') fail('OFFLINE_OPERATION_ALREADY_EXISTS'); throw error; }
  return record;
}
async function persistOfflineOperation(directory, record) {
  await operationRoot(directory);
  await writeReceipt(path.join(directory, `${record.id}.json`), record);
}
async function readOfflineOperation(directory, id) {
  if (!hex(id)) fail('OFFLINE_OPERATION_ID_INVALID');
  const handle = await fs.open(path.join(directory, `${id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 2 * 1024 * 1024) fail('OFFLINE_OPERATION_RECEIPT_INVALID');
    const record = JSON.parse(await handle.readFile('utf8'));
    const { bindingDigest, ...body } = record.binding ?? {};
    if (record.schema !== OPERATION_SCHEMA || record.id !== id || receiptDigest(record) !== record.integrityDigest || sha(JSON.stringify(body)) !== bindingDigest || operationKey(record.binding) !== id || !Array.isArray(record.resources) || !['PREPARED','FINISHED','RECOVERY_REQUIRED','INTERRUPTED'].includes(record.state)) fail('OFFLINE_OPERATION_RECEIPT_INVALID');
    return record;
  } finally { await handle.close(); }
}

// Inspect a single exact operation without creating storage, acquiring a
// recovery claim or interacting with the backend. Keep raw data server-side.
export async function inspectOfflineOperation(directory, identity, executionId) {
  const root = await operationRoot(directory);
  const id = operationKey({ projectIdentity: identity, executionId });
  const record = await readOfflineOperation(root, id);
  const { binding, result, state } = record;
  if (binding.executionId !== executionId || binding.projectIdentity.projectId !== identity.projectId ||
      binding.projectIdentity.repositoryRoot !== identity.repositoryRoot ||
      binding.projectIdentity.identityDigest !== identity.identityDigest ||
      binding.schema !== 'EC-ARCHAITECT-OFFLINE-VERIFICATION-V1' ||
      !binding.commands.length || binding.backend.platform !== 'linux/arm64' || !hex(binding.backend.launcherSha256) ||
      !Number.isSafeInteger(binding.timeoutMs) || binding.timeoutMs < 1 || binding.timeoutMs > 120000 ||
      binding.backend.imageId !== PINNED_IMAGE || binding.backend.image !== 'node@' + PINNED_IMAGE ||
      JSON.stringify(binding.policy) !== JSON.stringify(OFFLINE_POLICY)) fail('REVIEW_BINDING_CONFLICT');
  if (!binding.commands.every(validOfflineCommand)) fail('REVIEW_COMMAND_INVALID');
  if (state !== 'FINISHED') {
    if (result?.executionObserved || result?.trustedProofEligible) fail('REVIEW_RESULT_CONFLICT');
    return record;
  }
  if (result?.bindingDigest !== binding.bindingDigest || result.trustedProofEligible !== false ||
      result.qualification !== 'NOT_VERIFIED' || result.verificationMode !== 'ISOLATED_QUALIFICATION_ONLY' ||
      !Array.isArray(result.commands) || result.commands.length > binding.commands.length ||
      result.commands.some((item, index) => JSON.stringify(item.command) !== JSON.stringify(binding.commands[index]) ||
        !Number.isInteger(item.exitCode) || item.status !== (item.exitCode === 0 ? 'passed' : 'failed'))) fail('REVIEW_RESULT_CONFLICT');
  if (result.executionObserved === true) {
    const passed = result.commands.length === binding.commands.length && result.commands.every(item => item.exitCode === 0);
    const failed = result.commands.at(-1)?.exitCode > 0 && result.commands.slice(0, -1).every(item => item.exitCode === 0);
    if (!result.commands.length || result.cleanup !== 'REMOVED' || record.resources.length !== result.commands.length ||
        record.resources.some((item, i) => !item.removed || JSON.stringify(item.command) !== JSON.stringify(binding.commands[i])) ||
        !(passed && result.observedOutcome === 'PASSED' && result.status === 'INCONCLUSIVE' &&
          result.failure?.code === 'OFFLINE_INDEPENDENT_QUALIFICATION_REQUIRED' ||
          failed && result.observedOutcome === 'FAILED' && result.status === 'FAILED' &&
          result.failure?.code === 'OFFLINE_COMMAND_FAILED')) fail('REVIEW_RESULT_CONFLICT');
  } else if (result.observedOutcome != null || result.executionObserved !== false) fail('REVIEW_RESULT_CONFLICT');
  return record;
}

// Immutable generation names avoid unlinking another process's claim after a
// crash. A live or reused PID is conservatively considered active.
async function claimRecovery(root, record) {
  const prefix = record.id + '.recover.';
  const names = (await fs.readdir(root)).filter(name => name.startsWith(prefix));
  if (await fs.lstat(path.join(root, record.id + '.recover')).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  })) fail('OFFLINE_LEGACY_RECOVERY_LOCK_UNCERTAIN');
  const generations = names.map(name => Number(name.slice(prefix.length))).sort((a, b) => a - b);
  if (generations.some((value, index) => value !== index || !names.includes(prefix + index))) fail('OFFLINE_RECOVERY_CLAIM_INVALID');
  if (generations.length) {
    const file = path.join(root, prefix + generations.at(-1));
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let previous;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 4096) fail('OFFLINE_RECOVERY_CLAIM_INVALID');
      previous = JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
    if (previous.integrityDigest !== receiptDigest(previous) || previous.id !== record.id || previous.bindingDigest !== record.binding.bindingDigest ||
        previous.generation !== generations.at(-1) || !Number.isSafeInteger(previous.pid) || previous.pid < 1 || typeof previous.released !== 'boolean') fail('OFFLINE_RECOVERY_CLAIM_INVALID');
    if (!previous.released) {
      try { process.kill(previous.pid, 0); } catch (error) {
        if (error.code !== 'ESRCH') fail('OFFLINE_RECOVERY_OWNER_UNCERTAIN');
        previous = null;
      }
      if (previous) fail('OFFLINE_RECOVERY_BUSY');
    }
  }
  const generation = generations.length;
  const file = path.join(root, prefix + generation);
  const claim = { id: record.id, bindingDigest: record.binding.bindingDigest, generation, pid: process.pid, released: false };
  const temporary = path.join(root, 'recovery-pending-' + crypto.randomUUID());
  try {
    await writeReceipt(temporary, claim, true);
    await fs.link(temporary, file);
    await syncDirectory(root);
  } catch (error) {
    if (error.code === 'EEXIST') fail('OFFLINE_RECOVERY_BUSY');
    throw error;
  } finally { await fs.rm(temporary, { force: true }); }
  return async () => {
    claim.released = true;
    // The generation is never reused, even after release.
    const replacement = path.join(root, 'recovery-pending-' + crypto.randomUUID());
    await writeReceipt(replacement, claim, true);
    await fs.rename(replacement, file);
    await syncDirectory(root);
  };
}

export async function recoverOfflineOperations(directory, recoverResource) {
  const root = await operationRoot(directory);
  const results = [];
  for (const name of (await fs.readdir(root)).sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const id = name.slice(0, -5);
    let record;
    try { record = await readOfflineOperation(root, id); } catch (error) { results.push({ id, status: 'BLOCKED', error: error.message }); continue; }
    if (['FINISHED', 'INTERRUPTED'].includes(record.state)) { results.push({ id, status: record.state, duplicate: true }); continue; }
    if (!Number.isSafeInteger(record.ownerPid) || record.ownerPid < 1) { results.push({id,status:'BLOCKED',error:'OFFLINE_OWNER_INVALID'}); continue; }
    try { process.kill(record.ownerPid, 0); results.push({ id, status: 'ACTIVE_OR_PID_REUSED' }); continue; }
    catch (error) { if (error.code !== 'ESRCH') { results.push({ id, status: 'BLOCKED', error: 'OFFLINE_OWNER_UNCERTAIN' }); continue; } }
    let release;
    try { release = await claimRecovery(root, record); } catch (error) { results.push({ id, status: 'BLOCKED', error: error.message }); continue; }
    try {
      record = await readOfflineOperation(root, id);
      if (['FINISHED', 'INTERRUPTED'].includes(record.state)) { results.push({ id, status: record.state, duplicate: true }); continue; }
      let uncertain = false;
      for (const resource of record.resources) {
        if (resource.removed) continue;
        const result = await recoverResource(record.binding, resource, () => persistOfflineOperation(root, record));
        if (result.status !== 'REMOVED') { uncertain = true; break; }
        resource.removed = true;
        await persistOfflineOperation(root, record);
      }
      record.state = uncertain ? 'RECOVERY_REQUIRED' : 'INTERRUPTED';
      record.result = { status: record.state, trustedProofEligible: false, executionObserved: false };
      await persistOfflineOperation(root, record);
      results.push({ id, status: record.state });
    } catch (error) { results.push({ id, status: 'BLOCKED', error: error.message }); }
    finally { try { await release(); } catch { /* A retained claim fails closed until its owner exits. */ } }
  }
  return results;
}

// This is a distinct restricted recovery capability, not a general Docker
// command interface. Validate every resource before deleting any of them.
async function inspectOwned(binding, resource, configuration) {
  const { bindingDigest, ...body } = binding;
  if (sha(JSON.stringify(body)) !== bindingDigest || JSON.stringify(binding.policy) !== JSON.stringify(OFFLINE_POLICY) ||
      binding.backend.imageId !== PINNED_IMAGE || binding.backend.image !== 'node@' + PINNED_IMAGE ||
      !hex(resource.owner) || !resource.nonce || resource.owner !== sha(JSON.stringify([bindingDigest, resource.name, resource.seedName, resource.nonce])) ||
      !binding.commands.some(command => JSON.stringify(command) === JSON.stringify(resource.command)) ||
      !['SEED_INTENT', 'SEED_READY', 'WORKER_INTENT', 'WORKER_READY', 'CLEANING'].includes(resource.phase)) fail('OFFLINE_RECOVERY_BINDING_INVALID');
  const { executable, launcherSha256, socket, configurationDirectory } = configuration;
  if (launcherSha256 !== binding.backend.launcherSha256 || !binding.backend.engineId || !path.isAbsolute(executable ?? '') || !path.isAbsolute(socket ?? '') || !path.isAbsolute(configurationDirectory ?? '')) fail('OFFLINE_RECOVERY_RUNTIME_INVALID');
  const launcher = await fs.realpath(executable);
  if (await fs.realpath(configurationDirectory) !== configurationDirectory || (await fs.readdir(configurationDirectory)).length || !(await fs.stat(socket)).isSocket()) fail('OFFLINE_RECOVERY_RUNTIME_INVALID');
  const env = { PATH: '/usr/bin:/bin', HOME: configurationDirectory, DOCKER_CONFIG: configurationDirectory, DOCKER_HOST: `unix://${socket}` };
  const run = async (args, options = {}) => {
    if (await fs.realpath(executable) !== launcher || sha(await fs.readFile(launcher)) !== launcherSha256) fail('OFFLINE_RECOVERY_RUNTIME_INVALID');
    return promisify(execFile)(executable, args, { cwd: configurationDirectory, env, timeout: 10000, maxBuffer: 128 * 1024, ...options });
  };
  const engine = await run(['info', '--format', '{{.ID}}']);
  const version = JSON.parse((await run(['version', '--format', '{{json .Server}}'])).stdout);
  if (engine.stdout.trim() !== binding.backend.engineId || version.Version !== binding.backend.runtimeVersion || `${version.Os}/${version.Arch}` !== binding.backend.platform) fail('OFFLINE_RECOVERY_RUNTIME_INVALID');
  if (!/^ec-verify-[a-f0-9]{32}$/.test(resource.name) || !/^ec-verify-[a-f0-9]{32}$/.test(resource.seedName) || resource.seedName === resource.name) fail('OFFLINE_RECOVERY_RESOURCE_INVALID');
  const inspect = async (kind, id) => {
    try { return JSON.parse((await run([kind, 'inspect', '--format', '{{json .}}', id])).stdout); }
    catch (error) { if (error.code === 1 && /no such (?:object|container|volume)/i.test(error.stderr ?? '')) return null; throw error; }
  };
  if (resource.seedId !== null && !hex(resource.seedId) || resource.id !== null && !hex(resource.id) ||
      resource.volume !== null && !hex(resource.volume)) fail('OFFLINE_RECOVERY_RESOURCE_INVALID');
  if (resource.phase === 'CLEANING' && (!resource.seedId || !resource.volume)) fail('OFFLINE_RECOVERY_RESOURCE_INVALID');
  const containers = [];
  for (const [name, id, seed] of [[resource.seedName, resource.seedId, true], [resource.name, resource.id, false]]) {
    const observed = await inspect('container', name);
    if (!observed) {
      if (id && await inspect('container', id)) fail('OFFLINE_RECOVERY_OWNERSHIP_CONFLICT');
      continue;
    }
    const mounts = observed.Mounts ?? [];
    if (seed) {
      const spec = observed.HostConfig?.Mounts;
      if (observed.State?.Status !== 'created' || spec?.length !== 1 || spec[0].Source || !spec[0].VolumeOptions?.NoCopy ||
          !hex(mounts[0]?.Name)) fail('OFFLINE_RECOVERY_SEED_INVALID');
      resource.volume ??= mounts[0].Name;
      resource.seedId ??= observed.Id;
    } else {
      if (!['WORKER_INTENT', 'WORKER_READY', 'CLEANING'].includes(resource.phase) ||
          JSON.stringify(observed.HostConfig?.VolumesFrom) !== JSON.stringify([resource.seedId + ':ro'])) fail('OFFLINE_RECOVERY_WORKER_INVALID');
      resource.id ??= observed.Id;
    }
    if (!hex(observed.Id) || (id && observed.Id !== id) || observed.Name !== `/${name}` || observed.Image !== binding.backend.imageId || observed.Config?.Labels?.['ec.verifier.owner'] !== resource.owner || mounts.length !== 1 || mounts[0].Type !== 'volume' || mounts[0].Name !== resource.volume || mounts[0].Destination !== '/workspace' || mounts[0].RW !== seed || observed.HostConfig?.NetworkMode !== 'none' || observed.HostConfig?.IpcMode !== 'none' || observed.HostConfig?.Privileged !== false || observed.Config?.User !== OFFLINE_POLICY.user || observed.HostConfig?.ReadonlyRootfs !== !seed) fail('OFFLINE_RECOVERY_OWNERSHIP_CONFLICT');
    const host = observed.HostConfig;
    const expectedArgv = seed ? ['--version'] : resource.command?.argv;
    if (!Array.isArray(expectedArgv) || JSON.stringify(observed.Config.Cmd) !== JSON.stringify(expectedArgv) ||
        JSON.stringify(observed.Config.Entrypoint) !== '["/usr/local/bin/node"]' || host.Memory !== OFFLINE_POLICY.memoryBytes || host.MemorySwap !== OFFLINE_POLICY.memoryBytes || host.NanoCpus !== OFFLINE_POLICY.cpus * 1e9 || host.PidsLimit !== OFFLINE_POLICY.pids || !host.CapDrop?.includes('ALL') || !host.SecurityOpt?.some(value => value.startsWith('no-new-privileges')) || host.LogConfig?.Type !== 'none') fail('OFFLINE_RECOVERY_POLICY_CONFLICT');
    containers.push(observed.Id);
  }
  const volume = resource.volume && await inspect('volume', resource.volume);
  if (volume && (volume.Name !== resource.volume || volume.Driver !== 'local' ||
      volume.Labels?.['com.docker.volume.anonymous'] !== '')) fail('OFFLINE_RECOVERY_OWNERSHIP_CONFLICT');
  if (resource.phase !== 'CLEANING') {
    if (!volume || !containers.includes(resource.seedId) ||
        (resource.phase.startsWith('WORKER') && !containers.includes(resource.id))) fail('OFFLINE_CREATION_PENDING');
  }
  return { run, inspect, containers };
}

// Read each staged file through the stopped seed, with no host extraction.
// Accept only Docker's single regular-file tar entry for the requested path.
async function verifyStagedInputs(binding, resource, transport) {
  const { run } = await inspectOwned(binding, resource, transport);
  const { inputFiles, snapshotFiles } = binding.scope;
  if (!inputFiles?.length) fail('OFFLINE_FIXTURE_INPUT_INVALID');
  for (const file of inputFiles) {
    const expected = snapshotFiles[file];
    if (!relative(file) || expected?.type !== 'file' || !hex(expected.digest)) fail('OFFLINE_FIXTURE_INPUT_INVALID');
    const { stdout } = await run(['cp', resource.seedId + ':/workspace/' + file, '-'],
      { encoding: 'buffer', maxBuffer: OFFLINE_POLICY.writableBytes + 16384 });
    const size = stdout.toString('ascii', 124, 136).replace(/\0+$/, '');
    const name = stdout.toString('utf8', 0, 100).split('\0')[0];
    if (stdout[156] !== 48 || name !== path.basename(file) || !/^[0-7]+$/.test(size) ||
        Number.parseInt(size, 8) !== expected.size || stdout.length < 512 + expected.size + 1024 ||
        sha(stdout.subarray(512, 512 + expected.size)) !== expected.digest ||
        stdout.subarray(512 + expected.size).some(byte => byte !== 0)) fail('OFFLINE_STAGED_INPUT_MISMATCH');
  }
}

// A create response may have been lost. Persist independently observed IDs
// before any deletion. A missing in-flight create stays pending for next startup.
export async function recoverLocalDockerResource(binding, resource, configuration, checkpoint) {
  const { run, inspect, containers } = await inspectOwned(binding, resource, configuration);
  if (typeof checkpoint !== 'function') fail('OFFLINE_CLEANUP_CHECKPOINT_REQUIRED');
  resource.phase = 'CLEANING';
  await checkpoint();
  // Remove by full immutable IDs only. Docker collects the anonymous volume
  // with its final reference. Never issue a name-based volume deletion.
  for (const id of containers.reverse()) await run(['rm', '--force', '--volumes', id]);
  if (await inspect('container', resource.name) || await inspect('container', resource.seedName) ||
      !resource.volume || await inspect('volume', resource.volume)) fail('OFFLINE_RECOVERY_RESIDUAL_RESOURCE');
  return { status: 'REMOVED', containers, volume: resource.volume };
}
