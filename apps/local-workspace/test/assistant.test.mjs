import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { AssistantError, answerProjectQuestion, detectAssistantProvider, invokeCodexCli, invokeCodexImplementation, streamAssistantQuestion } from '../src/assistant.mjs';

async function tempProject(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-assistant-test-'));
  const source = path.join(root, 'src.ts'); await fs.writeFile(source, 'export const unchanged = true;\n');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root: await fs.realpath(root), source };
}

function processStub({ exitCode = 0, stdout = '', stderr = '', response = 'A read-only test answer.', timeout = false, meta } = {}) {
  return (command, args, options) => {
    assert.equal(command, '/mock/codex');
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {
      child.stdout.end(); child.stderr.end();
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
      return true;
    };
    let prompt = '';
    child.stdin.on('data', chunk => prompt += chunk.toString('utf8'));
    child.stdin.once('end', async () => {
      meta?.({ command, args, cwd: options.cwd, prompt });
      if (timeout) return;
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      if (response !== null) await fs.writeFile(outputPath, response);
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      child.stdout.end(); child.stderr.end();
      setImmediate(() => child.emit('close', exitCode, null));
    });
    return child;
  };
}

async function expectAssistantError(promise, code) {
  await assert.rejects(promise, error => error instanceof AssistantError && error.code === code);
}

test('Codex invocation uses the registered project as cwd, delivers the prompt, and is read-only', async t => {
  const project = await tempProject(t), before = crypto.createHash('sha256').update(await fs.readFile(project.source)).digest('hex');
  let seen;
  const result = await invokeCodexCli({
    command: '/mock/codex', cwd: project.root, prompt: 'PLAN: inspect src.ts and propose tests.',
    spawnImpl: processStub({ meta: value => { seen = value; } }),
  });
  assert.equal(result.answer, 'A read-only test answer.');
  assert.equal(result.diagnostics.processLaunched, true);
  assert.equal(result.diagnostics.exitCode, 0);
  assert.equal(result.diagnostics.timedOut, false);
  assert.equal(seen.cwd, project.root);
  assert.equal(seen.args[seen.args.indexOf('--cd') + 1], project.root);
  assert(seen.args.includes('--sandbox') && seen.args[seen.args.indexOf('--sandbox') + 1] === 'read-only');
  assert(seen.args.includes('--ignore-user-config'));
  assert(seen.args.some((value, index) => value === '--disable' && seen.args[index + 1] === 'shell_tool'));
  assert(seen.args.some((value, index) => value === '--disable' && seen.args[index + 1] === 'apps'));
  assert(seen.prompt.includes('PLAN: inspect src.ts'));
  const after = crypto.createHash('sha256').update(await fs.readFile(project.source)).digest('hex');
  assert.equal(after, before);
});

test('Codex invocation passes an explicitly selected model without changing sandbox boundaries', async t => {
  const project = await tempProject(t); let seen;
  await invokeCodexCli({ command: '/mock/codex', cwd: project.root, model: 'gpt-5-codex', prompt: 'read-only', spawnImpl: processStub({ meta: value => { seen = value; } }) });
  assert.deepEqual(seen.args.slice(seen.args.indexOf('--model'), seen.args.indexOf('--model') + 2), ['--model', 'gpt-5-codex']);
  assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'read-only');
});

