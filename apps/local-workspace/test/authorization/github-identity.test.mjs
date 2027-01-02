import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkspaceServer } from '../../src/server.mjs';
import { saveRegistry } from '../../src/registry.mjs';
import { createProjectIdentity } from '../../src/platform-contracts.mjs';
import { EngineeringPlanStore, PLAN_ENVELOPE_V2, PROPOSED_CONFIRMATION_SCHEMA } from '../../src/engineering-plan-approval.mjs';
import { AuthorizationRepository, authorizationDigest } from '../../src/authorization/authorization-repository.mjs';
import { ApprovalLifecycle, approvalOperations, approveGitHubOwnerPlan, requirementsConfirmationEvent, requirementsDeferralEvent, developmentWorkspaceEnrollmentEvent } from '../../src/authorization/approval-lifecycle.mjs';
import { createGitHubSessionIdentity, resolveLocalSessionIdentity } from '../../src/authorization/human-identity.mjs';
import { ProjectMembershipRegistry, membershipOperations } from '../../src/authorization/project-membership.mjs';
import { resolveGitHubProjectApprover } from '../../src/authorization/trusted-context.mjs';
import { GrantConfirmation, grantConfirmationOperations } from '../../src/authorization/grant-confirmation.mjs';
import { createGitHubOAuth, GITHUB_CALLBACK_PATH } from '../../src/authorization/github-oauth.mjs';
import { createGitHubIdentityRoutes } from '../../src/authorization/github-identity-routes.mjs';
import { RequirementsStore, REVIEWED_CORE_REQUIREMENTS } from '../../src/requirements-registry.mjs';
import { GuidedProjectDiscoveryStore } from '../../src/guided-project-discovery.mjs';
import { captureDevelopmentWorkspaceSnapshot } from '../../src/development-workspace-enrollment.mjs';

const hash = 'a'.repeat(64);
const operations = { ...membershipOperations, ...approvalOperations, ...grantConfirmationOperations };
const clientSecret = 'fixture-client-credential';
const accessToken = 'fixture-user-token';
const digest = value => createHash('sha256').update(value).digest('base64url');
const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const requirementsDigest = record => createHash('sha256').update(JSON.stringify(canonicalize(
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'integrityDigest'))))).digest('hex');
const startPath = '/api/auth/github/start';
const sessionPath = '/api/auth/github/session';
const challengePath = id => `/api/projects/${id}/grant-confirmation/challenge`;
const confirmPath = id => `/api/projects/${id}/grant-confirmation/confirm`;

test('SDLC-01C synthetic GitHub OWNER enrolls a disposable worktree once and rejects unauthorized requests', async t => {
  const f = await fixture(t, { githubOwner: true });
  const published = f.project.binding.repositoryRoot;
  execFileSync('git', ['-C', published, 'config', 'user.name', 'Fixture']);
  execFileSync('git', ['-C', published, 'config', 'user.email', 'fixture@example.invalid']);
  await writeFile(path.join(published, 'README.md'), 'Fixture repository\n');
  execFileSync('git', ['-C', published, 'add', 'README.md']);
  execFileSync('git', ['-C', published, 'commit', '--quiet', '-m', 'Baseline']);
  const development = path.join(f.root, 'separate-development');
  execFileSync('git', ['-C', published, 'worktree', 'add', '--quiet', '--detach', development]);
  const endpoint = `/api/projects/${f.project.binding.projectId}/development-workspaces/enroll-github`;
  const previewEndpoint = `/api/projects/${f.project.binding.projectId}/development-workspaces/preview-github`;
  const anonymous = browser(f);
  assert.equal((await anonymous.request(previewEndpoint, { method: 'POST', body: { workspacePath: development } })).status, 401);
  const nonOwner = browser(f); assert.equal((await nonOwner.login({ id: 101, code: 'enrollment-non-owner' })).status, 303);
  const nonOwnerSession = (await nonOwner.request(sessionPath)).body;
  assert.equal((await nonOwner.request(previewEndpoint, { method: 'POST', body: { workspacePath: development },
    headers: { 'x-ec-csrf': nonOwnerSession.csrf } })).status, 403);
  const expiredOwner = browser(f); assert.equal((await expiredOwner.login({ id: 202, code: 'enrollment-expired' })).status, 303);
  const expiredSession = (await expiredOwner.request(sessionPath)).body;
  const expiredClock = t.mock.method(Date, 'now', () => Date.parse(expiredSession.expiresAt));
  try { assert.equal((await expiredOwner.request(previewEndpoint, { method: 'POST', body: { workspacePath: development },
    headers: { 'x-ec-csrf': expiredSession.csrf } })).status, 401); }
  finally { expiredClock.mock.restore(); }
  const owner = browser(f); assert.equal((await owner.login({ id: 202, code: 'enrollment-owner' })).status, 303);
  const session = (await owner.request(sessionPath)).body;
  assert.equal((await owner.request(previewEndpoint, { method: 'POST', body: { workspacePath: development } })).status, 403);
  assert.equal((await owner.request(previewEndpoint, { method: 'POST', body: { workspacePath: development },
    headers: { origin: 'http://invalid.example', 'x-ec-csrf': session.csrf } })).status, 403);
  const preview = await owner.request(previewEndpoint, { method: 'POST', body: { workspacePath: development },
    headers: { 'x-ec-csrf': session.csrf } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const snapshot = await captureDevelopmentWorkspaceSnapshot({ workspacePath: development, publishedRoot: published,
    repositoryIdentity: f.project.binding.repositoryIdentity });
  assert.deepEqual(preview.body.snapshot, snapshot);
  const body = { workspacePath: development, workspaceId: 'fixture-development', purpose: 'Disposable implementation',
    decisionId: 'cc602b7a-8af8-4dbc-a969-29ce1554c872', expectedInventoryDigest: snapshot.inventoryDigest,
    expectedHead: snapshot.currentCommit };
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body, expectedHead: '0'.repeat(40) },
    headers: { 'x-ec-csrf': session.csrf } })).status, 409);
  const attempts = await Promise.all([owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': session.csrf } }),
    owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': session.csrf } })]);
  assert.deepEqual(attempts.map(item => item.status).sort(), [200, 201]);
  const enrolled = attempts.find(item => item.status === 201);
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  assert.equal(enrolled.body.record.principalId, 'github:202');
  assert.equal(enrolled.body.record.role, 'OWNER');
  assert.equal(enrolled.body.executionAuthorization, 'NOT_GRANTED');
  const currentWorkspace = await owner.request(`/api/projects/${f.project.binding.projectId}/workspace`);
  assert.equal(currentWorkspace.body.workspace.authorization.developmentWorkspaceEnrollment.workspaces[0].status, 'CURRENT');
  assert.equal(currentWorkspace.body.workspace.authorization.developmentWorkspaceEnrollment.history[0].eventId, enrolled.body.eventId);
  const retry = await owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': session.csrf } });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.eventId, enrolled.body.eventId);
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body, purpose: 'conflict' },
    headers: { 'x-ec-csrf': session.csrf } })).status, 409);
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body,
    decisionId: 'c548ea71-3c62-4e1e-9827-a253513f9ae8' },
    headers: { 'x-ec-csrf': session.csrf } })).status, 409);
  assert.equal((await owner.request(`/api/projects/${f.foreign.binding.projectId}/development-workspaces/enroll-github`, {
    method: 'POST', body, headers: { 'x-ec-csrf': session.csrf } })).status, 409);
  const authority = (await f.repository.transact(f.project.binding)).view;
  assert.equal(authority.events.filter(event => event.command.type === developmentWorkspaceEnrollmentEvent.type).length, 1);
  assert.equal(authority.state.developmentWorkspaceEnrollments[0].eventSequence, enrolled.body.sequence);
  const freshScript = `import {AuthorizationRepository} from ${JSON.stringify(new URL('../../src/authorization/authorization-repository.mjs', import.meta.url).href)};
    import {membershipOperations} from ${JSON.stringify(new URL('../../src/authorization/project-membership.mjs', import.meta.url).href)};
    import {approvalOperations} from ${JSON.stringify(new URL('../../src/authorization/approval-lifecycle.mjs', import.meta.url).href)};
    import {grantConfirmationOperations} from ${JSON.stringify(new URL('../../src/authorization/grant-confirmation.mjs', import.meta.url).href)};
    const repository=new AuthorizationRepository({dataDirectory:${JSON.stringify(f.root)},operations:{...membershipOperations,...approvalOperations,...grantConfirmationOperations}});
    const view=(await repository.transact(${JSON.stringify(f.project.binding)})).view;
    console.log(JSON.stringify({eventId:view.events.find(event=>event.command.type==='${developmentWorkspaceEnrollmentEvent.type}')?.eventId,
      count:view.state.developmentWorkspaceEnrollments.length}));`;
  const fresh = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', freshScript], { encoding: 'utf8' }));
  assert.deepEqual(fresh, { eventId: enrolled.body.eventId, count: 1 });
  await writeFile(path.join(development, 'changed.txt'), 'changed\n');
  const workspace = await owner.request(`/api/projects/${f.project.binding.projectId}/workspace`);
  assert.equal(workspace.body.workspace.authorization.developmentWorkspaceEnrollment.workspaces[0].status, 'STALE');
  const historicalRetry = await owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': session.csrf } });
  assert.equal(historicalRetry.status, 200);
  assert.equal(historicalRetry.body.eventId, enrolled.body.eventId);
  assert.equal((await f.repository.transact(f.project.binding)).view.events.filter(event => event.command.type === developmentWorkspaceEnrollmentEvent.type).length, 1);
  await f.project.members.revokeGitHubMember(202);
  const revoked = await owner.request(previewEndpoint, { method: 'POST', body: { workspacePath: development },
    headers: { 'x-ec-csrf': session.csrf } });
  assert.equal(revoked.status, 403);
});

test('registered GitHub OWNER policy follows persisted registration across server checkout paths', async t => {
  const f = await fixture(t, { githubOwner: true, serverRootMismatch: true });
  const proposal = await publishEerProposal(f);
  const owner = browser(f);
  assert.equal((await owner.login({ id: 202 })).status, 303);
  const session = (await owner.request(sessionPath)).body;
  const discovery = await owner.request(`/api/projects/${proposal.identity.projectId}/guided-discovery`);
  assert.equal(discovery.body.requirementsConfirmationPolicy, 'GITHUB_OWNER');
  const local = await owner.request(`/api/projects/${proposal.identity.projectId}/guided-discovery/${proposal.started.session.sessionId}/confirm`, {
    method: 'POST', body: { requirementsRevision: proposal.published.registry.revision,
      expectedRevision: proposal.published.discovery.revision } });
  assert.equal(local.status, 409);
  assert.equal(local.body.code, 'GITHUB_OWNER_CONFIRMATION_REQUIRED');
  const confirmed = await owner.request(proposal.endpoint, { method: 'POST', body: proposal.body,
    headers: { 'x-ec-csrf': session.csrf } });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.confirmationEvent.record.projectId, proposal.identity.projectId);
  const authority = await f.repository.transact(f.project.binding);
  assert.equal(authority.view.events.filter(event => event.command.type === requirementsConfirmationEvent.type).length, 1);
});

