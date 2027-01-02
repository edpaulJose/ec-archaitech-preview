import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { callReadOnlyTool, handleMcpMessage, workspaceEndpoint } from '../src/codex-mcp-server.mjs';

const id = '11111111-1111-4111-8111-111111111111';
test('MCP initializes and exposes read-only tools', async () => {
  const init = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(init.result.capabilities.tools != null, true);
  const listed = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(listed.result.tools.length, 10);
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['project_context', 'guidance', 'requirements', 'architecture', 'plan', 'tasks', 'verification', 'task_context', 'execution_readiness', 'task_reconciliation']);
});

test('endpoint rejects remote hosts, credentials and paths', () => {
  for (const value of ['https://127.0.0.1:4173', 'http://example.com:4173', 'http://user:pass@127.0.0.1:4173', 'http://127.0.0.1:4173/other']) assert.throws(() => workspaceEndpoint(value), /MCP_WORKSPACE_ENDPOINT_INVALID/);
});

test('bound context returns only persisted read models and rejects stale evidence', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-mcp-fixture-')));
  try {
    const project = { id, name: 'Disposable', repositoryPath: root };
    const workspace = { project: { identity: { projectId: id, identityDigest: 'a'.repeat(64), repositoryRoot: root } }, profile: { status: 'CURRENT', readiness: 'CURRENT', canonicalRepositoryRoot: root }, planningFreshness: { status: 'CURRENT' }, planning: { requirements: { status: 'CURRENT' }, plans: { status: 'CURRENT' }, taskSchedule: { status: 'NOT_STARTED' } }, verification: [], tasks: [], graph: {} };
    const fetcher = async url => new Response(JSON.stringify(url.endsWith('/understanding') ? { projectId: id, projectIdentityDigest: workspace.project.identity.identityDigest, repositoryRoot: root, understanding: { status: 'CURRENT' } } : url.endsWith('/workspace') ? { workspace } : { project }), { status: 200 });
    const context = await callReadOnlyTool('project_context', { projectId: id }, { origin: 'http://127.0.0.1:4173', fetcher });
    assert.equal(context.project.repositoryRoot, root);
    assert.equal(context.authorization, undefined);
    const guidance = await callReadOnlyTool('guidance', { projectId: id }, { origin: 'http://127.0.0.1:4173', fetcher });
    assert.equal(guidance.authority, 'ADVISORY_ONLY');
    workspace.profile.status = 'STALE';
    const stale = await handleMcpMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'tasks', arguments: { projectId: id } } }, { origin: 'http://127.0.0.1:4173', fetcher });
    assert.equal(stale.result.content[0].text, 'MCP_CONTEXT_STALE');
    assert.match(stale.result._meta.nextAction, /projects refresh/);
    await assert.rejects(callReadOnlyTool('tasks', { projectId: id }, { origin: 'http://127.0.0.1:4173', fetcher }), /MCP_CONTEXT_STALE/);
    workspace.profile.status = 'CURRENT'; workspace.project.identity.repositoryRoot = '/different';
    await assert.rejects(callReadOnlyTool('tasks', { projectId: id }, { origin: 'http://127.0.0.1:4173', fetcher }), /MCP_REPOSITORY_BINDING_INVALID/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('stdio entrypoint exposes the same provider-neutral tools from an unrelated directory', async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/codex-mcp-server.mjs', import.meta.url))], { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', bytes => stdout += bytes); child.stderr.on('data', bytes => stderr += bytes);
  child.stdin.end('{malformed\n' + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0, stderr);
  const replies = stdout.trim().split('\n').map(JSON.parse);
  assert.equal(replies[0].error.code, -32700); assert.equal(replies[1].result.serverInfo.name, 'ec-archaitech-read-only');
  assert.equal(replies[2].result.tools.length, 10);
  assert.equal(replies[2].result.tools.every(tool => tool.inputSchema.required.includes('projectId')), true);
});

