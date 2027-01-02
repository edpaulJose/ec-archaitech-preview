import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ExecutionProcessLedger, superviseFakeProcess, superviseHarmlessProcessFixture } from '../src/execution-process-supervision.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ec-process-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = new ExecutionProcessLedger({ dataDirectory: root, projectId: 'project-one' });
  const input = { executionRequestId: 'request-one', grantId: 'grant-one',
    grantStatus: 'CONSUMED', taskId: 'task-one', workspaceId: 'workspace-one',
    leaseId: 'lease-one', maxOutputBytes: 8 };
  return { root, ledger, input };
}

function assertNoLiveProcessGroup(pgid) {
  const rows = execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' });
  assert.equal(rows.split('\n').some(row => {
    const match = /^\s*(\d+)\s+(\S+)/.exec(row);
    return match && Number(match[1]) === pgid && !match[2].includes('Z');
  }), false);
}

test('consumed grant produces one durable process association and bounded logs', async t => {
  const f = await fixture(t);
  await assert.rejects(f.ledger.prepare({ ...f.input, grantStatus: 'ISSUED' }),
    /EXECUTION_PROCESS_PREPARATION_INVALID/);
  const prepared = await f.ledger.prepare(f.input);
  assert.equal(prepared.state, 'PREPARED');
  await assert.rejects(f.ledger.prepare(f.input), /EXECUTION_PROCESS_ALREADY_PREPARED/);
  await f.ledger.transition('request-one', { expectedState: 'PREPARED', state: 'STARTING' });
  const running = await f.ledger.transition('request-one', { expectedState: 'STARTING',
    state: 'RUNNING', process: { pid: 123, identity: 'process-one', sessionId: 'session-one' },
    stdout: '123456', stderr: 'abcdef' });
  assert.equal(running.stdout + running.stderr, '123456ab');
  const reopened = new ExecutionProcessLedger({ dataDirectory: f.root, projectId: 'project-one' });
  assert.equal((await reopened.read('request-one')).process.identity, 'process-one');
  await assert.rejects(reopened.transition('request-one', { expectedState: 'STARTING',
    state: 'RUNNING', process: { pid: 456, identity: 'other', sessionId: 'session-two' } }),
  /EXECUTION_PROCESS_TRANSITION_INVALID/);
  const finished = await reopened.transition('request-one', { expectedState: 'RUNNING',
    state: 'FINISHED', exitCode: 0, stdout: 'ignored' });
  assert.equal(finished.exitCode, 0);
  assert.equal(finished.stdout + finished.stderr, '123456ab');
  assert.equal((await reopened.recover('request-one')).state, 'FINISHED');
});

test('output limits are enforced in bytes for multibyte output', async t => {
  const f = await fixture(t);
  await f.ledger.prepare({ ...f.input, maxOutputBytes: 9 });
  const driver = { kind: 'FAKE_TEST_PROCESS',
    start: async () => ({ pid: 104, identity: 'fake-unicode', sessionId: 'session-unicode' }),
    wait: async () => ({ exitCode: 0, stdout: '🙂🙂🙂', stderr: 'éé' }),
    terminate: async () => ({ terminated: true }) };
  const result = await superviseFakeProcess({ ledger: f.ledger, executionRequestId: 'request-one', driver, wallMs: 100 });
  assert.equal(result.state, 'FINISHED');
  assert.equal(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 9, true);
  assert.equal(result.outputTruncated, true);
});

test('restart recovery interrupts uncertain starts without restoring the consumed grant', async t => {
  const f = await fixture(t);
  await f.ledger.prepare({ ...f.input, maxOutputBytes: 256 });
  await f.ledger.transition('request-one', { expectedState: 'PREPARED', state: 'STARTING' });
  const reopened = new ExecutionProcessLedger({ dataDirectory: f.root, projectId: 'project-one' });
  const interrupted = await reopened.recover('request-one');
  assert.equal(interrupted.state, 'INTERRUPTED');
  assert.equal(interrupted.grantStatus, 'CONSUMED');
  assert.equal(interrupted.history.at(-1).reason, 'RESTART_UNCERTAIN');
  await assert.rejects(reopened.prepare(f.input), /EXECUTION_PROCESS_ALREADY_PREPARED/);
  await assert.rejects(reopened.transition('request-one', { expectedState: 'INTERRUPTED',
    state: 'STARTING' }), /EXECUTION_PROCESS_TRANSITION_INVALID/);
});