test('GF-01 records a replay-safe SA-01 GitHub OWNER decision for nine-requirement confirmation', async t => {
  const f = await fixture(t, { githubOwner: true });
  const identity = await createProjectIdentity({ id: f.project.binding.projectId, name: f.project.binding.projectId,
    repositoryPath: f.project.binding.repositoryRoot });
  const requirements = new RequirementsStore(f.root, identity), discovery = new GuidedProjectDiscoveryStore(f.root, identity);
  const investigation = { projectId: identity.projectId, projectIdentityDigest: identity.identityDigest,
    canonicalRepositoryRoot: identity.repositoryRoot, scanAt: new Date().toISOString(), scanIdentity: hash };
  const started = await discovery.begin({ objective: 'Disposable external reconciliation', investigation, questions: [], expectedRevision: 0 });
  const original = await requirements.read(), guided = await discovery.read();
  const proposed = Array.from({ length: 9 }, (_, index) => ({ requirementId: `EER-R0${index + 1}`,
    classification: 'functional', text: `Disposable criterion ${index + 1}`, status: 'proposed',
    acceptanceCriteria: [`Verify ${index + 1}`], dependencies: index ? [`EER-R0${index}`] : [],
    sourceReferences: ['objective:fixture', 'repository:fixture'],
    evidence: [{ reference: 'objective:fixture', kind: 'user-objective', status: 'CURRENT' },
      { reference: 'repository:fixture', kind: 'repository-source', status: 'CURRENT', digest: hash }] }));
  const published = await requirements.reviseWithDiscovery({ sessionId: started.session.sessionId, requirements: proposed,
    expectedRevision: 0, expectedDigest: original.integrityDigest,
    expectedDiscoveryRevision: guided.revision, expectedDiscoveryDigest: guided.integrityDigest });
  const endpoint = `/api/projects/${identity.projectId}/guided-discovery/${started.session.sessionId}/confirm-github`;
  const body = { confirmationId: 'd5d3bf5b-f24d-47a8-87ad-833e90fba7ae',
    expectedRevision: published.registry.revision, expectedDigest: published.registry.integrityDigest,
    expectedDiscoveryRevision: published.discovery.revision, expectedDiscoveryDigest: published.discovery.integrityDigest };
  const anonymous = browser(f);
  assert.equal((await anonymous.request(endpoint, { method: 'POST', body })).status, 401);
  const approver = browser(f); assert.equal((await approver.login({ id: 101 })).status, 303);
  const approverSession = (await approver.request(sessionPath)).body;
  assert.equal((await approver.request(endpoint, { method: 'POST', body })).status, 403);
  assert.equal((await approver.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': approverSession.csrf } })).status, 403);
  const owner = browser(f); assert.equal((await owner.login({ id: 202 })).status, 303);
  let ownerSession = (await owner.request(sessionPath)).body;
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body, principalId: 'github:202' }, headers: { 'x-ec-csrf': ownerSession.csrf } })).status, 400);
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body, expectedDigest: '0'.repeat(64) }, headers: { 'x-ec-csrf': ownerSession.csrf } })).status, 409);
  assert.equal((await owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': 'invalid-csrf' } })).status, 403);
  assert.equal((await owner.request(endpoint, { method: 'POST', body, headers: { origin: 'http://attacker.invalid', 'x-ec-csrf': ownerSession.csrf } })).status, 403);
  const expiredOwner = browser(f); assert.equal((await expiredOwner.login({ id: 202, code: 'expired-owner' })).status, 303);
  const expiredSession = (await expiredOwner.request(sessionPath)).body;
  const expiredClock = t.mock.method(Date, 'now', () => Date.parse(expiredSession.expiresAt));
  try { assert.equal((await expiredOwner.request(endpoint, { method: 'POST', body,
    headers: { 'x-ec-csrf': expiredSession.csrf } })).status, 401); }
  finally { expiredClock.mock.restore(); }
  assert.equal((await owner.login({ id: 202, code: 'owner-after-expiry-check' })).status, 303);
  ownerSession = (await owner.request(sessionPath)).body;
  const local = await owner.request(`/api/projects/${identity.projectId}/guided-discovery/${started.session.sessionId}/confirm`, {
    method: 'POST', body: { requirementsRevision: published.registry.revision, expectedRevision: published.discovery.revision } });
  assert.equal(local.status, 409);
  const crossProject = await owner.request(`/api/projects/${f.foreign.binding.projectId}/guided-discovery/${started.session.sessionId}/confirm-github`, {
    method: 'POST', body, headers: { 'x-ec-csrf': ownerSession.csrf } });
  assert.equal(crossProject.status, 409, JSON.stringify(crossProject.body));
  const concurrent = await Promise.all([0, 1].map(() => owner.request(endpoint, { method: 'POST', body,
    headers: { 'x-ec-csrf': ownerSession.csrf } })));
  assert.deepEqual(concurrent.map(item => item.status).sort(), [200, 201]);
  const confirmed = concurrent.find(item => item.status === 201);
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.confirmationEvent.record.schema, 'EC-ARCHAITECT-GITHUB-OWNER-REQUIREMENTS-CONFIRMATION-V1');
  assert.equal(confirmed.body.confirmationEvent.record.confirmationId, body.confirmationId);
  assert.equal(confirmed.body.confirmationEvent.record.projectId, identity.projectId);
  assert.equal(confirmed.body.confirmationEvent.record.requirementsDigest, published.registry.integrityDigest);
  assert.equal(confirmed.body.confirmationEvent.record.discoveryDigest, published.discovery.integrityDigest);
  assert.equal(confirmed.body.confirmationEvent.record.principalId, 'github:202');
  assert.equal(confirmed.body.confirmationEvent.record.role, 'OWNER');
  assert.equal(confirmed.body.confirmationEvent.record.assurance, 'GITHUB_OAUTH_USER');
  const replay = await owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': ownerSession.csrf } });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.idempotent, true);
  assert.equal(replay.body.confirmationEvent.eventId, confirmed.body.confirmationEvent.eventId);
  assert.equal(replay.body.authorizationSequence, confirmed.body.authorizationSequence);
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body, expectedDigest: '1'.repeat(64) }, headers: { 'x-ec-csrf': ownerSession.csrf } })).status, 409);
  const persisted = await new RequirementsStore(f.root, identity).read();
  assert.equal(persisted.requirements.every(item => item.status === 'accepted-for-planning'), true);
  assert.equal((await new GuidedProjectDiscoveryStore(f.root, identity).read()).sessions[0].requirementsDigest, persisted.integrityDigest);
  const authorization = await new AuthorizationRepository({ dataDirectory: f.root, operations }).transact(f.project.binding);
  assert.equal(confirmed.body.confirmationEvent.record.membershipSequence,
    authorization.view.state.githubMembers['github:202'].sequence);
  const confirmationEvents = authorization.view.events.filter(event => event.command.type === 'github-owner-requirements-confirmed-v1');
  assert.equal(confirmationEvents.length, 1);
  assert.equal(confirmationEvents[0].eventId, confirmed.body.confirmationEvent.eventId);
  assert.equal(authorization.view.state.githubRequirementsConfirmations[started.session.sessionId].confirmationId, body.confirmationId);
  assert.equal(authorization.view.events.filter(event => event.command.type === requirementsConfirmationEvent.type).length, 1);
  assert.equal(authorization.view.events.some(event => /execution-grant|grant-confirmation/.test(event.command.type)), false);
  const requirementRead = await owner.request(`/api/projects/${identity.projectId}/requirements`);
  assert.equal(requirementRead.status, 200);
  assert.equal(requirementRead.body.requirements.integrityDigest, persisted.integrityDigest);
  const discoveryRead = await owner.request(`/api/projects/${identity.projectId}/guided-discovery`);
  assert.equal(discoveryRead.status, 200);
  assert.equal(discoveryRead.body.requirementsConfirmationPolicy, 'GITHUB_OWNER');
  assert.equal(discoveryRead.body.session.status, 'CONFIRMED');
  const approvalModule = new URL('../../src/authorization/approval-lifecycle.mjs', import.meta.url).href;
  const authModule = new URL('../../src/authorization/authorization-repository.mjs', import.meta.url).href;
  const membershipModule = new URL('../../src/authorization/project-membership.mjs', import.meta.url).href;
  const script = `import {AuthorizationRepository} from ${JSON.stringify(authModule)};
import {approvalOperations} from ${JSON.stringify(approvalModule)};
import {membershipOperations} from ${JSON.stringify(membershipModule)};
const repository = new AuthorizationRepository({dataDirectory:${JSON.stringify(f.root)}, operations:{...membershipOperations,...approvalOperations}});
const result = await repository.transact(${JSON.stringify(f.project.binding)});
const event = result.view.events.find(item => item.command.type === 'github-owner-requirements-confirmed-v1');
console.log(JSON.stringify({eventId:event?.eventId, sequence:event?.sequence, record:event?.command.payload.record, approvalCount:result.view.events.filter(item => item.command.type === 'github-owner-plan-approved').length}));`;
  const fresh = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
  assert.equal(fresh.eventId, confirmed.body.confirmationEvent.eventId);
  assert.equal(fresh.record.confirmationId, body.confirmationId);
  assert.equal(fresh.record.requirementsDigest, published.registry.integrityDigest);
  assert.equal(fresh.approvalCount, 0);
});

test('SDLC-01B GitHub OWNER transition preserves EER and rejects unauthorized requests', async t => {
  const f = await fixture(t, { githubOwner: true });
  assert.equal((await browser(f).request(`/api/projects/${f.project.binding.projectId}/scan`, { method: 'POST' })).status, 200);
  const proposal = await publishEerProposal(f);
  const endpoint = `/api/projects/${proposal.identity.projectId}/requirements-initiatives/core-sdlc/transition-github`;
  const core = REVIEWED_CORE_REQUIREMENTS.map(item => ({
    requirementId: item.requirementId,
    classification: 'functional', text: `${item.title} — ${item.description}`, status: 'proposed',
    acceptanceCriteria: [...item.acceptanceCriteria], dependencies: [...item.dependencies],
    sourceReferences: ['objective:fixture', 'repository:fixture'],
    evidence: [{ reference: 'objective:fixture', kind: 'user-objective', status: 'CURRENT' },
      { reference: 'repository:fixture', kind: 'repository-source', status: 'CURRENT', digest: hash }],
  }));
  const body = { transitionId: '9858eb58-e8a3-4fa1-a622-cdf0948e094e',
    reason: 'Defer EER while Core SDLC is reviewed', requirements: core,
    objective: 'Review the Core SDLC journey',
    expectedRevision: proposal.published.registry.revision,
    expectedDigest: proposal.published.registry.integrityDigest,
    expectedDiscoveryRevision: proposal.published.discovery.revision,
    expectedDiscoveryDigest: proposal.published.discovery.integrityDigest };
  assert.equal((await browser(f).request(endpoint, { method: 'POST', body })).status, 401);
  const nonOwner = browser(f); assert.equal((await nonOwner.login({ id: 101 })).status, 303);
  const nonOwnerCsrf = (await nonOwner.request(sessionPath)).body.csrf;
  assert.equal((await nonOwner.request(endpoint, { method: 'POST', body,
    headers: { 'x-ec-csrf': nonOwnerCsrf } })).status, 403);
  const owner = browser(f); assert.equal((await owner.login({ id: 202 })).status, 303);
  const ownerSession = (await owner.request(sessionPath)).body;
  let csrf = ownerSession.csrf;
  const expiredClock = t.mock.method(Date, 'now', () => Date.parse(ownerSession.expiresAt));
  try { assert.equal((await owner.request(endpoint, { method: 'POST', body,
    headers: { 'x-ec-csrf': csrf } })).status, 401); }
  finally { expiredClock.mock.restore(); }
  assert.equal((await owner.login({ id: 202, code: 'owner-after-core-expiry' })).status, 303);
  csrf = (await owner.request(sessionPath)).body.csrf;
  assert.equal((await owner.request(endpoint, { method: 'POST', body })).status, 403);
  assert.equal((await owner.request(endpoint, { method: 'POST', body,
    headers: { 'x-ec-csrf': 'wrong' } })).status, 403);
  assert.equal((await owner.request(endpoint, { method: 'POST', body,
    headers: { origin: 'http://attacker.invalid', 'x-ec-csrf': csrf } })).status, 403);
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body, principalId: 'github:202' },
    headers: { 'x-ec-csrf': csrf } })).status, 400);
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body, expectedDigest: '0'.repeat(64) },
    headers: { 'x-ec-csrf': csrf } })).status, 409);
  assert.equal((await owner.request(`/api/projects/${f.foreign.binding.projectId}/requirements-initiatives/core-sdlc/transition-github`, {
    method: 'POST', body, headers: { 'x-ec-csrf': csrf } })).status, 409);
  const driftFile = path.join(f.project.binding.repositoryRoot, 'temporary-drift.mjs');
  await writeFile(driftFile, 'export const changed = true;\n');
  assert.equal((await owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': csrf } })).status, 409);
  await rm(driftFile);
  const confirmed = await owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': csrf } });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.deferralEvent.record.principalId, 'github:202');
  assert.equal(confirmed.body.coreStatus, 'PROPOSED');
  const replay = await owner.request(endpoint, { method: 'POST', body, headers: { 'x-ec-csrf': csrf } });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.deferralEvent.eventId, confirmed.body.deferralEvent.eventId);
  assert.equal((await owner.request(endpoint, { method: 'POST', body: { ...body, reason: 'Conflicting' },
    headers: { 'x-ec-csrf': csrf } })).status, 409);
  const registry = await new RequirementsStore(f.root, proposal.identity).read();
  const discovery = await new GuidedProjectDiscoveryStore(f.root, proposal.identity).read();
  assert.equal(registry.initiatives[0].requirementsDigest, proposal.published.registry.integrityDigest);
  assert.equal(discovery.sessions[1].requirementsDigest, registry.integrityDigest);
  const projection = await owner.request(`/api/projects/${proposal.identity.projectId}/workspace`);
  assert.equal(projection.status, 200, JSON.stringify(projection.body));
  assert.equal(projection.body.workspace.planning.requirementInitiatives.status, 'CURRENT');
  assert.equal(projection.body.workspace.planning.requirementInitiatives.deferral.eventId,
    confirmed.body.deferralEvent.eventId);
  assert.equal(projection.body.workspace.planning.requirementInitiatives.initiatives[0].requirements.length, 9);
  assert.equal(projection.body.workspace.planning.requirementInitiatives.initiatives[1].requirements.length, 12);
  const authority = (await f.repository.transact(f.project.binding)).view;
  assert.equal(authority.events.filter(event => event.command.type === requirementsDeferralEvent.type).length, 1);
  assert.equal(authority.events.some(event => /execution-grant/.test(event.command.type)), false);
});

