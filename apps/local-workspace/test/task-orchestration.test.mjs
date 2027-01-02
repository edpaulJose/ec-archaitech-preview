import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { createTaskSchedule, TaskOrchestrationStore, taskOrchestrationPolicy } from '../src/task-orchestration.mjs';

async function fixture(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-wp11-03-')); t.after(() => fs.rm(root, { recursive: true, force: true })); const identity = await createProjectIdentity({ id: `wp11-${crypto.randomUUID()}`, repositoryPath: root }); return { root, identity, data: path.join(root, 'data') }; }

test('creates a project and plan-bound deterministic ready queue', async t => {
  const f = await fixture(t); const schedule = createTaskSchedule({ projectIdentity: f.identity, planIdentity: 'plan-1', planDigest: 'a'.repeat(64), tasks: [{ taskId: 'one', objective: 'one' }, { taskId: 'two', objective: 'two', dependencies: ['one'] }] }); const store = new TaskOrchestrationStore(f.data, f.identity); await store.create(schedule); assert.deepEqual(await store.ready(schedule.scheduleId), ['one']); const acquired = await store.acquire(schedule.scheduleId, 'one', { ownerId: 'owner-a', leaseMs: 1000 }); assert.equal(acquired.lease.projectId, f.identity.projectId); assert.deepEqual(await store.ready(schedule.scheduleId), []); await store.complete(schedule.scheduleId, 'one', acquired.lease.leaseId, { ownerId: 'owner-a' }); assert.deepEqual(await store.ready(schedule.scheduleId), ['two']); assert.equal(taskOrchestrationPolicy.staleOwnerMutation, 'rejected');
});

test('fences stale owners after lease expiry and recovery', async t => {
  const f = await fixture(t); const schedule = createTaskSchedule({ projectIdentity: f.identity, planIdentity: 'plan-1', planDigest: 'b'.repeat(64), tasks: [{ taskId: 'one' }] }); const store = new TaskOrchestrationStore(f.data, f.identity); await store.create(schedule); const first = await store.acquire(schedule.scheduleId, 'one', { ownerId: 'old-owner', leaseMs: 1 }); await new Promise(resolve => setTimeout(resolve, 10)); await store.reclaimExpired(schedule.scheduleId); await assert.rejects(() => store.complete(schedule.scheduleId, 'one', first.lease.leaseId, { ownerId: 'old-owner' }), /TASK_ORCHESTRATION_STALE_OWNER/); const second = await store.acquire(schedule.scheduleId, 'one', { ownerId: 'new-owner', leaseMs: 1000 }); assert.notEqual(first.lease.leaseId, second.lease.leaseId); await assert.rejects(() => store.complete(schedule.scheduleId, 'one', first.lease.leaseId, { ownerId: 'old-owner' }), /TASK_ORCHESTRATION_STALE_OWNER/);
});

test('rejects cycles, missing dependencies, tampering and cross-project reads', async t => {
  const f = await fixture(t); assert.throws(() => createTaskSchedule({ projectIdentity: f.identity, planIdentity: 'p', planDigest: 'c'.repeat(64), tasks: [{ taskId: 'a', dependencies: ['b'] }, { taskId: 'b', dependencies: ['a'] }] }), /TASK_ORCHESTRATION_DEPENDENCY_CYCLE/); assert.throws(() => createTaskSchedule({ projectIdentity: f.identity, planIdentity: 'p', planDigest: 'c'.repeat(64), tasks: [{ taskId: 'a', dependencies: ['missing'] }] }), /TASK_ORCHESTRATION_DEPENDENCY_MISSING/); const schedule = createTaskSchedule({ projectIdentity: f.identity, planIdentity: 'p', planDigest: 'c'.repeat(64), tasks: [{ taskId: 'a' }] }); const store = new TaskOrchestrationStore(f.data, f.identity); await store.create(schedule); const file = path.join(f.data, 'task-orchestration', f.identity.projectId, `${schedule.scheduleId}.json`); const record = JSON.parse(await fs.readFile(file)); record.tasks[0].objective = 'tampered'; await fs.writeFile(file, JSON.stringify(record)); await assert.rejects(() => store.get(schedule.scheduleId), /TASK_ORCHESTRATION_INTEGRITY_INVALID/); const other = await fixture(t); const otherStore = new TaskOrchestrationStore(other.data, other.identity); await assert.rejects(() => otherStore.get(schedule.scheduleId), /TASK_ORCHESTRATION_NOT_FOUND/);
});

test('separate processes cannot both acquire the same task lease', async t => {
  const f = await fixture(t); const schedule = createTaskSchedule({ projectIdentity: f.identity, planIdentity: 'p', planDigest: 'd'.repeat(64), tasks: [{ taskId: 'a' }] }); const store = new TaskOrchestrationStore(f.data, f.identity); await store.create(schedule);
  const modulePath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/task-orchestration.mjs');
  const script = `import { TaskOrchestrationStore } from ${JSON.stringify(modulePath)}; const store=new TaskOrchestrationStore(process.argv[1],JSON.parse(process.argv[2])); try { const x=await store.acquire(process.argv[3],'a',{ownerId:process.argv[4],leaseMs:1000}); console.log('ACQUIRED:'+x.lease.leaseId); } catch (e) { console.log('REJECTED:'+e.message); }`;
  const args = owner => ['--input-type=module', '-e', script, f.data, JSON.stringify(f.identity), schedule.scheduleId, owner];
  const children = [spawn(process.execPath, args('p1'), { stdio: ['ignore', 'pipe', 'ignore'] }), spawn(process.execPath, args('p2'), { stdio: ['ignore', 'pipe', 'ignore'] })];
  const outputs = await Promise.all(children.map(child => new Promise(resolve => { let output = ''; child.stdout.on('data', data => { output += data; }); child.on('close', () => resolve(output.trim())); })));
  assert.equal(outputs.filter(output => output.startsWith('ACQUIRED:')).length, 1); assert.equal(outputs.filter(output => output.startsWith('REJECTED:')).length, 1);
});

test('a withdrawn external predecessor blocks both legs of a diamond without inventing a lease', async t => {
  const { eligibleTaskIds } = await import('../src/task-orchestration.mjs');
  const f = await fixture(t);
  const schedule = createTaskSchedule({ projectIdentity: f.identity, planIdentity: 'plan:r1',
    planDigest: 'a'.repeat(64), tasks: [
      { taskId: 'a' }, { taskId: 'b', dependencies: ['a'] }, { taskId: 'c', dependencies: ['a'] },
      { taskId: 'd', dependencies: ['b','c'] },
    ] });
  assert.deepEqual(eligibleTaskIds(schedule, new Set(['a'])), ['b','c']);
  assert.deepEqual(eligibleTaskIds(schedule, new Set(['a','b'])), ['c']);
  assert.deepEqual(eligibleTaskIds(schedule, new Set(['a','b','c'])), ['d']);
  assert.deepEqual(eligibleTaskIds(schedule, new Set(['b','c'])), ['a']);
  assert.deepEqual(schedule.leases, []);
  const store = new TaskOrchestrationStore(f.data, f.identity);
  await store.create(schedule);
  assert.deepEqual(await store.ready(schedule.scheduleId), ['a']);
  await assert.rejects(store.acquire(schedule.scheduleId, 'd', { acceptedPredecessors: ['a','b','c'] }), /NOT_READY/);
  assert.deepEqual(await store.get(schedule.scheduleId), schedule);
});

test('a complete valid schedule cannot be substituted for a different plan at read or acquire', async t => {
  const f = await fixture(t);
  const store = new TaskOrchestrationStore(f.data, f.identity);
  const make = digest => createTaskSchedule({ projectIdentity: f.identity, planIdentity: 'plan:r1',
    planDigest: digest.repeat(64), tasks: [{ taskId: 'a' }] });
  const a = make('a'), b = make('b');
  await store.create(a);
  const file = path.join(f.data, 'task-orchestration', f.identity.projectId, a.scheduleId + '.json');
  await fs.writeFile(file, JSON.stringify(b));
  await assert.rejects(store.ready(a.scheduleId), /SCHEDULE_CONFLICT/);
  await assert.rejects(store.acquire(a.scheduleId, 'a'), /SCHEDULE_CONFLICT/);
  assert.deepEqual(JSON.parse(await fs.readFile(file)), b);
});
