import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { RequirementsStore, REVIEWED_CORE_REQUIREMENTS } from '../src/requirements-registry.mjs';
import { GuidedProjectDiscoveryStore } from '../src/guided-project-discovery.mjs';
import { commitTransaction, transactionFile } from '../src/requirements-transaction.mjs';
import { createWorkspaceServer } from '../src/server.mjs';
import { AuthorizationRepository } from '../src/authorization/authorization-repository.mjs';
import { ProjectMembershipRegistry, membershipOperations } from '../src/authorization/project-membership.mjs';
import { approvalOperations, requirementsConfirmationEvent, requirementsDeferralEvent } from '../src/authorization/approval-lifecycle.mjs';
import { createGitHubSessionIdentity, resolveLocalSessionIdentity } from '../src/authorization/human-identity.mjs';
import { resolveGitHubProjectApprover } from '../src/authorization/trusted-context.mjs';

const run = promisify(execFile);
const requirement = (id, classification = 'functional', text = id) => ({ requirementId: id, classification, text, status: 'proposed', acceptanceCriteria: [`Verify ${id}`], sourceReferences: ['objective:fixture', 'repository:src/greeting.mjs'], evidence: [{ reference: 'objective:fixture', kind: 'user-objective', status: 'CURRENT' }, { reference: 'repository:src/greeting.mjs', kind: 'repository-source', status: 'CURRENT', digest: 'a'.repeat(64) }], unresolvedQuestions: [] });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-governed-requirements-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath);
  const identity = await createProjectIdentity({ id: crypto.randomUUID(), name: 'Disposable', repositoryPath });
  const data = path.join(root, 'data'), requirements = new RequirementsStore(data, identity), discovery = new GuidedProjectDiscoveryStore(data, identity);
  const investigation = { projectId: identity.projectId, projectIdentityDigest: identity.identityDigest, canonicalRepositoryRoot: identity.repositoryRoot, scanAt: '2026-12-15T00:00:00.000Z', scanIdentity: 'a'.repeat(64) };
  const started = await discovery.begin({ objective: 'Improve greeting', investigation, questions: [], expectedRevision: 0 });
  await requirements.upsert(requirement('REQ-F'), { expectedRevision: 0 });
  await requirements.upsert(requirement('REQ-NF', 'non-functional'), { expectedRevision: 1 });
  await requirements.upsert(requirement('REQ-F', 'functional', 'Earlier functional'), { expectedRevision: 2 });
  await requirements.upsert(requirement('REQ-NF', 'non-functional', 'Earlier quality'), { expectedRevision: 3 });
  await discovery.setRequirements({ sessionId: started.session.sessionId, requirementIds: ['REQ-F', 'REQ-NF'], requirementsRevision: 4, expectedRevision: 1 });
  const registry = await requirements.read(), guided = await discovery.read();
  const proposed = registry.requirements.map(item => ({ ...item, text: `Revised ${item.classification}`, acceptanceCriteria: [`Check ${item.classification} independently`], unresolvedQuestions: item.classification === 'functional' ? ['Which invalid-input convention applies?'] : [] }));
  const input = { sessionId: started.session.sessionId, requirements: proposed, expectedRevision: 4, expectedDigest: registry.integrityDigest, expectedDiscoveryRevision: guided.revision, expectedDiscoveryDigest: guided.integrityDigest };
  return { root, data, identity, requirements, discovery, input, registry, guided };
}

test('publishes both requirements and the discovery binding in exactly one revision', async t => {
  const f = await fixture(t), result = await f.requirements.reviseWithDiscovery(f.input);
  assert.equal(result.registry.revision, 5);
  assert.equal(result.discovery.revision, f.guided.revision + 1);
  assert.equal(result.discovery.sessions[0].requirementsRevision, 5);
  assert.equal(result.discovery.sessions[0].requirementsDigest, result.registry.integrityDigest);
  assert.deepEqual(result.registry.requirements.map(item => item.revision), [3, 3]);
  assert.deepEqual(result.registry.requirements.find(item => item.requirementId === 'REQ-F').unresolvedQuestions, ['Which invalid-input convention applies?']);
  assert.deepEqual(result.registry.requirements.map(item => item.requirementId), ['REQ-F', 'REQ-NF']);
  assert.equal(result.registry.requirements.every(item => item.evidence.some(value => value.kind === 'repository-source')), true);
  const repeated = await f.requirements.reviseWithDiscovery(f.input); assert.equal(repeated.idempotent, true); assert.equal((await f.requirements.read()).revision, 5);
  const freshRequirements = await new RequirementsStore(f.data, f.identity).read(), freshDiscovery = await new GuidedProjectDiscoveryStore(f.data, f.identity).read();
  assert.equal(freshRequirements.integrityDigest, result.registry.integrityDigest);
  assert.equal(freshDiscovery.sessions[0].requirementsDigest, result.registry.integrityDigest);
  const script = `import { RequirementsStore } from ${JSON.stringify(new URL('../src/requirements-registry.mjs', import.meta.url).href)}; import { GuidedProjectDiscoveryStore } from ${JSON.stringify(new URL('../src/guided-project-discovery.mjs', import.meta.url).href)}; const identity=${JSON.stringify(f.identity)}; const r=await new RequirementsStore(${JSON.stringify(f.data)},identity).read(); const d=await new GuidedProjectDiscoveryStore(${JSON.stringify(f.data)},identity).read(); console.log(JSON.stringify({revision:r.revision,digest:r.integrityDigest,binding:d.sessions[0].requirementsDigest}));`;
  const fresh = JSON.parse((await run(process.execPath, ['--input-type=module', '-e', script])).stdout);
  assert.deepEqual(fresh, { revision: 5, digest: result.registry.integrityDigest, binding: result.registry.integrityDigest });
});

