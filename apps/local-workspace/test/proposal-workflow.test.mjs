import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { compareFreshnessSnapshots, validateFreshnessSnapshot } from '../src/freshness-orchestration.mjs';
import { createProposal, ProposalWorkflow, ProposalStore, proposalWorkflowPolicy } from '../src/proposal-workflow.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-r2b-'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-r2b-data-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'api.mjs'), 'export const api = true;\n');
  // Use a parser-supported source file for the filesystem-backed freshness
  // qualification while retaining the representative proposal context path.
  await fs.writeFile(path.join(root, 'app.js'), 'export const app = true;\n');
  await fs.writeFile(path.join(root, '.gitignore'), 'src/api.mjs\n');
  const project = { id: 'r2b-project', name: 'R2B fixture', repositoryPath: root };
  const identity = await createProjectIdentity(project);
  const workflow = new ProposalWorkflow({ dataDirectory: data, projectIdentity: identity });
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(data, { recursive: true, force: true }); });
  const alternatives = [
    { id: 'bounded-module', description: 'Keep the boundary local', approach: 'Add a bounded module', affectedComponents: ['src/api.mjs'], evidence: ['src/api.mjs'], scores: { 'functional-suitability': 'strong', security: 'strong' } },
    { id: 'new-service', description: 'Add a service boundary', approach: 'Introduce a separate service', affectedComponents: ['src/api.mjs'], evidence: ['src/api.mjs'], scores: { 'functional-suitability': 'moderate', security: 'unknown' } },
  ];
  return { root, data, project, identity, workflow, alternatives, context: { files: [{ path: 'src/api.mjs' }], relationships: [], selection: {} } };
}

async function complete(f) {
  const proposal = await f.workflow.start({ project: f.project, objective: 'Add a bounded API capability so that clients receive a verifiable result.', context: f.context, alternatives: f.alternatives });
  await f.workflow.runStage(proposal.proposalId, 'product-owner');
  await f.workflow.runStage(proposal.proposalId, 'architect');
  return { proposal: await f.workflow.runStage(proposal.proposalId, 'planner'), recovered: await f.workflow.recover(proposal.proposalId) };
}

function proposalPath(f, proposalId) { return path.join(f.data, 'proposals', f.identity.projectId, `${proposalId}.json`); }
function lockPath(f, proposalId) { return `${proposalPath(f, proposalId)}.lock`; }
function canonicalTest(value) { if (Array.isArray(value)) return `[${value.map(canonicalTest).join(',')}]`; if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalTest(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function snapshotFields(projectIdentityDigest, manifestDigest, indexSnapshotId, graphSnapshotId, sourceContentDigests) { const map = Object.fromEntries(Object.entries(sourceContentDigests).sort(([a], [b]) => a.localeCompare(b))); const scanBody = { projectIdentityDigest, manifestDigest, indexSnapshotId, graphSnapshotId, sourceContentDigests: map }; return { scanId: `scan-${crypto.createHash('sha256').update(canonicalTest(scanBody)).digest('hex').slice(0, 24)}`, scanIdentityDigest: crypto.createHash('sha256').update(canonicalTest(scanBody)).digest('hex'), repositorySnapshotId: crypto.createHash('sha256').update(canonicalTest({ projectIdentityDigest, manifestDigest, sourceContentDigests: map })).digest('hex'), sourceContentDigestSchema: 'EC-ARCHAITECT-SOURCE-DIGEST-MAP-V1', sourceContentDigestIdentity: crypto.createHash('sha256').update(canonicalTest(map)).digest('hex'), sourceContentDigestCount: Object.keys(map).length } }
function lockId(f, proposalId) { return crypto.createHash('sha256').update(canonicalTest({ schema: 'EC-ARCHAITECT-PROPOSAL-LOCK-V1', file: proposalPath(f, proposalId), projectId: f.identity.projectId })).digest('hex'); }
function processStart(pid) { const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }); return result.stdout.trim() || null; }
async function writeLock(f, proposalId, owner) { await fs.writeFile(lockPath(f, proposalId), JSON.stringify({ schema: 'EC-ARCHAITECT-PROPOSAL-LOCK-V1', version: 1, lockId: lockId(f, proposalId), ...owner })); }
function exitPromise(child) { return new Promise((resolve, reject) => { let stderr = ''; let stdout = ''; child.stderr?.on('data', chunk => { stderr += chunk; }); child.stdout?.on('data', chunk => { stdout += chunk; }); child.on('error', reject); child.on('close', (code, signal) => resolve({ code, signal, stderr, stdout })); }); }
function waitForReady(child) { return new Promise((resolve, reject) => { let output = ''; const onData = chunk => { output += chunk; if (output.includes('READY')) { child.stdout.off('data', onData); resolve(); } }; child.stdout.on('data', onData); child.on('error', reject); }); }
function worker(f, extra = {}) {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'proposal-workflow-worker.mjs');
  const child = spawn(process.execPath, [file], { cwd: process.cwd(), env: { ...process.env, R2B_ROOT: f.root, R2B_DATA: f.data, R2B_ID: extra.proposalId ?? f.proposalId, R2B_BARRIER: extra.barrier ? '1' : '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = ''; let stderr = ''; const events = []; const waiters = [];
  child.stdout.on('data', chunk => { buffer += chunk; let index; while ((index = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (!line) continue; const event = JSON.parse(line); const waiter = waiters.shift(); if (waiter) { clearTimeout(waiter.timer); waiter.resolve(event); } else events.push(event); } });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('close', (code, signal) => { while (waiters.length) { const waiter = waiters.shift(); clearTimeout(waiter.timer); waiter.resolve({ event: 'exit', code, signal, stderr }); } });
  return { child, events, send(command) { child.stdin.write(`${JSON.stringify(command)}\n`); }, next() { return new Promise(resolve => { const existing = events.shift(); if (existing) resolve(existing); else { const timer = setTimeout(() => { const index = waiters.findIndex(item => item.resolve === resolve); if (index >= 0) { waiters.splice(index, 1); resolve({ event: 'timeout', stderr }); } }, 3000); waiters.push({ resolve, timer }); } }); } };
}

function publicationFailureFs(mode) {
  const isTemporary = value => String(value).includes('.tmp-');
  const wrapHandle = (handle, method) => new Proxy(handle, { get(target, property) {
    if (property === method) return async () => { throw new Error(`INJECTED_${method.toUpperCase()}_FAILURE`); };
    const value = target[property]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  return {
    mkdir: (...args) => fs.mkdir(...args),
    rm: (...args) => fs.rm(...args),
    chmod: (...args) => fs.chmod(...args),
    rename: async (...args) => { if (mode === 'rename' && isTemporary(args[0])) throw new Error('INJECTED_RENAME_FAILURE'); return fs.rename(...args); },
    open: async (...args) => {
      const handle = await fs.open(...args);
      if (isTemporary(args[0]) && mode === 'write') return wrapHandle(handle, 'writeFile');
      if (isTemporary(args[0]) && mode === 'sync') return wrapHandle(handle, 'sync');
      if (!isTemporary(args[0]) && mode === 'directory-sync') return wrapHandle(handle, 'sync');
      return handle;
    },
  };
}

test('Product Owner to Architect to Planner produces a durable proposal', async t => {
  const f = await fixture(t); const { proposal, recovered } = await complete(f);
  assert.equal(proposal.state, 'PROPOSAL_READY'); assert.equal(proposal.status, 'PROPOSAL_READY_FOR_HUMAN_REVIEW');
  assert.equal(recovered.stages['product-owner'].status, 'COMPLETED'); assert.equal(recovered.stages.architect.status, 'COMPLETED'); assert.equal(recovered.stages.planner.status, 'COMPLETED');
  assert.equal(recovered.handoffs.length, 2); assert.equal(recovered.proposalRevision, 1); assert.equal(recovered.projectIdentityDigest, f.identity.identityDigest);
});

test('contracts and handoffs retain provenance and advisory authority', async t => {
  const f = await fixture(t); const { proposal } = await complete(f); const p = proposal.stages['product-owner'].output; const a = proposal.stages.architect.output;
  assert.equal(p.role, 'product-owner'); assert.equal(a.recommendation.status, 'proposed'); assert.equal(a.recommendation.humanApprovalRequired, true);
  assert.equal(proposal.contracts.planner.authority.mayAuthorize, false); assert.equal(proposal.contracts.developer, undefined); assert.match(proposal.handoffs[0].route, /product-owner->architect/);
  assert.equal(proposalWorkflowPolicy.developerInvoked, false); assert.equal(proposalWorkflowPolicy.autonomousApproval, false);
});

test('role-output and handoff envelopes round-trip with destination contracts', async t => {
  const f = await fixture(t); const { proposal, recovered } = await complete(f);
  for (const role of ['product-owner', 'architect', 'planner']) {
    const envelope = recovered.stages[role].roleOutput;
    assert.equal(envelope.proposalId, recovered.proposalId);
    assert.equal(envelope.projectIdentityDigest, f.identity.identityDigest);
    assert.equal(envelope.role, role); assert.equal(envelope.authority.mayApprove, false);
    assert.ok(envelope.outputId); assert.ok(Array.isArray(envelope.claims)); assert.ok(Array.isArray(envelope.evidence));
  }
  for (const handoff of recovered.handoffs) {
    assert.equal(handoff.proposalId, recovered.proposalId);
    assert.equal(handoff.destinationContractId, handoff.destinationContract.contractId);
    assert.equal(handoff.destinationContract.role, handoff.destinationRole);
    assert.ok(Array.isArray(handoff.evidence));
  }
  const restarted = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity });
  assert.equal((await restarted.recover(proposal.proposalId)).handoffs.length, 2);
});

test('tampered durable envelope claims and destination contracts fail closed', async t => {
  const f = await fixture(t); const { proposal } = await complete(f); const file = proposalPath(f, proposal.proposalId); const original = await fs.readFile(file, 'utf8');
  const roleTampered = JSON.parse(original); roleTampered.stages.architect.roleOutput.claims = [{ id: 'forged', description: 'forged', provenance: 'observed', evidence: ['fake'] }];
  await fs.writeFile(file, `${JSON.stringify(roleTampered, null, 2)}\n`); await assert.rejects(() => f.workflow.recover(proposal.proposalId), /ROLE_OUTPUT_INVALID|PROPOSAL_INTEGRITY_MISMATCH|PROPOSAL_STAGE_OUTPUT/); await fs.writeFile(file, original);
  const handoffTampered = JSON.parse(original); handoffTampered.handoffs[0].destinationRole = 'planner';
  await fs.writeFile(file, `${JSON.stringify(handoffTampered, null, 2)}\n`); await assert.rejects(() => f.workflow.recover(proposal.proposalId), /HANDOFF_(?:IDENTITY_MISMATCH|BINDING_REQUIRED|INVALID)|PROPOSAL_(?:INTEGRITY|HANDOFF)/); await fs.writeFile(file, original);
});

test('task and request identities are durable and exact replay is idempotent', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const first = await f.workflow.runStage(p.proposalId, 'product-owner', { requestId: 'request-fixed-1' });
  const stage = first.stages['product-owner']; assert.equal(stage.requestIdentity.requestId, 'request-fixed-1'); assert.equal(stage.requestIdentity.proposalId, p.proposalId); assert.ok(stage.taskId); assert.ok(stage.taskIdentityDigest); assert.equal(stage.roleOutput.requestId, 'request-fixed-1');
  const restarted = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }); const replay = await restarted.runStage(p.proposalId, 'product-owner', { requestId: 'request-fixed-1' }); assert.equal(replay.handoffs.length, 1);
  await assert.rejects(() => restarted.runStage(p.proposalId, 'product-owner', { requestId: 'request-fixed-1', inputIdentity: 'different-input' }), /PROPOSAL_REQUEST_CONFLICT/);
  await assert.rejects(() => restarted.runStage(p.proposalId, 'product-owner', { requestId: 'different-request' }), /PROPOSAL_REQUEST_CONFLICT/);
});

test('cross-proposal request identity substitution fails after restart', async t => {
  const f = await fixture(t); const first = await f.workflow.start({ project: f.project, objective: 'First API result.', context: f.context, alternatives: f.alternatives }); const second = await f.workflow.start({ project: f.project, objective: 'Second API result.', context: f.context, alternatives: f.alternatives });
  await f.workflow.runStage(first.proposalId, 'product-owner', { requestId: 'shared-request' }); await f.workflow.runStage(second.proposalId, 'product-owner', { requestId: 'other-request' });
  const firstFile = proposalPath(f, first.proposalId); const secondFile = proposalPath(f, second.proposalId); const firstRecord = JSON.parse(await fs.readFile(firstFile, 'utf8')); const secondRecord = JSON.parse(await fs.readFile(secondFile, 'utf8')); secondRecord.stages['product-owner'].requestIdentity = JSON.parse(JSON.stringify(firstRecord.stages['product-owner'].requestIdentity)); await fs.writeFile(secondFile, `${JSON.stringify(secondRecord, null, 2)}\n`);
  await assert.rejects(() => f.workflow.recover(second.proposalId), /PROPOSAL_(?:REQUEST_IDENTITY|INTEGRITY|EVIDENCE_BINDING)_MISMATCH/);
});

test('proposal freshness classifies caller context as unverified by default', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Observe repository state.', context: f.context, alternatives: f.alternatives });
  assert.equal(p.freshness.status, 'UNVERIFIED'); assert.equal(p.readiness, 'EVIDENCE_UNVERIFIED'); assert.deepEqual(p.evidenceProvenance.repositoryObserved, []); assert.ok(p.evidenceProvenance.unverified.includes('context'));
  assert.equal((await f.workflow.recover(p.proposalId)).freshness.status, 'UNVERIFIED');
});

