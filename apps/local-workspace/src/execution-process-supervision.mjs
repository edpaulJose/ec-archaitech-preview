import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { authorizationDigest } from './authorization/authorization-repository.mjs';

const SCHEMA = 'EC-ARCHAITECT-EXECUTION-PROCESS-LEDGER-V1';
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const terminal = new Set(['FINISHED', 'INTERRUPTED']);
const now = () => new Date().toISOString();
const FIXTURE_MODES = new Set(['SUCCESS', 'OUTPUT', 'LARGE_OUTPUT', 'SPAWN_CHILD_HOLD', 'EXIT_FAILURE']);

export class ExecutionProcessError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function deny(code) { throw new ExecutionProcessError(code); }
function boundedText(value, maximumBytes) {
  const bytes = Buffer.from(String(value));
  if (bytes.byteLength <= maximumBytes) return bytes.toString('utf8');
  let text = bytes.subarray(0, Math.max(0, maximumBytes)).toString('utf8');
  while (Buffer.byteLength(text) > maximumBytes) text = text.slice(0, -1);
  return text;
}
function checked(record, projectId, id) {
  if (!record || record.schema !== SCHEMA || record.projectId !== projectId || record.executionRequestId !== id ||
      !ID.test(record.executionRequestId) || !ID.test(record.grantId) ||
      record.grantStatus !== 'CONSUMED' || record.dispatchGate !== 'CLOSED' ||
      record.integrityDigest !== authorizationDigest(Object.fromEntries(
        Object.entries(record).filter(([key]) => key !== 'integrityDigest')))) {
    deny('EXECUTION_PROCESS_LEDGER_INVALID');
  }
  return record;
}

