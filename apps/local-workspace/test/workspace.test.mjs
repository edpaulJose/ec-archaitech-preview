import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { createWorkspaceServer } from '../src/server.mjs';
import { defaultDataDirectory } from '../src/registry.mjs';

test('default project data selection never falls back to unrelated legacy data', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-data-selection-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const canonical = path.join(home, '.ec-archaitech', 'data');
  const legacy = path.join(home, '.ec-airchitect', 'data');
  const moduleUrl = new URL('../src/registry.mjs', import.meta.url).href;
  const inspect = extraEnv => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import {defaultDataDirectory} from ${JSON.stringify(moduleUrl)}; try { console.log(defaultDataDirectory()); } catch (error) { console.error(error.message); process.exitCode = 1; }`],
    { encoding: 'utf8', env: { ...process.env, HOME: home, AIDF_DATA_DIR: '', ...extraEnv } });
    return result;
  };
  assert.equal(inspect().stdout.trim(), canonical);
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, 'projects.json'), '{"unrelated":true}\n');
  assert.equal(inspect().status, 1);
  assert.match(inspect().stderr, /CANONICAL_PROJECT_DATA_MISSING/);
  await fs.mkdir(canonical, { recursive: true });
  assert.equal(inspect().status, 1, 'an existing canonical directory without a registry fails closed');
  await fs.writeFile(path.join(canonical, 'projects.json'), '{"canonical":true}\n');
  assert.equal(inspect().stdout.trim(), canonical, 'canonical data wins without reading legacy bytes');
  await fs.rename(path.join(canonical, 'projects.json'), path.join(canonical, 'projects.saved.json'));
  await fs.symlink(path.join(legacy, 'projects.json'), path.join(canonical, 'projects.json'));
  assert.equal(inspect().status, 1);
  assert.match(inspect().stderr, /CANONICAL_PROJECT_DATA_INVALID/);
  assert.equal(inspect({ AIDF_DATA_DIR: path.join(home, 'isolated-fixture') }).stdout.trim(), path.join(home, 'isolated-fixture'));
  assert.equal(defaultDataDirectory().includes('ec-airchitect'), false);
});

async function fixture(t, assistantProvider = { configured: false, label: 'Not configured', mode: null }) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-workspace-test-'));
  const repository = path.join(base, 'project'), data = path.join(base, 'data'), outside = path.join(base, 'outside.md');
  await fs.mkdir(path.join(repository, 'src'), { recursive: true });
  await fs.mkdir(path.join(repository, 'docs'), { recursive: true });
  await fs.mkdir(path.join(repository, 'node_modules', 'private-package'), { recursive: true });
  await fs.mkdir(path.join(repository, 'dist'), { recursive: true });
  await fs.writeFile(path.join(repository, 'package.json'), JSON.stringify({ name: 'sample', packageManager: 'pnpm@9.0.0', dependencies: { react: '^19.0.0', vite: '^6.0.0' } }, null, 2));
  await fs.writeFile(path.join(repository, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  await fs.writeFile(path.join(repository, 'src', 'index.ts'), 'export const answer: number = 42;\n');
  await fs.writeFile(path.join(repository, 'README.md'), '# Sample\n\nUses React.\n');
  await fs.writeFile(path.join(repository, 'docs', 'guide.md'), '# Guide\n\nSet api_key=sk-example-secret-value-123456789.\n');
  await fs.writeFile(path.join(repository, '.env'), 'PRIVATE_TOKEN=do-not-disclose\n');
  await fs.writeFile(path.join(repository, '.npmrc'), '//registry.example/:_authToken=do-not-disclose\n');
  await fs.writeFile(path.join(repository, 'node_modules', 'private-package', 'index.js'), 'PRIVATE_DEPENDENCY_SENTINEL');
  await fs.writeFile(path.join(repository, 'dist', 'output.js'), 'GENERATED_SENTINEL');
  await fs.writeFile(outside, '# External\n\nEXTERNAL_SENTINEL\n');
  try { await fs.symlink(outside, path.join(repository, 'docs', 'external.md')); } catch (error) { if (error.code !== 'EPERM') throw error; }
  const git = spawnSync('git', ['init', '-q', repository], { encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  const original = new Map();
  for (const relative of ['package.json', 'pnpm-lock.yaml', 'src/index.ts', 'README.md', 'docs/guide.md', '.env', '.npmrc']) {
    const bytes = await fs.readFile(path.join(repository, relative)); original.set(relative, crypto.createHash('sha256').update(bytes).digest('hex'));
  }
  const server = createWorkspaceServer({ dataDirectory: data, assistantProvider });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(), baseUrl = `http://127.0.0.1:${address.port}`;
  const fetchImpl = globalThis.fetch;
  t.after(async () => { if (server.listening) await new Promise(resolve => server.close(resolve)); await fs.rm(base, { recursive: true, force: true }); });
  async function request(route, options) {
    const response = await fetchImpl(`${baseUrl}${route}`, options);
    const body = await response.json();
    return { status: response.status, body };
  }
  return { base, repository, data, original, request, server };
}