test('SDLC-01B revoked OWNER cannot defer EER or publish Core', async t => {
  const f = await fixture(t, { githubOwner: true });
  assert.equal((await browser(f).request(`/api/projects/${f.project.binding.projectId}/scan`, { method: 'POST' })).status, 200);
  const proposal = await publishEerProposal(f);
  const owner = browser(f); assert.equal((await owner.login({ id: 202 })).status, 303);
  const csrf = (await owner.request(sessionPath)).body.csrf;
  await f.project.members.revokeGitHubMember(202);
  const core = REVIEWED_CORE_REQUIREMENTS.map(item => ({ requirementId: item.requirementId,
    classification: 'functional', text: `${item.title} — ${item.description}`, status: 'proposed',
    acceptanceCriteria: [...item.acceptanceCriteria], dependencies: [...item.dependencies],
    sourceReferences: ['objective:fixture', 'repository:fixture'],
    evidence: [{ reference: 'objective:fixture', kind: 'user-objective', status: 'CURRENT' },
      { reference: 'repository:fixture', kind: 'repository-source', status: 'CURRENT', digest: hash }] }));
  const body = { transitionId: 'c6a08a33-b301-4c19-8879-f1fe53cf4888',
    reason: 'Disposable deferral', requirements: core, objective: 'Review Core SDLC',
    expectedRevision: proposal.published.registry.revision, expectedDigest: proposal.published.registry.integrityDigest,
    expectedDiscoveryRevision: proposal.published.discovery.revision,
    expectedDiscoveryDigest: proposal.published.discovery.integrityDigest };
  const response = await owner.request(`/api/projects/${proposal.identity.projectId}/requirements-initiatives/core-sdlc/transition-github`, {
    method: 'POST', body, headers: { 'x-ec-csrf': csrf } });
  assert.equal(response.status, 403, JSON.stringify(response.body));
  assert.equal((await new RequirementsStore(f.root, proposal.identity).read()).integrityDigest,
    proposal.published.registry.integrityDigest);
  assert.equal((await f.repository.transact(f.project.binding)).view.events.filter(event => event.command.type === requirementsDeferralEvent.type).length, 0);
});

test('requirements confirmation interruption is reconciled from SA-01 in a fresh store process', async t => {
  for (const cut of ['after-prepared-publication', 'after-authority-publication', 'after-requirements-projection']) {
    await t.test(cut, async t => {
      const f = await fixture(t, { githubOwner: true });
      const proposal = await publishEerProposal(f);
      const session = createGitHubSessionIdentity(202, Date.now() + 60_000);
      const readAuthorization = () => f.repository.transact(f.project.binding);
      const requireSession = () => { if (!(Date.now() < session.expiresAt)) throw new Error('GITHUB_SESSION_REQUIRED'); };
      const authorizeConfirmation = ({ confirmation, requestId }) => f.repository.transact(f.project.binding, ({ current }) => {
        requireSession();
        const actor = resolveGitHubProjectApprover({ session, current, requiredRoles: ['OWNER'] });
        return { requestId, expectedSequence: current.sequence, type: requirementsConfirmationEvent.type,
          payload: { record: { ...confirmation, principalId: actor.principalId, role: actor.role,
            assurance: actor.assurance, membershipSequence: current.state.githubMembers[actor.principalId].sequence } } };
      }, { beforePublish: requireSession });
      const interrupted = new RequirementsStore(f.root, proposal.identity, {
        checkpoint: stage => { if (stage === cut) throw new Error('SIMULATED_PROCESS_INTERRUPTION'); },
      });
      await assert.rejects(interrupted.confirmWithDiscovery({ sessionId: proposal.started.session.sessionId,
        ...proposal.body, repositoryIdentity: f.project.binding.repositoryIdentity, authorizeConfirmation,
        readAuthorization, requireSession }), /SIMULATED_PROCESS_INTERRUPTION/);

      const requirementsModule = new URL('../../src/requirements-registry.mjs', import.meta.url).href;
      const discoveryModule = new URL('../../src/guided-project-discovery.mjs', import.meta.url).href;
      const authorizationModule = new URL('../../src/authorization/authorization-repository.mjs', import.meta.url).href;
      const operationsModule = new URL('../../src/authorization/approval-lifecycle.mjs', import.meta.url).href;
      const membershipModule = new URL('../../src/authorization/project-membership.mjs', import.meta.url).href;
      const grantModule = new URL('../../src/authorization/grant-confirmation.mjs', import.meta.url).href;
      const recoveryScript = `
        import { RequirementsStore } from ${JSON.stringify(requirementsModule)};
        import { GuidedProjectDiscoveryStore } from ${JSON.stringify(discoveryModule)};
        import { AuthorizationRepository } from ${JSON.stringify(authorizationModule)};
        import { approvalOperations } from ${JSON.stringify(operationsModule)};
        import { membershipOperations } from ${JSON.stringify(membershipModule)};
        import { grantConfirmationOperations } from ${JSON.stringify(grantModule)};
        const dataDirectory = ${JSON.stringify(f.root)};
        const identity = ${JSON.stringify(proposal.identity)};
        const binding = ${JSON.stringify(f.project.binding)};
        const repository = new AuthorizationRepository({ dataDirectory, operations: {
          ...membershipOperations, ...approvalOperations, ...grantConfirmationOperations
        } });
        const readAuthorization = () => repository.transact(binding);
        const requirements = new RequirementsStore(dataDirectory, identity);
        await requirements.recover({ readAuthorization });
        const registry = await requirements.read();
        const discovery = await new GuidedProjectDiscoveryStore(dataDirectory, identity).read();
        const authority = await readAuthorization();
        const events = authority.view.events.filter(event => event.command.type === ${JSON.stringify(requirementsConfirmationEvent.type)});
        console.log(JSON.stringify({ registry, discovery, events }));
      `;
      const recovered = JSON.parse(execFileSync(process.execPath,
        ['--input-type=module', '-e', recoveryScript], { encoding: 'utf8' }));
      const persisted = recovered.registry, discovery = recovered.discovery, events = recovered.events;
      if (cut === 'after-prepared-publication') {
        assert.equal(events.length, 0);
        assert.ok(persisted.requirements.every(item => item.status === 'proposed'));
        assert.equal(discovery.sessions[0].status, 'REQUIREMENTS_REVIEW');
      } else {
        assert.equal(events.length, 1);
        assert.ok(persisted.requirements.every(item => item.status === 'accepted-for-planning'));
        assert.equal(discovery.sessions[0].status, 'CONFIRMED');
        assert.equal(discovery.sessions[0].requirementsDigest, persisted.integrityDigest);
        assert.equal(discovery.sessions[0].confirmationId, proposal.body.confirmationId);
        assert.equal(events[0].command.payload.record.confirmedRequirementsDigest, persisted.integrityDigest);
      }
    });
  }
});

test('revoked GitHub OWNER cannot confirm and leaves proposed requirements and SA-01 history intact', async t => {
  const f = await fixture(t, { githubOwner: true });
  const proposal = await publishEerProposal(f);
  const membership = new ProjectMembershipRegistry({ repository: f.repository, ...f.project.binding });
  await membership.revokeGitHubMember(202);
  const owner = browser(f);
  assert.equal((await owner.login({ id: 202 })).status, 303);
  const session = (await owner.request(sessionPath)).body;
  const localAttempt = await owner.request(`/api/projects/${proposal.identity.projectId}/guided-discovery/${proposal.started.session.sessionId}/confirm`, {
    method: 'POST', body: { requirementsRevision: proposal.published.registry.revision,
      expectedRevision: proposal.published.discovery.revision } });
  assert.equal(localAttempt.status, 409);
  assert.equal(localAttempt.body.code, 'GITHUB_OWNER_CONFIRMATION_REQUIRED');
  const response = await owner.request(proposal.endpoint, { method: 'POST', body: proposal.body,
    headers: { 'x-ec-csrf': session.csrf } });
  assert.equal(response.status, 403);
  assert.equal(response.body.code, 'TRUSTED_CONTEXT_ROLE_REQUIRED');
  const requirements = await proposal.requirements.read();
  const discovery = await proposal.discovery.read();
  const authority = await f.repository.transact(f.project.binding);
  assert.ok(requirements.requirements.every(item => item.status === 'proposed'));
  assert.equal(discovery.sessions[0].status, 'REQUIREMENTS_REVIEW');
  assert.equal(authority.view.events.filter(event => event.command.type === requirementsConfirmationEvent.type).length, 0);
  assert.equal(authority.view.state.githubMembers['github:202'], undefined);
});

test('registered project read-back fails closed on a partial requirements confirmation projection', async t => {
  const f = await fixture(t, { githubOwner: true });
  const proposal = await publishEerProposal(f);
  const owner = browser(f);
  assert.equal((await owner.login({ id: 202 })).status, 303);
  const session = (await owner.request(sessionPath)).body;
  const confirmation = await owner.request(proposal.endpoint, { method: 'POST', body: proposal.body,
    headers: { 'x-ec-csrf': session.csrf } });
  assert.equal(confirmation.status, 201, JSON.stringify(confirmation.body));

  const registryPath = path.join(f.root, 'requirements', `${proposal.identity.projectId}.json`);
  const registry = JSON.parse(await readFile(registryPath, 'utf8'));
  registry.requirements[0].status = 'proposed';
  registry.integrityDigest = requirementsDigest(registry);
  await writeFile(registryPath, `${JSON.stringify(registry)}\n`);

  const readBack = await owner.request(`/api/projects/${proposal.identity.projectId}/requirements`);
  assert.equal(readBack.status, 500, JSON.stringify(readBack.body));
  const authority = await f.repository.transact(f.project.binding);
  assert.equal(authority.view.events.filter(event => event.command.type === requirementsConfirmationEvent.type).length, 1);
  assert.equal(registry.requirements.filter(item => item.status === 'accepted-for-planning').length, 8);
});

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function mockGitHub(redirectUri) {
  const codes = new Map();
  const credentials = new Map();
  const calls = [];
  const fetchImpl = async (endpoint, options) => {
    calls.push(endpoint);
    assert.equal(options.redirect, 'error');
    if (endpoint === 'https://github.com/login/oauth/access_token') {
      assert.equal(options.method, 'POST');
      assert.equal(options.body.get('client_secret'), clientSecret);
      assert.equal(options.body.get('redirect_uri'), redirectUri);
      const code = options.body.get('code');
      const record = codes.get(code);
      if (!record || record.pkce !== digest(options.body.get('code_verifier'))) {
        return Response.json({ error: 'incorrect_code_verifier' });
      }
      const token = `${accessToken}-${code}`;
      credentials.set(token, record);
      return Response.json({ access_token: token, scope: record.scope ?? '', token_type: 'bearer' });
    }
    assert.equal(endpoint, 'https://api.github.com/user');
    const record = credentials.get(options.headers.authorization.slice('Bearer '.length));
    if (record.invalidToken) return Response.json({ message: 'bad credentials' }, { status: 401 });
    return Response.json({ id: record.id, type: 'User', login: 'same-display-name' });
  };
  return { fetchImpl, calls, codes };
}