async function write(file, record) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const pending = `${file}.pending-${randomUUID()}`;
  const handle = await fs.open(pending, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(record)}\n`); await handle.sync(); }
  finally { await handle.close(); }
  await fs.rename(pending, file);
  const directory = await fs.open(path.dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Ledger for process lifecycle evidence. It has no provider launch capability. */
export class ExecutionProcessLedger {
  constructor({ dataDirectory, projectId }) {
    if (!path.isAbsolute(dataDirectory ?? '') || !ID.test(projectId)) deny('EXECUTION_PROCESS_CONFIGURATION_INVALID');
    this.dataDirectory = dataDirectory;
    this.projectId = projectId;
  }

  #file(id) {
    if (!ID.test(id)) deny('EXECUTION_PROCESS_ID_INVALID');
    return path.join(this.dataDirectory, 'execution-processes', this.projectId, `${id}.json`);
  }

  async read(id) {
    try { return checked(JSON.parse(await fs.readFile(this.#file(id), 'utf8')), this.projectId, id); }
    catch (error) {
      if (error.code === 'ENOENT') deny('EXECUTION_PROCESS_NOT_FOUND');
      if (error instanceof SyntaxError) deny('EXECUTION_PROCESS_LEDGER_INVALID');
      throw error;
    }
  }

  async #locked(id, change) {
    const file = this.#file(id);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const lock = `${file}.lock`;
    let handle;
    try { handle = await fs.open(lock, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') deny('EXECUTION_PROCESS_BUSY'); throw error; }
    try { return await change(file); }
    finally { await handle.close(); await fs.rm(lock, { force: true }); }
  }

  async prepare({ executionRequestId, grantId, grantStatus, taskId, workspaceId,
    leaseId, maxOutputBytes }) {
    if (![executionRequestId, grantId, taskId, workspaceId, leaseId].every(value => ID.test(value)) ||
        grantStatus !== 'CONSUMED' || !Number.isSafeInteger(maxOutputBytes) ||
        maxOutputBytes < 1 || maxOutputBytes > 64 * 1024 * 1024) {
      deny('EXECUTION_PROCESS_PREPARATION_INVALID');
    }
    return this.#locked(executionRequestId, async file => {
      try { await fs.lstat(file); deny('EXECUTION_PROCESS_ALREADY_PREPARED'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const record = { schema: SCHEMA, projectId: this.projectId, executionRequestId,
        grantId, grantStatus, taskId, workspaceId, leaseId, maxOutputBytes,
        dispatchGate: 'CLOSED', state: 'PREPARED', process: null, stdout: '', stderr: '',
        exitCode: null, exitSignal: null, terminationReason: null, startedAt: null, finishedAt: null,
        outputTruncated: false, childProcessIds: [],
        history: [{ state: 'PREPARED', at: now() }] };
      record.integrityDigest = authorizationDigest(record);
      await write(file, record);
      return record;
    });
  }

  async transition(id, { expectedState, state, process = null, stdout = '', stderr = '',
    exitCode = null, signal = null, outputTruncated = false, reason = null }) {
    const allowed = {
      PREPARED: ['STARTING', 'INTERRUPTED'], STARTING: ['RUNNING', 'INTERRUPTED'],
      RUNNING: ['CANCELLING', 'FINISHED', 'INTERRUPTED'],
      CANCELLING: ['FINISHED', 'INTERRUPTED'],
    };
    return this.#locked(id, async file => {
      const current = await this.read(id);
      if (current.state !== expectedState || !allowed[current.state]?.includes(state)) {
        deny('EXECUTION_PROCESS_TRANSITION_INVALID');
      }
      if (state === 'RUNNING' && (!Number.isSafeInteger(process?.pid) || process.pid < 1 ||
          !ID.test(process.identity) || !ID.test(process.sessionId))) {
        deny('EXECUTION_PROCESS_IDENTITY_INVALID');
      }
      if (process && current.process && !sameProcess(process, current.process)) deny('EXECUTION_PROCESS_IDENTITY_CONFLICT');
      if (state === 'FINISHED' && !Number.isSafeInteger(exitCode)) deny('EXECUTION_PROCESS_EXIT_INVALID');
      const limit = Math.max(0, current.maxOutputBytes - Buffer.byteLength(current.stdout) - Buffer.byteLength(current.stderr));
      const requestedOut = String(stdout), boundedOut = boundedText(requestedOut, limit);
      const requestedErr = String(stderr), boundedErr = boundedText(requestedErr, Math.max(0, limit - Buffer.byteLength(boundedOut)));
      const truncated = outputTruncated || Buffer.byteLength(boundedOut) !== Buffer.byteLength(requestedOut) || Buffer.byteLength(boundedErr) !== Buffer.byteLength(requestedErr);
      const at = now();
      const startedAt = current.startedAt ?? (state === 'RUNNING' ? at : null);
      const finishedAt = current.finishedAt ?? (terminal.has(state) ? at : null);
      const next = { ...current, state, process: process ?? current.process,
        stdout: `${current.stdout}${boundedOut}`,
        stderr: `${current.stderr}${boundedErr}`,
        exitCode: state === 'FINISHED' ? exitCode : current.exitCode,
        exitSignal: state === 'FINISHED' ? (signal ?? null) : current.exitSignal,
        terminationReason: reason ?? current.terminationReason, startedAt, finishedAt,
        outputTruncated: current.outputTruncated || truncated,
        childProcessIds: process?.childProcessIds ?? current.childProcessIds ?? [],
        history: [...current.history, { state, at, reason }] };
      delete next.integrityDigest;
      next.integrityDigest = authorizationDigest(next);
      await write(file, next);
      return next;
    });
  }

  async recover(id, { observedProcess = null } = {}) {
    const current = await this.read(id);
    if (terminal.has(current.state)) return current;
    if (observedProcess && current.process &&
        !sameProcess(observedProcess, current.process)) {
      deny('EXECUTION_PROCESS_IDENTITY_CONFLICT');
    }
    const processIdentity = current.process;
    let terminated = null;
    // A persisted PID, name or session ID alone cannot establish ownership.
    // Only a positively identified, still-owned harmless fixture can be signalled.
    if (processIdentity?.processGroupId) {
      terminated = Boolean(observedProcess) && ownsFixture(processIdentity) &&
        await terminateGroup(processIdentity.processGroupId, Promise.resolve(), 150);
    }
    const reason = observedProcess ? 'RESTART_WITH_PROCESS_PRESENT' : 'RESTART_UNCERTAIN';
    const recoveryReason = terminated === false ? `${reason}_ORPHAN_UNCONFIRMED` : reason;
    return this.transition(id, { expectedState: current.state, state: 'INTERRUPTED', reason: recoveryReason });
  }
}

function sameProcess(a, b) {
  return ['pid', 'identity', 'sessionId', 'parentPid', 'processGroupId'].every(key => a[key] === b[key]);
}

function ownsFixture({ pid, processGroupId, parentPid, sessionId, identity }) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid !== processGroupId || parentPid !== process.pid ||
      !/^[0-9a-f-]{36}$/.test(sessionId) || identity !== 'node-fixture-' + pid + '-' + sessionId) return false;
  try {
    const row = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,pgid=,command='],
      { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const match = /^(\d+)\s+(\d+)\s+(.+)$/u.exec(row);
    return Boolean(match && Number(match[1]) === parentPid && Number(match[2]) === pid &&
      match[3].startsWith(process.execPath + ' --eval ') && match[3].includes(sessionId));
  } catch { return false; }
}

/** Deterministic contract qualification only. It cannot launch a Codex process. */
export async function superviseFakeProcess({ ledger, executionRequestId, driver, wallMs,
  cancellationSignal = null, revocationSignal = null }) {
  if (!(ledger instanceof ExecutionProcessLedger) || driver?.kind !== 'FAKE_TEST_PROCESS' ||
      typeof driver.start !== 'function' || typeof driver.wait !== 'function' ||
      typeof driver.terminate !== 'function' ||
      !Number.isSafeInteger(wallMs) || wallMs < 1) {
    deny('EXECUTION_PROCESS_DRIVER_UNQUALIFIED');
  }
  await ledger.transition(executionRequestId, { expectedState: 'PREPARED', state: 'STARTING' });
  let processIdentity;
  try { processIdentity = await driver.start(); }
  catch {
    return ledger.transition(executionRequestId, { expectedState: 'STARTING',
      state: 'INTERRUPTED', reason: 'STARTUP_UNCERTAIN' });
  }
  await ledger.transition(executionRequestId, { expectedState: 'STARTING',
    state: 'RUNNING', process: processIdentity });
  let timer;
  const subscriptions = [];
  const signalResult = (signal, reason) => new Promise(resolve => {
    if (!signal) return;
    if (signal.aborted) { resolve({ kind: reason }); return; }
    const onAbort = () => resolve({ kind: reason });
    signal.addEventListener('abort', onAbort, { once: true });
    subscriptions.push(() => signal.removeEventListener('abort', onAbort));
  });
  try {
    const outcome = await Promise.race([
      Promise.resolve().then(() => driver.wait(processIdentity)).then(
        result => ({ kind: 'EXIT', result }), () => ({ kind: 'WAIT_FAILED' })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ kind: 'TIMEOUT' }), wallMs); }),
      signalResult(cancellationSignal, 'CANCELLED'),
      signalResult(revocationSignal, 'REVOKED'),
    ]);
    if (outcome.kind === 'EXIT' && Number.isSafeInteger(outcome.result?.exitCode)) {
      return ledger.transition(executionRequestId, { expectedState: 'RUNNING',
        state: 'FINISHED', exitCode: outcome.result.exitCode,
        stdout: outcome.result.stdout ?? '', stderr: outcome.result.stderr ?? '' });
    }
    if (outcome.kind === 'WAIT_FAILED') {
      return ledger.transition(executionRequestId, { expectedState: 'RUNNING',
        state: 'INTERRUPTED', reason: 'EXIT_UNCONFIRMED' });
    }
    const reason = outcome.kind === 'EXIT' ? 'EXIT_INVALID' : outcome.kind;
    await ledger.transition(executionRequestId, { expectedState: 'RUNNING',
      state: 'CANCELLING', reason });
    let terminated = false;
    try { terminated = (await driver.terminate(processIdentity, reason))?.terminated === true; }
    catch { /* An uncertain termination must remain interrupted. */ }
    return ledger.transition(executionRequestId, { expectedState: 'CANCELLING',
      state: 'INTERRUPTED', reason: terminated ? `${reason}_TERMINATED` : `${reason}_ORPHAN_UNCONFIRMED` });
  } finally {
    clearTimeout(timer);
    for (const unsubscribe of subscriptions) unsubscribe();
  }
}

function processGroupExists(pgid) {
  try {
    const rows = execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8', timeout: 1_000 });
    return rows.split('\n').some(row => {
      const match = /^\s*(\d+)\s+(\S+)/.exec(row);
      return match && Number(match[1]) === pgid && !match[2].includes('Z');
    });
  } catch {
    // An unavailable process inspector is not evidence that the process group is gone.
    return true;
  }
}

function fixtureProgram(mode, marker) {
  if (mode === 'SUCCESS') return `process.stdout.write('fixture-ok:${marker}\\n')`;
  if (mode === 'OUTPUT') return `process.stdout.write('fixture-stdout:${marker}\\n');process.stderr.write('fixture-stderr:${marker}\\n')`;
  if (mode === 'LARGE_OUTPUT') return `process.stdout.write('x'.repeat(2_000_000));process.stderr.write('y'.repeat(2_000_000))`;
  if (mode === 'EXIT_FAILURE') return `process.stderr.write('fixture-failed:${marker}\\n');process.exitCode=7`;
  if (mode === 'SPAWN_CHILD_HOLD') return `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['--eval',${JSON.stringify(`process.stdout.write('child:${marker}\\n');setInterval(()=>{},1000)`)}],{stdio:'ignore'});process.stdout.write('child-started:'+child.pid+':${marker}\\n');setInterval(()=>{},1000)`;
  throw new ExecutionProcessError('EXECUTION_PROCESS_FIXTURE_INVALID');
}

function appendBounded(current, chunk, maximum, markTruncated = () => {}) {
  const remaining = Math.max(0, maximum - Buffer.byteLength(current));
  if (Buffer.byteLength(chunk) > remaining) markTruncated();
  if (!remaining) return current;
  const bytes = Buffer.concat([Buffer.from(current), Buffer.from(chunk)]).subarray(0, Buffer.byteLength(current) + remaining);
  let value = bytes.toString('utf8');
  while (Buffer.byteLength(value) > maximum) value = value.slice(0, -1);
  return value;
}

async function terminateGroup(pgid, closePromise, graceMs) {
  try { process.kill(-pgid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') return false; }
  await Promise.race([closePromise, new Promise(resolve => setTimeout(resolve, graceMs))]);
  if (processGroupExists(pgid)) {
    try { process.kill(-pgid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') return false; }
  }
  const deadline = Date.now() + Math.max(500, graceMs);
  while (processGroupExists(pgid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  return !processGroupExists(pgid);
}

/**
 * Starts only a fixed, harmless Node fixture in its own process group. This qualifies
 * ledger supervision without exposing a provider or arbitrary-command launch path.
 */
export async function superviseHarmlessProcessFixture({ ledger, executionRequestId,
  fixtureMode = 'SUCCESS', wallMs = 2_000, graceMs = 150,
  cancellationSignal = null, revocationSignal = null } = {}) {
  if (!(ledger instanceof ExecutionProcessLedger) || !FIXTURE_MODES.has(fixtureMode) ||
      !Number.isSafeInteger(wallMs) || wallMs < 1 || wallMs > 30_000 ||
      !Number.isSafeInteger(graceMs) || graceMs < 1 || graceMs > 2_000) {
    deny('EXECUTION_PROCESS_FIXTURE_INVALID');
  }
  const prepared = await ledger.transition(executionRequestId, { expectedState: 'PREPARED', state: 'STARTING' });
  if (cancellationSignal?.aborted || revocationSignal?.aborted) {
    return ledger.transition(executionRequestId, { expectedState: 'STARTING', state: 'INTERRUPTED',
      reason: revocationSignal?.aborted ? 'REVOKED_BEFORE_START' : 'CANCELLED_BEFORE_START' });
  }
  const marker = randomUUID();
  let child;
  try {
    child = spawn(process.execPath, ['--eval', fixtureProgram(fixtureMode, marker)], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    return ledger.transition(executionRequestId, { expectedState: 'STARTING', state: 'INTERRUPTED',
      reason: 'STARTUP_UNCERTAIN' });
  }
  const pid = child.pid;
  if (!Number.isSafeInteger(pid) || pid < 1 || process.platform === 'win32') {
    try { child.kill('SIGKILL'); } catch {}
    return ledger.transition(executionRequestId, { expectedState: 'STARTING', state: 'INTERRUPTED',
      reason: 'FIXTURE_PLATFORM_UNSUPPORTED' });
  }
  const sessionId = marker;
  const identity = `node-fixture-${pid}-${marker}`;
  const processIdentity = { pid, parentPid: process.pid, processGroupId: pid, identity, sessionId, childProcessIds: [] };
  let stdout = '', stderr = '', outputTruncated = false;
  child.stdout.on('data', chunk => { stdout = appendBounded(stdout, chunk, prepared.maxOutputBytes, () => { outputTruncated = true; }); });
  child.stderr.on('data', chunk => { stderr = appendBounded(stderr, chunk, prepared.maxOutputBytes - Buffer.byteLength(stdout), () => { outputTruncated = true; }); });
  let closeResolve;
  const closePromise = new Promise(resolve => { closeResolve = resolve; });
  // A valid PID on the returned ChildProcess is the durable launch acknowledgement;
  // the `spawn` event may already have fired before listeners are attached.
  const spawned = Number.isSafeInteger(pid);
  child.once('error', () => closeResolve({ error: true, exitCode: null }));
  child.once('close', (exitCode, signal) => closeResolve({ exitCode, signal }));
  try {
    await ledger.transition(executionRequestId, { expectedState: 'STARTING', state: 'RUNNING',
      process: processIdentity });
  } catch (error) {
    await terminateGroup(pid, closePromise, graceMs);
    throw error;
  }

  let timer;
  const subscriptions = [];
  const signalResult = (signal, reason) => new Promise(resolve => {
    if (!signal) return;
    if (signal.aborted) { resolve({ kind: reason }); return; }
    const onAbort = () => resolve({ kind: reason });
    signal.addEventListener('abort', onAbort, { once: true });
    subscriptions.push(() => signal.removeEventListener('abort', onAbort));
  });
  try {
    const outcome = await Promise.race([
      closePromise.then(result => ({ kind: 'EXIT', result })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ kind: 'TIMEOUT' }), wallMs); }),
      signalResult(cancellationSignal, 'CANCELLED'),
      signalResult(revocationSignal, 'REVOKED'),
    ]);
    if (outcome.kind === 'EXIT' && !outcome.result.error && Number.isSafeInteger(outcome.result.exitCode)) {
      const childProcessIds = [...stdout.matchAll(/child-started:(\d+):/g)].map(match => Number(match[1]));
      const completedIdentity = { ...processIdentity, childProcessIds };
      if (processGroupExists(pid)) {
        const terminated = await terminateGroup(pid, closePromise, graceMs);
        return ledger.transition(executionRequestId, { expectedState: 'RUNNING', state: 'INTERRUPTED',
          process: completedIdentity, stdout, stderr, outputTruncated,
          reason: terminated ? 'ORPHAN_CHILD_TERMINATED' : 'ORPHAN_CHILD_UNCONFIRMED' });
      }
      return ledger.transition(executionRequestId, { expectedState: 'RUNNING', state: 'FINISHED',
        process: completedIdentity, exitCode: outcome.result.exitCode, signal: outcome.result.signal,
        stdout, stderr, outputTruncated,
        reason: outcome.result.exitCode === 0 ? null : 'FIXTURE_NONZERO_EXIT' });
    }
    const reason = outcome.kind === 'EXIT' ? (outcome.result.error ? 'WAIT_FAILED' : 'EXIT_UNCONFIRMED') : outcome.kind;
    await ledger.transition(executionRequestId, { expectedState: 'RUNNING', state: 'CANCELLING', reason });
    const terminated = spawned && await terminateGroup(pid, closePromise, graceMs);
    return ledger.transition(executionRequestId, { expectedState: 'CANCELLING', state: 'INTERRUPTED',
      process: { ...processIdentity, childProcessIds: [...stdout.matchAll(/child-started:(\d+):/g)].map(match => Number(match[1])) },
      stdout, stderr, outputTruncated, reason: terminated ? `${reason}_TERMINATED` : `${reason}_ORPHAN_UNCONFIRMED` });
  } finally {
    clearTimeout(timer);
    for (const unsubscribe of subscriptions) unsubscribe();
    if (processGroupExists(pid)) await terminateGroup(pid, closePromise, graceMs);
  }
}