test('verified freshness bundle persists and mismatched bundles fail closed', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Observe repository state.', context: f.context, alternatives: f.alternatives });
  const current = { schema: 'EC-ARCHAITECT-FRESHNESS-EVALUATION-V1', version: 1, policyVersion: 'freshness-orchestration-1', projectIdentityDigest: f.identity.identityDigest, repositoryRoot: f.identity.repositoryRoot, ...snapshotFields(f.identity.identityDigest, 'manifest-1', 'index-1', 'graph-1', { 'src/api.mjs': 'a'.repeat(64) }), sourceContentDigests: { 'src/api.mjs': 'a'.repeat(64) }, manifestDigest: 'manifest-1', indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1', evaluatedAt: new Date().toISOString(), status: 'CURRENT', reducedConfidence: false, diagnostics: [], sourceStatus: 'COMPLETE' };
  const verified = await f.workflow.revalidateFreshness(p.proposalId, current); assert.equal(verified.freshness.status, 'CURRENT'); assert.equal(verified.readiness, 'EVIDENCE_CURRENT'); assert.deepEqual(verified.evidenceProvenance.repositoryObserved, ['freshness-bound-evidence']);
  const other = await createProjectIdentity({ id: 'other-freshness-project', name: 'Other', repositoryPath: f.root });
  await assert.rejects(() => f.workflow.revalidateFreshness(p.proposalId, { ...current, projectIdentityDigest: other.identityDigest }), /PROPOSAL_FRESHNESS_BUNDLE_INVALID/);
  assert.equal((await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).recover(p.proposalId)).freshness.manifestDigest, 'manifest-1');
});

test('freshness identity corruption and malformed digest maps fail closed', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Validate evidence identity.', context: f.context, alternatives: f.alternatives });
  const current = { schema: 'EC-ARCHAITECT-FRESHNESS-EVALUATION-V1', version: 1, policyVersion: 'freshness-orchestration-1', projectIdentityDigest: f.identity.identityDigest, repositoryRoot: f.identity.repositoryRoot, ...snapshotFields(f.identity.identityDigest, 'manifest-1', 'index-1', 'graph-1', { 'src/api.mjs': 'a'.repeat(64) }), sourceContentDigests: { 'src/api.mjs': 'a'.repeat(64) }, manifestDigest: 'manifest-1', indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1', evaluatedAt: new Date().toISOString(), status: 'CURRENT', reducedConfidence: false, diagnostics: [], sourceStatus: 'COMPLETE' };
  await assert.rejects(() => f.workflow.revalidateFreshness(p.proposalId, { ...current, scanIdentityDigest: 'f'.repeat(64) }), /PROPOSAL_FRESHNESS_BUNDLE_INVALID/);
  await assert.rejects(() => f.workflow.revalidateFreshness(p.proposalId, { ...current, sourceContentDigests: { 'src/api.mjs': 'not-a-digest' } }), /PROPOSAL_FRESHNESS_BUNDLE_INVALID/);
  await assert.rejects(() => f.workflow.revalidateFreshness(p.proposalId, { ...current, sourceContentDigestCount: 2 }), /PROPOSAL_FRESHNESS_BUNDLE_INVALID/);
  const other = await createProjectIdentity({ id: 'other-snapshot', name: 'Other', repositoryPath: f.root }); await assert.rejects(() => f.workflow.revalidateFreshness(p.proposalId, { ...current, projectIdentityDigest: other.identityDigest }), /PROPOSAL_FRESHNESS_BUNDLE_INVALID/);
});

