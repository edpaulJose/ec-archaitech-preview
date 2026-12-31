import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createMemoryEntry, detectMemoryConflicts, EngineeringMemoryStore, memoryContext, validateMemoryEntry } from '../src/engineering-memory.mjs';
async function fixture(t, id = 'memory-project') { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-memory-')); const data = path.join(root, 'data'); t.after(() => fs.rm(root, { recursive: true, force: true })); return { root, data, project: { id, name: id, repositoryPath: root } }; }

function runChild({ data, project, entry }) {
  const script = `import { createProjectIdentity } from './apps/local-workspace/src/platform-contracts.mjs';
import { EngineeringMemoryStore } from './apps/local-workspace/src/engineering-memory.mjs';
const [data, project, entry] = JSON.parse(process.argv[1]);
try { const identity = await createProjectIdentity(project); const result = await new EngineeringMemoryStore(data, identity).append(entry); process.stdout.write(JSON.stringify({ ok: true, result })); }
catch (error) { process.stdout.write(JSON.stringify({ ok: false, error: error.message })); process.exitCode = 1; }`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([data, project, entry])], { cwd: path.resolve(new URL('../../..', import.meta.url).pathname), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject); child.once('close', code => { try { resolve({ code, ...JSON.parse(stdout), stderr }); } catch { reject(new Error(`CHILD_RESULT_INVALID:${stderr}`)); } });
  });
}

test('persists project-scoped memory with provenance and integrity', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project), store = new EngineeringMemoryStore(f.data, identity);
  const entry = createMemoryEntry({ projectIdentity: identity, category: 'architecture', subject: 'api-boundary', content: 'API delegates to the service layer.', provenance: 'observed', evidenceReferences: ['src/api.mjs:10'], scanIdentityDigest: 'scan-1' });
  assert.equal((await store.append(entry)).appended, true); assert.equal((await store.append(entry)).duplicate, true); validateMemoryEntry(entry, identity);
  const recovered = await new EngineeringMemoryStore(f.data, identity).read(); assert.equal(recovered.length, 1); assert.equal(recovered[0].content, entry.content);
});

test('rejects cross-project access, tampering, and conflicting revisions', async t => {
  const f = await fixture(t), other = await fixture(t, 'other'), identity = await createProjectIdentity(f.project), otherIdentity = await createProjectIdentity(other.project), store = new EngineeringMemoryStore(f.data, identity), entry = createMemoryEntry({ projectIdentity: identity, category: 'constraint', content: 'No migrations.', provenance: 'assumption' });
  assert.throws(() => validateMemoryEntry(entry, otherIdentity), /MEMORY_PROJECT_BINDING_MISMATCH/);
  await store.append(entry); await assert.rejects(() => store.append({ ...entry, content: 'Migrations allowed.' }), /MEMORY_INTEGRITY_INVALID/);
  assert.throws(() => validateMemoryEntry({ ...entry, contentDigest: 'bad' }, identity), /MEMORY_INTEGRITY_INVALID/);
});

test('retrieval marks stale knowledge and excludes superseded history by default', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project), store = new EngineeringMemoryStore(f.data, identity);
  const old = createMemoryEntry({ projectIdentity: identity, category: 'decision', subject: 'storage', content: 'Use JSONL.', provenance: 'inferred', scanIdentityDigest: 'scan-1' }); await store.append(old);
  const newer = createMemoryEntry({ projectIdentity: identity, category: 'decision', subject: 'storage', content: 'Use the existing registry store.', provenance: 'observed', scanIdentityDigest: 'scan-2', revision: 2, supersedes: old.memoryId }); await store.append(newer);
  const current = await store.retrieve({ objective: 'storage', currentScanIdentityDigest: 'scan-2' }); assert.equal(current.length, 1); assert.equal(current[0].memoryId, newer.memoryId); assert.equal(current[0].freshness, 'current'); assert.equal(current[0].memoryAuthority, 'current-evidence-linked');
  const history = await store.retrieve({ objective: 'storage', currentScanIdentityDigest: 'scan-3', includeHistorical: true }); assert(history.some(item => item.memoryId === old.memoryId && item.freshness === 'stale'));
});

test('detects conflicting subject revisions and preserves non-authoritative context', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project), first = createMemoryEntry({ projectIdentity: identity, category: 'constraint', subject: 'runtime', content: 'Node 26.', provenance: 'observed' }), second = createMemoryEntry({ projectIdentity: identity, category: 'constraint', subject: 'runtime', content: 'Node 24.', provenance: 'assumption' });
  const conflicts = detectMemoryConflicts([first, second]); assert.equal(conflicts.length, 1); const context = memoryContext([{ ...first, freshness: 'current', memoryAuthority: 'current-evidence-linked' }]); assert.equal(context[0].memoryAuthority, 'current-evidence-linked');
});