test('repository context tolerates absent planning but plan tools reject incomplete existing planning', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-mcp-policy-')));
  try {
    const project = { id, name: 'Policy fixture', repositoryPath: root };
    const workspace = { project: { identity: { projectId: id, identityDigest: 'a'.repeat(64), repositoryRoot: root } }, profile: { status: 'CURRENT', readiness: 'CURRENT', canonicalRepositoryRoot: root }, planningFreshness: { status: 'PARTIAL' }, planning: { requirements: { status: 'UNAVAILABLE', record: null, diagnostics: ['NO_PERSISTED_RECORD'] }, plans: { status: 'UNAVAILABLE', record: null, diagnostics: ['NO_PERSISTED_RECORD'] } }, verification: [] };
    const observation = { projectId: id, projectIdentityDigest: 'a'.repeat(64), repositoryRoot: root, understanding: { status: 'CURRENT' } };
    const fetcher = async url => new Response(JSON.stringify(url.endsWith('/understanding') ? observation : url.endsWith('/workspace') ? { workspace } : { project }));
    const options = { origin: 'http://127.0.0.1:4173', fetcher };
    assert.equal((await callReadOnlyTool('guidance', { projectId: id }, options)).nextAction, 'BEGIN_GUIDED_DISCOVERY');
    workspace.planning.plans = { status: 'CURRENT', record: { revision: 1, plans: [] } };
    await assert.rejects(callReadOnlyTool('plan', { projectId: id }, options), /MCP_PLANNING_CONTEXT_STALE/);
    assert.equal((await callReadOnlyTool('project_context', { projectId: id }, options)).project.id, id);
    observation.understanding.status = 'STALE'; await assert.rejects(callReadOnlyTool('guidance', { projectId: id }, options), /MCP_CONTEXT_STALE/);
    observation.understanding.status = 'CURRENT';observation.projectIdentityDigest = 'b'.repeat(64);await assert.rejects(callReadOnlyTool('project_context', { projectId: id }, options), /MCP_PROJECT_BINDING_INVALID/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('bound tool selection is not authority and never permits a different project ID', async () => {
  const listed = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { projectId: id });
  for (const tool of listed.result.tools) assert.deepEqual(tool.inputSchema.required, tool.name === 'task_reconciliation' ? ['taskId'] : []);
  let fetched = false;
  await assert.rejects(callReadOnlyTool('project_context', { projectId: '22222222-2222-4222-8222-222222222222' }, { origin: 'http://127.0.0.1:4173', projectId: id, fetcher: async () => { fetched = true; } }), /MCP_PROJECT_BINDING_INVALID/);
  assert.equal(fetched, false);
  await assert.rejects(callReadOnlyTool('project_context', {}, { origin: 'http://127.0.0.1:4173', projectId: 'invalid' }), /MCP_PROJECT_BINDING_INVALID/);
  await assert.rejects(callReadOnlyTool('project_context', {}, { origin: 'http://127.0.0.1:4173' }), /MCP_PROJECT_ID_INVALID/);
});

test('discovery opt-in schemas reject confirmation, authority claims and malformed requests without writes', async () => {
  const message = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const opts = { projectId: id, origin: 'http://127.0.0.1:4173', allowDiscovery: true, fetcher: async () => { throw Error('must not fetch'); } };
  const list = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, opts);
  assert.equal(list.result.tools.length, 16); assert(!list.result.tools.some(tool => /confirm|approve|execute/.test(tool.name)));
  assert.equal(list.result.tools.find(tool => tool.name === 'discovery_begin').annotations.readOnlyHint, false);
  for (const [name, args] of [['discovery_begin', { objective: 'x', intent: 'improve', expectedRevision: -1, inputProvenance: 'user-provided' }], ['discovery_begin', { objective: 'x', intent: 'improve', expectedRevision: 0, inputProvenance: 'user-provided', role: 'OWNER' }], ['discovery_answer', { sessionId: '../../bad', questionId: 'Q1', expectedRevision: 0, inputProvenance: 'user-provided' }], ['discovery_confirm', {}]]) {
    const result = await handleMcpMessage(message(name, args), opts); assert(result.result.isError); assert(!JSON.stringify(result).includes('must not fetch'));
  }
  const disabled = await handleMcpMessage(message('discovery_begin', {}), { ...opts, allowDiscovery: false });
  assert.match(disabled.result.content[0].text, /MCP_DISCOVERY_DISABLED_OR_UNBOUND/);
});

test('real MCP discovery persists draft objectives, answers and atomic requirements while enforcing revision/session/evidence boundaries', async t => {
  const { createWorkspaceServer } = await import('../src/server.mjs');
  const { execFile } = await import('node:child_process'); const { promisify } = await import('node:util'); const run = promisify(execFile);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-mcp-discovery-'))), repo = path.join(root, 'repo'), data = path.join(root, 'data');await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'app.js'), 'export const notifications = [];\n');await run('git', ['init', '-q'], { cwd: repo });await run('git', ['add', '.'], { cwd: repo });await run('git', ['-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','Fixture'],{cwd:repo});
  const server = createWorkspaceServer({ dataDirectory: data, assistantProvider: { configured: false, label: 'disabled' } });await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await fs.rm(root,{recursive:true,force:true});});
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body) => { const res = await fetch(origin+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert(res.ok,await res.clone().text());return res.json(); };
  const {project} = await post('/api/projects/onboard',{repositoryPath:repo,name:'Discovery fixture'});
  assert.equal((await post(`/api/projects/${project.id}/understanding`,{})).understanding.status,'CURRENT');
  const opts={origin,projectId:project.id,allowDiscovery:true};
  const call = async(name,args={}) => { const reply=await handleMcpMessage({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},opts);const value=JSON.parse(reply.result.content[0].text);return {value,error:reply.result.isError===true}; };
  let state=(await call('discovery_state')).value;assert.equal(state.discovery.revision,0);
  const start={objective:'Add notifications when an account changes',intent:'improve',expectedRevision:0,inputProvenance:'user-provided'};
  const first=await call('discovery_begin',start);assert(!first.error,JSON.stringify(first));const session=first.value.session;
  const retry=await call('discovery_begin',start);assert.equal(retry.value.session.sessionId,session.sessionId);assert.equal(retry.value.discovery.revision,1);
  assert((await call('discovery_formulate',{sessionId:session.sessionId,expectedRevision:1,expectedRequirementsRevision:0})).error);
  assert((await call('discovery_state',{sessionId:'11111111-1111-4111-8111-111111111111'})).error);
  for(const [index,q] of session.questions.entries()){
    state=(await call('discovery_state',{sessionId:session.sessionId})).value;
    const answer={sessionId:session.sessionId,questionId:q.questionId,expectedRevision:state.discovery.revision,inputProvenance:'user-provided',...(index===0?{defer:true}:{response:'User-requested in-app account-change notifications, visible only to the account owner. Failures must not fabricate delivery; verify via existing tests.'})};
    if(index===1){const results=await Promise.all([call('discovery_answer',answer),call('discovery_answer',{...answer,response:'Competing answer'})]);assert.equal(results.filter(r=>!r.error).length,1);}else assert(!(await call('discovery_answer',answer)).error);
    assert((await call('discovery_answer',answer)).error,'stale duplicate never repeats a write');
  }
  state=(await call('discovery_state',{sessionId:session.sessionId})).value;
  assert(!(await call('discovery_clarify',{sessionId:session.sessionId,response:'Only in-app delivery is in scope; email is deferred.',expectedRevision:state.discovery.revision,inputProvenance:'user-provided'})).error);
  state=(await call('discovery_state',{sessionId:session.sessionId})).value;
  assert((await call('discovery_formulate',{sessionId:session.sessionId,expectedRevision:0,expectedRequirementsRevision:0})).error);
  const formulated=await call('discovery_formulate',{sessionId:session.sessionId,expectedRevision:state.discovery.revision,expectedRequirementsRevision:0});assert(!formulated.error,JSON.stringify(formulated));
  state=(await call('discovery_state',{sessionId:session.sessionId})).value;
  assert.equal(state.requirements.revision,state.session.requirementsRevision);assert.equal(state.requirements.integrityDigest,state.session.requirementsDigest);assert(state.requirements.requirements.every(r=>r.status==='proposed'));assert.equal(state.session.status,'REQUIREMENTS_REVIEW');
  const revision={sessionId:session.sessionId,requirements:state.requirements.requirements.map(r=>({...r,acceptanceCriteria:[...r.acceptanceCriteria,'In-app delivery displays the account change without email.']})),expectedRevision:state.requirements.revision,expectedDigest:state.requirements.integrityDigest,expectedDiscoveryRevision:state.discovery.revision,expectedDiscoveryDigest:state.discovery.integrityDigest,inputProvenance:'agent-proposed'};
  const revisedResult = await call('discovery_revise',revision); assert(!revisedResult.error, JSON.stringify(revisedResult));
  assert.equal((await call('discovery_revise',revision)).value.idempotent,true);
  assert((await call('discovery_revise',{...revision,expectedDigest:'0'.repeat(64)})).error);
  state=(await call('discovery_state',{sessionId:session.sessionId})).value;
  assert(state.requirements.requirements.every(r=>r.assumptions.some(item=>item.includes('MCP draft attribution: agent-proposed'))));
  const before=state.discovery.integrityDigest;await fs.writeFile(path.join(repo,'app.js'),'export const notifications = [1];\n');
  const stale=(await call('discovery_state',{sessionId:session.sessionId})).value;assert.equal(stale.repositoryFreshness,'STALE');assert.equal(stale.discoveryFreshness,'STALE');
  assert((await call('discovery_clarify',{sessionId:session.sessionId,response:'Do not apply stale draft',expectedRevision:state.discovery.revision,inputProvenance:'user-provided'})).error);
  assert.equal((await call('discovery_state')).value.discovery.integrityDigest,before);
  await post(`/api/projects/${project.id}/understanding`,{});
  const advice=await callReadOnlyTool('guidance',{projectId:project.id},{origin});assert.equal(advice.nextAction,'REVIEW_STALE_DISCOVERY');assert.equal(advice.discovery.freshness,'STALE');
  const child=await run(process.execPath,['--input-type=module','-e',`import { GuidedProjectDiscoveryStore } from ${JSON.stringify(new URL('../src/guided-project-discovery.mjs',import.meta.url).href)};import { createProjectIdentity } from ${JSON.stringify(new URL('../src/platform-contracts.mjs',import.meta.url).href)};const identity=await createProjectIdentity(${JSON.stringify(project)});console.log(JSON.stringify(await new GuidedProjectDiscoveryStore(${JSON.stringify(data)},identity).read()));`]);assert.equal(JSON.parse(child.stdout).integrityDigest,before);
});