test('original/current freshness comparison detects additions deletions renames and index changes', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Compare repository evidence.', context: f.context, alternatives: f.alternatives });
  const original = { schema: 'EC-ARCHAITECT-FRESHNESS-EVALUATION-V1', version: 1, policyVersion: 'freshness-orchestration-1', projectIdentityDigest: f.identity.identityDigest, repositoryRoot: f.identity.repositoryRoot, ...snapshotFields(f.identity.identityDigest, 'manifest-1', 'index-1', 'graph-1', { 'src/api.mjs': 'a'.repeat(64), 'old.mjs': 'b'.repeat(64) }), sourceContentDigests: { 'src/api.mjs': 'a'.repeat(64), 'old.mjs': 'b'.repeat(64) }, manifestDigest: 'manifest-1', indexSnapshotId: 'index-1', graphSnapshotId: 'graph-1', evaluatedAt: new Date().toISOString(), status: 'CURRENT', reducedConfidence: false, diagnostics: [], sourceStatus: 'COMPLETE' };
  const current = { ...original, ...snapshotFields(f.identity.identityDigest, 'manifest-2', 'index-2', 'graph-2', { 'src/api.mjs': 'c'.repeat(64), 'new.mjs': 'd'.repeat(64) }), sourceContentDigests: { 'src/api.mjs': 'c'.repeat(64), 'new.mjs': 'd'.repeat(64) }, manifestDigest: 'manifest-2', indexSnapshotId: 'index-2', graphSnapshotId: 'graph-2', evaluatedAt: new Date().toISOString() };
  validateFreshnessSnapshot(original, { requireCurrent: true }); const assessed = compareFreshnessSnapshots(original, current); assert.equal(assessed.outcome, 'STALE'); assert.deepEqual(assessed.changed, ['src/api.mjs']); assert.deepEqual(assessed.missing, ['old.mjs']); assert.deepEqual(assessed.added, ['new.mjs']); assert.equal(assessed.original.manifestDigest, 'manifest-1'); assert.equal(assessed.current.manifestDigest, 'manifest-2');
  await f.workflow.revalidateFreshness(p.proposalId, original); const restarted = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }); const recovered = await restarted.recover(p.proposalId); assert.equal(recovered.freshness.manifestDigest, 'manifest-1');
});

test('freshness comparison classifies unique content-preserving renames and rejects ambiguous matches', async t => {
  const f = await fixture(t); const fields = (map, manifest = 'm', index = 'i', graph = 'g') => ({ schema: 'EC-ARCHAITECT-FRESHNESS-EVALUATION-V1', version: 1, policyVersion: 'freshness-orchestration-1', projectIdentityDigest: f.identity.identityDigest, repositoryRoot: f.identity.repositoryRoot, ...snapshotFields(f.identity.identityDigest, manifest, index, graph, map), sourceContentDigests: map, manifestDigest: manifest, indexSnapshotId: index, graphSnapshotId: graph, evaluatedAt: new Date().toISOString(), status: 'CURRENT', reducedConfidence: false, diagnostics: [], sourceStatus: 'COMPLETE' });
  const original = fields({ 'old.js': 'a'.repeat(64), 'stay.js': 'b'.repeat(64) }); const renamed = fields({ 'new.js': 'a'.repeat(64), 'stay.js': 'b'.repeat(64) }, 'm2', 'i2', 'g2');
  const assessed = compareFreshnessSnapshots(original, renamed); assert.deepEqual(assessed.renamed, [{ from: 'old.js', to: 'new.js', contentSha256: 'a'.repeat(64) }]); assert.deepEqual(assessed.missing, ['old.js']); assert.deepEqual(assessed.added, ['new.js']);
  const ambiguous = fields({ 'new-a.js': 'a'.repeat(64), 'new-b.js': 'a'.repeat(64) }, 'm3', 'i3', 'g3'); assert.deepEqual(compareFreshnessSnapshots(fields({ 'old.js': 'a'.repeat(64) }), ambiguous).renamed, []);
});

test('stale freshness is persisted as a readiness downgrade and completed outputs require revision', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Observe repository state.', context: f.context, alternatives: f.alternatives });
  const stale = { schema: 'EC-ARCHAITECT-FRESHNESS-EVALUATION-V1', version: 1, policyVersion: 'freshness-orchestration-1', projectIdentityDigest: f.identity.identityDigest, repositoryRoot: f.identity.repositoryRoot, ...snapshotFields(f.identity.identityDigest, 'manifest-old', 'index-old', 'graph-old', { 'src/api.mjs': 'b'.repeat(64) }), sourceContentDigests: { 'src/api.mjs': 'b'.repeat(64) }, manifestDigest: 'manifest-old', indexSnapshotId: 'index-old', graphSnapshotId: 'graph-old', evaluatedAt: new Date().toISOString(), status: 'STALE', reducedConfidence: true, diagnostics: ['FRESHNESS_SOURCE_DIGEST_CHANGED'], sourceStatus: 'COMPLETE' };
  const downgraded = await f.workflow.revalidateFreshness(p.proposalId, stale); assert.equal(downgraded.readiness, 'EVIDENCE_UNVERIFIED'); assert.equal(downgraded.freshness.status, 'STALE');
  await f.workflow.runStage(p.proposalId, 'product-owner'); await assert.rejects(() => f.workflow.revalidateFreshness(p.proposalId, stale), /PROPOSAL_FRESHNESS_REVISION_REQUIRED/);
});

test('durable cancellation rejects completed operations and preserves outputs', async t => {
  const f = await fixture(t); const completed = await complete(f); const proposal = completed.proposal;
  await assert.rejects(() => f.workflow.cancel(proposal.proposalId, { role: 'planner', cancellationId: 'cancel-completed' }), /PROPOSAL_CANCELLATION_COMPLETED/);
  const recovered = await f.workflow.recover(proposal.proposalId); assert.equal(recovered.state, 'PROPOSAL_READY'); assert.equal(recovered.cancellations.length, 0); assert.equal(recovered.stages.planner.status, 'COMPLETED');
});

test('durable cancellation identity is persisted and late stage publication is rejected', async t => {
  const f = await fixture(t); const proposal = await f.workflow.start({ project: f.project, objective: 'Cancel an active proposal.', context: f.context, alternatives: f.alternatives });
  const originalSave = f.workflow.store.save.bind(f.workflow.store); let requested = false; const cancellationStates = [];
  const ownedFile = path.join(f.root, 'cancel-owned.tmp'); await fs.writeFile(ownedFile, 'owned');
  f.workflow.store.save = async value => { const saved = await originalSave(value); if (saved.cancellations[0]) cancellationStates.push(saved.cancellations[0].status); if (!requested && saved.stages['product-owner'].status === 'PROCESSING') { requested = true; await f.workflow.cancel(proposal.proposalId, { role: 'product-owner', cancellationId: 'cancel-active', resources: [{ path: ownedFile, ownerToken: proposal.stages['product-owner'].taskId }] }); } return saved; };
  await assert.rejects(() => f.workflow.runStage(proposal.proposalId, 'product-owner'), /PROPOSAL_CANCELLED/);
  const recovered = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).recover(proposal.proposalId); assert.deepEqual(cancellationStates.slice(-3), ['CANCELLATION_REQUESTED', 'CANCELLING', 'CANCELLED']); assert.equal(recovered.state, 'CANCELLED'); assert.equal(recovered.cancellations[0].cancellationId, 'cancel-active'); assert.equal(recovered.stages['product-owner'].status, 'PROCESSING');
  await f.workflow.cleanupCancellationResources(proposal.proposalId, 'cancel-active'); assert.equal((await fs.stat(ownedFile).catch(error => error.code)), 'ENOENT'); await f.workflow.cleanupCancellationResources(proposal.proposalId, 'cancel-active'); const replay = await f.workflow.cancel(proposal.proposalId, { role: 'product-owner', cancellationId: 'cancel-active' }); assert.equal(replay.cancellations.length, 1);
});