test('rejects stale writers, digest substitution, partial sets, and concurrent revisions without partial publication', async t => {
  const f = await fixture(t);
  await assert.rejects(() => f.requirements.reviseWithDiscovery({ ...f.input, expectedDigest: '0'.repeat(64) }), /REQUIREMENTS_REVISION_CONFLICT/);
  await assert.rejects(() => f.requirements.reviseWithDiscovery({ ...f.input, expectedDiscoveryDigest: '0'.repeat(64) }), /DISCOVERY_REVISION_CONFLICT/);
  await assert.rejects(() => f.requirements.reviseWithDiscovery({ ...f.input, requirements: f.input.requirements.slice(0, 1) }), /REQUIREMENTS_SET_INVALID/);
  assert.equal((await f.requirements.read()).integrityDigest, f.registry.integrityDigest);
  assert.equal((await f.discovery.read()).integrityDigest, f.guided.integrityDigest);
  const attempts = await Promise.allSettled([f.requirements.reviseWithDiscovery(f.input), f.requirements.reviseWithDiscovery({ ...f.input, requirements: f.input.requirements.map(item => ({ ...item, text: `Competing ${item.text}` })) })]);
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(item => item.status === 'rejected').length, 1);
  assert.equal((await f.requirements.read()).revision, 5);
  assert.equal((await f.discovery.read()).sessions[0].requirementsRevision, 5);
});

test('committed publication remains coherent after an interrupted two-file synchronization and recovers on restart', async t => {
  const f = await fixture(t);
  const result = await f.requirements.reviseWithDiscovery(f.input);
  const requirementsFile = path.join(f.data, 'requirements', `${f.identity.projectId}.json`);
  const discoveryFile = path.join(f.data, 'guided-discovery', `${f.identity.projectId}.json`);
  // A disposable fixture models a process exit after the transaction marker was
  // synchronized and the requirements file was replaced, before discovery sync.
  await fs.writeFile(discoveryFile, `${JSON.stringify(f.guided)}\n`);
  await commitTransaction(f.data, f.identity.projectId, { fingerprint: result.registry.lastGovernedRevision.fingerprint, previousRequirementsDigest: f.registry.integrityDigest, previousDiscoveryDigest: f.guided.integrityDigest, nextRequirements: result.registry, nextDiscovery: result.discovery });
  assert.equal((await new RequirementsStore(f.data, f.identity).read()).revision, 5);
  assert.equal((await new GuidedProjectDiscoveryStore(f.data, f.identity).read()).sessions[0].requirementsDigest, result.registry.integrityDigest);
  assert.equal(JSON.parse(await fs.readFile(discoveryFile, 'utf8')).sessions[0].requirementsRevision, 4, 'the incomplete physical file is not exposed by updated readers');
  assert.equal(await new RequirementsStore(f.data, f.identity).recover(), true);
  assert.equal((await new GuidedProjectDiscoveryStore(f.data, f.identity).read()).sessions[0].requirementsRevision, 5);
  assert.equal(JSON.parse(await fs.readFile(requirementsFile, 'utf8')).revision, 5);
  await assert.rejects(fs.access(transactionFile(f.data, f.identity.projectId)), { code: 'ENOENT' });
});