test('identity substitution during recovery fails closed', async t => {
  const f = await fixture(t);
  await f.ledger.prepare(f.input);
  await f.ledger.transition('request-one', { expectedState: 'PREPARED', state: 'STARTING' });
  await f.ledger.transition('request-one', { expectedState: 'STARTING', state: 'RUNNING',
    process: { pid: 123, identity: 'process-one', sessionId: 'session-one' } });
  await assert.rejects(f.ledger.recover('request-one', {
    observedProcess: { pid: 123, identity: 'process-two' },
  }), /EXECUTION_PROCESS_IDENTITY_CONFLICT/);
  assert.equal((await f.ledger.read('request-one')).state, 'RUNNING');
});

test('fake process contract records completion, bounded output, and one start', async t => {
  const f = await fixture(t);
  await f.ledger.prepare(f.input);
  let starts = 0;
  const driver = { kind: 'FAKE_TEST_PROCESS',
    start: async () => { starts += 1; return { pid: 101, identity: 'fake-one', sessionId: 'session-one' }; },
    wait: async () => ({ exitCode: 0, stdout: '1234567890', stderr: 'secret' }),
    terminate: async () => { throw new Error('unexpected termination'); } };
  const result = await superviseFakeProcess({ ledger: f.ledger,
    executionRequestId: 'request-one', driver, wallMs: 100 });
  assert.equal(result.state, 'FINISHED');
  assert.equal(result.stdout + result.stderr, '12345678');
  assert.equal(starts, 1);
  await assert.rejects(superviseFakeProcess({ ledger: f.ledger,
    executionRequestId: 'request-one', driver, wallMs: 100 }),
  /EXECUTION_PROCESS_TRANSITION_INVALID/);
  assert.equal(starts, 1);
});

test('fake process timeout and cancellation retain an interrupted, single-use history', async t => {
  const f = await fixture(t);
  await f.ledger.prepare(f.input);
  const reasons = [];
  const driver = { kind: 'FAKE_TEST_PROCESS',
    start: async () => ({ pid: 102, identity: 'fake-two', sessionId: 'session-two' }),
    wait: () => new Promise(() => {}),
    terminate: async (_identity, reason) => { reasons.push(reason); return { terminated: true }; } };
  const timedOut = await superviseFakeProcess({ ledger: f.ledger,
    executionRequestId: 'request-one', driver, wallMs: 5 });
  assert.equal(timedOut.state, 'INTERRUPTED');
  assert.equal(timedOut.terminationReason, 'TIMEOUT_TERMINATED');
  assert.deepEqual(reasons, ['TIMEOUT']);
  assert.equal((await new ExecutionProcessLedger({ dataDirectory: f.root,
    projectId: 'project-one' }).read('request-one')).grantStatus, 'CONSUMED');

  const g = await fixture(t);
  await g.ledger.prepare(g.input);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await superviseFakeProcess({ ledger: g.ledger,
    executionRequestId: 'request-one', driver, wallMs: 100,
    cancellationSignal: controller.signal });
  assert.equal(cancelled.terminationReason, 'CANCELLED_TERMINATED');
});

test('fake revocation and uncertain startup fail closed without redispatch', async t => {
  const f = await fixture(t);
  await f.ledger.prepare(f.input);
  const controller = new AbortController();
  const driver = { kind: 'FAKE_TEST_PROCESS',
    start: async () => ({ pid: 103, identity: 'fake-three', sessionId: 'session-three' }),
    wait: () => { queueMicrotask(() => controller.abort()); return new Promise(() => {}); },
    terminate: async () => ({ terminated: false }) };
  const revoked = await superviseFakeProcess({ ledger: f.ledger,
    executionRequestId: 'request-one', driver, wallMs: 100,
    revocationSignal: controller.signal });
  assert.equal(revoked.terminationReason, 'REVOKED_ORPHAN_UNCONFIRMED');
  assert.equal(revoked.state, 'INTERRUPTED');

  const g = await fixture(t);
  await g.ledger.prepare(g.input);
  const uncertain = await superviseFakeProcess({ ledger: g.ledger,
    executionRequestId: 'request-one', wallMs: 100,
    driver: { ...driver, start: async () => { throw new Error('lost startup acknowledgement'); } } });
  assert.equal(uncertain.state, 'INTERRUPTED');
  assert.equal(uncertain.terminationReason, 'STARTUP_UNCERTAIN');
  await assert.rejects(g.ledger.prepare(g.input), /EXECUTION_PROCESS_ALREADY_PREPARED/);
});

