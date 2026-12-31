import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createWorkspacePolicy, DisposableExecutionWorkspaceStore, assertNetworkPolicy } from '../src/disposable-execution-workspace.mjs';

test('disposable workspace is project-bound, recoverable and cleaned safely', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-disposable-workspace-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'workspace-project', repositoryPath: root }); const store = new DisposableExecutionWorkspaceStore(root, identity); const policy = createWorkspacePolicy({ projectIdentity: identity, network: 'deny' }); const record = await store.create({ policy, workspaceId: 'fixture-workspace' });
  assert.equal((await store.read(record.workspaceId)).status, 'ACTIVE'); assert.equal(await store.assertPath(record.workspaceId, 'src/file.js'), path.join(record.workspaceRoot, 'src/file.js')); assert.equal(record.policy.executionAuthorization, 'not-granted');
  const recovered = await new DisposableExecutionWorkspaceStore(root, identity).read(record.workspaceId); assert.equal(recovered.workspaceId, record.workspaceId); assert.equal((await store.cleanup(record.workspaceId)).status, 'CLEANED');
});

test('workspace rejects traversal, symlink escape, policy tampering and network escalation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-disposable-workspace-negative-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'workspace-project', repositoryPath: root }); const store = new DisposableExecutionWorkspaceStore(root, identity); const policy = createWorkspacePolicy({ projectIdentity: identity }); const record = await store.create({ policy, workspaceId: 'negative-workspace' });
  await assert.rejects(() => store.assertPath(record.workspaceId, '../outside'), /EXECUTION_WORKSPACE_PATH_ESCAPE/);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-disposable-outside-')); t.after(() => fs.rm(outside, { recursive: true, force: true })); await fs.symlink(outside, path.join(record.workspaceRoot, 'escape')); await assert.rejects(() => store.assertPath(record.workspaceId, 'escape/file'), /EXECUTION_WORKSPACE_SYMLINK_ESCAPE/);
  assert.throws(() => assertNetworkPolicy({ network: 'provider-native' }, null), /EXECUTION_WORKSPACE_NETWORK_UNAVAILABLE/);
  const file = path.join(root, 'disposable-workspaces', identity.projectId, `${record.workspaceId}.json`); const tampered = JSON.parse(await fs.readFile(file, 'utf8')); tampered.policy.network = 'provider-native'; await fs.writeFile(file, JSON.stringify(tampered)); await assert.rejects(() => store.read(record.workspaceId), /EXECUTION_WORKSPACE_POLICY_INVALID|EXECUTION_WORKSPACE_INTEGRITY_INVALID/);
});

test('workspace admission binding preserves exact plan, task, source and approved scope identity', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-disposable-workspace-admission-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'admission-workspace-project', repositoryPath: root });
  const store = new DisposableExecutionWorkspaceStore(root, identity);
  const admissionBinding = { planId: 'plan-1', planRevision: 1, planDigest: 'a'.repeat(64), taskId: 'task-1',
    sourceRevision: 'b'.repeat(40), approvedFileScope: ['src/z.mjs', 'src/a.mjs'],
    verificationRequirements: ['pnpm test'], providerId: 'codex' };
  const record = await store.create({ workspaceId: 'admission-workspace',
    policy: createWorkspacePolicy({ projectIdentity: identity }), admissionBinding });
  assert.deepEqual(record.admissionBinding.approvedFileScope, ['src/a.mjs', 'src/z.mjs']);
  assert.match(record.rootInstanceId, /^\d+:\d+$/);
  const verified = await store.verifyIntegrity(record.workspaceId);
  assert.equal(verified.integrityReceipt.integrityVerified, true);
  assert.equal(verified.workspace.admissionBinding.planDigest, admissionBinding.planDigest);
  await assert.rejects(() => store.create({ workspaceId: 'invalid-admission-workspace',
    policy: createWorkspacePolicy({ projectIdentity: identity }), admissionBinding: { ...admissionBinding,
      approvedFileScope: ['../outside'] } }), /EXECUTION_WORKSPACE_ADMISSION_BINDING_INVALID/);
});

