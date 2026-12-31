import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveOfflineCommand, createOfflineBinding, offlineCreateArguments, runOfflineCandidate, offlineBlocked } from '../src/execution-containment.mjs';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const digest = 'a'.repeat(64);
const backend = { image: `node@sha256:${digest}`, imageId: `sha256:${digest}`, launcherSha256: digest, runtimeVersion: 'fixture', platform: 'linux/arm64' };
const command = { executable: '/usr/local/bin/node', argv: ['--test', 'test.mjs'] };
const projectIdentity = { projectId: 'p', identityDigest: digest, repositoryRoot: '/fixture' };
const taskId = 'task';
const request = { projectIdentity, taskId, taskIdentityDigest: hash(JSON.stringify({ schema: 'EC-ARCHAITECT-TASK-IDENTITY-V1', taskId, projectId: projectIdentity.projectId, projectIdentityDigest: digest, planDigest: digest })), beforeSnapshotDigest: digest, afterSnapshotDigest: digest, isolation: { planId: 'p', planRevision: 1, planDigest: digest }, instructionDigest: digest, approvalDigest: digest, timeoutMs: 3000 };
const inspectFixture = args => args[0] === 'version' ? { exitCode: 0, stdout: JSON.stringify({ Version: 'fixture', Os: 'linux', Arch: 'arm64' }) } : args[0] === 'image' ? { exitCode: 0, stdout: JSON.stringify({ Id: backend.imageId, Os: 'linux', Architecture: 'arm64', RepoDigests: [backend.image], Config: {} }) } : null;
const scope = { unauthorizedPaths: [], ambiguousMutations: [] };
const binding = () => createOfflineBinding(request, { snapshotDigest: digest }, scope, [command], backend, hash('fixture'));

test('resolves only observed direct Node commands and binds package script bytes', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'offline-script-'))); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bytes = JSON.stringify({ scripts: { test: 'node --test test.mjs' } }); await fs.writeFile(path.join(root, 'package.json'), bytes);
  const snapshot = { files: { 'package.json': { digest: hash(bytes) }, 'test.mjs': { type: 'file' } } };
  const parsed = await resolveOfflineCommand('npm run test', root, snapshot); assert.equal(parsed.scriptDigest, hash(bytes)); assert.deepEqual(parsed.argv, command.argv);
  for (const text of ['sh -c true', 'node --test ../test.mjs', 'node --test --import', 'node --test missing.mjs', 'node --test test.mjs;true']) await assert.rejects(resolveOfflineCommand(text, root, snapshot), /OFFLINE_COMMAND_UNSUPPORTED/);
  await fs.writeFile(path.join(root, 'package.json'), '{}'); await assert.rejects(resolveOfflineCommand('npm run test', root, snapshot), /OFFLINE_SCRIPT_STALE/);
});
test('offline arguments pin image and enforce the proposed restrictive policy', () => {
  const args = offlineCreateArguments({ name: `ec-verify-${'a'.repeat(32)}`, imageId: backend.imageId, command });
  for (const flag of ['--pull=never', '--network=none', '--user', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=32', '--memory=256m', '--cpus=1']) assert(args.includes(flag));
  assert(!args.includes('--privileged')); assert(!args.includes('--mount')); assert(!args.includes('-v'));
  assert.throws(() => offlineCreateArguments({ name: 'unsafe', imageId: backend.imageId, command }), /OFFLINE_LAUNCH_ARGUMENT_INVALID/);
  assert.throws(() => createOfflineBinding({ ...request, isolation: { ...request.isolation, planDigest: 'b'.repeat(64) } }, { snapshotDigest: digest }, scope, [command], backend), /OFFLINE_PLAN_BINDING_INVALID/);
  assert.equal(offlineBlocked().trustedProofEligible, false);
});
test('simulated candidate result is never qualified and cleans exact owned container', async () => {
  const calls=[]; const archive=Buffer.from('fixture'); const id='b'.repeat(64);
  const result=await runOfflineCandidate({ binding: binding(), archive, archiveDigest:hash(archive), invoke:async (args)=>{calls.push(args);return inspectFixture(args) ?? {exitCode:0,stdout:args[0]==='volume'?args.at(-1):args[0]==='create'?id:args[0]==='inspect'?JSON.stringify({Running:false,ExitCode:0}):''};} });
  assert.equal(result.status,'INCONCLUSIVE');assert.equal(result.trustedProofEligible,false);assert.equal(result.executionObserved,false);assert.equal(result.cleanup,'REMOVED');assert.deepEqual(calls.at(-1), ['rm', '--force', '--volumes', id]);
  assert.equal(calls.filter(args => args[0] === 'rm').length, 2);
  assert(!calls.some(args => args[0] === 'volume'));
  assert(calls.some(args => args.includes('--read-only') && args.includes(id + ':ro')));
});
test('simulated interruption and failed cleanup remain unqualified; pre-cancel never launches', async () => {
  const archive=Buffer.from('fixture');const input={ binding:binding(),archive,archiveDigest:hash(archive) };const id='b'.repeat(64);const controller=new AbortController();controller.abort();
  assert.equal((await runOfflineCandidate({...input,signal:controller.signal,invoke:async()=>assert.fail('launch')})).status,'CANCELLED');
  const result=await runOfflineCandidate({...input,invoke:async args=>{const metadata=inspectFixture(args);if(metadata)return metadata;if(args[0]==='volume')return {exitCode:0,stdout:args.at(-1)};if(args[0]==='create')return {exitCode:0,stdout:id};if(args[0]==='rm')return {exitCode:1};throw Error('interrupted');}});
  assert.equal(result.cleanup,'RECOVERY_REQUIRED');assert.equal(result.trustedProofEligible,false);
  const invalid=await runOfflineCandidate({...input,archiveDigest:digest,invoke:async()=>assert.fail('launch')});assert.equal(invalid.status,'BLOCKED');
});

test('fixture archive contains only enumerated verified regular bytes and rejects hardlinks', async t => {
  const { createOfflineFixtureArchive } = await import('../src/execution-containment.mjs');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'offline-archive-'))); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'test.mjs'); await fs.writeFile(file, 'fixture'); await fs.writeFile(path.join(root, 'unselected.mjs'), 'excluded');
  const stat = await fs.stat(file); const snapshot = { files: { 'test.mjs': { type: 'file', digest: hash('fixture'), size: stat.size, ino: stat.ino, dev: stat.dev } } };
  const result = await createOfflineFixtureArchive(root, snapshot, ['test.mjs']);
  assert.equal(result.archiveDigest, hash(result.archive)); assert.equal(result.archive.subarray(0, 8).toString(), 'test.mjs'); assert(!result.archive.includes(Buffer.from('excluded')));
  await fs.link(file, path.join(root, 'linked.mjs')); await assert.rejects(createOfflineFixtureArchive(root, snapshot, ['test.mjs']), /OFFLINE_FIXTURE_SNAPSHOT_STALE/);
});