test('filesystem-backed freshness revalidation persists scan and source digest identities', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Observe repository state.', context: f.context, alternatives: f.alternatives });
  await fs.mkdir(f.data, { recursive: true });
  const verified = await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data });
  assert.equal(verified.freshness.status, 'CURRENT'); assert.ok(verified.freshness.scanId); assert.ok(verified.freshness.scanIdentityDigest); assert.ok(verified.freshness.repositorySnapshotId); assert.ok(verified.freshness.sourceContentDigests['app.js']);
  const restarted = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }); const recovered = await restarted.recover(p.proposalId); assert.equal(recovered.freshness.scanIdentityDigest, verified.freshness.scanIdentityDigest); assert.equal(recovered.freshness.sourceContentDigests['app.js'], verified.freshness.sourceContentDigests['app.js']);
  await fs.writeFile(path.join(f.root, 'app.js'), 'export const app = false; // changed snapshot bytes\n');
  const changed = await restarted.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data });
  assert.equal(changed.freshnessAssessment.outcome, 'STALE'); assert.equal(changed.readiness, 'EVIDENCE_UNVERIFIED'); assert.notEqual(changed.freshnessAssessment.current.scanIdentityDigest, verified.freshness.scanIdentityDigest); assert.notEqual(changed.freshnessAssessment.current.sourceContentDigests['app.js'], verified.freshness.sourceContentDigests['app.js']);
  await fs.rm(path.join(f.root, 'app.js')); await fs.writeFile(path.join(f.root, 'new.js'), 'export const replacement = true;\\n');
  const shapeChanged = await restarted.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data });
  assert.ok(['STALE', 'INCONSISTENT'].includes(shapeChanged.freshnessAssessment.outcome)); if (shapeChanged.freshnessAssessment.outcome === 'STALE') { assert.ok(shapeChanged.freshnessAssessment.missing.includes('app.js')); assert.ok(shapeChanged.freshnessAssessment.added.includes('new.js')); } assert.equal((await restarted.recover(p.proposalId)).freshnessAssessment.original.scanIdentityDigest, verified.freshness.scanIdentityDigest);
});

test('filesystem manifest mutation is classified as a stale repository revision', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Track manifest revision.', context: f.context, alternatives: f.alternatives });
  await fs.mkdir(f.data, { recursive: true });
  const baseline = await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data });
  await fs.writeFile(path.join(f.root, '.gitignore'), 'src/api.mjs\napp.js\n');
  const changed = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data });
  assert.equal(changed.freshnessAssessment.outcome, 'STALE');
  assert.ok(changed.freshnessAssessment.diagnostics.includes('FRESHNESS_MANIFEST_CHANGED'));
  assert.notEqual(changed.freshnessAssessment.current.manifestDigest, baseline.freshness.manifestDigest);
  assert.equal(changed.readiness, 'EVIDENCE_UNVERIFIED');
  assert.equal((await f.workflow.recover(p.proposalId)).freshnessAssessment.original.manifestDigest, baseline.freshness.manifestDigest);
});

test('filesystem-backed rename assessment preserves both path identities', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Track a path rename.', context: f.context, alternatives: f.alternatives }); await fs.mkdir(f.data, { recursive: true });
  await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); await fs.rename(path.join(f.root, 'app.js'), path.join(f.root, 'renamed.js'));
  const result = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data });
  assert.ok(['STALE', 'INCONSISTENT'].includes(result.freshnessAssessment.outcome));
  if (result.freshnessAssessment.outcome === 'STALE') assert.deepEqual(result.freshnessAssessment.renamed, [{ from: 'app.js', to: 'renamed.js', contentSha256: result.freshnessAssessment.original.sourceContentDigests['app.js'] }]);
  assert.equal(result.freshnessAssessment.original.sourceContentDigests['app.js'] != null, true);
});

test('injected partial stable read fails closed and preserves the last verified snapshot', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Handle incomplete evidence reads.', context: f.context, alternatives: f.alternatives });
  await fs.mkdir(f.data, { recursive: true });
  const baseline = await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data });
  const partial = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, {
    dataDirectory: f.data,
    readHooks: { afterOpen: ({ entry }) => { if (entry.path === 'app.js') throw new Error('INJECTED_PARTIAL_READ'); } },
  });
  assert.equal(partial.freshnessAssessment.outcome, 'INCONSISTENT');
  assert.equal(partial.readiness, 'EVIDENCE_UNVERIFIED');
  assert.ok(partial.freshnessAssessment.current.diagnostics.includes('FRESHNESS_REFRESH_READ_INCOMPLETE'));
  assert.equal(partial.freshnessAssessment.original.scanIdentityDigest, baseline.freshness.scanIdentityDigest);
  const recovered = await f.workflow.recover(p.proposalId);
  assert.equal(recovered.freshnessAssessment.original.repositorySnapshotId, baseline.freshness.repositorySnapshotId);
});

test('manifest and directory failures through proposal revalidation persist fail-closed history', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Handle discovery failures.', context: f.context, alternatives: f.alternatives }); await fs.mkdir(f.data, { recursive: true });
  const baseline = await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data });
  const failManifest = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data, discoveryHooks: { readIgnore: async () => { throw Object.assign(new Error('INJECTED_MANIFEST_READ'), { code: 'EIO' }); } } });
  assert.equal(failManifest.freshnessAssessment.outcome, 'INCONSISTENT'); assert.equal(failManifest.readiness, 'EVIDENCE_UNVERIFIED');
  const failDirectory = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data, discoveryHooks: { readdir: async () => { throw Object.assign(new Error('INJECTED_DIRECTORY_READ'), { code: 'EIO' }); } } });
  assert.equal(failDirectory.freshnessAssessment.outcome, 'INCONSISTENT'); assert.equal(failDirectory.freshnessAssessmentHistory.length, 3); assert.equal(failDirectory.freshnessAssessmentHistory[0].assessmentId, baseline.freshnessAssessment.assessmentId); assert.equal(failDirectory.freshnessAssessmentHistory[1].outcome, 'INCONSISTENT');
  const recovered = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); assert.equal(recovered.freshnessAssessment.outcome, 'CURRENT'); assert.equal(recovered.freshnessAssessmentHistory.length, 4); assert.equal(recovered.freshnessAssessmentHistory[1].current.scanIdentityDigest, undefined);
  const reloaded = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).recover(p.proposalId); assert.equal(reloaded.freshnessAssessmentHistory.length, 4); assert.equal(reloaded.freshnessAssessmentHistory[1].outcome, 'INCONSISTENT');
});

test('manifest failure after partial observation does not create false deletions and recovers', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Exercise late manifest failure.', context: f.context, alternatives: f.alternatives }); await fs.mkdir(f.data, { recursive: true });
  const baseline = await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); let ignoreCalls = 0;
  const failed = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data, discoveryHooks: { readIgnore: async directory => { if (++ignoreCalls === 1) return []; throw Object.assign(new Error('INJECTED_LATE_MANIFEST_READ'), { code: 'EIO' }); } } });
  assert.equal(failed.freshnessAssessment.outcome, 'INCONSISTENT'); assert.equal(failed.readiness, 'EVIDENCE_UNVERIFIED'); assert.deepEqual(failed.freshnessAssessment.missing, []); assert.equal(failed.freshnessAssessment.original.scanIdentityDigest, baseline.freshness.scanIdentityDigest);
  const recovered = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); assert.equal(recovered.freshnessAssessment.outcome, 'CURRENT'); assert.equal(recovered.freshnessAssessmentHistory.length, 3); assert.equal(recovered.freshnessAssessmentHistory[1].outcome, 'INCONSISTENT');
});

test('directory enumeration failure after partial observation does not create false deletions and recovers', async t => {
  const f = await fixture(t); await fs.mkdir(path.join(f.root, 'nested'), { recursive: true }); await fs.writeFile(path.join(f.root, 'nested', 'nested.js'), 'export const nested = true;\n'); const p = await f.workflow.start({ project: f.project, objective: 'Exercise late enumeration failure.', context: f.context, alternatives: f.alternatives }); await fs.mkdir(f.data, { recursive: true });
  const baseline = await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); let readdirCalls = 0;
  const failed = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data, discoveryHooks: { readdir: async (directory, options) => { if (++readdirCalls === 1) return fs.readdir(directory, options); throw Object.assign(new Error('INJECTED_LATE_DIRECTORY_READ'), { code: 'EIO' }); } } });
  assert.equal(failed.freshnessAssessment.outcome, 'INCONSISTENT'); assert.equal(failed.readiness, 'EVIDENCE_UNVERIFIED'); assert.deepEqual(failed.freshnessAssessment.missing, []); assert.equal(failed.freshnessAssessment.original.sourceContentDigestCount, baseline.freshness.sourceContentDigestCount);
  const recovered = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); assert.equal(recovered.freshnessAssessment.outcome, 'CURRENT'); assert.equal(recovered.freshnessAssessmentHistory.at(-2).outcome, 'INCONSISTENT');
});