test('deep integrity covers nested bindings and cleanup rejects replacement or permissive ownership', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-workspace-v2-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'integrity-project', repositoryPath: root }), store = new DisposableExecutionWorkspaceStore(root, identity);
  const record = await store.create({ workspaceId: 'nested', policy: createWorkspacePolicy({ projectIdentity: identity }), admissionBinding: { planId: 'p', planRevision: 1, planDigest: 'a'.repeat(64), taskId: 't', sourceRevision: 'b'.repeat(40), approvedFileScope: ['src/a'], verificationRequirements: ['npm run test'], providerId: 'codex' } });
  const file = path.join(root, 'disposable-workspaces', identity.projectId, 'nested.json');
  for (const [key, value] of [['planDigest', 'c'.repeat(64)], ['taskId', 'other'], ['approvedFileScope', ['src/other']], ['verificationRequirements', ['invented command']]]) {
    const tampered = structuredClone(record); tampered.admissionBinding[key] = value; await fs.writeFile(file, JSON.stringify(tampered));
    await assert.rejects(store.read('nested'), /INTEGRITY_INVALID/);
  }
  await fs.writeFile(file, JSON.stringify(record));
  await fs.chmod(record.workspaceRoot, 0o755); await assert.rejects(store.cleanup('nested'), /INTEGRITY_UNVERIFIED/); await fs.chmod(record.workspaceRoot, 0o700);
  await fs.rename(record.workspaceRoot, record.workspaceRoot + '-preserved'); await fs.mkdir(record.workspaceRoot, { mode: 0o700 }); await fs.writeFile(path.join(record.workspaceRoot, 'retain.txt'), 'foreign replacement');
  await assert.rejects(store.cleanup('nested'), /INTEGRITY_UNVERIFIED/);
  assert.equal(await fs.readFile(path.join(record.workspaceRoot, 'retain.txt'), 'utf8'), 'foreign replacement');
  const before = await fs.readFile(file, 'utf8'); await assert.rejects(store.create({ workspaceId: 'nested', policy: record.policy }), /ALREADY_EXISTS/); assert.equal(await fs.readFile(file, 'utf8'), before);
});

test('invalid identifiers and symlinked namespace never create or remove foreign data', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-workspace-ids-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'ids-project', repositoryPath: root }), store = new DisposableExecutionWorkspaceStore(root, identity), policy = createWorkspacePolicy({ projectIdentity: identity });
  for (const workspaceId of ['../other', '/tmp/other', '.', '..', 'bad/path', 'bad\\path', 'bad\0id', '']) {
    await assert.rejects(store.create({ workspaceId, policy }), /ID_INVALID/); await assert.rejects(store.read(workspaceId), /ID_INVALID/); await assert.rejects(store.cleanup(workspaceId), /ID_INVALID/);
  }
  const outside = path.join(root, 'outside'); await fs.mkdir(outside); await fs.symlink(outside, path.join(root, 'disposable-workspaces'));
  await assert.rejects(store.create({ workspaceId: 'safe', policy }), /ROOT_INVALID/); assert.deepEqual(await fs.readdir(outside), []);
});

test('legacy shallow-integrity records remain unchanged historical and unqualified', async t => {
  const crypto = await import('node:crypto'), root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-workspace-legacy-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'legacy-project', repositoryPath: root }), store = new DisposableExecutionWorkspaceStore(root, identity);
  const record = await store.create({ workspaceId: 'legacy', policy: createWorkspacePolicy({ projectIdentity: identity }) });
  const { integrityDigest, integrityVersion, ownerUid, ...legacy } = record; legacy.schema = 'EC-ARCHAITECT-DISPOSABLE-EXECUTION-WORKSPACE-V1';
  legacy.integrityDigest = crypto.createHash('sha256').update(JSON.stringify(legacy, Object.keys(legacy).sort())).digest('hex');
  const file = path.join(root, 'disposable-workspaces', identity.projectId, 'legacy.json'); await fs.writeFile(file, JSON.stringify(legacy)); const before = await fs.readFile(file, 'utf8');
  assert.equal((await store.read('legacy')).integrityQualification, 'HISTORICAL_UNQUALIFIED');
  await assert.rejects(store.verifyIntegrity('legacy'), /LEGACY_UNQUALIFIED/); await assert.rejects(store.cleanup('legacy'), /LEGACY_UNQUALIFIED/);
  assert.equal(await fs.readFile(file, 'utf8'), before); await fs.access(record.workspaceRoot);
});