test('simulated runtime substitution blocks before container creation', async () => {
  const archive = Buffer.from('fixture'); const calls = [];
  const result = await runOfflineCandidate({ binding: binding(), archive, archiveDigest: hash(archive), invoke: async args => { calls.push(args); return { exitCode: 0, stdout: JSON.stringify({ Version: 'substituted', Os: 'linux', Arch: 'arm64' }) }; } });
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.failure.code, 'OFFLINE_RUNTIME_MISMATCH'); assert.equal(calls.length, 1);
});

test('durable operation binds request and prevents duplicate launch', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'offline-receipt-'))); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const archive = Buffer.from('fixture'); const id = 'b'.repeat(64); const exact = createOfflineBinding({ ...request, executionId: 'receipt-fixture' }, { snapshotDigest: digest }, scope, [command], backend, hash(archive));
  let starts = 0;
  const invoke = async args => {
    const metadata = inspectFixture(args); if (metadata) return metadata;
    if (args[0] === 'start') starts++;
    return { exitCode: 0, stdout: args[0] === 'volume' ? args.at(-1) : args[0] === 'create' ? id : args[0] === 'inspect' ? JSON.stringify({ Running: false, ExitCode: 0 }) : '' };
  };
  const first = await runOfflineCandidate({ binding: exact, archive, archiveDigest: hash(archive), invoke, operationDirectory: directory });
  assert.equal(first.cleanup, 'REMOVED'); assert.equal(starts, 1);
  const duplicate = await runOfflineCandidate({ binding: exact, archive, archiveDigest: hash(archive), invoke, operationDirectory: directory });
  assert.equal(duplicate.failure.code, 'OFFLINE_OPERATION_ALREADY_EXISTS'); assert.equal(starts, 1);
  const { recoverOfflineOperations } = await import('../src/execution-containment.mjs');
  const repeated = await recoverOfflineOperations(directory, () => assert.fail('terminal operation must not clean again'));
  assert.equal(repeated[0].duplicate, true);
});