test('HTTP revision publishes both records and remains available after a fresh server starts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-governed-http-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath);
  await fs.writeFile(path.join(repositoryPath, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
  let server = createWorkspaceServer({ dataDirectory: path.join(root, 'data'), assistantProvider: { configured: false, label: 'disabled' } });
  const start = async () => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; };
  const stop = async () => new Promise(resolve => server.close(resolve));
  let base = await start(); t.after(async () => { if (server.listening) await stop(); });
  const post = async (route, body) => { const response = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const onboard = await post('/api/projects/onboard', { name: 'Disposable', repositoryPath }); assert.equal(onboard.status, 201);
  const prefix = `/api/projects/${onboard.body.project.id}`;
  const started = await post(`${prefix}/guided-discovery`, { objective: 'Format valid greeting names and reject blank names', intent: 'improve', expectedRevision: 0 }); assert.equal(started.status, 201);
  const session = started.body.session;
  let draftRevision = started.body.discovery.revision;
  for (const question of session.questions) { const answer = await post(`${prefix}/guided-discovery/${session.sessionId}/answer`, { questionId: question.questionId, response: 'Preserve the current valid greeting. Error convention remains explicitly unresolved for owner review; use existing repository tests once authorized.', expectedRevision: draftRevision }); assert.equal(answer.status, 200); draftRevision = answer.body.discovery.revision; }
  const drafted = await post(`${prefix}/guided-discovery/${session.sessionId}/requirements`, { expectedRevision: draftRevision, expectedRequirementsRevision: 0 }); assert.equal(drafted.status, 200);
  const original = drafted.body.requirements, discovery = drafted.body.discovery;
  const proposed = original.requirements.map(item => ({ ...item, text: `Updated ${item.classification}`, acceptanceCriteria: [`Verify ${item.classification}`], unresolvedQuestions: item.classification === 'functional' ? ['Select invalid-input convention'] : [] }));
  const input = { requirements: proposed, expectedRevision: original.revision, expectedDigest: original.integrityDigest, expectedDiscoveryRevision: discovery.revision, expectedDiscoveryDigest: discovery.integrityDigest };
  const revised = await post(`${prefix}/guided-discovery/${session.sessionId}/revise`, input); assert.equal(revised.status, 200);
  assert.equal(revised.body.requirements.revision, original.revision + 1);
  assert.equal(revised.body.session.requirementsDigest, revised.body.requirements.integrityDigest);
  assert.equal(revised.body.session.status, 'REQUIREMENTS_REVIEW');
  const prematureConfirmation = await post(`${prefix}/guided-discovery/${session.sessionId}/confirm`, { requirementsRevision: revised.body.requirements.revision, expectedRevision: revised.body.discovery.revision });
  assert.equal(prematureConfirmation.status, 409);
  assert.equal((await fetch(`${base}${prefix}/guided-discovery`).then(response => response.json())).session.status, 'REQUIREMENTS_REVIEW');
  const replay = await post(`${prefix}/guided-discovery/${session.sessionId}/revise`, input); assert.equal(replay.status, 200); assert.equal(replay.body.idempotent, true);
  await stop(); server = createWorkspaceServer({ dataDirectory: path.join(root, 'data'), assistantProvider: { configured: false, label: 'disabled' } }); base = await start();
  const persisted = await fetch(`${base}${prefix}/requirements`).then(response => response.json());
  const persistedDiscovery = await fetch(`${base}${prefix}/guided-discovery`).then(response => response.json());
  assert.equal(persisted.requirements.integrityDigest, revised.body.requirements.integrityDigest);
  assert.equal(persistedDiscovery.session.requirementsDigest, persisted.requirements.integrityDigest);
  assert.equal(persistedDiscovery.session.status, 'REQUIREMENTS_REVIEW');
});

test('GF-01 publishes nine dependency-checked EER requirements atomically and confirms under a verified actor', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-eer-nine-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath);
  const identity = await createProjectIdentity({ id: crypto.randomUUID(), name: 'EER fixture', repositoryPath });
  const data = path.join(root, 'data'), requirements = new RequirementsStore(data, identity), discovery = new GuidedProjectDiscoveryStore(data, identity);
  const investigation = { projectId: identity.projectId, projectIdentityDigest: identity.identityDigest,
    canonicalRepositoryRoot: identity.repositoryRoot, scanAt: '2026-12-15T00:00:00.000Z', scanIdentity: 'b'.repeat(64) };
  const started = await discovery.begin({ objective: 'Govern external evidence reconciliation', investigation, questions: [], expectedRevision: 0 });
  const original = await requirements.read(), guided = await discovery.read();
  const proposed = Array.from({ length: 9 }, (_, index) => ({ ...requirement(`EER-R0${index + 1}`),
    dependencies: index ? [`EER-R0${index}`] : [] }));
  const input = { sessionId: started.session.sessionId, requirements: proposed, expectedRevision: 0,
    expectedDigest: original.integrityDigest, expectedDiscoveryRevision: guided.revision, expectedDiscoveryDigest: guided.integrityDigest };
  await assert.rejects(requirements.reviseWithDiscovery({ ...input, requirements: proposed.map((item, index) => index === 0 ? { ...item, dependencies: ['EER-R09'] } : item) }), /REQUIREMENTS_DEPENDENCY_CYCLE/);
  const competing = { ...input, requirements: proposed.map((item, index) => index === 0 ? { ...item, text: 'Competing publication' } : item) };
  const attempts = await Promise.allSettled([requirements.reviseWithDiscovery(input), requirements.reviseWithDiscovery(competing)]);
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(item => item.status === 'rejected').length, 1);
  const published = attempts.find(item => item.status === 'fulfilled').value;
  assert.equal(published.registry.revision, 1);
  assert.equal(published.registry.requirements.length, 9);
  assert.equal(published.discovery.sessions[0].requirementsDigest, published.registry.integrityDigest);
  await fs.rm(path.join(data, 'requirements', `${identity.projectId}.json`));
  await fs.writeFile(path.join(data, 'guided-discovery', `${identity.projectId}.json`), `${JSON.stringify(guided)}\n`);
  await commitTransaction(data, identity.projectId, { fingerprint: published.registry.lastGovernedRevision.fingerprint,
    previousRequirementsDigest: original.integrityDigest, previousDiscoveryDigest: guided.integrityDigest,
    nextRequirements: published.registry, nextDiscovery: published.discovery });
  assert.equal((await new RequirementsStore(data, identity).read()).revision, 1);
  assert.equal(await new RequirementsStore(data, identity).recover(), true);
  assert.equal((await new GuidedProjectDiscoveryStore(data, identity).read()).sessions[0].requirementsDigest, published.registry.integrityDigest);
  assert.equal((await requirements.reviseWithDiscovery(published.registry.requirements[0].text === proposed[0].text ? input : competing)).idempotent, true);
  await assert.rejects(requirements.reviseWithDiscovery({ ...input, expectedDigest: '0'.repeat(64) }), /REQUIREMENTS_REVISION_CONFLICT/);
  const fresh = await new RequirementsStore(data, identity).read();
  assert.equal(fresh.integrityDigest, published.registry.integrityDigest);
  const installationId = 'local-workspace', repositoryIdentity = 'github:example/eer-fixture';
  const binding = { kind: 'project', installationId, projectId: identity.projectId,
    repositoryRoot: identity.repositoryRoot, repositoryIdentity, projectIdentityDigest: identity.identityDigest };
  const operations = { ...membershipOperations, ...approvalOperations };
  const authorizationRepository = new AuthorizationRepository({ dataDirectory: data, operations });
  await authorizationRepository.initialize({ kind: 'host', installationId }, async () => true);
  await authorizationRepository.initialize(binding, async () => true);
  const membership = new ProjectMembershipRegistry({ repository: authorizationRepository, ...binding });
  const localOwner = resolveLocalSessionIdentity({ sessionId: 'disposable-eer-bootstrap-owner' });
  await membership.bootstrapGitHubOwner({ userId: 123, principalId: 'github:123',
    projectIdentityDigest: identity.identityDigest, canonicalRepositoryRoot: identity.repositoryRoot,
    repositoryIdentity, localOwnerIdentityDigest: localOwner.identityDigest,
    sessionIdentityDigest: 'c'.repeat(64), confirmedAt: new Date().toISOString() });
  const githubSession = createGitHubSessionIdentity(123, Date.now() + 60_000);
  const readAuthorization = () => authorizationRepository.transact(binding);
  const requireSession = () => { if (!(Date.now() < githubSession.expiresAt)) throw new Error('GITHUB_SESSION_REQUIRED'); };
  const authorizeConfirmation = ({ confirmation, requestId, replay }) => authorizationRepository.transact(binding, ({ current }) => {
    requireSession();
    const actor = resolveGitHubProjectApprover({ session: githubSession, current, requiredRoles: ['OWNER'] });
    if (replay) return null;
    return { requestId, expectedSequence: current.sequence, type: requirementsConfirmationEvent.type,
      payload: { record: { ...confirmation, principalId: actor.principalId, role: actor.role,
        assurance: actor.assurance, membershipSequence: current.state.githubMembers[actor.principalId].sequence } } };
  }, { beforePublish: requireSession });
  const confirm = { sessionId: started.session.sessionId,
    confirmationId: '96d86e90-9941-4880-8e8c-8c4c5de2c9fb', expectedRevision: 1,
    expectedDigest: fresh.integrityDigest, expectedDiscoveryRevision: published.discovery.revision,
    expectedDiscoveryDigest: published.discovery.integrityDigest, repositoryIdentity,
    authorizeConfirmation, readAuthorization, requireSession };
  const confirmed = await requirements.confirmWithDiscovery(confirm);
  assert.equal(confirmed.registry.revision, 2);
  assert.equal(confirmed.registry.requirements.every(item => item.status === 'accepted-for-planning'), true);
  assert.equal(confirmed.discovery.sessions[0].status, 'CONFIRMED');
  assert.equal((await requirements.confirmWithDiscovery(confirm)).idempotent, true);
  const authority = await authorizationRepository.transact(binding);
  assert.equal(authority.view.events.filter(event => event.command.type === requirementsConfirmationEvent.type).length, 1);
  assert.equal(authority.view.events.find(event => event.command.type === requirementsConfirmationEvent.type).command.payload.record.principalId, 'github:123');
  assert.equal(authority.view.events.find(event => event.command.type === requirementsConfirmationEvent.type).command.payload.record.membershipSequence,
    authority.view.state.githubMembers['github:123'].sequence);
  const script = `import { RequirementsStore } from ${JSON.stringify(new URL('../src/requirements-registry.mjs', import.meta.url).href)}; import { GuidedProjectDiscoveryStore } from ${JSON.stringify(new URL('../src/guided-project-discovery.mjs', import.meta.url).href)}; const identity=${JSON.stringify(identity)}; const r=await new RequirementsStore(${JSON.stringify(data)},identity).read(); const d=await new GuidedProjectDiscoveryStore(${JSON.stringify(data)},identity).read(); console.log(JSON.stringify({revision:r.revision,digest:r.integrityDigest,binding:d.sessions[0].requirementsDigest,status:d.sessions[0].status}));`;
  const recovered = JSON.parse((await run(process.execPath, ['--input-type=module', '-e', script])).stdout);
  assert.deepEqual(recovered, { revision: 2, digest: confirmed.registry.integrityDigest, binding: confirmed.registry.integrityDigest, status: 'CONFIRMED' });
});