test('stdio request limits bound split input before parsing and recover at the next line', async () => {
  const { Readable, Writable }=await import('node:stream');const { serveMcp }=await import('../src/codex-mcp-server.mjs');let out='';
  const input=Readable.from([Buffer.alloc(40000,120),Buffer.alloc(40000,120),Buffer.from('\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n')]);
  const output=new Writable({write(chunk,encoding,done){out+=chunk;done();}});
  await serveMcp({input,output,origin:'http://127.0.0.1:4173'});
  const replies=out.trim().split('\n').map(JSON.parse);assert.equal(replies.length,2);assert.equal(replies[0].error.message,'Request too large');assert.equal(replies[1].id,9);
});

test('planning tools are explicitly enabled and cannot expose human approval or execution', async () => {
  const list = async options => (await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { projectId: id, ...options })).result.tools;
  assert.equal((await list({})).length, 10);
  const enabled = await list({ allowPlanning: true });
  assert.equal(enabled.length, 16);
  const schema = enabled.find(tool => tool.name === 'architecture_propose').inputSchema;
  assert.deepEqual(schema.properties.alternatives.items.required, ['id', 'description', 'approach', 'evidence']);
  assert.equal(schema.properties.evidence.items.additionalProperties, false);
  assert.equal(enabled.find(tool => tool.name === 'plan_propose').inputSchema.properties.tasks.items.properties.criterionRefs.items.properties.criterionIndex.minimum, 0);
  assert(!enabled.some(tool => /approve|confirm|execute|grant|discovery_begin/.test(tool.name)));
  assert.deepEqual(enabled.find(tool => tool.name === 'architecture_propose').inputSchema.required.slice(0, 3), ['sessionId', 'expectedRevision', 'expectedContextDigest']);
  for (const [options, args] of [[{}, {}], [{ allowPlanning: true }, { role: 'OWNER' }], [{ allowPlanning: true }, { sessionId: 'other-project' }]]) {
    const reply = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'planning_context', arguments: args } }, { projectId: id, ...options });
    assert(reply.result.isError);
  }
});