async function fixture(t, { githubOwner = false, serverRootMismatch = false } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ec-github-a1-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = new AuthorizationRepository({ dataDirectory: root, operations });
  const installationId = 'local-workspace';
  await repository.initialize({ kind: 'host', installationId }, async () => true);
  const projects = [];
  async function setup(projectId, role) {
    const repositoryPath = path.join(root, projectId);
    await mkdir(repositoryPath);
    const project = { id: projectId, name: projectId, repositoryPath };
    if (githubOwner && role) {
      execFileSync('git', ['init', '--quiet', repositoryPath]);
      execFileSync('git', ['-C', repositoryPath, 'remote', 'add', 'origin',
        'https://github.com/fixture-org/fixture-app.git']);
      project.repositoryIdentity = 'github:fixture-org/fixture-app';
    }
    const projectIdentity = await createProjectIdentity(project);
    const binding = { kind: 'project', installationId, projectId,
      repositoryRoot: repositoryPath, repositoryIdentity: project.repositoryIdentity ?? repositoryPath, projectIdentityDigest: projectIdentity.identityDigest };
    await repository.initialize(binding, async () => true);
    const members = new ProjectMembershipRegistry({ repository, ...binding });
    const owner = resolveLocalSessionIdentity({ sessionId: 'fixture-owner' });
    await members.setMember({ session: owner, role: 'OWNER' });
    if (role) await members.setGitHubMember({ userId: 101, role });
    const plans = new EngineeringPlanStore(root, projectIdentity);
    const plan = await plans.publish({
      objective: 'Review exact proposed intent',
      tasks: [{ id: 'task-one', objective: 'Fixture task', dependencies: [], acceptanceCriteria: ['Pass'],
        verificationRequirements: [], requiredApproval: true }],
      explicitExclusions: ['deployment'],
      authorizedImplementationScope: { files: ['src/feature.mjs'], tasks: ['task-one'], verificationCommands: ['node --check src/feature.mjs'] },
    });
    const approvals = new ApprovalLifecycle({ repository, membershipRegistry: members, projectIdentity, installationId, repositoryIdentity: binding.repositoryIdentity });
    await approvals.decide({ session: owner, plan, decision: 'APPROVED', explicitExclusions: ['deployment'] });
    projects.push(project);
    if (githubOwner && role) await members.bootstrapGitHubOwner({
      userId: 202, principalId: 'github:202', projectIdentityDigest: binding.projectIdentityDigest,
      canonicalRepositoryRoot: repositoryPath, repositoryIdentity: binding.repositoryIdentity,
      localOwnerIdentityDigest: owner.identityDigest, sessionIdentityDigest: hash,
      confirmedAt: new Date().toISOString(),
    });
    return { binding, members, plans, plan, owner };
  }
  const project = await setup(githubOwner ? '11111111-1111-4111-8111-111111111111' : 'project-one', 'APPROVER');
  const foreign = await setup(githubOwner ? '22222222-2222-4222-8222-222222222222' : 'project-two', null);
  await saveRegistry({ schema: 'EC-AIRCHITECT-PROJECT-REGISTRY-V1', projects }, root);
  const reservation = http.createServer();
  const port = await listen(reservation);
  await close(reservation);
  const origin = `http://127.0.0.1:${port}`;
  const redirectUri = origin + GITHUB_CALLBACK_PATH;
  const github = mockGitHub(redirectUri);
  const oauthDiagnostics = [];
  const server = createWorkspaceServer({ dataDirectory: root,
    ...(githubOwner ? { protectedInstallation: {
      dataDirectory: root, repositoryRoot: project.binding.repositoryRoot, repositoryIdentity: project.binding.repositoryIdentity,
      principalId: 'github:202', projectId: project.binding.projectId }, commissionProtection: true,
      ownerBootstrapTargetRoot: serverRootMismatch ? foreign.binding.repositoryRoot : project.binding.repositoryRoot } : {}), githubOAuth: {
    clientId: 'fixture-client', clientSecret, redirectUri, fetchImpl: github.fetchImpl,
    diagnosticSource: 'synthetic_test',
    onDiagnostic: event => oauthDiagnostics.push(event),
  } });
  await listen(server, port);
  t.after(() => close(server));
  return { root, project, foreign, origin, redirectUri, github, repository, oauthDiagnostics };
}

async function publishEerProposal(f) {
  const identity = await createProjectIdentity({ id: f.project.binding.projectId,
    name: f.project.binding.projectId, repositoryPath: f.project.binding.repositoryRoot });
  const requirements = new RequirementsStore(f.root, identity), discovery = new GuidedProjectDiscoveryStore(f.root, identity);
  const investigation = { projectId: identity.projectId, projectIdentityDigest: identity.identityDigest,
    canonicalRepositoryRoot: identity.repositoryRoot, scanAt: new Date().toISOString(), scanIdentity: hash };
  const started = await discovery.begin({ objective: 'Disposable external reconciliation', investigation,
    questions: [], expectedRevision: 0 });
  const original = await requirements.read(), guided = await discovery.read();
  const proposed = Array.from({ length: 9 }, (_, index) => ({ requirementId: `EER-R0${index + 1}`,
    classification: 'functional', text: `Disposable criterion ${index + 1}`, status: 'proposed',
    acceptanceCriteria: [`Verify ${index + 1}`], dependencies: index ? [`EER-R0${index}`] : [],
    sourceReferences: ['objective:fixture', 'repository:fixture'],
    evidence: [{ reference: 'objective:fixture', kind: 'user-objective', status: 'CURRENT' },
      { reference: 'repository:fixture', kind: 'repository-source', status: 'CURRENT', digest: hash }] }));
  const published = await requirements.reviseWithDiscovery({ sessionId: started.session.sessionId,
    requirements: proposed, expectedRevision: 0, expectedDigest: original.integrityDigest,
    expectedDiscoveryRevision: guided.revision, expectedDiscoveryDigest: guided.integrityDigest });
  const endpoint = `/api/projects/${identity.projectId}/guided-discovery/${started.session.sessionId}/confirm-github`;
  const body = { confirmationId: 'd5d3bf5b-f24d-47a8-87ad-833e90fba7ae',
    expectedRevision: published.registry.revision, expectedDigest: published.registry.integrityDigest,
    expectedDiscoveryRevision: published.discovery.revision, expectedDiscoveryDigest: published.discovery.integrityDigest };
  return { identity, requirements, discovery, started, published, endpoint, body };
}