async function initiativeFixture(t, checkpoint = null) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-core-initiative-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repositoryPath = path.join(root, 'repo'); await fs.mkdir(repositoryPath);
  const identity = await createProjectIdentity({ id: crypto.randomUUID(), name: 'Core fixture', repositoryPath });
  const data = path.join(root, 'data');
  const requirements = new RequirementsStore(data, identity, { checkpoint });
  const discovery = new GuidedProjectDiscoveryStore(data, identity);
  const investigation = { projectId: identity.projectId, projectIdentityDigest: identity.identityDigest,
    canonicalRepositoryRoot: identity.repositoryRoot, scanAt: '2026-12-15T00:00:00.000Z', scanIdentity: 'b'.repeat(64) };
  const started = await discovery.begin({ objective: 'Review EER', investigation, questions: [], expectedRevision: 0 });
  const first = await requirements.read(), firstDiscovery = await discovery.read();
  const eer = Array.from({ length: 9 }, (_, index) => ({ ...requirement(`EER-R0${index + 1}`),
    dependencies: index ? [`EER-R0${index}`] : [] }));
  const published = await requirements.reviseWithDiscovery({ sessionId: started.session.sessionId,
    requirements: eer, expectedRevision: first.revision, expectedDigest: first.integrityDigest,
    expectedDiscoveryRevision: firstDiscovery.revision, expectedDiscoveryDigest: firstDiscovery.integrityDigest });
  const repositoryIdentity = 'github:example/core-fixture';
  const binding = { kind: 'project', installationId: 'local-workspace', projectId: identity.projectId,
    repositoryRoot: identity.repositoryRoot, repositoryIdentity, projectIdentityDigest: identity.identityDigest };
  const repository = new AuthorizationRepository({ dataDirectory: data,
    operations: { ...membershipOperations, ...approvalOperations } });
  await repository.initialize({ kind: 'host', installationId: 'local-workspace' }, async () => true);
  await repository.initialize(binding, async () => true);
  const membership = new ProjectMembershipRegistry({ repository, ...binding });
  await membership.bootstrapGitHubOwner({ userId: 123, principalId: 'github:123',
    projectIdentityDigest: identity.identityDigest, canonicalRepositoryRoot: identity.repositoryRoot,
    repositoryIdentity, localOwnerIdentityDigest: resolveLocalSessionIdentity({ sessionId: 'core-fixture-owner' }).identityDigest,
    sessionIdentityDigest: 'c'.repeat(64), confirmedAt: new Date().toISOString() });
  const session = createGitHubSessionIdentity(123, Date.now() + 60_000);
  const readAuthorization = () => repository.transact(binding);
  const requireSession = () => { if (!(Date.now() < session.expiresAt)) throw new Error('GITHUB_SESSION_REQUIRED'); };
  const authorizeDeferral = ({ deferral, requestId, replay }) => repository.transact(binding, ({ current }) => {
    requireSession();
    const actor = resolveGitHubProjectApprover({ session, current, requiredRoles: ['OWNER'] });
    if (replay) return null;
    assert.deepEqual(Object.entries({ ...deferral, principalId: actor.principalId, role: actor.role,
      assurance: actor.assurance, membershipSequence: current.state.githubMembers[actor.principalId].sequence })
      .filter(([, value]) => value === undefined), []);
    return { requestId, expectedSequence: current.sequence, type: requirementsDeferralEvent.type,
      payload: { record: { ...deferral, principalId: actor.principalId, role: actor.role,
        assurance: actor.assurance, membershipSequence: current.state.githubMembers[actor.principalId].sequence } } };
  }, { beforePublish: requireSession });
  const core = REVIEWED_CORE_REQUIREMENTS.map(item => ({ ...requirement(item.requirementId),
    text: `${item.title} — ${item.description}`, acceptanceCriteria: [...item.acceptanceCriteria],
    dependencies: [...item.dependencies] }));
  const input = { transitionId: crypto.randomUUID(), reason: 'Owner defers EER for Core SDLC',
    requirements: core, objective: 'Demonstrate the governed Core SDLC journey', investigation,
    expectedRevision: published.registry.revision, expectedDigest: published.registry.integrityDigest,
    expectedDiscoveryRevision: published.discovery.revision, expectedDiscoveryDigest: published.discovery.integrityDigest,
    repositoryIdentity, readAuthorization, authorizeDeferral, requireSession };
  return { data, identity, requirements, discovery, repository, binding, membership, input, published };
}