test('serializes concurrent appends across separate Node processes', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project);
  const entries = Array.from({ length: 8 }, (_, index) => createMemoryEntry({ projectIdentity: identity, category: 'investigation', subject: `parallel-${index}`, content: `Evidence ${index}`, provenance: 'observed' }));
  const results = await Promise.all(entries.map(entry => runChild({ data: f.data, project: f.project, entry })));
  assert(results.every(result => result.code === 0 && result.ok), JSON.stringify(results));
  assert.equal((await new EngineeringMemoryStore(f.data, identity).read()).length, entries.length);
});

test('allows only one concurrent writer for the same memory revision', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project);
  const first = createMemoryEntry({ projectIdentity: identity, category: 'decision', memoryId: 'shared-revision', revision: 1, subject: 'concurrency', content: 'First writer', provenance: 'observed' });
  const second = createMemoryEntry({ projectIdentity: identity, category: 'decision', memoryId: 'shared-revision', revision: 1, subject: 'concurrency', content: 'Second writer', provenance: 'observed' });
  const results = await Promise.all([runChild({ data: f.data, project: f.project, entry: first }), runChild({ data: f.data, project: f.project, entry: second })]);
  assert.equal(results.filter(result => result.code === 0 && result.ok).length, 1);
  assert.equal(results.filter(result => result.error === 'MEMORY_REVISION_CONFLICT').length, 1, JSON.stringify(results));
  assert.equal((await new EngineeringMemoryStore(f.data, identity).read()).length, 1);
});

test('allows only one concurrent supersession of a persisted revision', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project);
  const base = createMemoryEntry({ projectIdentity: identity, category: 'decision', memoryId: 'base-revision', revision: 1, subject: 'supersession', content: 'Original', provenance: 'observed' });
  await new EngineeringMemoryStore(f.data, identity).append(base);
  const first = createMemoryEntry({ projectIdentity: identity, category: 'decision', memoryId: 'replacement-a', revision: 2, subject: 'supersession', content: 'Replacement A', provenance: 'observed', supersedes: base.memoryId });
  const second = createMemoryEntry({ projectIdentity: identity, category: 'decision', memoryId: 'replacement-b', revision: 2, subject: 'supersession', content: 'Replacement B', provenance: 'observed', supersedes: base.memoryId });
  const results = await Promise.all([runChild({ data: f.data, project: f.project, entry: first }), runChild({ data: f.data, project: f.project, entry: second })]);
  assert.equal(results.filter(result => result.code === 0 && result.ok).length, 1);
  assert.equal(results.filter(result => result.error === 'MEMORY_SUPERSESSION_CONFLICT').length, 1, JSON.stringify(results));
  assert.equal((await new EngineeringMemoryStore(f.data, identity).read()).length, 2);
});

test('preserves project isolation while different projects append concurrently', async t => {
  const f = await fixture(t, 'project-a'), other = await fixture(t, 'project-b');
  const identity = await createProjectIdentity(f.project), otherIdentity = await createProjectIdentity(other.project);
  const [left, right] = await Promise.all([
    runChild({ data: f.data, project: f.project, entry: createMemoryEntry({ projectIdentity: identity, category: 'architecture', content: 'A', provenance: 'observed' }) }),
    runChild({ data: f.data, project: other.project, entry: createMemoryEntry({ projectIdentity: otherIdentity, category: 'architecture', content: 'B', provenance: 'observed' }) }),
  ]);
  assert.equal(left.code, 0); assert.equal(right.code, 0);
  assert.equal((await new EngineeringMemoryStore(f.data, identity).read()).length, 1);
  assert.equal((await new EngineeringMemoryStore(f.data, otherIdentity).read()).length, 1);
});

test('rejects an active lock and recovers a lock left by a terminated writer', async t => {
  const f = await fixture(t), identity = await createProjectIdentity(f.project), entry = createMemoryEntry({ projectIdentity: identity, category: 'risk', content: 'Lock recovery', provenance: 'observed' });
  const file = path.join(f.data, 'memory', `${identity.projectId}.jsonl`), lock = `${file}.lock`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const processStart = spawnSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).stdout.trim();
  await fs.writeFile(lock, JSON.stringify({ ownerToken: 'active', pid: process.pid, processStartIdentity: processStart }), { mode: 0o600 });
  await assert.rejects(() => new EngineeringMemoryStore(f.data, identity).append(entry), /MEMORY_STORE_BUSY/);
  await fs.rm(lock);

  const childScript = `import fs from 'node:fs/promises'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; const lock=process.argv[1]; await fs.mkdir(path.dirname(lock),{recursive:true}); const started=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8'}).trim(); const h=await fs.open(lock,'wx',0o600); await h.writeFile(JSON.stringify({ownerToken:'terminated-writer',pid:process.pid,processStartIdentity:started})); await h.close(); process.stdout.write('LOCKED'); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, lock], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve, reject) => { child.stdout.once('data', chunk => chunk.toString() === 'LOCKED' ? resolve() : reject(new Error('LOCK_SIGNAL_INVALID'))); child.once('error', reject); });
  child.kill('SIGKILL'); await new Promise(resolve => child.once('close', resolve));
  assert.equal((await new EngineeringMemoryStore(f.data, identity).append(entry)).appended, true);
  assert.equal((await new EngineeringMemoryStore(f.data, identity).read()).length, 1);
});