test('register, scan, display docs and persist the local workspace across restart', async t => {
  const f = await fixture(t);
  const registration = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Sample project', description: 'Temporary test fixture', repositoryPath: f.repository }) });
  assert.equal(registration.status, 201);
  const id = registration.body.project.id;
  assert.equal(registration.body.project.repositoryPath, await fs.realpath(f.repository));

  const repeated = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Sample project', description: 'Temporary test fixture', repositoryPath: f.repository }) });
  assert.equal(repeated.status, 200); assert.equal(repeated.body.idempotent, true); assert.equal(repeated.body.project.id, id);

  const duplicate = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Duplicate', repositoryPath: f.repository }) });
  assert.equal(duplicate.status, 409);

  const scanResult = await f.request(`/api/projects/${id}/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(scanResult.status, 200);
  const scan = scanResult.body.scan;
  assert.deepEqual(scan.technologies.frameworks, ['React', 'Vite']);
  assert.deepEqual(scan.technologies.packageManagers, ['pnpm']);
  assert(scan.technologies.languages.some(language => language.name === 'TypeScript'));
  assert(scan.dependencies.includes('react'));
  assert(scan.documents.some(document => document.path === 'README.md'));
  assert(!scan.files.some(file => file.includes('node_modules') || file.startsWith('dist/')));
  assert(!scan.files.includes('.env') && !scan.files.includes('.npmrc'));
  assert(!scan.documents.some(document => document.path.includes('external')));
  assert(!JSON.stringify(scan).includes('do-not-disclose'));
  assert(!JSON.stringify(scan).includes('EXTERNAL_SENTINEL'));
  assert(!JSON.stringify(scan).includes('PRIVATE_DEPENDENCY_SENTINEL'));
  assert(!JSON.stringify(scan).includes('GENERATED_SENTINEL'));
  assert(!JSON.stringify(scan).includes('sk-example-secret-value-123456789'));

  const document = await f.request(`/api/projects/${id}/document?path=${encodeURIComponent('docs/guide.md')}`);
  assert.equal(document.status, 200);
  assert(document.body.content.includes('[REDACTED]'));
  const traversal = await f.request(`/api/projects/${id}/document?path=${encodeURIComponent('../outside.md')}`);
  assert.equal(traversal.status, 400);
  const unchanged = new Map();
  for (const relative of f.original.keys()) unchanged.set(relative, crypto.createHash('sha256').update(await fs.readFile(path.join(f.repository, relative))).digest('hex'));
  assert.deepEqual(unchanged, f.original, 'scanning must not change any fixture project file');

  await new Promise(resolve => f.server.close(resolve));
  const restarted = createWorkspaceServer({ dataDirectory: f.data, assistantProvider: { configured: false, label: 'Not configured', mode: null } });
  await new Promise(resolve => restarted.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => restarted.close(resolve)); });
  const address = restarted.address();
  const persisted = await fetch(`http://127.0.0.1:${address.port}/api/projects`).then(response => response.json());
  assert.equal(persisted.projects.length, 1);
  assert.equal(persisted.projects[0].id, id);
  assert.equal(persisted.projects[0].lastScan.fileCount, scan.totalFilesObserved);
});

test('P1 onboarding composes canonical registration and deterministic discovery idempotently', async t => {
  const f = await fixture(t);
  const payload = { name: 'Onboarded project', description: 'Read-only onboarding', repositoryPath: f.repository };
  const first = await f.request('/api/projects/onboard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  assert.equal(first.status, 201);
  assert.equal(first.body.idempotent, false);
  assert.equal(first.body.project.repositoryPath, await fs.realpath(f.repository));
  assert.equal(first.body.project.lastScan.fileCount, first.body.scan.totalFilesObserved);
  assert(!JSON.stringify(first.body.scan).includes('do-not-disclose'));
  const second = await f.request('/api/projects/onboard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  assert.equal(second.status, 200);
  assert.equal(second.body.idempotent, true);
  assert.equal(second.body.project.id, first.body.project.id);
  assert.deepEqual(second.body.scan.files, first.body.scan.files);
  const conflict = await f.request('/api/projects/onboard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, name: 'Conflicting project' }) });
  assert.equal(conflict.status, 409);
});

test('engineering plan endpoint is project-bound, evidence-backed, and provider-neutral', async t => {
  const f = await fixture(t);
  const registration = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Planning fixture', repositoryPath: f.repository }) });
  const id = registration.body.project.id;
  await f.request(`/api/projects/${id}/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const result = await f.request(`/api/projects/${id}/engineering/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objective: 'Improve API error handling', expectedFiles: ['src/index.ts'], verificationRequirements: ['node --test'] }) });
  assert.equal(result.status, 200); assert.equal(result.body.plan.instruction.approvalStatus, 'proposed');
  assert.equal(result.body.plan.instruction.projectIdentity.projectId, id); assert.match(result.body.plan.instruction.instructionDigest, /^[a-f0-9]{64}$/);
  assert(result.body.plan.evidence.observedFacts.length > 0); assert.equal(result.body.plan.instruction.explicitExclusions[1], 'No execution or approval is implied by plan generation.');
});

test('runtime approval discovery returns only verified pending plans and binds decisions to the project', async t => {
  const f = await fixture(t);
  const registration = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Runtime approval fixture', repositoryPath: f.repository }) });
  const id = registration.body.project.id;
  await f.request(`/api/projects/${id}/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const created = await f.request(`/api/projects/${id}/agent/runtime`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objective: 'Add a bounded review note to src/index.ts so that the workspace can verify the proposed plan.', request: 'Add a bounded review note to src/index.ts so that the workspace can verify the proposed plan.', expectedFiles: ['src/index.ts'], verificationRequirements: ['node --version'] }) });
  assert.equal(created.status, 201); const runtimeId = created.body.task.runtimeId; const digest = created.body.task.planDigest;
  const pending = await f.request(`/api/projects/${id}/agent/runtime/pending?limit=100`); assert.equal(pending.status, 200); assert.equal(pending.body.total, 1); assert.equal(pending.body.approvals[0].runtimeId, runtimeId);
  const exact = await f.request(`/api/projects/${id}/agent/runtime/${runtimeId}`); assert.equal(exact.status, 200); assert.equal(exact.body.task.planDigest, digest); assert.equal(exact.body.task.state, 'AWAITING_APPROVAL');
  const approved = await f.request(`/api/projects/${id}/agent/runtime/${runtimeId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planDigest: digest }) });
  assert.equal(approved.status, 403); assert.match(approved.body.error, /cannot authorize or launch provider execution/);
  const directExecute = await f.request(`/api/projects/${id}/agent/runtime/${runtimeId}/execute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(directExecute.status, 403);
  const stillPending = await f.request(`/api/projects/${id}/agent/runtime`); assert.equal(stillPending.status, 200); assert.equal(stillPending.body.total, 1);
  const second = await f.request(`/api/projects/${id}/agent/runtime`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objective: 'Add a second bounded review note to src/index.ts so that rejection remains explicit.', request: 'Add a second bounded review note to src/index.ts so that rejection remains explicit.', expectedFiles: ['src/index.ts'] }) });
  assert.equal(second.status, 201);
  const rejected = await f.request(`/api/projects/${id}/agent/runtime/${second.body.task.runtimeId}/reject`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'not in scope' }) });
  assert.equal(rejected.status, 200); assert.equal(rejected.body.task.state, 'BLOCKED'); assert.equal(rejected.body.task.rejection.reason, 'not in scope');
  const wrong = await f.request('/api/projects/00000000-0000-4000-8000-000000000000/agent/runtime'); assert.equal(wrong.status, 404);
});
test('assistant does not fabricate a response when no provider is configured', async t => {
  const f = await fixture(t);
  const page = await fetch(`http://127.0.0.1:${f.server.address().port}/`).then(async response => ({ status: response.status, type: response.headers.get('content-type'), csp: response.headers.get('content-security-policy'), html: await response.text() }));
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.match(page.csp, /default-src 'self'/);
  assert.match(page.html, /EC ArchAItect — Workspace/);
  const workhubModule = await fetch(`http://127.0.0.1:${f.server.address().port}/assets/workhub-model.mjs`);
  assert.equal(workhubModule.status, 200);
  assert.match(workhubModule.headers.get('content-type'), /javascript/);
  assert.match(await workhubModule.text(), /buildWorkhubModel/);
  const unlistedModule = await fetch(`http://127.0.0.1:${f.server.address().port}/assets/unlisted-module.mjs`);
  assert.equal(unlistedModule.status, 404);
  const rejectedHost = await new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port: f.server.address().port, path: '/api/health', headers: { host: 'attacker.example' } }, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', part => body += part); response.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
  assert.equal(rejectedHost.code, 'REQUEST_HOST_NOT_ALLOWED');
  const rejectedOrigin = await fetch(`http://127.0.0.1:${f.server.address().port}/api/health`, { headers: { origin: 'https://attacker.example' } }).then(response => response.json());
  assert.equal(rejectedOrigin.code, 'REQUEST_ORIGIN_NOT_ALLOWED');
  const script = await fetch(`http://127.0.0.1:${f.server.address().port}/assets/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /text\/javascript/);
  const registration = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Sample', repositoryPath: f.repository }) });
  const id = registration.body.project.id;
  const blockedBeforeScan = await f.request(`/api/projects/${id}/assistant`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'IMPLEMENT', question: 'Modify this project.' }) });
  assert.equal(blockedBeforeScan.status, 403);
  assert.equal(blockedBeforeScan.body.code, 'IMPLEMENTATION_AUTHORIZATION_REQUIRED');
  await f.request(`/api/projects/${id}/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const status = await f.request('/api/assistant/status');
  assert.equal(status.body.configured, false);
  const answer = await f.request(`/api/projects/${id}/assistant`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'What is this project?' }) });
  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'AI_PROVIDER_NOT_CONFIGURED');
  assert(!('answer' in answer.body));
});