function browser(f) {
  const cookies = new Map();
  async function request(endpoint, { method = 'GET', headers = {}, body } = {}) {
    const response = await fetch(f.origin + endpoint, { method, redirect: 'manual', headers: {
      ...(method === 'POST' ? { origin: f.origin } : {}),
      cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    }, body: body ? JSON.stringify(body) : undefined });
    for (const line of response.headers.getSetCookie()) {
      assert.match(line, /; HttpOnly; SameSite=Lax;/);
      const [name, value] = line.split(';')[0].split('=');
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    const raw = await response.text();
    assert.ok(!raw.includes(clientSecret) && !raw.includes(accessToken));
    return { status: response.status, headers: response.headers, body: raw ? JSON.parse(raw) : null };
  }
  async function start() {
    const response = await request(startPath, { method: 'POST' });
    assert.equal(response.status, 200);
    const query = new URL(response.body.authorizationUrl).searchParams;
    assert.equal(query.get('scope'), '');
    assert.equal(query.get('redirect_uri'), f.redirectUri);
    assert.equal(query.get('code_challenge_method'), 'S256');
    assert.match(query.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    return query;
  }
  async function startByBrowserNavigation() {
    const response = await request(startPath);
    assert.equal(response.status, 303);
    const url = new URL(response.headers.get('location'));
    assert.equal(url.origin, 'https://github.com');
    assert.equal(url.pathname, '/login/oauth/authorize');
    assert.equal(url.searchParams.get('redirect_uri'), f.redirectUri);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    return url.searchParams;
  }
  async function startWithTrackingParameter() {
    const response = await request(startPath + '?utm_source=chatgpt.com');
    assert.equal(response.status, 303);
    const url = new URL(response.headers.get('location'));
    assert.equal(url.origin, 'https://github.com');
    assert.equal(url.searchParams.get('redirect_uri'), f.redirectUri);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    return url.searchParams;
  }
  async function login({ code = 'first', id = 101, invalidToken, scope } = {}) {
    const query = await start();
    f.github.codes.set(code, { pkce: query.get('code_challenge'), id, invalidToken, scope });
    return request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({ state: query.get('state'), code }));
  }
  return { request, start, startByBrowserNavigation, startWithTrackingParameter, login };
}

function intent(project) {
  const root = project.binding.repositoryRoot;
  return {
    provider: { providerId: 'codex', qualificationId: 'qualification-one', qualificationDigest: hash, executableSha256: hash,
      version: 'fixture', platformProfileDigest: hash },
    repository: { repositoryIdentity: root, canonicalRoot: root, rootInstanceId: 'fixture-root',
      baselineHead: 'c'.repeat(40), sourceSnapshotDigest: hash },
    workspace: { workspaceId: 'workspace-one', workspaceIdentityDigest: hash, canonicalRoot: root,
      rootInstanceId: 'fixture-workspace', policyDigest: hash, cleanupReceiptId: 'receipt-one' },
    plan: { planId: project.plan.planId, revision: project.plan.planRevision, planDigest: project.plan.planDigest },
    request: { requestId: 'request-one', requestDigest: hash, workflowId: 'workflow-one', taskId: 'task-one',
      taskIdentityDigest: hash, taskSpecDigest: hash, scheduleId: 'schedule-one' },
    filesystem: { readPaths: ['README.md'], writePaths: ['src/feature.mjs'], excludedPaths: ['secrets'], runtimeReadProfileDigest: hash },
    network: { toolMode: 'DENY', toolAllowlist: [], modelAllowlist: [{ scheme: 'https', host: 'api.example.org', port: 443 }], transportProfileDigest: hash },
    operations: { allowedCommands: [], promptDigest: hash },
    limits: { wallMs: 1200, cpuMs: 800, memoryBytes: 1048576, maxProcesses: 2, maxOutputBytes: 4096,
      maxWriteBytes: 4096, maxProviderCostMinor: 10, costCurrency: 'USD' },
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
}

test('OAuth requires exact callback, state and PKCE before trusting GitHub /user', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const navigationQuery = await b.startByBrowserNavigation();
  assert.ok(navigationQuery.get('state'));
  assert.ok((await b.startWithTrackingParameter()).get('state'));
  const query = await b.start();
  const state = query.get('state');
  assert.throws(() => createGitHubOAuth({ clientId: 'fixture', clientSecret, redirectUri: f.redirectUri + '/' }), /REDIRECT_CONFIGURATION_INVALID/);
  assert.equal((await b.request(GITHUB_CALLBACK_PATH + '?state=invalid&code=abc')).status, 400);
  assert.equal(f.oauthDiagnostics.at(-1).stage, 'state_validation');
  assert.equal(f.oauthDiagnostics.at(-1).category, 'mismatch');
  const mismatch = f.oauthDiagnostics.at(-1).correlationId;
  const mismatchResult = await b.request(`/api/auth/github/diagnostics/events?correlationId=${mismatch}`);
  assert.ok(mismatchResult.body.events.some(event => event.stage === 'state_validation' && event.outcomeCategory === 'mismatch'));
  for (const secret of [clientSecret, accessToken, 'wrong-pkce', 'fixture-client']) {
    assert.ok(!JSON.stringify(f.oauthDiagnostics).includes(secret));
  }
  assert.equal((await b.request(GITHUB_CALLBACK_PATH + `?state=${state}&state=${state}&code=abc`)).status, 400);
  const wrongHost = await new Promise((resolve, reject) => {
    http.get(f.origin + GITHUB_CALLBACK_PATH + `?state=${state}&code=abc`,
      { headers: { host: 'localhost:4173' } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await b.request(GITHUB_CALLBACK_PATH + `/unexpected?state=${state}&code=abc`)).status, 404);
  assert.equal(f.github.calls.length, 0);
  f.github.codes.set('wrong-pkce', { pkce: digest('wrong-verifier'), id: 101 });
  const badPkce = await b.request(GITHUB_CALLBACK_PATH + `?state=${state}&code=wrong-pkce`);
  assert.equal(badPkce.status, 401);
  const badPkceEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${badPkce.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(badPkceEvents.body.events.some(event => event.stage === 'token_response_validation' && event.outcomeCategory === 'invalid'));
  assert.equal((await b.request(GITHUB_CALLBACK_PATH + `?state=${state}&code=wrong-pkce`)).status, 400);
  assert.equal((await b.login({ code: 'invalid-token', invalidToken: true })).status, 401);
  assert.equal((await b.login({ code: 'excess-scope', scope: 'repo' })).status, 401);
  assert.equal((await b.login({ code: 'not-numeric', id: '101' })).status, 401);
  assert.equal((await b.login()).status, 303);
  const flowStatus = await b.request('/api/auth/github/diagnostics');
  assert.equal(flowStatus.status, 200);
  assert.equal(flowStatus.body.flow.exists, false);
  const info = (await b.request(sessionPath)).body;
  assert.equal(info.principalId, 'github:101');
  assert.equal(info.assurance, 'GITHUB_OAUTH_USER');
  assert.equal((await b.login({ code: 'other-account', id: 202 })).status, 409);
  assert.ok(f.oauthDiagnostics.some(event => event.stage === 'session_establishment' && event.category === 'existing_session_mismatch'));
  assert.equal((await b.request(sessionPath)).body.principalId, 'github:101');
  assert.equal((await b.request('/api/auth/github/logout', { method: 'POST',
    headers: { 'x-ec-csrf': info.csrf } })).status, 200);
  assert.equal((await b.request(sessionPath)).body.authenticated, false);
  assert.equal((await b.login({ code: 'after-logout', id: 202 })).status, 303);
  assert.equal((await b.request(sessionPath)).body.principalId, 'github:202');
});

test('session route accepts one utm_source parameter and rejects unknown or duplicate query parameters', async t => {
  const f = await fixture(t);
  const b = browser(f);
  assert.equal((await b.login()).status, 303);

  const clean = await b.request(sessionPath);
  assert.equal(clean.status, 200);
  assert.equal(clean.body.authenticated, true);
  assert.equal(clean.body.principalId, 'github:101');

  const tracked = await b.request(sessionPath + '?utm_source=chatgpt.com');
  assert.equal(tracked.status, 200);
  assert.deepEqual(tracked.body, clean.body);

  const unknown = await b.request(sessionPath + '?unknown=1');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, 'NOT_FOUND');

  const mixed = await b.request(sessionPath + '?utm_source=chatgpt.com&unknown=1');
  assert.equal(mixed.status, 404);
  assert.equal(mixed.body.error, 'NOT_FOUND');

  const duplicateTracking = await b.request(sessionPath + '?utm_source=one&utm_source=two');
  assert.equal(duplicateTracking.status, 404);
  assert.equal(duplicateTracking.body.error, 'NOT_FOUND');
});

test('retained OAuth diagnostics are correlated, bounded, loopback-only and secret-free', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const query = await b.start();
  const failed = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({
    state: 'deliberately-wrong-state', code: 'diagnostic-code',
  }));
  assert.equal(failed.status, 400);
  assert.deepEqual(failed.body, { code: 'GITHUB_OAUTH_CALLBACK_INVALID' });
  const correlationId = failed.headers.get('x-ec-oauth-diagnostic-id');
  assert.match(correlationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(query.get('state'));
  const retained = await b.request(`/api/auth/github/diagnostics/events?correlationId=${correlationId}`);
  assert.equal(retained.status, 200);
  assert.equal(retained.body.available, true);
  assert.ok(retained.body.events.some(event => event.stage === 'state_validation' && event.outcomeCategory === 'mismatch'));
  const permitted = new Set(['correlationId', 'timestamp', 'stage', 'outcomeCategory', 'httpStatus',
    'flowExists', 'expired', 'statePresent', 'codePresent', 'flowCookiePresent', 'stateDuplicate', 'codeDuplicate',
    'unexpectedParameterPresent', 'providerErrorPresent', 'issPresent', 'issCount', 'issuerMatch']);
  for (const event of retained.body.events) {
    assert.deepEqual(Object.keys(event).filter(key => !permitted.has(key)), []);
    assert.equal(event.correlationId, correlationId);
    assert.ok(Number.isFinite(Date.parse(event.timestamp)));
  }
  const serialized = JSON.stringify(retained.body);
  for (const secret of [clientSecret, accessToken, 'deliberately-wrong-state', 'diagnostic-code', query.get('state')]) {
    assert.ok(!serialized.includes(secret));
  }
  const unknown = await b.request('/api/auth/github/diagnostics/events?correlationId=123e4567-e89b-42d3-a456-426614174000');
  assert.deepEqual(unknown.body, { available: false, reason: 'UNKNOWN_OR_EXPIRED' });
  const malformed = await b.request('/api/auth/github/diagnostics/events?correlationId=not-a-uuid');
  assert.equal(malformed.status, 400);

  const offHost = await new Promise((resolve, reject) => {
    const port = new URL(f.origin).port;
    http.get(f.origin + `/api/auth/github/diagnostics/events?correlationId=${correlationId}`,
      { headers: { host: `localhost:${port}` } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
  });
  assert.equal(offHost, 403);
});

test('callback diagnostics retain missing-state and missing-flow-cookie outcomes', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const query = await b.start();
  const missingState = await b.request(GITHUB_CALLBACK_PATH + '?code=synthetic-code');
  assert.equal(missingState.status, 400);
  const missingStateEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${missingState.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(missingStateEvents.body.events.some(event => event.stage === 'callback_parameter_validation' &&
    event.outcomeCategory === 'invalid_shape' && event.statePresent === false && event.codePresent === true));
  assert.ok(missingStateEvents.body.events.some(event => event.stage === 'state_parameter_presence' && event.outcomeCategory === 'missing'));

  const missingCode = await b.request(GITHUB_CALLBACK_PATH + `?state=${encodeURIComponent(query.get('state'))}`);
  const missingCodeEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${missingCode.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(missingCodeEvents.body.events.some(event => event.stage === 'authorization_code_presence' && event.outcomeCategory === 'missing'));

  const duplicateState = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams([
    ['state', query.get('state')], ['state', query.get('state')], ['code', 'fixture-code'],
  ]));
  const duplicateStateEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${duplicateState.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(duplicateStateEvents.body.events.some(event => event.stage === 'state_parameter_presence' &&
    event.outcomeCategory === 'duplicate' && event.stateDuplicate === true));

  const duplicateCode = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams([
    ['state', query.get('state')], ['code', 'fixture-code'], ['code', 'fixture-code'],
  ]));
  const duplicateCodeEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${duplicateCode.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(duplicateCodeEvents.body.events.some(event => event.stage === 'authorization_code_presence' &&
    event.outcomeCategory === 'duplicate' && event.codeDuplicate === true));

  const unexpected = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({
    state: query.get('state'), code: 'fixture-code', tracking: 'not-retained',
  }));
  const unexpectedEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${unexpected.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(unexpectedEvents.body.events.some(event => event.stage === 'callback_parameter_validation' &&
    event.outcomeCategory === 'unexpected_parameter_present' && event.unexpectedParameterPresent === true));
  assert.ok(!JSON.stringify(unexpectedEvents.body).includes('tracking'));

  const noCookieBrowser = browser(f);
  const noCookie = await noCookieBrowser.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({ state: 'synthetic-state', code: 'synthetic-code' }));
  assert.equal(noCookie.status, 400);
  const noCookieEvents = await noCookieBrowser.request(`/api/auth/github/diagnostics/events?correlationId=${noCookie.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(noCookieEvents.body.events.some(event => event.stage === 'flow_cookie_presence' &&
    event.outcomeCategory === 'missing' && event.flowExists === false), JSON.stringify(noCookieEvents.body));
  const unknownCookieBrowser = browser(f);
  const unknownCookie = await unknownCookieBrowser.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({ state: 'synthetic-state', code: 'synthetic-code' }),
    { headers: { cookie: `ec_github_oauth=${'A'.repeat(43)}` } });
  assert.equal(unknownCookie.status, 400);
  const unknownEvents = await unknownCookieBrowser.request(`/api/auth/github/diagnostics/events?correlationId=${unknownCookie.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(unknownEvents.body.events.some(event => event.stage === 'flow_record_lookup' && event.outcomeCategory === 'unknown'));
  assert.ok(query.get('state'));
});

test('temporary callback parameter diagnostics retain names and counts only for synthetic fixture requests', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const query = await b.start();
  const callback = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams([
    ['state', query.get('state')], ['code', 'fixture-code'], ['trace_mode', 'sensitive-value'], ['trace_mode', 'another-value'],
  ]));
  assert.equal(callback.status, 400);
  const correlationId = callback.headers.get('x-ec-oauth-diagnostic-id');
  const path = `/api/auth/github/diagnostics/callback-parameters?correlationId=${correlationId}`;
  const result = await b.request(path);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(result.body, {
    available: true,
    correlationId,
    timestamp: result.body.timestamp,
    source: 'synthetic_test',
    browserNavigationIndicated: false,
    parameterNames: [{ name: 'state', count: 1 }, { name: 'code', count: 1 }, { name: 'trace_mode', count: 2 }],
    omittedDistinctNames: 0,
  });
  assert.ok(Number.isFinite(Date.parse(result.body.timestamp)));
  const serialized = JSON.stringify(result.body);
  for (const value of [query.get('state'), 'fixture-code', 'sensitive-value', 'another-value', clientSecret, accessToken]) {
    assert.ok(!serialized.includes(value));
  }
  const strictEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${correlationId}`);
  assert.ok(strictEvents.body.events.some(event => event.stage === 'callback_parameter_validation' &&
    event.outcomeCategory === 'unexpected_parameter_present'));
  assert.deepEqual((await b.request('/api/auth/github/diagnostics/callback-parameters?correlationId=123e4567-e89b-42d3-a456-426614174000')).body,
    { available: false, reason: 'UNKNOWN_OR_EXPIRED' });
});

test('callback parameter diagnostics expire after five minutes and distinguish browser-navigation indicators', async () => {
  let clock = 1_800_000_000_000;
  const redirectUri = 'http://127.0.0.1:4173' + GITHUB_CALLBACK_PATH;
  const oauth = createGitHubOAuth({ clientId: 'fixture', clientSecret, redirectUri, now: () => clock });
  const correlationId = '123e4567-e89b-42d3-a456-426614174000';
  oauth.recordCallbackParameterNames(correlationId, ['code', 'state', 'code'], 'browser_navigation_indicated');
  assert.deepEqual(oauth.callbackParameterDiagnostics(correlationId), {
    available: true, correlationId, timestamp: new Date(clock).toISOString(), source: 'browser_navigation_indicated',
    browserNavigationIndicated: true,
    parameterNames: [{ name: 'code', count: 2 }, { name: 'state', count: 1 }], omittedDistinctNames: 0,
  });
  clock += 5 * 60_000 + 1;
  assert.deepEqual(oauth.callbackParameterDiagnostics(correlationId), { available: false, reason: 'UNKNOWN_OR_EXPIRED' });
});

test('GitHub callback accepts percent-encoded names and equivalent values after URL parsing', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const query = await b.start();
  const code = 'fixture-code';
  f.github.codes.set(code, { pkce: query.get('code_challenge'), id: 101 });
  const state = query.get('state');
  const encodedState = `%${state.charCodeAt(0).toString(16).padStart(2, '0')}${encodeURIComponent(state.slice(1))}`;
  const response = await b.request(`${GITHUB_CALLBACK_PATH}?st%61te=${encodedState}&c%6fde=%66ixture-code`);
  assert.equal(response.status, 303);
  const events = await b.request(`/api/auth/github/diagnostics/events?correlationId=${response.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(events.body.events.some(event => event.stage === 'callback_parameter_validation' &&
    event.outcomeCategory === 'valid_shape' && event.statePresent && event.codePresent && !event.unexpectedParameterPresent));
  assert.equal((await b.request(sessionPath)).body.principalId, 'github:101');
});

test('GitHub OAuth callback accepts absent or exactly pinned iss and rejects invalid issuer shapes before token exchange', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const noIssuer = await b.login({ code: 'no-issuer', id: 101 });
  assert.equal(noIssuer.status, 303);
  assert.equal((await b.request(sessionPath)).body.principalId, 'github:101');

  const exactQuery = await b.start();
  f.github.codes.set('exact-issuer', { pkce: exactQuery.get('code_challenge'), id: 101 });
  const exact = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({
    state: exactQuery.get('state'), code: 'exact-issuer', iss: 'https://github.com/login/oauth',
  }));
  assert.equal(exact.status, 303);
  assert.equal((await b.request(sessionPath)).body.principalId, 'github:101');

  for (const [label, issuers, expectedOutcome] of [
    ['mismatch', ['https://attacker.example/login/oauth'], 'mismatch'],
    ['duplicate', ['https://github.com/login/oauth', 'https://github.com/login/oauth'], 'duplicate'],
    ['empty', [''], 'empty'],
  ]) {
    const isolated = browser(f);
    const query = await isolated.start();
    const params = new URLSearchParams([['state', query.get('state')], ['code', `invalid-issuer-${label}`],
      ...issuers.map(value => ['iss', value])]);
    const response = await isolated.request(GITHUB_CALLBACK_PATH + '?' + params);
    assert.equal(response.status, 400, label);
    assert.equal((await isolated.request(sessionPath)).body.authenticated, false, label);
    const correlationId = response.headers.get('x-ec-oauth-diagnostic-id');
    const events = await isolated.request(`/api/auth/github/diagnostics/events?correlationId=${correlationId}`);
    const issuerEvent = events.body.events.find(event => event.stage === 'issuer_parameter_validation' && event.outcomeCategory === expectedOutcome);
    assert.ok(issuerEvent, label);
    assert.equal(issuerEvent.issPresent, true);
    assert.equal(issuerEvent.issCount, issuers.length);
    assert.equal(issuerEvent.issuerMatch, false);
    assert.ok(!JSON.stringify(events.body).includes('attacker.example'));
    assert.ok(!JSON.stringify(events.body).includes('https://github.com/login/oauth'));
  }
  assert.equal(f.github.calls.length, 4, 'only the two valid callbacks may reach GitHub token/user endpoints');
});

test('valid pinned issuer does not weaken state validation and successful issuer callback replay is rejected', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const query = await b.start();
  f.github.codes.set('issuer-bound-code', { pkce: query.get('code_challenge'), id: 101 });
  const badState = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({
    state: 'wrong-state', code: 'issuer-bound-code', iss: 'https://github.com/login/oauth',
  }));
  assert.equal(badState.status, 400);
  assert.equal(f.github.calls.length, 0);
  assert.equal((await b.request(sessionPath)).body.authenticated, false);

  const query2 = await b.start();
  f.github.codes.set('issuer-replay-code', { pkce: query2.get('code_challenge'), id: 101 });
  const callbackPath = GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({
    state: query2.get('state'), code: 'issuer-replay-code', iss: 'https://github.com/login/oauth',
  });
  const success = await b.request(callbackPath);
  assert.equal(success.status, 303);
  const callsAfterSuccess = f.github.calls.length;
  const replay = await b.request(callbackPath);
  assert.equal(replay.status, 400);
  assert.equal(f.github.calls.length, callsAfterSuccess, 'replay must not reach GitHub');
  assert.equal((await b.request(sessionPath)).body.principalId, 'github:101');
});

test('GitHub denial callback is recognized, state-validated, consumed and never establishes a session', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const query = await b.start();
  const denied = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({
    state: query.get('state'), error: 'access_denied', error_description: 'synthetic private detail',
    error_uri: 'https://example.invalid/synthetic',
  }));
  assert.equal(denied.status, 400);
  assert.deepEqual(denied.body, { code: 'GITHUB_OAUTH_CALLBACK_INVALID' });
  const events = await b.request(`/api/auth/github/diagnostics/events?correlationId=${denied.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(events.body.events.some(event => event.stage === 'callback_parameter_validation' &&
    event.outcomeCategory === 'provider_error_shape_valid'));
  assert.ok(events.body.events.some(event => event.stage === 'state_validation' && event.outcomeCategory === 'matched'));
  assert.ok(events.body.events.some(event => event.stage === 'provider_authorization_result' && event.outcomeCategory === 'access_denied'));
  assert.ok(!JSON.stringify(events.body).includes('synthetic private detail'));
  assert.ok(!JSON.stringify(events.body).includes('example.invalid'));
  assert.equal(f.github.calls.length, 0);
  assert.equal((await b.request(sessionPath)).body.authenticated, false);
  const replay = await b.request(GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({ state: query.get('state'), error: 'access_denied' }));
  assert.equal(replay.status, 400);
  const replayEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${replay.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(replayEvents.body.events.some(event => event.stage === 'flow_record_lookup' && event.outcomeCategory === 'unknown'));
});

test('empty values and malformed callback paths fail closed with sanitized outcomes', async t => {
  const f = await fixture(t);
  const b = browser(f);
  await b.start();
  const empty = await b.request(GITHUB_CALLBACK_PATH + '?state=&code=');
  assert.equal(empty.status, 400);
  const events = await b.request(`/api/auth/github/diagnostics/events?correlationId=${empty.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(events.body.events.some(event => event.stage === 'state_parameter_presence' && event.outcomeCategory === 'missing'));
  assert.ok(events.body.events.some(event => event.stage === 'authorization_code_presence' && event.outcomeCategory === 'missing'));
  const malformedPath = await b.request(`${GITHUB_CALLBACK_PATH}%2f?state=x&code=y`);
  assert.equal(malformedPath.status, 404);
});

test('successful callback events remain available and a replay is rejected', async t => {
  const f = await fixture(t);
  const b = browser(f);
  const query = await b.start();
  const code = 'retained-success-code';
  f.github.codes.set(code, { pkce: query.get('code_challenge'), id: 101 });
  const callback = GITHUB_CALLBACK_PATH + '?' + new URLSearchParams({ state: query.get('state'), code });
  const success = await b.request(callback);
  assert.equal(success.status, 303);
  const correlationId = success.headers.get('x-ec-oauth-diagnostic-id');
  const events = await b.request(`/api/auth/github/diagnostics/events?correlationId=${correlationId}`);
  assert.ok(events.body.events.some(event => event.stage === 'session_establishment' && event.outcomeCategory === 'established'));
  const callsBeforeReplay = f.github.calls.length;
  const replay = await b.request(callback);
  assert.equal(replay.status, 400);
  assert.equal(f.github.calls.length, callsBeforeReplay);
  const replayEvents = await b.request(`/api/auth/github/diagnostics/events?correlationId=${replay.headers.get('x-ec-oauth-diagnostic-id')}`);
  assert.ok(replayEvents.body.events.some(event => event.stage === 'flow_cookie_presence' && event.outcomeCategory === 'missing'), JSON.stringify(replayEvents.body));
});

test('separate login flows receive distinct diagnostic correlation IDs', () => {
  const events = [];
  const oauth = createGitHubOAuth({ clientId: 'fixture', clientSecret,
    redirectUri: 'http://127.0.0.1:4173' + GITHUB_CALLBACK_PATH, onDiagnostic: event => events.push(event) });
  oauth.start(undefined, undefined);
  oauth.start(undefined, undefined);
  const attempts = events.filter(event => event.stage === 'authentication_attempt');
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0].correlationId, attempts[1].correlationId);
  for (const attempt of attempts) assert.equal(oauth.diagnosticEvents(attempt.correlationId).events.length, 1);
});