test('SDLC-01B preserves EER and atomically publishes twelve proposed Core requirements with one OWNER event', async t => {
  const f = await initiativeFixture(t);
  const result = await f.requirements.transitionToCoreInitiative(f.input);
  assert.equal(result.registry.revision, f.published.registry.revision + 1);
  assert.equal(result.discovery.revision, f.published.discovery.revision + 1);
  assert.equal(result.registry.requirements.length, 12);
  assert.equal(result.registry.requirements.every(item => item.status === 'proposed'), true);
  assert.deepEqual(result.registry.initiatives[0].requirements, f.published.registry.requirements);
  assert.equal(result.registry.initiatives[0].requirementsDigest, f.published.registry.integrityDigest);
  assert.equal(result.discovery.sessions[0].status, 'DEFERRED');
  assert.equal(result.discovery.sessions[1].status, 'REQUIREMENTS_REVIEW');
  assert.equal(result.discovery.sessions[1].requirementsDigest, result.registry.integrityDigest);
  const view = (await f.repository.transact(f.binding)).view;
  const events = view.events.filter(event => event.command.type === requirementsDeferralEvent.type);
  assert.equal(events.length, 1);
  assert.equal(events[0].command.payload.record.principalId, 'github:123');
  assert.equal(events[0].command.payload.record.membershipSequence, 1);
  assert.equal((await f.requirements.transitionToCoreInitiative(f.input)).idempotent, true);
  assert.equal((await f.repository.transact(f.binding)).view.events.filter(event => event.command.type === requirementsDeferralEvent.type).length, 1);
  await assert.rejects(f.requirements.transitionToCoreInitiative({ ...f.input, reason: 'Conflicting decision' }), /REQUIREMENTS_INITIATIVE_CONFLICT/);
  const script = `import { RequirementsStore } from ${JSON.stringify(new URL('../src/requirements-registry.mjs', import.meta.url).href)}; import { GuidedProjectDiscoveryStore } from ${JSON.stringify(new URL('../src/guided-project-discovery.mjs', import.meta.url).href)}; const identity=${JSON.stringify(f.identity)}; const r=await new RequirementsStore(${JSON.stringify(f.data)},identity).read(); const d=await new GuidedProjectDiscoveryStore(${JSON.stringify(f.data)},identity).read(); console.log(JSON.stringify({revision:r.revision,digest:r.integrityDigest,eer:r.initiatives[0].requirementsDigest,core:d.sessions[1].requirementsDigest}));`;
  const fresh = JSON.parse((await run(process.execPath, ['--input-type=module', '-e', script])).stdout);
  assert.deepEqual(fresh, { revision: result.registry.revision, digest: result.registry.integrityDigest,
    eer: f.published.registry.integrityDigest, core: result.registry.integrityDigest });
});

