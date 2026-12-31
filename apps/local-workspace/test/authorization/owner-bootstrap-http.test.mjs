import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createWorkspaceServer } from '../../src/server.mjs';
import { AuthorizationRepository } from '../../src/authorization/authorization-repository.mjs';
import { membershipOperations, ProjectMembershipRegistry } from '../../src/authorization/project-membership.mjs';
import { createProjectIdentity } from '../../src/platform-contracts.mjs';

const execFile = promisify(execFileCallback);
const principalId = 'github:8070605';
const clientSecret = 'owner-bootstrap-fixture-secret';
const code = 'fixture-authorize-once';
const switchedCode = 'fixture-authorize-session-switch';
const evidenceDigest = 'a'.repeat(64);

function executionIntent(project, plan) {
  return {
    provider: { providerId: 'codex', qualificationId: 'qualification-one', qualificationDigest: evidenceDigest,
      executableSha256: evidenceDigest, version: 'fixture', platformProfileDigest: evidenceDigest },
    repository: { repositoryIdentity: 'github:fixture-org/fixture-app', canonicalRoot: project.repositoryPath,
      rootInstanceId: 'fixture-root', baselineHead: 'c'.repeat(40), sourceSnapshotDigest: evidenceDigest },
    workspace: { workspaceId: 'workspace-one', workspaceIdentityDigest: evidenceDigest,
      canonicalRoot: project.repositoryPath, rootInstanceId: 'fixture-workspace', policyDigest: evidenceDigest,
      cleanupReceiptId: 'receipt-one' },
    plan: { planId: plan.planId, revision: plan.planRevision, planDigest: plan.planDigest },
    request: { requestId: 'request-one', requestDigest: evidenceDigest, workflowId: 'workflow-one', taskId: 'task-one',
      taskIdentityDigest: evidenceDigest, taskSpecDigest: evidenceDigest, scheduleId: 'schedule-one' },
    filesystem: { readPaths: ['README.md'], writePaths: ['src/feature.mjs'], excludedPaths: ['secrets'],
      runtimeReadProfileDigest: evidenceDigest },
    network: { toolMode: 'DENY', toolAllowlist: [], modelAllowlist: [{ scheme: 'https', host: 'api.example.org', port: 443 }],
      transportProfileDigest: evidenceDigest },
    operations: { allowedCommands: [], promptDigest: evidenceDigest },
    limits: { wallMs: 1200, cpuMs: 800, memoryBytes: 1048576, maxProcesses: 2, maxOutputBytes: 4096,
      maxWriteBytes: 4096, maxProviderCostMinor: 10, costCurrency: 'USD' },
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
}

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-owner-bootstrap-http-')));
  const root = path.join(base, 'ec-archaitech'); await fs.mkdir(root);
  const dataDirectory = path.join(base, 'data'); await fs.mkdir(dataDirectory);
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  await execFile('git', ['init', '-q'], { cwd: root, shell: false });
  await execFile('git', ['remote', 'add', 'origin', 'https://github.com/fixture-org/fixture-app.git'], { cwd: root, shell: false });
  const reservation = http.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const redirectUri = `${origin}/api/auth/github/callback`;
  const fetchImpl = async (endpoint, options) => {
    assert.equal(options.redirect, 'error');
    if (endpoint === 'https://github.com/login/oauth/access_token') {
      assert.equal(options.method, 'POST');
      assert.equal(options.body.get('client_secret'), clientSecret);
      assert.match(options.body.get('code'), /^fixture-authorize-/);
      return Response.json({ access_token: 'synthetic-user-token', scope: '', token_type: 'bearer' });
    }
    assert.equal(endpoint, 'https://api.github.com/user');
    assert.equal(options.headers.authorization, 'Bearer synthetic-user-token');
    return Response.json({ id: 8070605, login: 'fixture-account', type: 'User' });
  };
  const server = createWorkspaceServer({ dataDirectory, commissionProtection: true,
    protectedInstallation: { dataDirectory: dataDirectory, repositoryRoot: root,
      principalId: 'github:8070605', projectId: '99999999-9999-4999-8999-999999999999', repositoryIdentity: 'github:fixture-org/fixture-app' },
    githubOAuth: { clientId: 'fixture-client', clientSecret, redirectUri, fetchImpl,
      diagnosticSource: 'synthetic_test', onDiagnostic: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const cookies = new Map();
  async function request(url, { method = 'GET', body: requestBody, headers = {} } = {}) {
    const response = await fetch(origin + url, { method, redirect: 'manual', headers: {
      ...(method === 'POST' ? { origin, 'content-type': 'application/json' } : {}),
      ...(cookies.size ? { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') } : {}),
      ...headers,
    }, body: requestBody === undefined ? undefined : JSON.stringify(requestBody) });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(';', 1)[0].split('=');
      if (!value) cookies.delete(name); else cookies.set(name, value);
    }
    const text = await response.text();
    assert.ok(!text.includes(clientSecret) && !text.includes('synthetic-user-token'));
    const parsedBody = text ? (response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text) : null;
    return { status: response.status, headers: response.headers, body: parsedBody };
  }
  return { root, dataDirectory, origin, server, request, cookies };
}

test('HTTP project registration rejects caller identity, then exact authenticated pairing bootstraps one OWNER', async t => {
  const f = await fixture(t);
  const forged = await f.request('/api/projects/onboard', { method: 'POST', body: {
    name: 'forged', description: '', repositoryPath: f.root, principalId, role: 'OWNER',
  } });
  assert.equal(forged.status, 403);
  const injected = await f.request('/api/projects/onboard', { method: 'POST', body: {
    name: 'forged', description: '', repositoryPath: f.root, session: { principalId, role: 'OWNER' },
  } });
  assert.equal(injected.status, 403);
  const legacyRegistration = await f.request('/api/projects', { method: 'POST', body: {
    name: 'untrusted legacy registration', description: '', repositoryPath: f.root,
  } });
  assert.equal(legacyRegistration.status, 409);
  const registered = await f.request('/api/projects/onboard', { method: 'POST', body: {
    name: 'EC ArchAItect test project', description: 'Disposable isolated HTTP fixture', repositoryPath: f.root,
  } });
  assert.equal(registered.status, 201);
  const project = registered.body.project;
  assert.equal(project.repositoryPath, f.root);
  for (const pageUrl of ['/owner-bootstrap', '/owner-bootstrap?utm_source=chatgpt.com']) {
    const page = await f.request(pageUrl);
    assert.equal(page.status, 200, pageUrl);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html\b/i);
    assert.match(page.body, /Initial project owner enrollment/i);
  }

  const unauthenticated = await f.request(`/api/projects/${project.id}/owner-bootstrap/challenge`, { method: 'POST', body: {} });
  assert.equal(unauthenticated.status, 401);

  const started = await f.request('/api/auth/github/start', { method: 'POST', body: {} });
  assert.equal(started.status, 200);
  const authorization = new URL(started.body.authorizationUrl);
  const state = authorization.searchParams.get('state');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  const callback = await f.request(`/api/auth/github/callback?${new URLSearchParams({ state, code })}`);
  assert.equal(callback.status, 303);
  const session = await f.request('/api/auth/github/session');
  assert.equal(session.status, 200);
  assert.equal(session.body.authenticated, true);
  assert.equal(session.body.principalId, principalId);
  const csrf = session.body.csrf;

  const injectedBootstrap = await f.request(`/api/projects/${project.id}/owner-bootstrap/challenge`, {
    method: 'POST', body: { principalId, role: 'OWNER' }, headers: { 'x-ec-csrf': csrf },
  });
  assert.equal(injectedBootstrap.status, 400);
  const challengeResponse = await f.request(`/api/projects/${project.id}/owner-bootstrap/challenge`, {
    method: 'POST', body: {}, headers: { 'x-ec-csrf': csrf },
  });
  assert.equal(challengeResponse.status, 201);
  assert.deepEqual({ projectId: challengeResponse.body.pairing.projectId,
    repositoryRoot: challengeResponse.body.pairing.repositoryRoot,
    repositoryIdentity: challengeResponse.body.pairing.repositoryIdentity,
    githubPrincipalId: challengeResponse.body.pairing.githubPrincipalId,
    role: challengeResponse.body.pairing.role }, {
    projectId: project.id, repositoryRoot: f.root, repositoryIdentity: 'github:fixture-org/fixture-app',
    githubPrincipalId: principalId, role: 'OWNER',
  });
  const enrolled = await f.request(`/api/projects/${project.id}/owner-bootstrap/confirm`, {
    method: 'POST', body: { challenge: challengeResponse.body.challenge,
      intentDigest: challengeResponse.body.intentDigest, confirm: true }, headers: { 'x-ec-csrf': csrf },
  });
  assert.equal(enrolled.status, 200);
  assert.equal(enrolled.body.executionAuthorization, 'not-granted');
  assert.equal(enrolled.body.role, 'OWNER');

  const registry = JSON.parse(await fs.readFile(path.join(f.dataDirectory, 'projects.json'), 'utf8'));
  const storedProject = registry.projects.find(item => item.id === project.id);
  assert.equal(storedProject.ownerIdentityDigest.length, 64);
  assert.equal(storedProject.repositoryIdentity, 'github:fixture-org/fixture-app');
  const identity = await createProjectIdentity(storedProject);
  const binding = { kind: 'project', installationId: 'local-workspace', projectId: project.id,
    repositoryRoot: identity.repositoryRoot, repositoryIdentity: storedProject.repositoryIdentity,
    projectIdentityDigest: identity.identityDigest };
  const repository = new AuthorizationRepository({ dataDirectory: f.dataDirectory, operations: membershipOperations });
  const membership = new ProjectMembershipRegistry({ repository, ...binding });
  const recovered = await membership.read();
  assert.equal(recovered.githubMembers[principalId].role, 'OWNER');
  assert.equal(recovered.githubOwnerBootstrap.principalId, principalId);

  const planPayload = { planId: randomUUID(), objective: 'Confirm owner-only exact-intent access',
    requirementIds: [], architectureDecisionIds: [],
    tasks: [{ id: 'task-one', objective: 'Qualification fixture task', dependencies: [],
      acceptanceCriteria: ['The confirmation remains separate from grant issuance'], verificationRequirements: [], requiredApproval: true }],
    authorizedImplementationScope: { files: ['src/feature.mjs'], tasks: ['task-one'], verificationCommands: ['node --check src/feature.mjs'] },
    // This fixture exercises the grant-confirmation route; exclusions must not
    // contradict the provider qualification intent under test.
    explicitExclusions: ['deployment'],
    permittedRoutineActions: ['bounded local test'], risks: [], assumptions: [], deliveryCriteria: ['independent verification'], verificationRequirements: [] };
  const publishedPlan = await f.request(`/api/projects/${project.id}/engineering-plans`, { method: 'POST', body: planPayload });
  assert.equal(publishedPlan.status, 201);
  const approvedPlan = await f.request(`/api/projects/${project.id}/engineering-plans/${publishedPlan.body.plan.planId}/approve`, {
    method: 'POST', body: { authorizedImplementationScope: publishedPlan.body.plan.authorizedImplementationScope,
      explicitExclusions: publishedPlan.body.plan.explicitExclusions,
      permittedRoutineActions: publishedPlan.body.plan.permittedRoutineActions },
  });
  assert.equal(approvedPlan.status, 200, JSON.stringify(approvedPlan.body));
  const intent = executionIntent({ ...project, repositoryPath: f.root }, publishedPlan.body.plan);
  const grantChallenge = await f.request(`/api/projects/${project.id}/grant-confirmation/challenge`, {
    method: 'POST', body: { intent }, headers: { 'x-ec-csrf': csrf },
  });
  assert.equal(grantChallenge.status, 201, `bootstrapped OWNER is accepted as the persisted approver: ${JSON.stringify(grantChallenge.body)}`);
  const secondLoginStart = await f.request('/api/auth/github/start', { method: 'POST', body: {} });
  const secondAuthorization = new URL(secondLoginStart.body.authorizationUrl);
  const substitutedSession = await f.request(`/api/auth/github/callback?${new URLSearchParams({
    state: secondAuthorization.searchParams.get('state'), code: switchedCode,
  })}`);
  assert.equal(substitutedSession.status, 303);
  const substituted = await f.request(`/api/projects/${project.id}/grant-confirmation/confirm`, {
    method: 'POST', body: { intent, challenge: grantChallenge.body.challenge, confirm: true },
    headers: { 'x-ec-csrf': (await f.request('/api/auth/github/session')).body.csrf },
  });
  assert.equal(substituted.status, 409, 'the challenge cannot move to another authenticated session');
  const currentCsrf = (await f.request('/api/auth/github/session')).body.csrf;
  const currentChallenge = await f.request(`/api/projects/${project.id}/grant-confirmation/challenge`, {
    method: 'POST', body: { intent }, headers: { 'x-ec-csrf': currentCsrf },
  });
  assert.equal(currentChallenge.status, 201);
  const grantConfirmed = await f.request(`/api/projects/${project.id}/grant-confirmation/confirm`, {
    method: 'POST', body: { intent, challenge: currentChallenge.body.challenge, confirm: true }, headers: { 'x-ec-csrf': currentCsrf },
  });
  assert.equal(grantConfirmed.status, 200);
  assert.equal(grantConfirmed.body.principalId, principalId);
  assert.equal(grantConfirmed.body.role, 'OWNER');
  assert.equal(grantConfirmed.body.executionAuthorization, undefined,
    'confirmation does not create or issue an execution grant');
  const grantReplay = await f.request(`/api/projects/${project.id}/grant-confirmation/confirm`, {
    method: 'POST', body: { intent, challenge: currentChallenge.body.challenge, confirm: true }, headers: { 'x-ec-csrf': currentCsrf },
  });
  assert.equal(grantReplay.status, 409);
  const replay = await f.request(`/api/projects/${project.id}/owner-bootstrap/confirm`, {
    method: 'POST', body: { challenge: challengeResponse.body.challenge,
      intentDigest: challengeResponse.body.intentDigest, confirm: true }, headers: { 'x-ec-csrf': currentCsrf },
  });
  assert.equal(replay.status, 409);
});