test('real filesystem rename permutations retain history and classify conservatively', async t => {
  const run = async (t, setup, mutate, verify) => { const f = await fixture(t); await setup(f); const p = await f.workflow.start({ project: f.project, objective: 'Exercise filesystem rename.', context: f.context, alternatives: f.alternatives }); await fs.mkdir(f.data, { recursive: true }); const baseline = await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); await mutate(f); const changed = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); verify(baseline, changed); const reloaded = await new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }).recover(p.proposalId); assert.equal(reloaded.freshnessAssessmentHistory.length, 2); assert.equal(reloaded.freshnessAssessmentHistory[0].current.scanIdentityDigest, baseline.freshness.scanIdentityDigest); };
  await run(t, async () => {}, async f => fs.rename(path.join(f.root, 'app.js'), path.join(f.root, 'renamed.js')), (base, current) => { assert.equal(current.freshnessAssessment.outcome, 'STALE'); assert.equal(current.freshnessAssessment.renamed.length, 1); });
  await run(t, async f => { await fs.writeFile(path.join(f.root, 'one.js'), 'export const one = true;\n'); await fs.writeFile(path.join(f.root, 'two.js'), 'export const two = true;\n'); }, async f => { await fs.rename(path.join(f.root, 'one.js'), path.join(f.root, 'one-renamed.js')); await fs.rename(path.join(f.root, 'two.js'), path.join(f.root, 'two-renamed.js')); }, (base, current) => { assert.equal(current.freshnessAssessment.outcome, 'STALE'); assert.equal(current.freshnessAssessment.renamed.length, 2); });
  await run(t, async f => { await fs.writeFile(path.join(f.root, 'source.js'), 'export const source = true;\n'); await fs.writeFile(path.join(f.root, 'delete.js'), 'export const gone = true;\n'); }, async f => { await fs.rename(path.join(f.root, 'source.js'), path.join(f.root, 'source-renamed.js')); await fs.writeFile(path.join(f.root, 'added.js'), 'export const added = true;\n'); await fs.rm(path.join(f.root, 'delete.js')); await fs.writeFile(path.join(f.root, 'app.js'), 'export const app = changed;\n'); }, (base, current) => { assert.equal(current.freshnessAssessment.outcome, 'STALE'); assert.equal(current.freshnessAssessment.renamed.length, 1); assert.ok(current.freshnessAssessment.added.includes('added.js')); assert.ok(current.freshnessAssessment.missing.includes('delete.js')); assert.ok(current.freshnessAssessment.changed.includes('app.js')); });
  await run(t, async f => { await fs.writeFile(path.join(f.root, 'dup-a.js'), 'export const duplicate = true;\n'); await fs.writeFile(path.join(f.root, 'dup-b.js'), 'export const duplicate = true;\n'); }, async f => { await fs.rm(path.join(f.root, 'dup-a.js')); await fs.rename(path.join(f.root, 'dup-b.js'), path.join(f.root, 'dup-c.js')); await fs.writeFile(path.join(f.root, 'dup-d.js'), 'export const duplicate = true;\n'); }, (base, current) => { assert.equal(current.freshnessAssessment.outcome, 'STALE'); assert.equal(current.freshnessAssessment.renamed.length, 0); });
});

test('tampered or substituted freshness assessment history fails closed', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Protect assessment history.', context: f.context, alternatives: f.alternatives }); await fs.mkdir(f.data, { recursive: true }); await f.workflow.revalidateFreshnessFromRepository(p.proposalId, { dataDirectory: f.data }); const file = proposalPath(f, p.proposalId); const original = await fs.readFile(file, 'utf8');
  const tampered = JSON.parse(original); tampered.freshnessAssessmentHistory[0].assessmentId = ''; await fs.writeFile(file, `${JSON.stringify(tampered, null, 2)}\n`); await assert.rejects(() => f.workflow.recover(p.proposalId), /PROPOSAL_FRESHNESS_HISTORY_INVALID|PROPOSAL_INTEGRITY_MISMATCH/); await fs.writeFile(file, original);
});

test('stage order and invalid lifecycle transitions are rejected', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  await assert.rejects(() => f.workflow.runStage(p.proposalId, 'planner'), /PROPOSAL_STAGE_ORDER_INVALID/);
  await f.workflow.runStage(p.proposalId, 'product-owner'); await assert.rejects(() => f.workflow.runStage(p.proposalId, 'planner'), /PROPOSAL_STAGE_ORDER_INVALID/);
});

test('duplicate stage execution is idempotent and does not duplicate handoffs', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const first = await f.workflow.runStage(p.proposalId, 'product-owner'); const second = await f.workflow.runStage(p.proposalId, 'product-owner');
  assert.equal(second.handoffs.length, 1); assert.equal(second.stages['product-owner'].outputId, first.stages['product-owner'].outputId);
});

test('insufficient architecture evidence blocks while preserving Product Owner output', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Improve the API.', context: f.context }); await f.workflow.runStage(p.proposalId, 'product-owner');
  await assert.rejects(() => f.workflow.runStage(p.proposalId, 'architect'), /PROPOSAL_ARCHITECTURE_EVIDENCE_INSUFFICIENT/); const recovered = await f.workflow.recover(p.proposalId);
  assert.equal(recovered.state, 'BLOCKED'); assert.equal(recovered.stages['product-owner'].status, 'COMPLETED'); assert.equal(recovered.stages.architect.status, 'FAILED');
});

test('failed stage can be retried after evidence is supplied', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Improve the API.', context: f.context }); await f.workflow.runStage(p.proposalId, 'product-owner');
  await assert.rejects(() => f.workflow.runStage(p.proposalId, 'architect')); const stored = await f.workflow.recover(p.proposalId); stored.alternatives = f.alternatives; stored.revision += 1; const store = new ProposalStore(f.data, f.identity); await store.save(stored);
  await f.workflow.runStage(p.proposalId, 'architect'); assert.equal((await f.workflow.recover(p.proposalId)).stages.architect.status, 'COMPLETED');
});

test('project identity isolation rejects a foreign workflow store', async t => {
  const f = await fixture(t); const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-r2b-other-')); t.after(() => fs.rm(otherRoot, { recursive: true, force: true }));
  const other = await createProjectIdentity({ id: f.project.id, name: 'Other', repositoryPath: otherRoot }); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  await assert.rejects(() => new ProposalStore(f.data, other).get(p.proposalId), /PROPOSAL_PROJECT_MISMATCH/);
});

test('revision preserves prior proposal and invalidates stage outputs', async t => {
  const f = await fixture(t); const { proposal } = await complete(f); const revised = await f.workflow.revise(proposal.proposalId, { objective: 'Add a revised API capability so that clients receive a result.', alternatives: f.alternatives });
  assert.equal(revised.proposalRevision, 2); assert.equal(revised.state, 'CREATED'); assert.equal(revised.revisionHistory.length, 1); assert.equal(revised.revisionHistory[0].state, 'PROPOSAL_READY'); assert.equal(revised.stages.architect.status, 'PENDING');
});

test('concurrent saves reject stale proposal revisions', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives }); const store = new ProposalStore(f.data, f.identity); const left = await store.get(p.proposalId); const right = await store.get(p.proposalId); left.status = 'left'; left.revision += 1; await store.save(left); right.status = 'right'; right.revision += 1; await assert.rejects(() => store.save(right), /PROPOSAL_CONCURRENT_UPDATE/);
});

test('direct unchanged-revision saves are rejected without changing persisted state', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const store = new ProposalStore(f.data, f.identity); const loaded = await store.get(p.proposalId); const before = JSON.stringify(await store.get(p.proposalId));
  loaded.status = 'mutated-without-revision';
  await assert.rejects(() => store.save(loaded), /PROPOSAL_REVISION_REQUIRED/);
  assert.equal(JSON.stringify(await store.get(p.proposalId)), before);
});

test('accepted saves advance revision and survive reload', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const store = new ProposalStore(f.data, f.identity); const loaded = await store.get(p.proposalId); loaded.status = 'updated'; loaded.revision += 1; const saved = await store.save(loaded);
  assert.equal(saved.revision, 1); const recovered = await store.get(p.proposalId); assert.equal(recovered.status, 'updated'); assert.equal(recovered.revision, 1);
});

test('stale writer is rejected even when it does not advance its revision', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const store = new ProposalStore(f.data, f.identity); const first = await store.get(p.proposalId); const stale = await store.get(p.proposalId);
  first.status = 'first'; first.revision += 1; await store.save(first); stale.status = 'stale';
  await assert.rejects(() => store.save(stale), /PROPOSAL_CONCURRENT_UPDATE/);
  assert.equal((await store.get(p.proposalId)).status, 'first');
});

test('simultaneous stage calls cannot duplicate persisted output or handoff', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const results = await Promise.allSettled([
    f.workflow.runStage(p.proposalId, 'product-owner'),
    f.workflow.runStage(p.proposalId, 'product-owner'),
  ]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(results.filter(item => item.status === 'rejected').length, 1);
  const recovered = await f.workflow.recover(p.proposalId);
  assert.equal(recovered.stages['product-owner'].status, 'COMPLETED');
  assert.equal(recovered.handoffs.length, 1);
  assert.equal(recovered.revision, 2);
});