async function approvedPlanningFixture(t) {
  const { createWorkspaceServer } = await import('../src/server.mjs');
  const { execFile } = await import('node:child_process'); const { promisify } = await import('node:util'); const run = promisify(execFile);
  const { randomUUID } = await import('node:crypto');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-mcp-planning-'))), repo = path.join(root, 'repo'), data = path.join(root, 'data'); await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'app.js'), 'export const notifications = [];\n');
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', build: 'node --version' } }));
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture']]) await run('git', args, { cwd: repo });
  let server = createWorkspaceServer({ dataDirectory: data, assistantProvider: { configured: false, label: 'disabled' } }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
  let origin = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body, ok = true) => { const response = await fetch(origin + route, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) }); const value = await response.json(); if (ok) assert(response.ok, JSON.stringify(value)); else assert(!response.ok); return value; };
  const { project } = await post('/api/projects/onboard', { repositoryPath: repo, name: 'Planning fixture' }); const prefix = `/api/projects/${project.id}`;
  assert.equal((await post(`${prefix}/understanding`, {})).understanding.status, 'CURRENT');
  const call = async (name, args = {}, expectError = false) => {
    const reply = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { origin, projectId: project.id, allowDiscovery: true, allowPlanning: true });
    assert.equal(reply.result.isError === true, expectError, reply.result.content[0].text); return JSON.parse(reply.result.content[0].text);
  };
  let begun = await call('discovery_begin', { objective: 'Add in-app notifications when an account changes', intent: 'improve', expectedRevision: 0, inputProvenance: 'user-provided' }); const sessionId = begun.session.sessionId;
  for (const question of begun.session.questions) {
    const state = await call('discovery_state', { sessionId });
    await call('discovery_answer', { sessionId, questionId: question.questionId, response: 'In-app notifications only; preserve existing API, no email or external dependencies. Verify using npm run test.', expectedRevision: state.discovery.revision, inputProvenance: 'user-provided' });
  }
  let state = await call('discovery_state', { sessionId });
  await call('discovery_formulate', { sessionId, expectedRevision: state.discovery.revision, expectedRequirementsRevision: 0 });
  await call('planning_context', { sessionId }, true);
  state = await call('discovery_state', { sessionId });
  // Explicit synthetic human fixture uses the supported local approval workflow.
  await post(`${prefix}/guided-discovery/${sessionId}/confirm`, { requirementsRevision: state.requirements.revision, expectedRevision: state.discovery.revision });
  const { context } = await call('planning_context', { sessionId });
  assert(context.excerpts.some(item => item.path === 'app.js'));
  assert(context.verificationCommands.includes('npm run test'));
  const evidence = context.observations.filter(item => item.reference === 'repository:app.js').map(({ reference, kind, digest, status }) => ({ reference, kind, digest, status }));
  const adr = { sessionId, decisionId: 'ADR-NOTIFICATIONS', expectedRevision: 0, expectedContextDigest: context.contextDigest,
    requirementIds: context.requirements.map(item => item.requirementId), alternatives: ['reuse', 'separate'].map(id => ({ id, description: id === 'reuse' ? 'Reuse in-app module' : 'Separate notification module', approach: id === 'reuse' ? 'Extend notifications in app.js' : 'Keep an isolated notification responsibility in the existing file', evidence: ['repository:app.js'], advantages: ['Preserves existing API'], disadvantages: ['Requires tests'], risks: ['Persistence remains out of scope'] })), evidence, selectedAlternativeId: 'reuse', rationale: 'The observed module already owns notifications.' };
  await call('architecture_propose', { ...adr, requirementIds: ['UNKNOWN'] }, true);
  await call('architecture_propose', { ...adr, evidence: evidence.map(item => ({ ...item, digest: '0'.repeat(64) })) }, true);
  const decision = await call('architecture_propose', adr); assert.equal(decision.decision.authority, 'recommendation-only');
  assert.equal((await call('architecture_propose', adr)).registry.revision, 1);
  const refs = context.requirements.flatMap(item => item.acceptanceCriteria.map((_, criterionIndex) => ({ requirementId: item.requirementId, criterionIndex })));
  const planId = randomUUID();
  const proposal = { sessionId, planId, expectedRevision: 0, expectedContextDigest: context.contextDigest, architectureDecisionIds: ['ADR-NOTIFICATIONS'],
    tasks: ['test', 'implement', 'verify'].map((id, index) => ({ id, objective: `${id} in-app notifications`, dependencies: index ? [index === 1 ? 'test' : 'implement'] : [], acceptanceCriteria: ['In-app notifications match confirmed behavior'], verificationRequirements: ['npm run test'], requirementIds: context.requirements.map(item => item.requirementId), criterionRefs: refs, requiredApproval: true })),
    authorizedImplementationScope: { files: ['app.js'], tasks: ['test', 'implement', 'verify'], verificationCommands: ['npm run test'] }, deliveryCriteria: ['Review focused notification behavior and scope'] };
  for (const invalid of [
    { tasks: proposal.tasks.map(task => ({ ...task, requirementIds: ['UNKNOWN'] })) },
    { tasks: proposal.tasks.map(task => ({ ...task, criterionRefs: [{ requirementId: context.requirements[0].requirementId, criterionIndex: 999 }] })) },
    { tasks: proposal.tasks.map(task => ({ ...task, dependencies: ['missing-task'] })) },
    { authorizedImplementationScope: { ...proposal.authorizedImplementationScope, files: ['../outside.js'] } },
    { authorizedImplementationScope: { ...proposal.authorizedImplementationScope, verificationCommands: ['invented-test-command'] } },
    { tasks: proposal.tasks.map(task => ({ ...task, verificationRequirements: ['npm run build'] })) },
    { tasks: proposal.tasks.map(task => ({ ...task, role: 'OWNER' })) },
    { authorizedImplementationScope: { ...proposal.authorizedImplementationScope, tasks: ['invented'] } },
    { tasks: proposal.tasks.map(task => ({ ...task, requiredApproval: false })) },
    { expectedContextDigest: '0'.repeat(64) }
  ]) await call('plan_propose', { ...proposal, ...invalid }, true);
  const first = await call('plan_propose', proposal); assert.equal(first.plan.planRevision, 1);
  assert.equal((await call('plan_propose', proposal)).plan.planDigest, first.plan.planDigest);
  await call('schedule_plan', { planId, planRevision: 1, planDigest: first.plan.planDigest, expectedRegistryRevision: 1 }, true);
  await post(`${prefix}/engineering-plans/${planId}/approve`, { planRevision: 1, planDigest: first.plan.planDigest, authorizedImplementationScope: first.plan.authorizedImplementationScope, explicitExclusions: first.plan.explicitExclusions });
  const revised = await call('plan_revise', { ...proposal, expectedRevision: 1, deliveryCriteria: ['Independently review notification behavior and unchanged API'] });
  await call('schedule_plan', { planId, planRevision: 2, planDigest: revised.plan.planDigest, expectedRegistryRevision: 2 }, true);
  assert.equal(revised.plan.planRevision, 2); assert.notEqual(revised.plan.planDigest, first.plan.planDigest);
  await post(`${prefix}/engineering-plans/${planId}/approve`, { planRevision: 2, planDigest: revised.plan.planDigest, authorizedImplementationScope: revised.plan.authorizedImplementationScope, explicitExclusions: revised.plan.explicitExclusions });
  const scheduled = await call('schedule_plan', { planId, planRevision: 2, planDigest: revised.plan.planDigest, expectedRegistryRevision: 2 });
  assert.equal(scheduled.executionAuthorization, 'NOT_GRANTED');
  assert.equal((await call('schedule_plan', { planId, planRevision: 2, planDigest: revised.plan.planDigest, expectedRegistryRevision: 2 })).duplicate, true);
  const packet = await call('task_context');
  await call('task_reconciliation', { taskId: 'test' }, true);
  const exact = { taskId: 'test', planId, planRevision: 2, planDigest: revised.plan.planDigest };
  const historical = await call('task_reconciliation', { ...exact, planRevision: 1, planDigest: first.plan.planDigest });
  assert.equal(historical.decision, 'SUPERSEDED');
  assert.equal(historical.feedbackEligible, false);
  const feedbackUrl = prefix + '/task-reconciliation/feedback?' + new URLSearchParams({
    ...exact, planRevision: '1', planDigest: first.plan.planDigest });
  const correction = { requestId: randomUUID(), profileDigest: 'a'.repeat(64),
    requirementId: historical.requirementIds[0], reviewDigest: historical.reviewDigest,
    observedBehavior: 'Missing regression case', expectedBehavior: 'Cover the specified case' };
  const denied = await fetch(origin + feedbackUrl, { method: 'POST', headers: {
    'content-type': 'application/json', origin: 'https://other.invalid' }, body: JSON.stringify(correction) });
  assert.equal(denied.status, 403);
  assert.equal((await post(feedbackUrl, correction, false)).code, 'FEEDBACK_REVIEW_STALE');
  const restart = async () => {
    await new Promise(resolve => server.close(resolve));
    server = createWorkspaceServer({ dataDirectory: data, assistantProvider: { configured: false, label: 'disabled' } }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
  };
  return { data, project, prefix, repo, post, call, restart, exact, packet, sessionId, planId, first, revised, adr, refs, correction, randomUUID };
}