test('OAuth diagnostic ring buffer evicts oldest events and expires retained evidence', () => {
  let clock = 1_800_000_000_000;
  const oauth = createGitHubOAuth({ clientId: 'fixture', clientSecret, redirectUri: 'http://127.0.0.1:4173' + GITHUB_CALLBACK_PATH,
    now: () => clock, onDiagnostic: () => {} });
  const correlationId = '123e4567-e89b-42d3-a456-426614174000';
  for (let index = 0; index < 300; index++) {
    oauth.recordDiagnostic(correlationId, `stage-${index}`, 'recorded', 400,
      { remainingMs: 99, arbitrarySecret: clientSecret });
  }
  const retained = oauth.diagnosticEvents(correlationId);
  assert.equal(retained.available, true);
  assert.equal(retained.events.length, 256);
  assert.equal(retained.events[0].stage, 'stage-44');
  assert.equal(retained.events.at(-1).stage, 'stage-299');
  assert.ok(!JSON.stringify(retained).includes(clientSecret));
  clock += 15 * 60_000 + 1;
  assert.deepEqual(oauth.diagnosticEvents(correlationId), { available: false, reason: 'UNKNOWN_OR_EXPIRED' });
});

test('expired OAuth flow is retained as a sanitized expiry event', async () => {
  let clock = 1_800_000_000_000;
  const oauthEvents = [];
  const redirectUri = 'http://127.0.0.1:4173' + GITHUB_CALLBACK_PATH;
  const oauth = createGitHubOAuth({ clientId: 'fixture', clientSecret, redirectUri, now: () => clock,
    onDiagnostic: event => oauthEvents.push(event) });
  const flow = oauth.start(undefined, undefined);
  const state = new URL(flow.authorizationUrl).searchParams.get('state');
  clock += 5 * 60_000 + 1;
  await assert.rejects(oauth.finish({ flowCookie: flow.cookie, callbackUri: redirectUri, state, code: 'valid-shape-code' }),
    /GITHUB_OAUTH_CALLBACK_INVALID/);
  const correlationId = oauthEvents[0].correlationId;
  assert.equal(oauth.diagnosticEvents(correlationId).events.at(-1).stage, 'flow_expiry');
  assert.equal(oauth.diagnosticEvents(correlationId).events.at(-1).outcomeCategory, 'expired');
});

test('OAuth diagnostic events endpoint rejects a non-loopback request source', async () => {
  const redirectUri = 'http://127.0.0.1:4173' + GITHUB_CALLBACK_PATH;
  const handle = createGitHubIdentityRoutes({ configuration: { clientId: 'fixture', clientSecret, redirectUri },
    readJson: async () => ({}), sendJson: (_response, status, body) => { captured.status = status; captured.body = body; },
    projectContext: async () => null });
  const captured = {};
  const request = { url: '/api/auth/github/diagnostics/events?correlationId=123e4567-e89b-42d3-a456-426614174000',
    method: 'GET', headers: { host: '127.0.0.1:4173' }, socket: { remoteAddress: '192.0.2.9' } };
  const response = { setHeader() {} };
  assert.equal(await handle(request, response, new URL(request.url, redirectUri)), true);
  assert.equal(captured.status, 403);
  assert.equal(captured.body.code, 'GITHUB_REQUEST_TARGET_INVALID');
});

test('HTTP confirmation binds the exact intent, rejects forged authority and consumes once under contention', async t => {
  const f = await fixture(t);
  const b = browser(f);
  assert.equal((await b.login()).status, 303);
  const info = (await b.request(sessionPath)).body;
  const headers = { 'x-ec-csrf': info.csrf };
  const candidate = intent(f.project);
  const start = id => options => b.request(challengePath(id), { method: 'POST', headers, body: { intent: candidate }, ...options });
  assert.equal((await start('project-one')({ headers: {} })).status, 403);
  assert.equal((await start('project-one')({ headers: { ...headers, origin: 'http://127.0.0.1:1' } })).status, 403);
  assert.equal((await start('project-one')({ body: { intent: candidate, role: 'OWNER', userId: 101 } })).status, 400);
  assert.equal((await start('project-one')({ body: { intent: { ...candidate, repository: {
    ...candidate.repository, canonicalRoot: f.foreign.binding.repositoryRoot,
  } } } })).body.code, 'GRANT_REPOSITORY_MISMATCH');
  assert.equal((await start('project-two')({ body: { intent: intent(f.foreign) } })).status, 403);
  const other = browser(f);
  assert.equal((await other.login({ code: 'substitute', id: 202 })).status, 303);
  const otherInfo = (await other.request(sessionPath)).body;
  assert.equal((await other.request(challengePath('project-one'), { method: 'POST',
    headers: { 'x-ec-csrf': otherInfo.csrf }, body: { intent: candidate } })).status, 403);

  const begun = await start('project-one')();
  assert.equal(begun.status, 201);
  const { challenge, intentDigest } = begun.body;
  assert.equal(authorizationDigest(begun.body.intent), intentDigest);
  assert.equal(begun.body.intent.approver.role, 'APPROVER');
  assert.equal(begun.body.intent.plan.planDigest, f.project.plan.planDigest);
  const review = { challenge, confirm: true, intent: candidate };
  const post = body => b.request(confirmPath('project-one'), { method: 'POST', headers, body });
  assert.equal((await post({ ...review, confirm: false })).status, 400);
  for (const field of ['workspace', 'network', 'limits']) {
    const changed = structuredClone(review);
    if (field === 'workspace') changed.intent.workspace.workspaceId = 'replacement';
    if (field === 'network') changed.intent.network.modelAllowlist[0].port = 8443;
    if (field === 'limits') changed.intent.limits.wallMs++;
    assert.equal((await post(changed)).body.code, 'GRANT_INTENT_CHANGED');
  }

  const second = browser(f);
  assert.equal((await second.login({ code: 'same-account-new-session' })).status, 303);
  const secondInfo = (await second.request(sessionPath)).body;
  assert.equal((await second.request(confirmPath('project-one'), { method: 'POST',
    headers: { 'x-ec-csrf': secondInfo.csrf }, body: review })).status, 409);
  const responses = await Promise.all([post(review), post(review)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  assert.equal((await post(review)).body.code, 'GRANT_CHALLENGE_ALREADY_USED');
  const { view } = await f.repository.transact(f.project.binding);
  const confirmations = Object.values(view.state.grantConfirmations);
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].intentDigest, intentDigest);
  assert.equal(view.events.filter(event => event.command.type === 'grant-challenge-confirm').length, 1);
  for (const value of [challenge, clientSecret, accessToken, info.csrf]) assert.ok(!JSON.stringify(view).includes(value));
});