test('interrupted recovery claims are reclaimed exclusively and completed operations are not retried', async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { recoverOfflineOperations } = await import('../src/execution-containment.mjs');
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'offline-recovery-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const archive = Buffer.from('fixture');
  const exact = createOfflineBinding({ ...request, executionId: 'recovery-fixture' }, { snapshotDigest: digest }, scope, [command], backend, hash(archive));
  const moduleUrl = new URL('../src/execution-containment.mjs', import.meta.url).href;
  async function interrupted(script) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exit = once(child, 'exit');
    await once(child.stdout, 'data');
    child.kill('SIGKILL');
    await exit;
  }
  await interrupted(`import {runOfflineCandidate} from ${JSON.stringify(moduleUrl)};
    await runOfflineCandidate({binding:${JSON.stringify(exact)},archive:Buffer.from('fixture'),archiveDigest:${JSON.stringify(hash(archive))},operationDirectory:${JSON.stringify(directory)},invoke:async args=>{
    if(args[0]==='version') return {exitCode:0,stdout:JSON.stringify({Version:'fixture',Os:'linux',Arch:'arm64'})};
    if(args[0]==='image') return {exitCode:0,stdout:JSON.stringify({Id:${JSON.stringify(backend.imageId)},Os:'linux',Architecture:'arm64',RepoDigests:[${JSON.stringify(backend.image)}],Config:{}})};
    process.stdout.write('ready'); await new Promise(resolve=>setInterval(resolve,60000));
    }});`);
  await interrupted(`import {recoverOfflineOperations} from ${JSON.stringify(moduleUrl)};
    await recoverOfflineOperations(${JSON.stringify(directory)},async()=>{process.stdout.write('claimed');await new Promise(resolve=>setInterval(resolve,60000));});`);
  let count = 0;
  const recover = () => recoverOfflineOperations(directory, async () => {
    count++;
    await new Promise(resolve => setTimeout(resolve, 50));
    return { status: 'REMOVED' };
  });
  const results = await Promise.all([recover(), recover()]);
  assert.equal(count, 1);
  assert(results.flat().some(result => result.status === 'INTERRUPTED'));
  assert.equal((await recover())[0].duplicate, true);
  assert.equal(count, 1);
});

test('creation intent precedes each create and binds one anonymous volume to the seed ID', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'offline-intent-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const archive = Buffer.from('fixture');
  const exact = createOfflineBinding({ ...request, executionId: 'intent' }, { snapshotDigest: digest }, scope, [command], backend, hash(archive));
  const seed = 'b'.repeat(64);
  const worker = 'c'.repeat(64);
  const intents = [];
  const removed = [];
  const invoke = async args => {
    const metadata = inspectFixture(args);
    if (metadata) return metadata;
    if (args[0] === 'create') {
      const [file] = await fs.readdir(directory);
      const record = JSON.parse(await fs.readFile(path.join(directory, file)));
      const resource = record.resources[0];
      assert.equal(record.binding.bindingDigest, exact.bindingDigest);
      assert(args.includes('ec.verifier.owner=' + resource.owner));
      intents.push(resource.phase);
      if (resource.phase === 'SEED_INTENT') {
        assert(args.includes('type=volume,target=/workspace,volume-nocopy'));
        return { exitCode: 0, stdout: seed };
      }
      assert.equal(resource.seedId, seed);
      assert(args.includes(seed + ':ro'));
      return { exitCode: 0, stdout: worker };
    }
    if (args[0] === 'rm') removed.push(args.at(-1));
    return { exitCode: 0, stdout: args[0] === 'inspect' ? '{"Running":false,"ExitCode":0}' : '' };
  };
  const result = await runOfflineCandidate({ binding: exact, archive, archiveDigest: hash(archive), invoke, operationDirectory: directory });
  assert.deepEqual(intents, ['SEED_INTENT', 'WORKER_INTENT']);
  assert.deepEqual(removed, [worker, seed]);
  assert.equal(result.executionObserved, false);
  assert.equal(result.trustedProofEligible, false);
});

test('archive refuses ambiguous snapshots and same-content replacement', async t => {
  const { createOfflineFixtureArchive } = await import('../src/execution-containment.mjs');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'offline-replaced-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'test.mjs');
  await fs.writeFile(target, 'fixture');
  const { ino, dev, size, ctimeMs, mtimeMs } = await fs.stat(target);
  const snapshot = { files: { 'test.mjs': { type: 'file', digest: hash('fixture'), ino, dev, size, ctimeMs, mtimeMs } } };
  await assert.rejects(createOfflineFixtureArchive(root, { ...snapshot, ambiguousPaths: ['.'] }, ['test.mjs']), /INPUT_INVALID/);
  await fs.rename(target, target + '.old');
  await fs.writeFile(target, 'fixture');
  await assert.rejects(createOfflineFixtureArchive(root, snapshot, ['test.mjs']), /SNAPSHOT_STALE/);
});

test('receipt inspection rejects corrupted and linked operations without recovery', async t => {
  const { inspectOfflineOperation } = await import('../src/execution-containment.mjs');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'review-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, hash(JSON.stringify([digest, 'attempt'])) + '.json');
  const read = () => inspectOfflineOperation(dir, { identityDigest: digest }, 'attempt');
  await assert.rejects(read(), { code: 'ENOENT' });
  await fs.writeFile(file, '{}', { mode: 0o600 });
  await assert.rejects(read());
  assert.equal(await fs.readFile(file, 'utf8'), '{}');
  await fs.rename(file, file + '.copy');
  await fs.symlink(file + '.copy', file);
  await assert.rejects(read());
  assert((await fs.lstat(file)).isSymbolicLink());
});