test('planner output never grants execution authorization or invokes Developer', async t => {
  const f = await fixture(t); const { proposal } = await complete(f); assert.equal(proposal.stages.planner.output.executionAuthorized, false); assert.equal(proposal.stages.planner.output.tasks[0].authorizationGranted, false); assert.equal(proposal.handoffs.some(item => item.destinationRole === 'developer'), false);
});

test('unresolved requirements are preserved instead of silently resolved', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Improve the API.', context: f.context, alternatives: f.alternatives }); const result = await f.workflow.runStage(p.proposalId, 'product-owner');
  assert.ok(result.unresolvedQuestions.length > 0); assert.equal(result.stages['product-owner'].output.requirements.interpretationConfidence, 'low');
});

test('proposal integrity is deterministic across reordered JSON keys and restart', async t => {
  const f = await fixture(t); const { proposal, recovered } = await complete(f); const file = proposalPath(f, proposal.proposalId);
  const original = JSON.parse(await fs.readFile(file, 'utf8')); const reordered = Object.fromEntries(Object.entries(original).reverse());
  await fs.writeFile(file, `${JSON.stringify(reordered, null, 2)}\n`);
  const afterRestart = await f.workflow.recover(proposal.proposalId);
  assert.equal(afterRestart.proposalIntegrity, recovered.proposalIntegrity);
});

test('tampering with every persisted evidence-bearing field fails closed', async t => {
  const f = await fixture(t); const { proposal } = await complete(f); const file = proposalPath(f, proposal.proposalId); const original = await fs.readFile(file, 'utf8');
  const mutations = [
    ['context', value => ({ ...value, files: [{ path: 'forged.mjs' }] })],
    ['scan', () => ({ scanId: 'forged-scan', files: ['forged.mjs'] })],
    ['memory', value => [...value, { subject: 'forged-memory' }]],
    ['stages', value => ({ ...value, 'product-owner': { ...value['product-owner'], output: { ...value['product-owner'].output, request: 'forged-request' } } })],
    ['handoffs', value => value.map((item, index) => index === 0 ? { ...item, route: 'product-owner->developer' } : item)],
    ['history', value => [...value, { state: 'FORGED', actor: 'attacker', at: new Date().toISOString(), evidence: [] }]],
    ['risks', value => [...value, 'forged-risk']],
    ['unresolvedQuestions', value => [...value, 'forged-question']],
  ];
  for (const [field, mutate] of mutations) {
    const record = JSON.parse(original); record[field] = mutate(record[field]); await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
    await assert.rejects(() => f.workflow.recover(proposal.proposalId), /(?:PROPOSAL_(?:INTEGRITY_MISMATCH|HANDOFF_INVALID|STAGE_OUTPUT|CONTRACT|EVIDENCE_BINDING|HISTORY_BINDING)|HANDOFF_(?:INVALID|IDENTITY_MISMATCH))/ , field);
    await fs.writeFile(file, original);
  }
});

test('incomplete or mismatched persisted integrity is rejected', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives }); const file = proposalPath(f, p.proposalId);
  const record = JSON.parse(await fs.readFile(file, 'utf8')); delete record.proposalIntegrity; await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
  await assert.rejects(() => f.workflow.recover(p.proposalId), /PROPOSAL_INTEGRITY_MISMATCH/);
});

test('valid evidence and records from another proposal cannot be substituted', async t => {
  const f = await fixture(t);
  const first = await f.workflow.start({ project: f.project, objective: 'First proposal so that clients receive a result.', context: { ...f.context, files: [{ path: 'src/api.mjs', proposal: 'first' }] }, scan: { scanId: 'scan-first' }, memory: [{ memoryId: 'memory-first' }], evidence: ['evidence:first'], alternatives: f.alternatives });
  const second = await f.workflow.start({ project: f.project, objective: 'Second proposal so that clients receive a result.', context: { ...f.context, files: [{ path: 'src/api.mjs', proposal: 'second' }] }, scan: { scanId: 'scan-second' }, memory: [{ memoryId: 'memory-second' }], evidence: ['evidence:second'], alternatives: f.alternatives });
  await f.workflow.runStage(first.proposalId, 'product-owner'); await f.workflow.runStage(first.proposalId, 'architect'); const firstCompleted = await f.workflow.runStage(first.proposalId, 'planner');
  const secondCompleted = (await (async () => { await f.workflow.runStage(second.proposalId, 'product-owner'); await f.workflow.runStage(second.proposalId, 'architect'); return f.workflow.runStage(second.proposalId, 'planner'); })());
  await f.workflow.revise(second.proposalId, { objective: 'Second revised proposal so that clients receive a result.', alternatives: f.alternatives });
  const firstFile = proposalPath(f, firstCompleted.proposalId); const original = await fs.readFile(firstFile, 'utf8'); const foreign = await f.workflow.recover(second.proposalId);
  const mutations = ['context', 'scan', 'memory', 'sourceEvidence', 'stages', 'handoffs', 'revisionHistory'];
  for (const field of mutations) {
    const record = JSON.parse(original); record[field] = JSON.parse(JSON.stringify(foreign[field])); await fs.writeFile(firstFile, `${JSON.stringify(record, null, 2)}\n`);
    await assert.rejects(() => f.workflow.recover(firstCompleted.proposalId), /PROPOSAL_(?:EVIDENCE_BINDING|STAGE_OUTPUT_BINDING|TASK_IDENTITY|REQUEST_IDENTITY|HANDOFF_BINDING|HISTORY_BINDING|INTEGRITY)_MISMATCH|HANDOFF_INVALID/, field);
    await fs.writeFile(firstFile, original);
  }
  assert.equal((await f.workflow.recover(firstCompleted.proposalId)).proposalId, first.proposalId); assert.equal(secondCompleted.proposalId, second.proposalId);
});

test('atomic publication uses owner-only permissions and excludes temporary files', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives }); const file = proposalPath(f, p.proposalId);
  const stat = await fs.stat(file); assert.equal(stat.mode & 0o777, 0o600);
  await fs.writeFile(`${file}.tmp-interrupted`, '{"partial":');
  const listed = await f.workflow.store.list(); assert.equal(listed.length, 1); assert.equal(listed[0].proposalId, p.proposalId);
});

test('write, sync, and rename failures do not publish partial proposals', async t => {
  const f = await fixture(t); const objective = 'Add an API so that clients receive a result.';
  for (const mode of ['write', 'sync', 'rename']) {
    const failedStore = new ProposalStore(f.data, f.identity, { publicationFs: publicationFailureFs(mode) });
    const failedWorkflow = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity, store: failedStore });
    await assert.rejects(() => failedWorkflow.start({ project: f.project, objective, context: f.context, alternatives: f.alternatives }), new RegExp(`INJECTED_${mode === 'write' ? 'WRITEFILE' : mode.toUpperCase()}_FAILURE`));
    assert.equal((await failedStore.list()).length, 0);
  }
});

test('directory synchronization is best-effort where the platform does not support it', async t => {
  const f = await fixture(t); const store = new ProposalStore(f.data, f.identity, { publicationFs: publicationFailureFs('directory-sync') }); const workflow = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity, store });
  const proposal = await workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  assert.equal((await workflow.recover(proposal.proposalId)).proposalId, proposal.proposalId);
});

test('failed atomic save preserves the previously published proposal', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const failedStore = new ProposalStore(f.data, f.identity, { publicationFs: publicationFailureFs('rename') }); const loaded = await failedStore.get(p.proposalId); loaded.status = 'unpublished'; loaded.revision += 1;
  await assert.rejects(() => failedStore.save(loaded), /INJECTED_RENAME_FAILURE/);
  const recovered = await f.workflow.recover(p.proposalId); assert.equal(recovered.status, 'DRAFT'); assert.equal(recovered.revision, 0);
});

test('concurrent creation publishes one complete proposal and deduplicates the other', async t => {
  const f = await fixture(t); const first = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }); const proposal = await createProposal({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const stores = [new ProposalStore(f.data, f.identity), new ProposalStore(f.data, f.identity)]; const results = await Promise.all(stores.map(store => store.create(JSON.parse(JSON.stringify(proposal)))));
  assert.equal(results.filter(item => item.duplicate).length, 1); assert.equal(results.filter(item => !item.duplicate).length, 1); assert.equal((await first.recover(proposal.proposalId)).proposalIntegrity, proposal.proposalIntegrity);
});