test('implementation ownership settles before genuine provider output activity', async t => {
  const project = await tempProject(t); const events = [];
  const provider = { label: 'Codex CLI', id: 'codex-cli', configured: true, available: true, mode: 'cli', command: '/mock/codex', authenticationStatus: 'authenticated' };
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter(); child.pid = 321; child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
    child.stdin.on('data', () => {}); child.stdin.once('end', async () => { const responsePath = args[args.indexOf('--output-last-message') + 1]; await fs.writeFile(responsePath, 'changed'); child.stderr.write('provider active\n'); child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', 0, null)); });
    return child;
  };
  const result = await invokeCodexImplementation({ projectRoot: project.root, prompt: 'approved', provider, spawnImpl, onProcessStart: info => events.push({ type: 'started', info }), onProcessActivity: info => events.push({ type: 'active', info }) });
  assert.equal(result.answer, 'changed'); assert.deepEqual(events.map(event => event.type), ['started', 'active']); assert.equal(events[1].info.executionId, null); assert.equal(events[1].info.activity, 'provider-output-observed');
});

test('Codex JSONL streaming forwards genuine text deltas and completion diagnostics', async t => {
  const project = await tempProject(t); const events = [];
  const provider = { label: 'Codex CLI', id: 'codex-cli', configured: true, available: true, mode: 'cli', command: '/mock/codex', model: 'gpt-5.6-sol' };
  const spawnStream = (command, args) => { assert.equal(command, '/mock/codex'); const child = new EventEmitter(); child.pid = 123; child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', 143, 'SIGTERM')); return true; }; setImmediate(() => { child.emit('spawn'); child.stdout.write('{"type":"response.output_text.delta","delta":"Hello "}\n{"type":"response.output_text.delta","delta":"world"}\n{"type":"turn.completed"}\n'); child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', 0, null)); }); return child; };
  const result = await streamAssistantQuestion({ mode: 'ASK', question: 'Explain this.', project: { name: 'Fixture', repositoryPath: project.root }, scan: { technologies: {}, git: {}, configFiles: [], dependencies: [], directories: [], files: [], warnings: [], documents: [] }, provider, onEvent: event => events.push(event), spawnImpl: spawnStream });
  assert.equal(result.answer, 'Hello world'); assert.equal(result.completed, true); assert.equal(events.filter(event => event.type === 'delta').length, 2); assert.equal(events.at(-1).type, 'completed');
});

test('OpenAI-compatible SSE streaming assembles fragmented content and preserves model', async t => {
  const project = await tempProject(t); const originalFetch = globalThis.fetch; const events = [];
  globalThis.fetch = async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n')); controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"world"}}]}\n\n')); controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const provider = { label: 'OpenAI-compatible API', id: 'openai-compatible', configured: true, available: true, mode: 'http', baseUrl: 'https://provider.invalid/v1', apiKey: 'secret', model: 'test-model' };
  const result = await streamAssistantQuestion({ mode: 'ASK', question: 'Explain this.', project: { name: 'Fixture', repositoryPath: project.root }, scan: { technologies: {}, git: {}, configFiles: [], dependencies: [], directories: [], files: [], warnings: [], documents: [] }, provider, onEvent: event => events.push(event) });
  assert.equal(result.answer, 'Hello world'); assert.equal(result.completed, true); assert(events.some(event => event.type === 'delta')); assert.equal(events.at(-1).type, 'completed');
});

test('streaming cancellation preserves partial content and reports cancellation', async t => {
  const project = await tempProject(t); const originalFetch = globalThis.fetch; const controller = new AbortController(); let seen = '';
  globalThis.fetch = async () => { let timer; const source = { start(stream) { stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Partial answer"}}]}\n\n')); timer = setTimeout(() => stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":" later"}}]}\n\n')), 300); }, cancel() { clearTimeout(timer); } }; return new Response(new ReadableStream(source), { status: 200, headers: { 'content-type': 'text/event-stream' } }); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const provider = { label: 'OpenAI-compatible API', configured: true, available: true, mode: 'http', baseUrl: 'https://provider.invalid/v1', apiKey: 'secret', model: 'test-model' };
  const result = await streamAssistantQuestion({ mode: 'ASK', question: 'Explain this.', project: { name: 'Fixture', repositoryPath: project.root }, scan: { technologies: {}, git: {}, configFiles: [], dependencies: [], directories: [], files: [], warnings: [], documents: [] }, provider, signal: controller.signal, onEvent: event => { if (event.type === 'delta') { seen += event.text; controller.abort(); } } });
  assert.equal(seen, 'Partial answer'); assert.equal(result.completed, false); assert.equal(result.errorCode, 'AI_PROVIDER_CANCELLED');
});