test('interactive planning uses confirmed evidence, exact human approval and dependency-aware scheduling', async t => {
  const { repo, call, restart, exact, packet, sessionId, planId, first, revised, adr, refs, randomUUID } = await approvedPlanningFixture(t);
  const review = await call('task_reconciliation', exact);
  assert.equal(review.planDigest, packet.plan.digest);
  assert.equal(review.acceptance, 'BLOCKED');
  assert.equal(review.trustedProofEligible, false);
  assert.deepEqual(review.attempts, []);
  for (const invalid of [{ role: 'OWNER' }, { projectId: randomUUID() }, { taskId: 'unknown' },
    { planId, planRevision: 2, planDigest: 'f'.repeat(64) }, { operationId: 'a'.repeat(64) }]) {
    await call('task_reconciliation', { ...exact, ...invalid }, true);
  }
  assert.equal(packet.task.taskId, 'test'); assert.equal(packet.task.state, 'READY');
  assert.equal(packet.scope.kind, 'PLAN_WIDE_CEILING'); assert.deepEqual(packet.scope.files, ['app.js']);
  assert.equal(packet.plan.digest, revised.plan.planDigest); assert.equal(packet.task.criteria.length, refs.length);
  assert.equal(packet.implementationAuthorization, 'NOT_GRANTED'); assert.equal(packet.controlledExecutionAuthorization, 'NOT_GRANTED');
  assert.equal(packet.developerControlled.workObserved, false); assert.equal(packet.verification.status, 'NOT_RUN');
  const waiting = await call('task_context', { taskId: 'implement' }); assert.equal(waiting.task.state, 'WAITING'); assert.equal(waiting.nextAction, 'WAIT_FOR_DEPENDENCIES');
  await call('task_context', { taskId: 'UNKNOWN' }, true);
  await call('task_context', { taskId: 'test', role: 'OWNER' }, true);
  const superseded = await call('task_context', { planId, planRevision: 1, planDigest: first.plan.planDigest }, true);
  assert.equal(superseded.backendCode, 'TASK_CONTEXT_PLAN_SUBSTITUTION');
  assert.match(superseded.nextAction, /latest plan/);
  await call('task_context', { projectId: randomUUID() }, true);
  const readiness = await call('execution_readiness'); assert.equal(readiness.controlledExecution.status, 'BLOCKED'); assert.equal(readiness.developerControlled.status, 'READY');
  const before = await call('planning_state', { sessionId });
  assert.equal(before.schedule.schedule.leases.length, 0);
  assert.equal(before.schedule.status, 'CURRENT'); assert.deepEqual(before.schedule.readyTaskIds, ['test']);
  assert.equal(before.schedule.schedule.tasks.length, 3);
  await restart();
  const recovered = await call('planning_state', { sessionId });
  assert.equal(recovered.schedule.schedule.scheduleId, before.schedule.schedule.scheduleId);
  assert.deepEqual(recovered.schedule.readyTaskIds, ['test']);
  assert.equal(recovered.plans.record.plans.at(-1).planDigest, revised.plan.planDigest);
  assert.deepEqual(await call('task_context'), packet);
  await call('architecture_propose', { ...adr, expectedRevision: 1, rationale: 'Revised recommendation with a different trade-off' });
  const staleContext = await call('task_context', {}, true);
  assert.match(staleContext.backendCode, /^TASK_CONTEXT_(ARCHITECTURE|PLANNING)_STALE$/);
  assert.match(staleContext.nextAction, /architecture/);
  const blockedReadiness = await call('execution_readiness'); assert.equal(blockedReadiness.developerControlled.status, 'BLOCKED');
  const changedArchitecture = await call('planning_state', { sessionId });
  assert.equal(changedArchitecture.plans.status, 'STALE');
  assert.equal(changedArchitecture.plans.record.plans.at(-1).planDigest, revised.plan.planDigest);
  assert.equal(changedArchitecture.schedule.status, 'NOT_STARTED');
  await fs.writeFile(path.join(repo, 'app.js'), 'export const notifications = ["changed"];\n');
  await call('schedule_plan', { planId, planRevision: 2, planDigest: revised.plan.planDigest, expectedRegistryRevision: 2 }, true);
  const staleSource = await call('task_context', {}, true);
  assert.equal(staleSource.backendCode, 'TASK_CONTEXT_REPOSITORY_STALE');
  assert.match(staleSource.nextAction, /projects refresh/);
  assert.equal((await call('execution_readiness')).reasonCodes[0], 'TASK_CONTEXT_REPOSITORY_STALE');
  // All historical facts must be identical. Only live eligibility and recovery advice change.
  const staleReview = await call('task_reconciliation', exact);
  assert.equal(review.feedbackEligible, true);
  assert.match(review.profileDigest, /^[a-f0-9]{64}$/);
  assert.equal(review.nextAction, review.deliveryReview.nextAction);
  assert.deepEqual(staleReview, { ...review, feedbackEligible: false, profileDigest: null,
    nextAction: 'Run ec-archaitech projects refresh, then reopen the review.',
    deliveryReview: { ...review.deliveryReview, nextAction: 'Run ec-archaitech projects refresh, then reopen the review.',
      reasons: ['Run ec-archaitech projects refresh, then reopen the review.',
        'Review the current approved plan and its requirements.', ...review.deliveryReview.reasons] } });
  const stale = await call('planning_state', { sessionId }); assert.equal(stale.plans.status, 'STALE'); assert.equal(stale.schedule.status, 'NOT_STARTED');
});