test('malformed final publication is never returned as a valid proposal', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives }); const file = proposalPath(f, p.proposalId);
  await fs.writeFile(file, '{"truncated":'); await assert.rejects(() => f.workflow.recover(p.proposalId));
});

test('live owner blocks competing acquisition conservatively', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  await writeLock(f, p.proposalId, { token: 'live-owner', pid: process.pid, processStartIdentity: processStart(process.pid), acquiredAt: new Date().toISOString() });
  const loaded = await f.workflow.recover(p.proposalId); loaded.revision += 1;
  await assert.rejects(() => new ProposalStore(f.data, f.identity).save(loaded), /PROPOSAL_STORE_BUSY/);
  assert.equal(JSON.parse(await fs.readFile(lockPath(f, p.proposalId), 'utf8')).token, 'live-owner');
});

test('terminated owner is reclaimed and replacement owner can publish', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  await writeLock(f, p.proposalId, { token: 'terminated-owner', pid: 99999999, processStartIdentity: 'terminated-process', acquiredAt: new Date().toISOString() });
  const loaded = await f.workflow.recover(p.proposalId); loaded.status = 'reclaimed'; loaded.revision += 1; await new ProposalStore(f.data, f.identity).save(loaded);
  assert.equal((await f.workflow.recover(p.proposalId)).status, 'reclaimed');
});

test('PID reuse with a different process-start identity is reclaimed', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  await writeLock(f, p.proposalId, { token: 'reused-pid', pid: process.pid, processStartIdentity: 'different-start-time', acquiredAt: new Date().toISOString() });
  const loaded = await f.workflow.recover(p.proposalId); loaded.status = 'pid-reuse-safe'; loaded.revision += 1; await new ProposalStore(f.data, f.identity).save(loaded);
  assert.equal((await f.workflow.recover(p.proposalId)).status, 'pid-reuse-safe');
});

test('malformed or ambiguous lock remains in place and fails closed', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives }); const lock = lockPath(f, p.proposalId);
  await fs.writeFile(lock, '{malformed'); const loaded = await f.workflow.recover(p.proposalId); loaded.revision += 1;
  await assert.rejects(() => new ProposalStore(f.data, f.identity).save(loaded), /PROPOSAL_LOCK_AMBIGUOUS/);
  assert.equal(await fs.readFile(lock, 'utf8'), '{malformed');
});

test('owner-token mismatch cannot remove a replacement lock', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives }); const lock = lockPath(f, p.proposalId);
  const replacement = { schema: 'EC-ARCHAITECT-PROPOSAL-LOCK-V1', version: 1, token: 'replacement-owner', pid: process.pid, processStartIdentity: processStart(process.pid), lockId: lockId(f, p.proposalId), acquiredAt: new Date().toISOString() };
  const publicationFs = Object.create(fs); publicationFs.rename = async (...args) => { if (String(args[0]).includes('.tmp-')) await fs.writeFile(lock, JSON.stringify(replacement)); return fs.rename(...args); };
  const loaded = await new ProposalStore(f.data, f.identity).get(p.proposalId); loaded.status = 'published'; loaded.revision += 1;
  await new ProposalStore(f.data, f.identity, { publicationFs }).save(loaded);
  assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).token, 'replacement-owner');
});

test('a terminated child-process owner is reclaimed after restart-like acquisition', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives }); const lock = lockPath(f, p.proposalId);
  const childCode = `const fs=require('node:fs/promises'); const {spawnSync}=require('node:child_process'); const pid=process.pid; const start=spawnSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8'}).stdout.trim(); fs.writeFile(process.argv[1], JSON.stringify({schema:'EC-ARCHAITECT-PROPOSAL-LOCK-V1',version:1,token:'child-owner',pid,processStartIdentity:start,lockId:process.argv[2],acquiredAt:new Date().toISOString()})).then(()=>process.exit(0));`;
  const child = spawn(process.execPath, ['-e', childCode, lock, lockId(f, p.proposalId)], { stdio: ['ignore', 'ignore', 'pipe'] }); await exitPromise(child);
  const loaded = await f.workflow.recover(p.proposalId); loaded.status = 'child-reclaimed'; loaded.revision += 1; await new ProposalStore(f.data, f.identity).save(loaded);
  assert.equal((await f.workflow.recover(p.proposalId)).status, 'child-reclaimed');
});

test('concurrent writers in separate processes serialize and reject the stale writer', async t => {
  const f = await fixture(t); const p = await f.workflow.start({ project: f.project, objective: 'Add an API so that clients receive a result.', context: f.context, alternatives: f.alternatives });
  const testDirectory = path.dirname(fileURLToPath(import.meta.url)); const moduleUrl = pathToFileURL(path.resolve(testDirectory, '../src/proposal-workflow.mjs')).href; const identityUrl = pathToFileURL(path.resolve(testDirectory, '../src/platform-contracts.mjs')).href;
  const childCode = `import { ProposalStore } from '${moduleUrl}'; import { createProjectIdentity } from '${identityUrl}'; const root=process.env.R2B_ROOT; const identity=await createProjectIdentity({id:'r2b-project',name:'R2B fixture',repositoryPath:root}); const store=new ProposalStore(process.env.R2B_DATA,identity); const proposal=await store.get(process.env.R2B_ID); proposal.status='child-writer'; proposal.revision+=1; console.log('READY'); await new Promise(resolve=>setTimeout(resolve,80)); try { await store.save(proposal); process.exit(1); } catch (error) { process.exit(error.message==='PROPOSAL_CONCURRENT_UPDATE' ? 0 : 2); }`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], { cwd: process.cwd(), env: { ...process.env, R2B_ROOT: f.root, R2B_DATA: f.data, R2B_ID: p.proposalId }, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitForReady(child); const parent = await f.workflow.recover(p.proposalId); parent.status = 'parent-writer'; parent.revision += 1; await f.workflow.store.save(parent); const result = await exitPromise(child);
  assert.equal(result.code, 0, result.stderr); assert.equal((await f.workflow.recover(p.proposalId)).status, 'parent-writer');
});

test('independent process cancellation wins at the real publication barrier', async t => {
  const f = await fixture(t); const proposal = await f.workflow.start({ project: f.project, objective: 'Cancel a process safely.', context: f.context, alternatives: f.alternatives }); f.proposalId = proposal.proposalId;
  const stageWorker = worker(f, { proposalId: proposal.proposalId, barrier: true }); t.after(() => stageWorker.child.kill()); stageWorker.send({ op: 'stage', role: 'product-owner' });
  const barrier = await stageWorker.next(); assert.equal(barrier.event, 'barrier');
  const processing = await f.workflow.recover(proposal.proposalId); const cancelWorker = worker(f, { proposalId: proposal.proposalId }); t.after(() => cancelWorker.child.kill()); cancelWorker.send({ op: 'cancel', role: 'product-owner', cancellationId: 'cross-process-cancel' });
  const cancelled = await cancelWorker.next(); assert.equal(cancelled.event, 'result'); stageWorker.send({ op: 'release' }); await stageWorker.next(); const late = await stageWorker.next(); assert.equal(late.event, 'error'); assert.equal(late.code, 'PROPOSAL_CANCELLED');
  const recovered = await f.workflow.recover(proposal.proposalId);
  assert.equal(processing.stages['product-owner'].status, 'PROCESSING'); assert.equal(recovered.state, 'CANCELLED'); assert.equal(recovered.stages['product-owner'].output, null); assert.equal(recovered.handoffs.length, 0);
});

test('completion wins when the publication barrier is released before cancellation', async t => {
  const f = await fixture(t); const proposal = await f.workflow.start({ project: f.project, objective: 'Complete before cancellation.', context: f.context, alternatives: f.alternatives }); f.proposalId = proposal.proposalId;
  const stageWorker = worker(f, { proposalId: proposal.proposalId, barrier: true }); t.after(() => stageWorker.child.kill()); stageWorker.send({ op: 'stage', role: 'product-owner' }); await stageWorker.next(); stageWorker.send({ op: 'release' }); await stageWorker.next(); const result = await stageWorker.next(); assert.equal(result.event, 'result', JSON.stringify(result));
  const cancelWorker = worker(f, { proposalId: proposal.proposalId }); t.after(() => cancelWorker.child.kill()); cancelWorker.send({ op: 'cancel', role: 'product-owner', cancellationId: 'late-cancel' }); const late = await cancelWorker.next(); assert.equal(late.event, 'error'); assert.equal(late.code, 'PROPOSAL_CANCELLATION_COMPLETED');
  const recovered = await f.workflow.recover(proposal.proposalId); assert.equal(recovered.stages['product-owner'].status, 'COMPLETED'); assert.equal(recovered.handoffs.length, 1); assert.equal(recovered.state, 'PRODUCT_OWNER_COMPLETED');
});