test('SDLC-01B rejects invalid Core dependencies and serializes competing transition requests', async t => {
  const f = await initiativeFixture(t);
  await assert.rejects(f.requirements.transitionToCoreInitiative({ ...f.input, requirements: f.input.requirements.slice(1) }), /REQUIREMENTS_INITIATIVE_INPUT_INVALID/);
  await assert.rejects(f.requirements.transitionToCoreInitiative({ ...f.input, requirements: f.input.requirements.map((item, index) => index === 0 ?
    { ...item, acceptanceCriteria: ['Substituted owner criterion'] } : item) }), /REQUIREMENTS_REVIEWED_PROPOSAL_MISMATCH/);
  await assert.rejects(f.requirements.transitionToCoreInitiative({ ...f.input, requirements: f.input.requirements.map((item, index) => index === 0 ? { ...item, dependencies: ['CORE-SDLC-R12'] } : item) }), /REQUIREMENTS_DEPENDENCY_CYCLE/);
  await assert.rejects(f.requirements.transitionToCoreInitiative({ ...f.input, expectedDigest: '0'.repeat(64) }), /REQUIREMENTS_REVISION_CONFLICT/);
  const attempts = await Promise.allSettled([
    f.requirements.transitionToCoreInitiative(f.input),
    f.requirements.transitionToCoreInitiative({ ...f.input, transitionId: crypto.randomUUID() }),
  ]);
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(item => item.status === 'rejected').length, 1);
  assert.equal((await f.repository.transact(f.binding)).view.events.filter(event => event.command.type === requirementsDeferralEvent.type).length, 1);
});

test('SDLC-01B serializes OWNER revocation against the deferral append boundary', async t => {
  const f = await initiativeFixture(t);
  await Promise.allSettled([f.requirements.transitionToCoreInitiative(f.input),
    f.membership.revokeGitHubMember(123)]);
  const events = (await f.repository.transact(f.binding)).view.events;
  const deferral = events.find(event => event.command.type === requirementsDeferralEvent.type);
  const revoked = events.find(event => event.command.type === 'github-membership-revoke');
  if (deferral) {
    assert.ok(!revoked || deferral.sequence < revoked.sequence);
    assert.equal((await f.requirements.read()).requirements.length, 12);
  } else {
    assert.equal((await f.requirements.read()).integrityDigest, f.published.registry.integrityDigest);
  }
  assert.equal(events.filter(event => event.command.type === requirementsDeferralEvent.type).length <= 1, true);
});

test('SDLC-01B leaves Core proposed until a separate synthetic OWNER confirmation', async t => {
  const f = await initiativeFixture(t);
  const transitioned = await f.requirements.transitionToCoreInitiative(f.input);
  assert.equal(transitioned.registry.initiatives[1].status, 'PROPOSED');
  const session = createGitHubSessionIdentity(123, Date.now() + 60_000);
  const authorizeConfirmation = ({ confirmation, requestId, replay }) => f.repository.transact(f.binding, ({ current }) => {
    const actor = resolveGitHubProjectApprover({ session, current, requiredRoles: ['OWNER'] });
    if (replay) return null;
    return { requestId, expectedSequence: current.sequence, type: requirementsConfirmationEvent.type,
      payload: { record: { ...confirmation, principalId: actor.principalId, role: actor.role,
        assurance: actor.assurance, membershipSequence: current.state.githubMembers[actor.principalId].sequence } } };
  });
  const confirmed = await f.requirements.confirmWithDiscovery({
    sessionId: transitioned.discovery.sessions[1].sessionId,
    confirmationId: crypto.randomUUID(), expectedRevision: transitioned.registry.revision,
    expectedDigest: transitioned.registry.integrityDigest,
    expectedDiscoveryRevision: transitioned.discovery.revision,
    expectedDiscoveryDigest: transitioned.discovery.integrityDigest,
    repositoryIdentity: f.binding.repositoryIdentity, authorizeConfirmation,
    readAuthorization: f.input.readAuthorization,
  });
  assert.equal(confirmed.registry.initiatives[0].status, 'DEFERRED');
  assert.equal(confirmed.registry.initiatives[1].status, 'CONFIRMED');
  assert.equal(confirmed.discovery.sessions[1].status, 'CONFIRMED');
  assert.equal(confirmed.discovery.sessions[1].requirementsDigest, confirmed.registry.integrityDigest);
  assert.equal((await f.repository.transact(f.binding)).view.events.filter(event => event.command.type === requirementsConfirmationEvent.type).length, 1);
});