test('streaming idle timeout preserves partial content', async t => {
  const project = await tempProject(t); const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Partial answer"}}]}\n\n')); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const provider = { label: 'OpenAI-compatible API', configured: true, available: true, mode: 'http', baseUrl: 'https://provider.invalid/v1', apiKey: 'secret', model: 'test-model' };
  const result = await streamAssistantQuestion({ mode: 'ASK', question: 'Explain this.', project: { name: 'Fixture', repositoryPath: project.root }, scan: { technologies: {}, git: {}, configFiles: [], dependencies: [], directories: [], files: [], warnings: [], documents: [] }, provider, idleTimeoutMs: 35, timeoutMs: 200 });
  assert.equal(result.answer, 'Partial answer'); assert.equal(result.completed, false); assert.equal(result.errorCode, 'AI_PROVIDER_IDLE_TIMEOUT');
});

test('model identifiers are rejected before provider settings can be persisted', async () => {
  assert.equal(detectAssistantProvider({ env: { PATH: '' }, settings: { providerId: 'openai-compatible', model: 'bad model' } }).model, null);
});

test('provider availability and authentication diagnostics do not expose auth output', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-codex-auth-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const binary = path.join(base, 'codex');
  await fs.writeFile(binary, '#!/bin/sh\nprintf "Logged in using ChatGPT\\n"\n');
  await fs.chmod(binary, 0o700);
  const provider = detectAssistantProvider({ env: { PATH: base, HOME: base, CODEX_HOME: base } });
  assert.equal(provider.available, true);
  assert.equal(provider.configured, true);
  assert.equal(provider.authenticationStatus, 'authenticated');
  assert.equal(provider.executablePath, binary);
  const unavailable = detectAssistantProvider({ env: { PATH: '', HOME: base } });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.authenticationStatus, 'unavailable');
});

test('provider unavailable and unauthorized IMPLEMENT requests never invoke a provider', async t => {
  const project = await tempProject(t); let invoked = false;
  await expectAssistantError(answerProjectQuestion({ mode: 'ASK', question: 'Explain', project: { repositoryPath: project.root }, scan: {}, provider: { available: false, configured: false } }), 'AI_PROVIDER_NOT_CONFIGURED');
  await expectAssistantError(answerProjectQuestion({ mode: 'IMPLEMENT', question: 'Change src.ts', project: { repositoryPath: project.root }, scan: {}, provider: { available: true, configured: true, mode: 'cli', command: '/mock/codex' }, cliOptions: { spawnImpl: () => { invoked = true; } } }), 'IMPLEMENTATION_AUTHORIZATION_REQUIRED');
  assert.equal(invoked, false);
});

test('Codex authentication errors and non-zero exits are distinct and sanitized', async t => {
  const project = await tempProject(t), base = { command: '/mock/codex', cwd: project.root, prompt: 'read-only', timeoutMs: 1000 };
  await expectAssistantError(invokeCodexCli({ ...base, spawnImpl: processStub({ exitCode: 1, stderr: 'not logged in' }) }), 'AI_PROVIDER_AUTH_FAILED');
  await assert.rejects(invokeCodexCli({ ...base, spawnImpl: processStub({ exitCode: 7, stderr: 'password=ultra-secret sk-0123456789abcdefghijklmnop' }) }), error => {
    assert.equal(error.code, 'AI_PROVIDER_EXIT_NONZERO');
    assert.equal(error.diagnostics.exitCode, 7);
    assert(!error.diagnostics.sanitizedError.includes('ultra-secret'));
    assert(!error.diagnostics.sanitizedError.includes('sk-0123456789'));
    return true;
  });
});

test('Codex timeout and malformed final response produce distinct diagnostics', async t => {
  const project = await tempProject(t), base = { command: '/mock/codex', cwd: project.root, prompt: 'read-only', timeoutMs: 30 };
  await assert.rejects(invokeCodexCli({ ...base, spawnImpl: processStub({ timeout: true }) }), error => {
    assert.equal(error.code, 'AI_PROVIDER_TIMEOUT');
    assert.equal(error.diagnostics.timedOut, true);
    return true;
  });
  await assert.rejects(invokeCodexCli({ ...base, timeoutMs: 1000, spawnImpl: processStub({ response: '  ' }) }), error => {
    assert.equal(error.code, 'AI_PROVIDER_RESPONSE_INVALID');
    assert.equal(error.diagnostics.exitCode, 0);
    return true;
  });
});