test('real harmless child process records durable identity, bounded output, and exit status', async t => {
  const f = await fixture(t);
  await f.ledger.prepare({ ...f.input, maxOutputBytes: 256 });
  const result = await superviseHarmlessProcessFixture({ ledger: f.ledger,
    executionRequestId: 'request-one', fixtureMode: 'OUTPUT', wallMs: 5_000 });
  assert.equal(result.state, 'FINISHED');
  assert.equal(result.exitCode, 0);
  assert.equal(result.dispatchGate, 'CLOSED');
  assert.match(result.process.identity, /^node-fixture-\d+-[0-9a-f-]+$/);
  assert.equal(result.process.parentPid > 0, true);
  assert.equal(result.process.processGroupId, result.process.pid);
  assert.equal(result.startedAt !== null, true);
  assert.equal(result.finishedAt !== null, true);
  assert.equal(result.outputTruncated, false);
  assert.equal(result.outputTruncated, false);
  assert.equal(Buffer.byteLength(result.stdout + result.stderr) <= 256, true);
  const reopened = new ExecutionProcessLedger({ dataDirectory: f.root, projectId: 'project-one' });
  assert.equal((await reopened.read('request-one')).process.sessionId, result.process.sessionId);
  assertNoLiveProcessGroup(result.process.pid);
});

test('large fixture output is bounded, marked truncated, and nonzero exits retain exit evidence', async t => {
  const f = await fixture(t);
  await f.ledger.prepare({ ...f.input, maxOutputBytes: 128 });
  const large = await superviseHarmlessProcessFixture({ ledger: f.ledger,
    executionRequestId: 'request-one', fixtureMode: 'LARGE_OUTPUT', wallMs: 5_000 });
  assert.equal(large.state, 'FINISHED');
  assert.equal(large.exitCode, 0);
  assert.equal(large.outputTruncated, true);
  assert.equal(Buffer.byteLength(large.stdout) + Buffer.byteLength(large.stderr) <= 128, true);

  const g = await fixture(t);
  await g.ledger.prepare(g.input);
  const failed = await superviseHarmlessProcessFixture({ ledger: g.ledger,
    executionRequestId: 'request-one', fixtureMode: 'EXIT_FAILURE', wallMs: 5_000 });
  assert.equal(failed.state, 'FINISHED');
  assert.equal(failed.exitCode, 7);
  assert.equal(failed.terminationReason, 'FIXTURE_NONZERO_EXIT');
  assert.equal(failed.exitSignal, null);
});

test('real harmless process timeout terminates its child process group and prevents retry', async t => {
  const f = await fixture(t);
  await f.ledger.prepare({ ...f.input, maxOutputBytes: 256 });
  const result = await superviseHarmlessProcessFixture({ ledger: f.ledger,
    executionRequestId: 'request-one', fixtureMode: 'SPAWN_CHILD_HOLD', wallMs: 500, graceMs: 150 });
  assert.equal(result.state, 'INTERRUPTED');
  assert.equal(result.terminationReason, 'TIMEOUT_TERMINATED');
  assert.match(result.stdout, /child-started:\d+:/);
  assert.equal(result.dispatchGate, 'CLOSED');
  assertNoLiveProcessGroup(result.process.pid);
  await assert.rejects(superviseHarmlessProcessFixture({ ledger: f.ledger,
    executionRequestId: 'request-one', fixtureMode: 'SUCCESS' }), /EXECUTION_PROCESS_TRANSITION_INVALID/);
});

test('real harmless process cancellation and revocation terminate the process group', async t => {
  const f = await fixture(t);
  await f.ledger.prepare(f.input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 250);
  const cancelled = await superviseHarmlessProcessFixture({ ledger: f.ledger,
    executionRequestId: 'request-one', fixtureMode: 'SPAWN_CHILD_HOLD', wallMs: 5_000,
    cancellationSignal: controller.signal, graceMs: 150 });
  clearTimeout(timer);
  assert.equal(cancelled.state, 'INTERRUPTED');
  assert.equal(cancelled.terminationReason, 'CANCELLED_TERMINATED');
  assertNoLiveProcessGroup(cancelled.process.pid);

  const g = await fixture(t);
  await g.ledger.prepare(g.input);
  const revoked = await superviseHarmlessProcessFixture({ ledger: g.ledger,
    executionRequestId: 'request-one', fixtureMode: 'SPAWN_CHILD_HOLD', wallMs: 5_000,
    revocationSignal: AbortSignal.timeout(250), graceMs: 150 });
  assert.equal(revoked.terminationReason, 'REVOKED_TERMINATED');
  assertNoLiveProcessGroup(revoked.process.pid);
});