test('SDLC-01B Core revision preserves archived EER and matching discovery binding', async t => {
  const f = await initiativeFixture(t);
  const transitioned = await f.requirements.transitionToCoreInitiative(f.input);
  const proposed = transitioned.registry.requirements.map((item, index) => index === 0 ?
    { ...item, acceptanceCriteria: [...item.acceptanceCriteria, 'Owner-reviewed additional check'] } : item);
  const revised = await f.requirements.reviseWithDiscovery({
    sessionId: transitioned.discovery.sessions[1].sessionId, requirements: proposed,
    expectedRevision: transitioned.registry.revision, expectedDigest: transitioned.registry.integrityDigest,
    expectedDiscoveryRevision: transitioned.discovery.revision,
    expectedDiscoveryDigest: transitioned.discovery.integrityDigest,
  });
  assert.equal(revised.registry.revision, transitioned.registry.revision + 1);
  assert.deepEqual(revised.registry.initiatives[0], transitioned.registry.initiatives[0]);
  assert.equal(revised.registry.initiatives[1].requirementsRevision, revised.registry.revision);
  assert.equal(revised.registry.initiatives[1].discoveryRevision, revised.discovery.revision);
  assert.equal(revised.discovery.sessions[1].requirementsDigest, revised.registry.integrityDigest);
});

for (const checkpoint of ['after-initiative-prepared', 'after-initiative-authority',
  'after-initiative-marker', 'after-initiative-requirements', 'after-initiative-discovery']) {
  test(`SDLC-01B fresh-store recovery at ${checkpoint}`, async t => {
    const f = await initiativeFixture(t, stage => {
      if (stage === checkpoint) throw new Error(`INTERRUPTED_${stage}`);
    });
    await assert.rejects(f.requirements.transitionToCoreInitiative(f.input), new RegExp(`INTERRUPTED_${checkpoint}`));
    const fresh = new RequirementsStore(f.data, f.identity);
    const authority = () => f.repository.transact(f.binding);
    if (checkpoint === 'after-initiative-prepared') {
      await assert.rejects(fresh.read(), /REQUIREMENTS_RECOVERY_REQUIRED/);
      assert.equal(await fresh.recover({ readAuthorization: authority }), false);
      assert.equal((await fresh.read()).integrityDigest, f.published.registry.integrityDigest);
      assert.equal((await authority()).view.events.filter(event => event.command.type === requirementsDeferralEvent.type).length, 0);
    } else {
      assert.equal(await fresh.recover({ readAuthorization: authority }), true);
      const r = await fresh.read(), d = await new GuidedProjectDiscoveryStore(f.data, f.identity).read();
      assert.equal(r.requirements.length, 12);
      assert.equal(d.sessions[0].status, 'DEFERRED');
      assert.equal(d.sessions[1].requirementsDigest, r.integrityDigest);
      assert.equal((await authority()).view.events.filter(event => event.command.type === requirementsDeferralEvent.type).length, 1);
    }
    await assert.rejects(fs.access(transactionFile(f.data, f.identity.projectId)), { code: 'ENOENT' });
  });
}

async function localConfirmationFixture(t) {
  const f = await fixture(t);
  await f.requirements.reviseWithDiscovery({ ...f.input,
    requirements: f.input.requirements.map(item => ({ ...item, unresolvedQuestions: [] })) });
  const registry = await f.requirements.read(), discovery = await f.discovery.read();
  return { ...f, registry, guided: discovery, confirm: { sessionId: f.input.sessionId,
    expectedRevision: registry.revision, expectedDiscoveryRevision: discovery.revision } };
}

test('local confirmation publishes the complete set once, rejects stale writers and retries idempotently', async t => {
  const f = await localConfirmationFixture(t);
  await assert.rejects(f.requirements.confirmLocalWithDiscovery({ ...f.confirm, expectedRevision: 0 }), /REVISION_CONFLICT/);
  const results = await Promise.all([f.requirements.confirmLocalWithDiscovery(f.confirm), f.requirements.confirmLocalWithDiscovery(f.confirm)]);
  assert.equal(results.filter(item => item.idempotent).length, 1);
  assert.equal(results[0].registry.revision, f.registry.revision + 1);
  assert.equal(results[0].registry.requirements.every(item => item.status === 'accepted-for-planning'), true);
  assert.equal(results[0].discovery.sessions[0].requirementsDigest, results[0].registry.integrityDigest);
  await assert.rejects(f.requirements.confirmLocalWithDiscovery({ ...f.confirm, expectedDiscoveryRevision: 0 }), /REVISION_CONFLICT/);
});