test('duplicate independent cancellation is idempotent and conflicting identity is rejected', async t => {
  const f = await fixture(t); const proposal = await f.workflow.start({ project: f.project, objective: 'Duplicate cancellation safely.', context: f.context, alternatives: f.alternatives }); const taskId = proposal.stages['product-owner'].taskId; let requested = false; const save = f.workflow.store.save.bind(f.workflow.store); f.workflow.store.save = async value => { const result = await save(value); if (!requested && value.stages['product-owner'].status === 'PROCESSING') { requested = true; await f.workflow.cancel(proposal.proposalId, { role: 'product-owner', cancellationId: 'duplicate-cancel', resources: [] }); } return result; }; await assert.rejects(() => f.workflow.runStage(proposal.proposalId, 'product-owner'), /PROPOSAL_CANCELLED/);
  const one = worker(f, { proposalId: proposal.proposalId }); const two = worker(f, { proposalId: proposal.proposalId }); t.after(() => { one.child.kill(); two.child.kill(); }); one.send({ op: 'cancel', role: 'product-owner', cancellationId: 'duplicate-cancel' }); two.send({ op: 'cancel', role: 'product-owner', cancellationId: 'different-cancel' }); const first = await one.next(); const second = await two.next(); assert.equal(first.event, 'result'); assert.equal(second.event, 'error'); assert.equal(second.code, 'PROPOSAL_CANCELLATION_TERMINAL'); assert.equal((await f.workflow.recover(proposal.proposalId)).cancellations.length, 1); assert.equal(taskId.length > 0, true);
});

test('terminated stage process cannot reactivate cancellation after restart', async t => {
  const f = await fixture(t); const proposal = await f.workflow.start({ project: f.project, objective: 'Recover cancellation after process death.', context: f.context, alternatives: f.alternatives }); const stageWorker = worker(f, { proposalId: proposal.proposalId, barrier: true }); t.after(() => stageWorker.child.kill()); stageWorker.send({ op: 'stage', role: 'product-owner' }); assert.equal((await stageWorker.next()).event, 'barrier'); stageWorker.child.kill(); await new Promise(resolve => stageWorker.child.once('close', resolve));
  const recovered = await f.workflow.recover(proposal.proposalId); const cancel = await f.workflow.cancel(proposal.proposalId, { role: 'product-owner', cancellationId: 'restart-cancel' }); assert.equal(cancel.state, 'CANCELLED'); const restarted = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }); assert.equal((await restarted.recover(proposal.proposalId)).state, 'CANCELLED'); await assert.rejects(() => restarted.runStage(proposal.proposalId, 'product-owner'), /PROPOSAL_CANCELLED/); assert.equal(recovered.stages['product-owner'].status, 'PROCESSING');
});

test('cleanup lstat and rm failures fail closed and retry without false deletion', async t => {
  const f = await fixture(t); const proposal = await f.workflow.start({ project: f.project, objective: 'Exercise cleanup failures.', context: f.context, alternatives: f.alternatives });
  const owned = path.join(f.root, 'cleanup-owned.tmp'); await fs.writeFile(owned, 'owned'); const taskId = proposal.stages['product-owner'].taskId; let requested = false; const save = f.workflow.store.save.bind(f.workflow.store); f.workflow.store.save = async value => { const result = await save(value); if (!requested && value.stages['product-owner'].status === 'PROCESSING') { requested = true; await f.workflow.cancel(proposal.proposalId, { role: 'product-owner', cancellationId: 'cleanup-lstat', resources: [{ path: owned, ownerToken: taskId }] }); } return result; }; await assert.rejects(() => f.workflow.runStage(proposal.proposalId, 'product-owner'), /PROPOSAL_CANCELLED/);
  f.workflow.store.cleanupFs = { lstat: async () => { const error = new Error('permission'); error.code = 'EACCES'; throw error; }, rm: fs.rm };
  await f.workflow.cleanupCancellationResources(proposal.proposalId, 'cleanup-lstat'); let recovered = await f.workflow.recover(proposal.proposalId); assert.equal(recovered.cancellations[0].cleanup.state, 'CLEANUP_FAILED'); assert.equal(await fs.stat(owned).then(() => true), true);
  f.workflow.store.cleanupFs = { lstat: fs.lstat, rm: async () => { const error = new Error('busy'); error.code = 'EBUSY'; throw error; } }; await f.workflow.cleanupCancellationResources(proposal.proposalId, 'cleanup-lstat'); recovered = await f.workflow.recover(proposal.proposalId); assert.equal(recovered.cancellations[0].cleanup.state, 'CLEANUP_FAILED');
  f.workflow.store.cleanupFs = { lstat: fs.lstat, rm: fs.rm }; await f.workflow.cleanupCancellationResources(proposal.proposalId, 'cleanup-lstat'); recovered = await f.workflow.recover(proposal.proposalId); assert.equal(recovered.cancellations[0].cleanup.state, 'CLEANUP_COMPLETE'); assert.equal(await fs.stat(owned).catch(error => error.code), 'ENOENT');
});

test('partial cleanup preserves completed removals and rejects ownership substitution', async t => {
  const f = await fixture(t); const proposal = await f.workflow.start({ project: f.project, objective: 'Exercise partial cleanup.', context: f.context, alternatives: f.alternatives }); const first = path.join(f.root, 'first.tmp'); const second = path.join(f.root, 'second.tmp'); await fs.writeFile(first, 'one'); await fs.writeFile(second, 'two');
  const token = proposal.stages['product-owner'].taskId; let requested = false; const save = f.workflow.store.save.bind(f.workflow.store); f.workflow.store.save = async value => { const result = await save(value); if (!requested && value.stages['product-owner'].status === 'PROCESSING') { requested = true; await f.workflow.cancel(proposal.proposalId, { role: 'product-owner', cancellationId: 'partial-cleanup', resources: [{ path: first, ownerToken: token }, { path: second, ownerToken: token }] }); } return result; }; await assert.rejects(() => f.workflow.runStage(proposal.proposalId, 'product-owner'), /PROPOSAL_CANCELLED/);
  let failed = false; f.workflow.store.cleanupFs = { lstat: fs.lstat, rm: async target => { if (target === second && !failed) { failed = true; const error = new Error('busy'); error.code = 'EBUSY'; throw error; } return fs.rm(target); } }; await f.workflow.cleanupCancellationResources(proposal.proposalId, 'partial-cleanup'); let recovered = await f.workflow.recover(proposal.proposalId); assert.equal(recovered.cancellations[0].cleanup.state, 'CLEANUP_FAILED'); assert.equal(await fs.stat(first).catch(error => error.code), 'ENOENT'); assert.equal(await fs.stat(second).then(() => true), true);
  await fs.rm(second); await fs.writeFile(second, 'replacement'); await f.workflow.cleanupCancellationResources(proposal.proposalId, 'partial-cleanup'); recovered = await f.workflow.recover(proposal.proposalId); assert.equal(recovered.cancellations[0].cleanup.state, 'CLEANUP_FAILED'); assert.equal(await fs.stat(second).then(() => true), true);
});

test('pending cleanup resumes from a fresh workflow and protects another owner resource', async t => {
  const f = await fixture(t); const proposal = await f.workflow.start({ project: f.project, objective: 'Resume cleanup after restart.', context: f.context, alternatives: f.alternatives }); const owned = path.join(f.root, 'owned.tmp'); const other = path.join(f.root, 'other.tmp'); await fs.writeFile(owned, 'owned'); await fs.writeFile(other, 'other'); const token = proposal.stages['product-owner'].taskId; let requested = false; const save = f.workflow.store.save.bind(f.workflow.store); f.workflow.store.save = async value => { const result = await save(value); if (!requested && value.stages['product-owner'].status === 'PROCESSING') { requested = true; await f.workflow.cancel(proposal.proposalId, { role: 'product-owner', cancellationId: 'restart-cleanup', resources: [{ path: owned, ownerToken: token }] }); } return result; }; await assert.rejects(() => f.workflow.runStage(proposal.proposalId, 'product-owner'), /PROPOSAL_CANCELLED/);
  const restarted = new ProposalWorkflow({ dataDirectory: f.data, projectIdentity: f.identity }); restarted.store.cleanupFs = { lstat: fs.lstat, rm: async target => { if (target === other) throw Object.assign(new Error('other-owner'), { code: 'EACCES' }); return fs.rm(target); } }; await restarted.cleanupCancellationResources(proposal.proposalId, 'restart-cleanup'); assert.equal(await fs.stat(owned).catch(error => error.code), 'ENOENT'); assert.equal(await fs.stat(other).then(() => true), true);
});