test('membership revocation, approval revocation, and expiry invalidate existing challenges', async t => {
  const f = await fixture(t);
  const session = createGitHubSessionIdentity(101, Date.now() + 600_000);
  const service = new GrantConfirmation({ repository: f.repository, ...f.project });
  const payload = { intent: intent(f.project), session, isSessionCurrent: () => true };
  const first = await service.begin(payload);
  await f.project.members.revokeGitHubMember(101);
  await assert.rejects(service.confirm({ ...payload, challenge: first.challenge }), /TRUSTED_CONTEXT_ROLE_REQUIRED/);
  await f.project.members.setGitHubMember({ userId: 101, role: 'APPROVER' });
  await assert.rejects(service.confirm({ ...payload, challenge: first.challenge }), /GRANT_INTENT_CHANGED/);
  const second = await service.begin(payload);
  const dateNow = Date.now;
  const now = t.mock.method(Date, 'now', () => Date.parse(second.expiresAt));
  await assert.rejects(service.confirm({ ...payload, challenge: second.challenge }), /GRANT_CHALLENGE_EXPIRED/);
  now.mock.restore();
  assert.equal(Date.now, dateNow);
  const { view } = await f.repository.transact(f.project.binding);
  const approved = Object.values(view.state.approvals)[0];
  const lifecycle = new ApprovalLifecycle({
    repository: f.repository, membershipRegistry: f.project.members, installationId: 'local-workspace',
    projectIdentity: await createProjectIdentity({ id: 'project-one', repositoryPath: f.project.binding.repositoryRoot }),
  });
  await lifecycle.revoke({ session: f.project.owner, approvalId: approved.approvalId });
  await assert.rejects(service.confirm({ ...payload, challenge: second.challenge }), /GRANT_PLAN_APPROVAL_REQUIRED/);
});

test('a superseded plan rejects confirmation and legacy membership replay retains A1 audit state', async t => {
  const f = await fixture(t);
  const payload = {
    intent: intent(f.project), session: createGitHubSessionIdentity(101, Date.now() + 600_000),
    isSessionCurrent: () => true,
  };
  const service = new GrantConfirmation({ repository: f.repository, ...f.project });
  const confirmed = await service.begin(payload);
  await service.confirm({ ...payload, challenge: confirmed.challenge });
  const pending = await service.begin(payload);
  await f.project.plans.publish({
    ...f.project.plan, objective: 'Superseded the original',
  });
  await assert.rejects(service.confirm({ ...payload, challenge: pending.challenge }), /GRANT_PLAN_UNAVAILABLE/);
  await f.project.members.setMember({ session: resolveLocalSessionIdentity({ sessionId: 'legacy-reader' }), role: 'READER' });
  const repository = new AuthorizationRepository({ dataDirectory: f.root, operations });
  const { view } = await repository.transact(f.project.binding);
  assert.equal(view.state.githubMembers['github:101'].role, 'APPROVER');
  assert.equal(Object.values(view.state.approvals).filter(item => item.status === 'ACTIVE').length, 1);
  assert.equal(view.state.history.length, 1);
  assert.equal(Object.values(view.state.grantConfirmations).find(item => item.confirmationId === confirmed.confirmationId).intentDigest,
    confirmed.intentDigest);
  assert.equal(view.events.filter(event => event.command.type === 'grant-challenge-confirm').length, 1);
});

test('interrupted confirmation preserves exact durable outcome across repository restart', async t => {
  const f = await fixture(t);
  const session = createGitHubSessionIdentity(101, Date.now() + 600_000);
  const payload = { intent: intent(f.project), session, isSessionCurrent: () => true };
  const ready = new GrantConfirmation({ repository: f.repository, ...f.project });
  for (const cut of ['before-rename', 'after-rename']) {
    const { challenge } = await ready.begin(payload);
    const interrupted = new GrantConfirmation({ ...f.project, repository: new AuthorizationRepository({
      dataDirectory: f.root, operations, checkpoint: async step => { if (step === cut) throw new Error('FIXTURE_INTERRUPTED'); },
    }) });
    await assert.rejects(interrupted.confirm({ ...payload, challenge }), /FIXTURE_INTERRUPTED|AUTHORIZATION_INDETERMINATE/);
    const restarted = new GrantConfirmation({ ...f.project, repository: new AuthorizationRepository({ dataDirectory: f.root, operations }) });
    await assert.rejects(restarted.confirm({ ...payload, challenge, isSessionCurrent: () => false }),
      /GITHUB_SESSION_REQUIRED|GRANT_CHALLENGE_ALREADY_USED/);
    if (cut === 'before-rename') assert.ok((await restarted.confirm({ ...payload, challenge })).confirmedAt);
    else await assert.rejects(restarted.confirm({ ...payload, challenge }), /GRANT_CHALLENGE_ALREADY_USED/);
  }
  const { view } = await f.repository.transact(f.project.binding);
  assert.equal(view.events.filter(event => event.command.type === 'grant-challenge-confirm').length, 2);
});

test('session invalidation at the final publication boundary prevents confirmation', async t => {
  const f = await fixture(t);
  const session = createGitHubSessionIdentity(101, Date.now() + 600_000);
  let live = true;
  let cut = false;
  const payload = { intent: intent(f.project), session, isSessionCurrent: () => live };
  const repository = new AuthorizationRepository({
    dataDirectory: f.root, operations,
    checkpoint: async step => {
      if (step === 'before-rename' && cut) live = false;
    },
  });
  const service = new GrantConfirmation({ repository, ...f.project });
  const ready = await service.begin(payload);
  cut = true;
  await assert.rejects(service.confirm({ ...payload, challenge: ready.challenge }), /GITHUB_SESSION_REQUIRED/);
  const { view } = await f.repository.transact(f.project.binding);
  assert.equal(view.events.filter(event => event.command.type === 'grant-challenge-confirm').length, 0);
  await assert.rejects(service.confirm({ ...payload, challenge: ready.challenge }), /GITHUB_SESSION_REQUIRED/);
});

const ids = Array.from({ length: 6 }, (_, index) => `A1P-0${index + 1}`);
const bindings = ['challengeId', 'exclusionsDigest', 'expiresAt', 'intentDigest', 'intentType',
  'membershipRevision', 'planDigest', 'planId', 'planRevision', 'principalId', 'projectId',
  'scopeDigest', 'sessionId'];
const criteria = Array.from({ length: 14 }, (_, index) => ({
  id: `AC-${String(index + 1).padStart(2, '0')}`, text: `Security criterion ${index + 1} must pass.`,
}));
const v2Plan = (overrides = {}) => ({
  schema: PLAN_ENVELOPE_V2, planId: 'A1-PLAN-01',
  title: 'Project-bound human intent confirmation qualification',
  objective: 'Specify non-executing confirmation for an authenticated project OWNER.',
  proposedConfirmationContract: { schema: PROPOSED_CONFIRMATION_SCHEMA,
    contractId: 'EC-HUMAN-INTENT-CONFIRMATION-V1', status: 'PROPOSED_NOT_IMPLEMENTED',
    intentTypes: ['PLAN_APPROVAL', 'QUALIFICATION_ONLY'], requiredBindings: bindings,
    securityAcceptanceCriteria: criteria },
  tasks: ids.map((id, index) => ({ id, title: `Package ${index + 1}`,
    objective: `Define package ${index + 1}`, scope: `Bounded package ${index + 1}`,
    dependencies: index ? [ids[index - 1]] : [],
    acceptanceCriteria: [`Package ${index + 1} is independently verified.`],
    verificationRequirements: [], requiredApproval: true })),
  authorizedImplementationScope: { files: [], tasks: ids, verificationCommands: [] },
  explicitExclusions: ['provider execution', 'Developer execution', 'deployment', 'execution grants'],
  ...overrides,
});

const githubApprovalPath = id => `/api/projects/${id}/engineering-plans/A1-PLAN-01/github-approval`;
const approvalInput = (plan, expectedRegistryRevision) => ({
  decision: 'APPROVED', planRevision: plan.planRevision, planDigest: plan.planDigest, expectedRegistryRevision,
});