test('fresh ledger process recovers a real running harmless fixture as interrupted', async t => {
  const f = await fixture(t);
  await f.ledger.prepare(f.input);
  await f.ledger.transition('request-one', { expectedState: 'PREPARED', state: 'STARTING' });
  const sessionId = randomUUID();
  const child = spawn(process.execPath, ['--eval',
    `process.stdout.write('ready:${sessionId}\\n');setInterval(()=>{},1000)`], {
    cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, detached: true,
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fixture startup timeout')), 2_000);
    child.stdout.once('data', () => { clearTimeout(timer); resolve(); });
    child.once('error', reject);
  });
  const processIdentity = { pid: child.pid, parentPid: process.pid, processGroupId: child.pid,
    identity: `node-fixture-${child.pid}-${sessionId}`, sessionId, childProcessIds: [] };
  await f.ledger.transition('request-one', { expectedState: 'STARTING', state: 'RUNNING', process: processIdentity });
  const fresh = new ExecutionProcessLedger({ dataDirectory: f.root, projectId: 'project-one' });
  const recovered = await fresh.recover('request-one', { observedProcess: processIdentity });
  assert.equal(recovered.state, 'INTERRUPTED');
  assert.equal(recovered.terminationReason, 'RESTART_WITH_PROCESS_PRESENT');
  assert.equal(recovered.grantStatus, 'CONSUMED');
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  await new Promise(resolve => setTimeout(resolve, 75));
  if (execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' }).split('\n')
    .some(row => { const match = /^\s*(\d+)\s+(\S+)/.exec(row); return match && Number(match[1]) === child.pid && !match[2].includes('Z'); })) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
  assertNoLiveProcessGroup(child.pid);
});

test('real process harness rejects arbitrary executable modes', async t => {
  const f = await fixture(t);
  await f.ledger.prepare(f.input);
  await assert.rejects(superviseHarmlessProcessFixture({ ledger: f.ledger,
    executionRequestId: 'request-one', fixtureMode: '../../bin/sh' }),
  /EXECUTION_PROCESS_FIXTURE_INVALID/);
  assert.equal((await f.ledger.read('request-one')).state, 'PREPARED');
});

test('revocation already observed at startup prevents even a harmless launch', async t => {
  const f = await fixture(t);
  await f.ledger.prepare(f.input);
  const result = await superviseHarmlessProcessFixture({ ledger: f.ledger, executionRequestId: 'request-one',
    revocationSignal: AbortSignal.abort() });
  assert.equal(result.process, null);
  assert.equal(result.terminationReason, 'REVOKED_BEFORE_START');
  assert.equal(result.grantStatus, 'CONSUMED');
});

test('recovery never treats an unrelated child group as owned on a ledger label alone', async t => {
  const f = await fixture(t);
  const child = spawn(process.execPath, ['--eval', 'setInterval(()=>{},1000)'], {
    cwd: '/', env: {}, detached: true, stdio: 'ignore' });
  t.after(() => child.kill());
  const sessionId = randomUUID();
  const processIdentity = { pid: child.pid, parentPid: process.pid, processGroupId: child.pid,
    identity: 'node-fixture-' + child.pid + '-' + sessionId, sessionId };
  await f.ledger.prepare(f.input);
  await f.ledger.transition('request-one', { expectedState: 'PREPARED', state: 'STARTING' });
  await f.ledger.transition('request-one', { expectedState: 'STARTING', state: 'RUNNING', process: processIdentity });
  const outcome = await f.ledger.recover('request-one', { observedProcess: processIdentity });
  assert.equal(outcome.terminationReason, 'RESTART_WITH_PROCESS_PRESENT_ORPHAN_UNCONFIRMED');
  assert.equal(process.kill(child.pid, 0), true);
  assert.deepEqual(await f.ledger.recover('request-one'), outcome);
});