test('assistant contacts the configured adapter only after an explicit question', async t => {
  const provider = { configured: true, available: true, authenticationStatus: 'mocked', label: 'Test provider', mode: 'http', baseUrl: 'https://provider.invalid/v1', apiKey: 'test-only', model: 'test-model' };
  const f = await fixture(t, provider);
  const originalFetch = globalThis.fetch; let providerCalls = 0, submitted;
  globalThis.fetch = async (url, options) => {
    providerCalls += 1; submitted = { url: String(url), options };
    const prompt = JSON.parse(options.body).messages[0].content;
    const content = prompt.includes('MODE: PLAN') ? 'Proposed plan:\n1. Update src/index.ts.\n2. Verify with a focused test.' : 'This is a test answer.';
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const registration = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Sample', repositoryPath: f.repository }) });
  const id = registration.body.project.id;
  await f.request(`/api/projects/${id}/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(providerCalls, 0, 'registration and scanning must not contact the configured AI provider');
  const blocked = await f.request(`/api/projects/${id}/assistant`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'IMPLEMENT', question: 'Improve this project.' }) });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'IMPLEMENTATION_AUTHORIZATION_REQUIRED');
  assert.equal(blocked.body.diagnostics.changesApplied, false);
  assert.equal(providerCalls, 0, 'IMPLEMENT must not invoke the provider');
  const answer = await f.request(`/api/projects/${id}/assistant`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'ASK', question: 'Summarize this project.' }) });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.answer, 'This is a test answer.');
  assert.equal(answer.body.provider, 'Test provider');
  assert.equal(providerCalls, 1);
  assert.equal(answer.body.mode, 'ASK');
  assert.equal(answer.body.resultKind, 'answer');
  assert.equal(answer.body.changesApplied, false);
  assert.equal(submitted.url, 'https://provider.invalid/v1/chat/completions');
  const payload = JSON.parse(submitted.options.body);
  assert.match(payload.messages[0].content, /Summarize this project/);
  assert.match(payload.messages[0].content, /# Sample/);
  assert.match(payload.messages[0].content, /export const answer: number = 42/);
  const plan = await f.request(`/api/projects/${id}/assistant`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'PLAN', question: 'Propose a small improvement.' }) });
  assert.equal(plan.status, 200);
  assert.equal(plan.body.resultKind, 'plan-response');
  assert.match(plan.body.answer, /Proposed plan/);
  assert.equal(plan.body.changesApplied, false);
  assert.match(JSON.parse(submitted.options.body).messages[0].content, /proposed implementation plan/i);
  assert.equal(providerCalls, 2);
});

test('assistant HTTP SSE forwards delayed provider chunks before completion', async t => {
  const providerServer = http.createServer((request, response) => {
    if (request.url !== '/v1/chat/completions') return response.writeHead(404).end();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"choices":[{"delta":{"content":"Analyzing the repository..."}}]}\n\n');
    setTimeout(() => response.write('data: {"choices":[{"delta":{"content":" I found three relevant services."}}]}\n\n'), 100);
    setTimeout(() => { response.write('data: {"choices":[{"delta":{"content":" Here are the recommendations."}}]}\n\ndata: [DONE]\n\n'); response.end(); }, 220);
  });
  await new Promise(resolve => providerServer.listen(0, '127.0.0.1', resolve));
  const providerPort = providerServer.address().port;
  const f = await fixture(t, { configured: true, available: true, authenticationStatus: 'mocked', label: 'Delayed provider', mode: 'http', baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: 'test-only', model: 'test-model' });
  t.after(async () => { await new Promise(resolve => providerServer.close(resolve)); });
  const registration = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Streaming sample', repositoryPath: f.repository }) });
  const id = registration.body.project.id; await f.request(`/api/projects/${id}/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const streamResponse = await fetch(`http://127.0.0.1:${f.server.address().port}/api/projects/${id}/assistant/stream`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify({ mode: 'PLAN', question: 'Review the service boundaries.' }) });
  assert.equal(streamResponse.status, 200); const reader = streamResponse.body.getReader(); const decoder = new TextDecoder(); let buffer = ''; const received = []; let firstAt; const startedAt = Date.now();
  while (received.at(-1)?.type !== 'completed') { const part = await reader.read(); if (part.done) break; buffer += decoder.decode(part.value, { stream: true }); let boundary; while ((boundary = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2); const data = block.split('\n').find(line => line.startsWith('data:')); if (!data) continue; const event = JSON.parse(data.slice(5)); received.push(event); if (event.type === 'delta' && firstAt == null) firstAt = Date.now(); } }
  assert.equal(received.filter(event => event.type === 'delta').length, 3); assert(firstAt != null); assert(Date.now() - firstAt >= 150, 'first chunk should arrive before the delayed completion'); assert.equal(received.at(-1).type, 'completed');
});

test('repository understanding rejects caller-supplied evidence and preserves protected local-route denial', async t => {
  const { execFile } = await import('node:child_process'); const { promisify } = await import('node:util'); const run = promisify(execFile);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-understanding-policy-')));const repo = path.join(root, 'repo');await fs.mkdir(repo);
  await run('git', ['init', '-q'], { cwd: repo });await run('git', ['remote', 'add', 'origin', 'https://github.com/fixture-org/fixture-app.git'], { cwd: repo });
  const server = createWorkspaceServer({ dataDirectory: path.join(root, 'data'), commissionProtection: true,
    protectedInstallation: { dataDirectory: path.join(root, 'data'), repositoryRoot: repo,
      principalId: 'github:8070605', projectId: '99999999-9999-4999-8999-999999999999', repositoryIdentity: 'github:fixture-org/fixture-app' }, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));t.after(async () => { await new Promise(resolve => server.close(resolve));await fs.rm(root, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${server.address().port}`;const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const registered = await post('/api/projects/onboard', { name: 'Disposable protected policy', repositoryPath: repo });assert.equal(registered.status, 201);const project = (await registered.json()).project;
  const route = `/api/projects/${project.id}/understanding`;
  assert.equal((await post(route, { status: 'CURRENT', repositoryPath: '/substituted' })).status, 403, 'untrusted fields are rejected before any publication');
  const denied = await post(route, {});assert.equal(denied.status, 403);assert.equal((await denied.json()).code, 'GITHUB_OWNER_UNDERSTANDING_WORKFLOW_REQUIRED');
  await assert.rejects(fs.access(path.join(root, 'data', 'profiles')), { code: 'ENOENT' });
});

test('offline verification recovery configuration fails closed without blocking ordinary Workhub startup', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'offline-startup-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const operations = path.join(root, 'operations');
  await fs.mkdir(data);
  await fs.mkdir(operations, { mode: 0o700 });
  const config = path.join(root, 'config.json');
  await fs.writeFile(config, JSON.stringify({ dataDirectory: data, operationDirectory: operations }), { mode: 0o600 });
  async function check(configuration, expected) {
    const server = createWorkspaceServer({ dataDirectory: data, offlineVerifierConfig: configuration });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      let result;
      for (let i = 0; i < 100; i++) {
        result = await (await fetch(origin + '/api/verification/recovery')).json();
        if (result.status !== 'PENDING') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(result.status, expected);
      assert.equal((await fetch(origin + '/api/projects')).status, 200);
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
  await check(null, 'NOT_CONFIGURED');
  await check(config, 'COMPLETE');
  await fs.writeFile(path.join(operations, 'a'.repeat(64) + '.json'), '{}', { mode: 0o600 });
  await check(config, 'BLOCKED');
  await check(path.join(root, 'missing.json'), 'BLOCKED');
});

test('historical review rejects partial, repeated and authority selectors without initializing any project', async t => {
  const f = await fixture(t);
  const route = '/api/projects/' + crypto.randomUUID() + '/task-reconciliation?taskId=demo';
  const names = () => fs.readdir(f.data).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
  const before = await names();
  for (const suffix of ['&taskId=other', '&role=OWNER', '&planRevision=1', '&operationId=../bad']) {
    assert.equal((await f.request(route + suffix)).status, 400);
  }
  assert.equal((await f.request(route)).status, 409);
  assert.equal((await f.request(route, { method: 'POST' })).status, 405);
  assert.deepEqual(await names(), before);
});

test('owner refresh reconciles stale scans once and concurrent callers cannot duplicate scan history', async t => {
  const f = await fixture(t);
  const repo = path.join(f.base, 'ordinary');
  await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'orders.ts'), 'export const orders: number[] = [];');
  for (const args of [['init', '-q'], ['add', 'orders.ts'], ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']])
    assert.equal(spawnSync('git', args, { cwd: repo }).status, 0);
  const post = (url, input = {}) => f.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
  const { body: { project } } = await post('/api/projects/onboard', { name: 'orders', repositoryPath: repo });
  const url = '/api/projects/' + project.id;
  const recover = () => post(url + '/understanding');
  assert.equal((await recover()).body.understanding.status, 'CURRENT');
  await fs.mkdir(path.join(repo, '.codex'));
  await fs.writeFile(path.join(repo, '.codex/config.toml'), '# local');
  assert.equal((await f.request(url + '/understanding')).body.scanCurrent, false);
  const concurrent = await Promise.all([recover(), recover()]);
  assert(concurrent.some(r => r.body.understanding?.status === 'CURRENT'));
  const get = async () => (await f.request(url)).body.project;
  const first = await get();
  assert.notEqual(first.lastScanAt, project.lastScanAt);
  assert.equal(first.scanHistory.length, 2);
  assert.equal((await recover()).body.understanding.idempotent, true);
  assert.deepEqual(await get(), first);

  // Change a genuine input at the registry publication boundary. A successful
  // profile read before the rename cannot establish success after the edit.
  const rename = fs.rename;
  let changed = false;
  const race = t.mock.method(fs, 'rename', async (source, target) => {
    await rename(source, target);
    if (target === path.join(f.data, 'projects.json') && !changed) {
      changed = true;
      await fs.appendFile(path.join(repo, 'orders.ts'), '\nexport const latest = 2;');
    }
  });
  await fs.writeFile(path.join(repo, 'second.ts'), 'export const second = 1;');
  const interrupted = await recover();
  race.mock.restore();
  assert(changed);
  assert.equal(interrupted.body.understanding.status, 'STALE');
  assert.equal(interrupted.body.scanCurrent, false);
  assert.equal((await recover()).body.understanding.status, 'CURRENT');

  await fs.writeFile(path.join(repo, 'third.ts'), 'export const third = 1;');
  const fault = t.mock.method(fs, 'rename', async (source, target) => {
    if (target === path.join(f.data, 'projects.json')) throw Error('disposable registry fault');
    return rename(source, target);
  });
  const partial = await recover();
  fault.mock.restore();
  assert.notEqual(partial.status, 200);
  assert.equal((await f.request(url + '/understanding')).body.scanCurrent, false);
  assert.equal((await recover()).body.scanCurrent, true);
});

test('local lease binds data directory, releases borrowed sockets and leaves explicit startup intact', async t => {
  const { localWorkspaceSession } = await import('../src/server.mjs');
  const data = await fs.mkdtemp(path.join(os.tmpdir(),'ec-lease-'));
  const clients = new Set();
  const server = createWorkspaceServer({dataDirectory:data,clients,offlineVerifierConfig:null});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const a = localWorkspaceSession(url,true,data), b = localWorkspaceSession(url,true,data);
  t.after(async()=>{a.close();b.close();server.closeAllConnections(); server.close(); await fs.rm(data,{recursive:true,force:true});});
  await Promise.all([a.ready(),a.ready(),b.ready()]);
  assert.equal(clients.size,2);
  await assert.rejects(localWorkspaceSession(url,true,data+'-wrong').ready(), /INCOMPATIBLE/);
  a.close(); b.close();
  for (let i=0; i<50 && clients.size;i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(clients.size,0);
  assert.equal((await fetch(url+'/api/health')).status,200);
  assert.equal((await fetch(url+'/api/local-lease')).status,400);
  assert.deepEqual(await fs.readdir(data),[]);
});

test('protected installation migration preserves legacy identity and rejects downgrade on restart', async t => {
  const dataDirectory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'policy-store-')));
  const repositoryRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'policy-source-')));
  t.after(async () => {
    for (const directory of [dataDirectory, repositoryRoot]) await fs.rm(directory, { recursive: true, force: true });
  });
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: repositoryRoot }).status, 0);
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/fixture-org/fixture-app.git');
  const projectId = crypto.randomUUID(), repositoryIdentity = 'github:fixture-org/fixture-app';
  const binding = { dataDirectory, repositoryRoot, repositoryIdentity, projectId, principalId: 'github:8070605' };
  const project = { id: projectId, name: 'Fixture', repositoryPath: repositoryRoot, repositoryIdentity };
  const file = path.join(dataDirectory, 'projects.json');
  const save = row => fs.writeFile(file, JSON.stringify({ schema: 'EC-AIRCHITECT-PROJECT-REGISTRY-V1', projects: [row] }));
  await save(project);
  const original = await fs.readFile(file);
  const pin = path.join(dataDirectory, 'protected-installation.sha256');
  async function restart(protectedInstallation, expected, commissionProtection = false) {
    const server = createWorkspaceServer({ dataDirectory, protectedInstallation, commissionProtection });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/projects/' + projectId +
        '/understanding', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(response.status, expected);
      assert.equal((await response.json()).code, expected === 403 ?
        'GITHUB_OWNER_UNDERSTANDING_WORKFLOW_REQUIRED' : 'PROTECTED_INSTALLATION_CONFLICT');
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
  await restart(undefined, 409);
  await restart(binding, 409);
  await restart(binding, 403, true);
  await restart(JSON.stringify(binding), 403);
  assert.deepEqual(await fs.readFile(file), original);
  await restart(undefined, 409);
  await restart({ ...binding, principalId: 'github:777' }, 409, true);
  await restart({ ...binding, projectId: crypto.randomUUID() }, 409);
  await restart({ ...binding, repositoryIdentity: 'github:other/app' }, 409);
  await save({ ...project, repositoryIdentity: undefined });
  await restart(binding, 409);
  await restart(undefined, 409);
  await save(project);
  await fs.writeFile(pin, '0'.repeat(64));
  await restart(binding, 409, true);
  await fs.unlink(pin);
  await restart(binding, 409);
  for (const value of [null, '', '{}', { ...binding, principalId: 'local:123' },
    { ...binding, dataDirectory: repositoryRoot }, { ...binding, role: 'OWNER' }]) {
    assert.throws(() => createWorkspaceServer({ dataDirectory, protectedInstallation: value }), /PROTECTED_INSTALLATION_CONFLICT/);
  }
});

test('reassessment cannot be posted for a missing project or from another origin', async t => {
  const f = await fixture(t);
  const registration = await f.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Separate project', repositoryPath: f.repository }) });
  assert.equal(registration.status, 201);
  const path = '/api/projects/' + crypto.randomUUID() + '/task-reconciliation/feedback?taskId=edit';
  const submit = origin => f.request(path, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ reassesses: crypto.randomUUID() }) });
  assert.equal((await submit('https://other.invalid')).status, 403);
  assert.equal((await submit('http://127.0.0.1:' + f.server.address().port)).status, 404);
});