test('stdio uses the bound session, never retries an uncertain request or emits diagnostics on stdout', async () => {
  const { serveMcp } = await import('../src/codex-mcp-server.mjs');
  const { Readable } = await import('node:stream');
  const calls = [], lines = [];
  const input = Readable.from([JSON.stringify({jsonrpc:'2.0', id:9, method:'tools/call', params:{name:'project_context',arguments:{}}})+'\n']);
  await serveMcp({ input, projectId:id, output:{write:line=>lines.push(JSON.parse(line))},
    fetcher:async url=>{calls.push(url); throw Error('offline');} });
  assert.deepEqual(calls,['http://127.0.0.1:4173/api/projects/'+id]);
  assert.equal(lines.length,1); assert.equal(lines[0].result.isError,true);
});

test('correction rechecks real source and reassessment under lock and recovers the exact publication', async t => {
  const { data, project, prefix, repo, post, call, exact, correction, randomUUID, sessionId } = await approvedPlanningFixture(t);
  const { RequirementsStore } = await import('../src/requirements-registry.mjs');
  const { GuidedProjectDiscoveryStore } = await import('../src/guided-project-discovery.mjs');
  const { createProjectIdentity } = await import('../src/platform-contracts.mjs');
  const identity = await createProjectIdentity(project);
  const requirements = new RequirementsStore(data, identity);
  const discovery = new GuidedProjectDiscoveryStore(data, identity);
  const registry = await requirements.read();
  const url = prefix + '/task-reconciliation/feedback?' + new URLSearchParams(exact);
  const feedbackFor = review => ({ ...correction, requestId: randomUUID(), profileDigest: review.profileDigest,
    reviewDigest: review.reviewDigest, requirementId: review.requirementIds[0] });
  const original = feedbackFor(await call('task_reconciliation', exact));
  await post(url, original);
  const file = path.join(repo, 'app.js');
  await fs.appendFile(file, '// changed after review\n');
  await post(prefix + '/understanding', {});
  const review = await call('task_reconciliation', exact);
  const updated = { ...feedbackFor(review), reassesses: original.requestId };
  await post(url, { ...updated, reassesses: randomUUID() }, false);
  await post(url, updated);
  assert.equal((await post(url, updated)).idempotent, true);
  const prior = await discovery.read();
  const start = { intent: 'improve', objective: updated.expectedBehavior, expectedRevision: prior.revision };
  await post(prefix + '/guided-discovery', { ...start, feedbackId: original.requestId }, false);
  const { session } = await post(prefix + '/guided-discovery', { ...start, feedbackId: updated.requestId });
  for (const q of session.questions) await call('discovery_answer', { sessionId: session.sessionId,
    questionId: q.questionId, expectedRevision: (await discovery.read()).revision,
    response: 'Cover notification changes in the existing app.js tests.', inputProvenance: 'user-provided' });
  const record = await discovery.read();
  const proposal = { sessionId: session.sessionId, expectedRevision: registry.revision, expectedDigest: registry.integrityDigest,
    expectedDiscoveryRevision: record.revision, expectedDiscoveryDigest: record.integrityDigest,
    correctionDigest: session.correction.feedbackDigest, requirements: registry.requirements.map(item => ({ ...item,
      status: 'proposed', sourceReferences: [...item.sourceReferences, 'feedback:' + updated.requestId + ':' + session.correction.feedbackDigest] })) };
  for (const correctionDigest of [undefined, review.feedback[0].feedbackDigest])
    await assert.rejects(requirements.reviseWithDiscovery({ ...proposal, correctionDigest }), /REQUIREMENTS_SESSION_INVALID/);
  const bytes = await fs.readFile(file);
  await fs.appendFile(file, '// stale before lock\n');
  await assert.rejects(requirements.reviseWithDiscovery(proposal), /PROJECT_STATE_STALE/);
  await fs.writeFile(file, bytes);
  const changed = new RequirementsStore(data, identity, { checkpoint: async stage => {
    if (stage === 'before-correction-publication') await fs.appendFile(file, '// changed under lock\n');
  } });
  await assert.rejects(changed.reviseWithDiscovery(proposal), /PROJECT_STATE_STALE/);
  assert.deepEqual(await requirements.read(), registry);
  assert.deepEqual(await discovery.read(), record);
  await fs.writeFile(file, bytes);
  const interrupted = new RequirementsStore(data, identity, { checkpoint: stage => {
    if (stage === 'after-correction-publication') throw Error('interrupted');
  } });
  await assert.rejects(interrupted.reviseWithDiscovery(proposal), /interrupted/);
  const reopened = new RequirementsStore(data, identity);
  await reopened.recover();
  const first = await reopened.reviseWithDiscovery(proposal);
  assert.equal(first.idempotent, true);
  assert.equal((await requirements.reviseWithDiscovery(proposal)).idempotent, true);
  assert.equal(first.registry.revision, registry.revision + 1);
  assert.deepEqual(first.registry.requirements.map(r => r.requirementId), registry.requirements.map(r => r.requirementId));
  assert(first.registry.requirements.every(r => r.status === 'proposed'));
  const restored = await new GuidedProjectDiscoveryStore(data, identity).read();
  assert.deepEqual(restored.sessions[0].supersededRequirements, registry);
  assert.equal(restored.sessions[1].requirementsDigest, first.registry.integrityDigest);
  assert.equal(restored.sessions[0].sessionId, sessionId);
  const edit = { ...proposal, expectedRevision: first.registry.revision, expectedDigest: first.registry.integrityDigest,
    expectedDiscoveryRevision: restored.revision, expectedDiscoveryDigest: restored.integrityDigest,
    correctionDigest: undefined, requirements: first.registry.requirements };
  await fs.appendFile(file, '// stale edit\n');
  await assert.rejects(reopened.reviseWithDiscovery(edit), /PROJECT_STATE_STALE/);
  assert.equal((await reopened.reviseWithDiscovery(proposal)).idempotent, true);
  await fs.writeFile(file, bytes);
  const results = await Promise.all([reopened.reviseWithDiscovery(edit), requirements.reviseWithDiscovery(edit)]);
  assert.equal(results.filter(item => item.idempotent).length, 1);
  await assert.rejects(reopened.reviseWithDiscovery({ ...edit, sessionRisks: ['conflict'] }), /REVISION_CONFLICT/);
});

test('MCP preserves missing-registration errors and recommends local initialization', async () => {
  const { result } = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'task_context', arguments: {} } }, { projectId: id,
    fetcher: async () => Response.json({ code: 'PROJECT_NOT_FOUND' }, { status: 404 }) });
  assert(result.isError);
  assert.deepEqual(JSON.parse(result.content[0].text), { code: 'MCP_BACKEND_REJECTED',
    backendCode: 'PROJECT_NOT_FOUND', nextAction: 'Register this repository with ec-archaitech init.' });
});