test('Codex launch failure and invalid working directory are reported accurately', async t => {
  const project = await tempProject(t);
  await expectAssistantError(invokeCodexCli({ command: '/mock/codex', cwd: path.join(project.root, 'missing'), prompt: 'x' }), 'AI_PROJECT_ROOT_UNAVAILABLE');
  await assert.rejects(invokeCodexCli({ command: '/mock/codex', cwd: project.root, prompt: 'x', spawnImpl: () => { throw Object.assign(new Error('missing executable'), { code: 'ENOENT' }); } }), error => {
    assert.equal(error.code, 'AI_PROVIDER_LAUNCH_FAILED');
    assert.equal(error.diagnostics.processLaunched, false);
    return true;
  });
});

test('closed provider stdin preserves signal diagnostics and cannot yield a successful response', async t => {
  const project = await tempProject(t);
  for (const [exitCode, signal, expected] of [[null, 'SIGTERM', 'AI_PROVIDER_EXIT_NONZERO'], [0, null, 'AI_PROVIDER_RESPONSE_INVALID']]) {
    const spawnImpl = (_command, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(_chunk, _encoding, callback) {
          callback(Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
        },
      });
      child.stdin.once('close', async () => {
        await fs.writeFile(args[args.indexOf('--output-last-message') + 1], 'unrelated output');
        child.stdout.end();
        child.stderr.end();
        child.emit('close', exitCode, signal);
      });
      return child;
    };
    await assert.rejects(invokeCodexCli({ command: '/mock/codex', prompt: 'inspect', cwd: project.root, spawnImpl }), error => {
      assert.equal(error.code, expected);
      assert.equal(error.diagnostics.signal, signal);
      assert.equal(error.diagnostics.exitCode, exitCode);
      assert.equal(error.diagnostics.sanitizedError, 'EPIPE');
      return true;
    });
  }
});

test('real provider termination records the signal and never reports success', async t => {
  const project = await tempProject(t); const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-provider-termination-')); t.after(() => fs.rm(base, { recursive: true, force: true })); const script = path.join(base, 'provider.sh'); await fs.writeFile(script, '#!/bin/sh\nkill -TERM $$\n'); await fs.chmod(script, 0o700);
  await assert.rejects(invokeCodexCli({ command: script, cwd: project.root, prompt: 'terminate', timeoutMs: 1000 }), error => { assert.equal(error.code, 'AI_PROVIDER_EXIT_NONZERO'); assert.equal(error.diagnostics.signal, 'SIGTERM'); return true; });
});

test('provider timeout terminates the process group and its descendant', async t => {
  const project = await tempProject(t); const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-provider-tree-')); t.after(() => fs.rm(base, { recursive: true, force: true })); const script = path.join(base, 'provider.sh'); const pidFile = path.join(base, 'child.pid'); await fs.writeFile(script, '#!/bin/sh\nsleep 30 &\necho $! > "$PID_FILE"\nwait\n'); await fs.chmod(script, 0o700);
  // Synchronize on fixture readiness rather than assuming the shell and its
  // descendant can start before a very short provider timeout under a loaded
  // full-suite runner. This preserves the timeout assertion and bounds setup.
  const invocation = invokeCodexCli({ command: script, cwd: project.root, prompt: 'timeout', timeoutMs: 2000, env: { ...process.env, PID_FILE: pidFile } });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { await fs.access(pidFile); ready = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  assert.equal(ready, true, 'provider fixture did not publish descendant pid');
  await assert.rejects(invocation, error => { assert.equal(error.code, 'AI_PROVIDER_TIMEOUT'); return true; });
  const descendantPid = Number(await fs.readFile(pidFile, 'utf8')); await assert.rejects(Promise.resolve().then(() => process.kill(descendantPid, 0)), { code: 'ESRCH' });
});