test('GitHub OWNER approval is exact, single use and recovered from persisted SA-01 in a fresh process', async t => {
  const f = await fixture(t, { githubOwner: true });
  const plan = await f.project.plans.publish(v2Plan());
  const request = approvalInput(plan, 2);
  const bodyFile = path.join(f.root, 'engineering-plans', f.project.binding.projectId + '.json');
  const before = await readFile(bodyFile, 'utf8');
  const owner = browser(f), approver = browser(f), unauthenticated = browser(f);
  const url = githubApprovalPath(f.project.binding.projectId);
  assert.equal((await unauthenticated.request(url, { method: 'POST', body: request })).status, 401);
  assert.equal((await unauthenticated.request(url, { method: 'POST', body: request,
    headers: { cookie: 'ec_github_session=invalid' } })).status, 401);
  assert.equal((await approver.login({ code: 'approver' })).status, 303);
  const approverInfo = (await approver.request(sessionPath)).body;
  assert.equal((await approver.request(url, { method: 'POST', body: request,
    headers: { 'x-ec-csrf': approverInfo.csrf } })).status, 403);
  assert.equal((await owner.login({ id: 202 })).status, 303);
  const info = (await owner.request(sessionPath)).body;
  const post = (body = request, target = url, headers = { 'x-ec-csrf': info.csrf }) =>
    owner.request(target, { method: 'POST', body, headers });
  assert.equal((await post(request, url, {})).status, 403);
  assert.equal((await post(request, url, { 'x-ec-csrf': info.csrf, origin: 'http://127.0.0.1:1' })).status, 403);
  for (const key of ['principalId', 'role', 'sessionId', 'membershipSequence', 'scopeDigest', 'explicitExclusions']) {
    assert.equal((await post({ ...request, [key]: 'forged' })).status, 400);
  }
  assert.equal((await post(request, githubApprovalPath(f.foreign.binding.projectId))).status, 409);
  const remote = 'https://github.com/fixture-org/fixture-app.git';
  execFileSync('git', ['-C', f.project.binding.repositoryRoot, 'remote', 'set-url', 'origin',
    'https://github.com/fixture/other.git']);
  assert.equal((await post()).body.code, 'PLAN_REPOSITORY_BINDING_CONFLICT');
  execFileSync('git', ['-C', f.project.binding.repositoryRoot, 'remote', 'set-url', 'origin', remote]);
  for (const changed of [{ planRevision: 2 }, { planDigest: hash }, { expectedRegistryRevision: 1 }]) {
    assert.equal((await post({ ...request, ...changed })).status, 409);
  }
  assert.equal((await f.repository.transact(f.project.binding)).view.state.githubOwnerPlanApprovals, undefined);
  const competing = await Promise.all([post(), post()]);
  assert.deepEqual(competing.map(item => item.status).sort(), [201, 409]);
  const approved = competing.find(item => item.status === 201).body.approval;
  assert.equal(approved.principalId, 'github:202');
  assert.equal(approved.role, 'OWNER');
  assert.equal(approved.purpose, 'PLANNING_ONLY');
  assert.equal(approved.planDigest, plan.planDigest);
  assert.equal(approved.scopeDigest, authorizationDigest(plan.authorizedImplementationScope));
  assert.equal(approved.exclusionsDigest, authorizationDigest(plan.explicitExclusions));
  for (const authority of ['execution', 'provider', 'developer', 'deployment']) {
    assert.equal(approved[authority + 'Authorization'], 'not-granted');
  }
  assert.equal((await post()).status, 409);
  assert.equal(await readFile(bodyFile, 'utf8'), before);
  const view = (await f.repository.transact(f.project.binding)).view;
  assert.equal(view.state.githubMembers['github:202'].sequence, approved.membershipSequence);
  assert.equal(view.events.filter(event => event.command.type === 'github-owner-plan-approved').length, 1);
  assert.ok(!view.events.some(event => /confirmation|grant/.test(event.command.type)));
  const recovery = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { AuthorizationRepository } from ${JSON.stringify(new URL('../../src/authorization/authorization-repository.mjs', import.meta.url).href)};
    import { membershipOperations } from ${JSON.stringify(new URL('../../src/authorization/project-membership.mjs', import.meta.url).href)};
    import { approvalOperations } from ${JSON.stringify(new URL('../../src/authorization/approval-lifecycle.mjs', import.meta.url).href)};
    const repository = new AuthorizationRepository({ dataDirectory: process.argv[1],
      operations: { ...membershipOperations, ...approvalOperations } });
    const { view } = await repository.transact(JSON.parse(process.argv[2]));
    console.log(JSON.stringify(view.state.githubOwnerPlanApprovals['A1-PLAN-01:1']));
  `, f.root, JSON.stringify(f.project.binding)], { encoding: 'utf8' });
  assert.equal(JSON.parse(recovery).approvalId, approved.approvalId);
  const projection = await owner.request(`/api/projects/${f.project.binding.projectId}/engineering-plans`);
  assert.equal(projection.status, 200);
  assert.equal(projection.body.plans.approvalProjection.authorizationSequence, approved.eventSequence);
  assert.equal(projection.body.plans.approvalProjection.decisions.find(item => item.planId === plan.planId).status, 'APPROVED');
  assert.equal(projection.body.plans.approvals.find(item => item.planId === plan.planId).approvalId, approved.approvalId);
  const deferred = await owner.request(challengePath(f.project.binding.projectId), { method: 'POST',
    headers: { 'x-ec-csrf': info.csrf }, body: { intent: { ...intent({ ...f.project, plan }),
      repository: { ...intent(f.project).repository, repositoryIdentity: f.project.binding.repositoryIdentity } } } });
  assert.equal(deferred.status, 409);
  assert.equal(deferred.body.code, 'GRANT_EXECUTION_EXCLUDED');
  assert.equal((await f.repository.transact(f.project.binding)).view.sequence, view.sequence);

  const clock = Date.now;
  t.mock.method(Date, 'now', () => clock() + 31 * 60_000);
  assert.equal((await post()).status, 401);
});

test('GitHub OWNER approval serializes revocation and plan publication and rechecks the live session at publish', async t => {
  const f = await fixture(t, { githubOwner: true });
  const plan = await f.project.plans.publish(v2Plan());
  const context = { ...f.project, repositoryIdentity: f.project.binding.repositoryIdentity, repository: f.repository };
  const session = createGitHubSessionIdentity(202, Date.now() + 60_000);
  const approve = (repository, isSessionCurrent = () => true, identity = session) =>
    approveGitHubOwnerPlan({ context: { ...context, repository }, session: identity, isSessionCurrent,
      planId: plan.planId, input: approvalInput(plan, 2) });
  await assert.rejects(approve(f.repository, () => true,
    createGitHubSessionIdentity(202, Date.now() - 1)), /GITHUB_SESSION_REQUIRED/);
  let current = true;
  const failAtPublish = new AuthorizationRepository({ dataDirectory: f.root, operations,
    checkpoint(stage) { if (stage === 'before-rename') current = false; } });
  await assert.rejects(approve(failAtPublish, () => current), /GITHUB_SESSION_REQUIRED/);

  let release, entered;
  const paused = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const slow = new AuthorizationRepository({ dataDirectory: f.root, operations,
    async checkpoint(stage) { if (stage === 'before-rename') { entered(); await resume; } } });
  const decision = approve(slow);
  await paused;
  const revoke = f.project.members.revokeGitHubMember(202);
  const supersede = f.project.plans.publish(v2Plan({ objective: 'New fixture revision' }), { expectedRevision: 2 });
  release();
  const [record] = await Promise.all([decision, revoke, supersede]);
  const { view } = await f.repository.transact(f.project.binding);
  assert.ok(view.events.find(e => e.command.type === 'github-membership-revoke').sequence > record.eventSequence);
  await assert.rejects(approve(f.repository), /TRUSTED_CONTEXT_ROLE_REQUIRED/);
  assert.equal(view.events.filter(e => e.command.type === 'github-owner-plan-approved').length, 1);
  assert.equal((await f.project.plans.read()).plans.find(entry => entry.planDigest === plan.planDigest).planStatus, 'superseded');
});

test('GitHub OWNER approval recovers an indeterminate publication and rejects replay after a fresh read', async t => {
  const f = await fixture(t, { githubOwner: true });
  const plan = await f.project.plans.publish(v2Plan());
  const session = createGitHubSessionIdentity(202, Date.now() + 60_000);
  const faultingRepository = new AuthorizationRepository({ dataDirectory: f.root, operations,
    checkpoint(stage) { if (stage === 'after-rename') throw new Error('fixture interruption'); } });
  const approve = repository => approveGitHubOwnerPlan({
    context: { ...f.project, repositoryIdentity: f.project.binding.repositoryIdentity, repository },
    session, isSessionCurrent: () => true, planId: plan.planId, input: approvalInput(plan, 2),
  });
  await assert.rejects(approve(faultingRepository), { code: 'AUTHORIZATION_INDETERMINATE' });
  const reopened = new AuthorizationRepository({ dataDirectory: f.root, operations });
  const { view } = await reopened.transact(f.project.binding);
  assert.equal(view.state.githubOwnerPlanApprovals['A1-PLAN-01:1'].planDigest, plan.planDigest);
  await assert.rejects(approve(reopened), { code: 'APPROVAL_ALREADY_DECIDED' });
  assert.equal((await reopened.transact(f.project.binding)).view.sequence, view.sequence);
});

test('a revocation that commits before a waiting GitHub approval wins', async t => {
  const f = await fixture(t, { githubOwner: true });
  const plan = await f.project.plans.publish(v2Plan());
  let entered, release;
  const paused = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const repository = new AuthorizationRepository({ dataDirectory: f.root, operations,
    async checkpoint(stage) { if (stage === 'before-rename') { entered(); await resume; } } });
  const membership = new ProjectMembershipRegistry({ repository, ...f.project.binding });
  const revoke = membership.revokeGitHubMember(202);
  await paused;
  const decision = assert.rejects(approveGitHubOwnerPlan({
    context: { ...f.project, repository: f.repository, repositoryIdentity: f.project.binding.repositoryIdentity },
    session: createGitHubSessionIdentity(202, Date.now() + 60_000), isSessionCurrent: () => true,
    planId: plan.planId, input: approvalInput(plan, 2),
  }), /TRUSTED_CONTEXT_ROLE_REQUIRED/);
  release();
  await Promise.all([revoke, decision]);
  const { view } = await f.repository.transact(f.project.binding);
  assert.equal(view.events.at(-1).command.type, 'github-membership-revoke');
  assert.equal(view.state.githubOwnerPlanApprovals, undefined);
});

test('one-sided plan registry rollback conflicts with SA-01 after restart and cannot reopen revision 1', async t => {
  const f = await fixture(t, { githubOwner: true });
  const { plans, binding } = f.project;
  const first = await plans.publish(v2Plan());
  const file = path.join(f.root, 'engineering-plans', binding.projectId + '.json');
  const oldRegistry = await readFile(file);
  const second = await plans.publish(v2Plan({ objective: 'Trusted second revision' }));
  const currentRegistry = await readFile(file);
  const browserSession = browser(f);
  assert.equal((await browserSession.login({ id: 202 })).status, 303);
  const { csrf } = (await browserSession.request(sessionPath)).body;
  const approve = body => browserSession.request(githubApprovalPath(binding.projectId), {
    method: 'POST', headers: { 'x-ec-csrf': csrf }, body,
  });
  const get = async () => (await browserSession.request(`/api/projects/${binding.projectId}/engineering-plans`)).body;
  assert.equal((await approve(approvalInput(second, 3))).status, 201);
  const history = path.join(f.root, 'authorization', 'project-' + binding.projectId, 'aggregate.json');
  const committed = await readFile(history);
  const consistent = await get();
  assert.equal(consistent.approvalProjectionStatus, 'CURRENT');
  assert.equal(consistent.plans.approvals.find(item => item.planId === second.planId).planDigest, second.planDigest);
  assert.equal(consistent.plans.approvalProjection.decisions.find(x => x.planDigest === first.planDigest).status, 'SUPERSEDED');

  const assertConflict = async () => {
    const rolledBack = await get();
    assert.equal(rolledBack.approvalProjectionStatus, 'CONFLICT');
    assert.deepEqual(rolledBack.plans.approvals, []);
    assert.ok(rolledBack.plans.approvalProjection.decisions.every(x => x.status === 'CONFLICT'));
    assert.deepEqual(await readFile(history), committed);
  };
  await writeFile(file, oldRegistry);
  await assertConflict();
  const denied = await approve(approvalInput(first, 2));
  assert.equal(denied.status, 409);
  assert.equal(denied.body.code, 'PLAN_APPROVAL_PROJECTION_CONFLICT');

  const restored = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { readEngineeringPlanProjection } from ${JSON.stringify(new URL('../../src/workspace-read-models.mjs', import.meta.url).href)};
    const [data, project, identity] = process.argv.slice(1);
    const result = await readEngineeringPlanProjection(data, JSON.parse(project), JSON.parse(identity));
    console.log(JSON.stringify({ status: result.status, approvals: result.record.approvals.length }));
  `, f.root, JSON.stringify({ repositoryIdentity: binding.repositoryIdentity }),
  JSON.stringify({ projectId: binding.projectId, repositoryRoot: binding.repositoryRoot, identityDigest: binding.projectIdentityDigest })],
  { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(restored), { status: 'CONFLICT', approvals: 0 });

  await plans.publish(v2Plan({ objective: 'Different plan with the same revision number' }));
  await assertConflict();
  await rm(file);
  await assertConflict();
  await writeFile(file, currentRegistry);
  assert.equal((await get()).plans.approvals.find(item => item.planId === second.planId).planDigest, second.planDigest);
  assert.deepEqual(await readFile(history), committed);
});

test('neither task nor delivery decisions can override unqualified custody, even with an active GitHub OWNER', async t => {
  const f = await fixture(t, { githubOwner: true });
  const before = (await f.repository.transact(f.project.binding)).view;
  const owner = browser(f), other = browser(f);
  await owner.login({ id: 202, code: 'review-owner' });
  await other.login({ id: 101, code: 'review-approver' });
  const headers = { 'x-ec-csrf': (await owner.request(sessionPath)).body.csrf };
  const otherHeaders = { 'x-ec-csrf': (await other.request(sessionPath)).body.csrf };
  for (const kind of ['external-task', 'delivery']) {
    const endpoint = '/api/projects/' + f.project.binding.projectId + '/' + kind + '-decisions/confirm-github';
    const body = { requestId: '054d7679-ace4-4355-a51e-88fcb4749976', reviewDigest: hash,
      expectedSequence: before.sequence, decision: 'ACCEPT', reason: '' };
    const post = { method: 'POST', body, headers };
    assert.equal((await browser(f).request(endpoint, post)).status, 401);
    assert.equal((await other.request(endpoint, { ...post, headers: otherHeaders })).status, 403);
    assert.equal((await owner.request(endpoint, { ...post, headers: {} })).status, 403);
    assert.equal((await owner.request(endpoint, { ...post, headers: { ...headers, origin: 'https://example.invalid' } })).status, 403);
    assert.equal((await owner.request(endpoint, { ...post, body: { ...body, trustedProofEligible: true } })).status, 400);
    const result = await owner.request(endpoint, post);
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'PROTECTED_VERIFICATION_UNQUALIFIED');
    assert.equal((await owner.request(endpoint, { ...post, body: { ...body, decision: 'REJECT', reason: 'Need tests' } })).status, 409);
  }
  assert.equal((await f.repository.transact(f.project.binding)).view.head, before.head);
});