for (const checkpoint of ['before-local-publication', 'after-local-publication', 'after-local-requirements', 'after-local-discovery']) {
  test(`local confirmation recovers consistently in a fresh process at ${checkpoint}`, async t => {
    const f = await localConfirmationFixture(t);
    const store = new RequirementsStore(f.data, f.identity, { checkpoint: stage => { if (stage === checkpoint) throw new Error('INTERRUPTED'); } });
    await assert.rejects(store.confirmLocalWithDiscovery(f.confirm), /INTERRUPTED/);
    const expectedRevision = f.registry.revision + (checkpoint === 'before-local-publication' ? 0 : 1);
    assert.equal((await f.requirements.read()).revision, expectedRevision);
    const script = `import { RequirementsStore } from ${JSON.stringify(new URL('../src/requirements-registry.mjs', import.meta.url).href)}; import { GuidedProjectDiscoveryStore } from ${JSON.stringify(new URL('../src/guided-project-discovery.mjs', import.meta.url).href)}; const identity=${JSON.stringify(f.identity)}; const store=new RequirementsStore(${JSON.stringify(f.data)},identity); await store.recover(); const r=await store.read();const d=await new GuidedProjectDiscoveryStore(${JSON.stringify(f.data)},identity).read();console.log(JSON.stringify({revision:r.revision,digest:r.integrityDigest,binding:d.sessions[0].requirementsDigest,status:d.sessions[0].status}));`;
    const fresh = JSON.parse((await run(process.execPath, ['--input-type=module', '-e', script])).stdout);
    assert.equal(fresh.revision, expectedRevision); assert.equal(fresh.digest, fresh.binding);
    assert.equal(fresh.status, checkpoint === 'before-local-publication' ? 'REQUIREMENTS_REVIEW' : 'CONFIRMED');
    const result = await f.requirements.confirmLocalWithDiscovery(f.confirm);
    assert.equal(result.registry.revision, f.registry.revision + 1);
  });
}

test('agent proposal attribution can persist without modifying immutable evidence or confirming requirements', async t => {
  const f=await fixture(t);
  const input={...f.input,requirements:f.input.requirements.map(item=>({...item,assumptions:[...(item.assumptions??[]),'MCP draft attribution: agent-proposed; submitted claim, not verified identity or owner acceptance.']}))};
  const result=await f.requirements.reviseWithDiscovery(input);
  assert(result.registry.requirements.every(item=>item.status==='proposed'&&item.assumptions.some(a=>a.includes('agent-proposed'))));
  for(const item of result.registry.requirements){const old=f.registry.requirements.find(r=>r.requirementId===item.requirementId);assert.deepEqual(item.evidence,old.evidence);assert.deepEqual(item.sourceReferences,old.sourceReferences);}
  assert.equal(result.discovery.sessions[0].status,'REQUIREMENTS_REVIEW');assert.equal(result.discovery.sessions[0].requirementsDigest,result.registry.integrityDigest);
  assert.equal((await f.requirements.reviseWithDiscovery(input)).idempotent,true);
});

test('feedback correction retains confirmed predecessor, stable IDs and one proposed successor under retry', async t => {
  const { DeliveryFeedbackStore } = await import('../src/delivery-feedback-contracts.mjs');
  const f = await localConfirmationFixture(t);
  const { registry, discovery } = await f.requirements.confirmLocalWithDiscovery(f.confirm);
  const requestId = crypto.randomUUID();
  const input = { requestId, profileDigest: 'a'.repeat(64), reviewDigest: 'b'.repeat(64),
    requirementId: 'REQ-F', observedBehavior: 'Blank greeting', expectedBehavior: 'Reject blanks' };
  const { record: feedback } = await new DeliveryFeedbackStore(f.data, f.identity).recordReviewFeedback(input,
    'local', async () => ({ projectId: f.identity.projectId, taskId: 't1', requirementIds: ['REQ-F'],
      planId: 'p1', planRevision: 1, planDigest: 'd'.repeat(64), decision: 'APPROVED', attempts: [],
      profileDigest: input.profileDigest, reviewDigest: input.reviewDigest, feedbackEligible: true }));
  const { record, session } = await f.discovery.begin({ expectedRevision: discovery.revision, feedbackId: requestId,
    intent: 'improve', objective: input.expectedBehavior, questions: [], investigation: discovery.sessions[0].investigation });
  const proposal = { expectedRevision: registry.revision, expectedDigest: registry.integrityDigest,
    expectedDiscoveryRevision: record.revision, expectedDiscoveryDigest: record.integrityDigest,
    correctionDigest: feedback.feedbackDigest, sessionId: session.sessionId,
    requirements: registry.requirements.map(item => ({ ...item, status: 'proposed',
      sourceReferences: [...item.sourceReferences, 'feedback:' + requestId + ':' + feedback.feedbackDigest] })) };
  await assert.rejects(f.requirements.reviseWithDiscovery({ ...proposal, correctionDigest: '0'.repeat(64) }),
    /REQUIREMENTS_SESSION_INVALID/);
  const first = await f.requirements.reviseWithDiscovery(proposal);
  assert.equal((await f.requirements.reviseWithDiscovery(proposal)).idempotent, true);
  assert.equal(first.registry.revision, registry.revision + 1);
  assert.deepEqual(first.registry.requirements.map(r => r.requirementId), registry.requirements.map(r => r.requirementId));
  assert(first.registry.requirements.every(r => r.status === 'proposed'));
  const restored = await new GuidedProjectDiscoveryStore(f.data, f.identity).read();
  assert.deepEqual(restored.sessions[0].supersededRequirements, registry);
  assert.equal(restored.sessions[1].requirementsDigest, first.registry.integrityDigest);
});
