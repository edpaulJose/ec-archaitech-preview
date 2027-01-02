import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import net from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
const execute = promisify(execFile);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
async function inventory(directory, prefix = '') {
  const result = {};
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const name = path.join(prefix, entry.name), file = path.join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(result, await inventory(file, name));
    else { assert(entry.isFile()); result[name] = hash(await fs.readFile(file)); }
  }
  return result;
}
test('standalone tarball installs, onboards, serves bound MCP and preserves data across reinstall/removal', { timeout: 240000 }, async t => {
  assert.equal(process.versions.node, '26.13.0');
  const artifact = process.env.EC_DISTRIBUTION_ARTIFACT;
  assert(artifact && path.isAbsolute(artifact), 'Set EC_DISTRIBUTION_ARTIFACT to the newly packed tarball');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-distribution-install-')));
  const home = path.join(root, 'home'), prefix = path.join(root, 'prefix'), repo = path.join(root, 'developer project'), data = path.join(root, 'data');
  await fs.mkdir(home); await fs.mkdir(repo);
  const env = { HOME: home, PATH: path.dirname(process.execPath) + path.delimiter + '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: root,
    AIDF_DATA_DIR: data, npm_config_cache: path.join(root, 'npm-cache'), npm_config_userconfig: path.join(home, '.npmrc'), npm_config_globalconfig: path.join(root, 'global.npmrc'), npm_config_update_notifier: 'false' };
  const commands = [];
  const sourceRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const restriction = process.platform === 'darwin' ? ['-p', `(version 1)(allow default)(deny file-read* (subpath ${JSON.stringify(sourceRoot)}))`] : null;
  const confined = (cmd, args) => restriction ? { cmd: '/usr/bin/sandbox-exec', args: [...restriction, cmd, ...args] } : { cmd, args };
  const run = async (cmd, args, options = {}) => {
    try { const invocation = confined(cmd, args); const r = await execute(invocation.cmd, invocation.args, { cwd: repo, env, maxBuffer: 8 * 1024 * 1024, timeout: 120000, ...options }); commands.push({ cmd, args, exitCode: 0 }); return r.stdout; }
    catch (error) { commands.push({ cmd, args, exitCode: error.code, stderr: error.stderr }); throw error; }
  };
  const evidence = { root, artifact, node: process.versions.node, platform: process.platform, arch: process.arch, commands };
  let server;
  t.after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) { const exited = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGTERM'); await exited; }
    await fs.writeFile(path.join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(`Distribution evidence: ${root}`);
  });
  if (restriction) { await assert.rejects(run('/bin/cat', [path.join(sourceRoot, 'package.json')]), error => /not permitted|denied/i.test(error.stderr)); evidence.checkoutReadsDenied = true; }
  evidence.npm = (await run('npm', ['--version'])).trim();
  const members = (await run('tar', ['-tzf', artifact])).trim().split('\n');
  assert(members.every(member => !/(?:node_modules|\.git\/|native\/|\.map$|test\/|\.env(?:\.|$))/.test(member)));
  evidence.installOutput = await run('npm', ['install', '--global', '--prefix', prefix, '--foreground-scripts', '--no-audit', '--no-fund', artifact]);
  const cli = path.join(prefix, 'bin/ec-archaitech'), installed = path.join(prefix, 'lib/node_modules/ec-archaitech-local');
  assert((await fs.lstat(cli)).isSymbolicLink());
  const guide = await fs.readFile(path.join(installed, 'README.md'), 'utf8');
  for (const phrase of ['Think. Architect. Build.', '--allow-discovery', '--allow-planning', 'tasks next',
    'tasks reconcile', 'projects refresh', 'npm uninstall', 'Troubleshooting and removal']) assert(guide.includes(phrase), phrase);
  assert.doesNotMatch(guide, /pnpm run build|## Development reference/);
  assert.match(await fs.readFile(path.join(installed, 'THIRD_PARTY_NOTICES.md'), 'utf8'), /tree-sitter-javascript/);
  const metadata = JSON.parse(await fs.readFile(path.join(installed, 'package.json'), 'utf8'));
  assert.equal(metadata.version, '0.1.1-preview.2');
  assert.equal(path.basename(artifact), metadata.name + '-' + metadata.version + '.tgz');
  assert.equal(metadata.private, true);
  assert.equal(metadata.license, 'MIT');
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    assert.deepEqual(await fs.readFile(path.join(installed, name)), await fs.readFile(path.join(sourceRoot, name)));
  }
  const packageManifest = JSON.parse(await fs.readFile(path.join(installed, 'artifact-manifest.json')));
  for (const file of packageManifest.files) assert.equal(hash(await fs.readFile(path.join(installed, file.path))), file.sha256, file.path);
  evidence.packageFiles = members.length;
  assert.match(await run(cli, ['help']), /init/);
  assert.match(await run('npm', ['exec', '--yes', `--package=${artifact}`, '--', 'ec-archaitech', 'help']), /init/);
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`; env.EC_WORKSPACE_URL = origin;
  async function start() {
    const invocation = confined(cli, ['start']);
    server = spawn(invocation.cmd, invocation.args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = ''; server.stdout.on('data', b => output += b); server.stderr.on('data', b => errors += b);
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(Error('startup timeout: ' + errors)), 10000);
      server.stdout.on('data', () => { if (output.includes('running at')) { clearTimeout(timer); resolve(); } }); server.once('exit', code => { clearTimeout(timer); reject(Error(`startup exited ${code}: ${errors}`)); }); });
  }
  async function stop() { const exited = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGTERM'); assert.equal(await exited, 0); await assert.rejects(fetch(origin + '/api/projects')); }
  await start();
  evidence.doctor = JSON.parse(await run(cli, ['doctor'])); assert.equal(evidence.doctor.githubOAuth, 'OPTIONAL_FOR_ORDINARY_LOCAL_PROJECTS');
  await assert.rejects(run(cli, ['start']), error => /Port occupied/.test(error.stderr));
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'disposable', scripts: { test: 'node --test' } }));
  await fs.writeFile(path.join(repo, 'app.js'), 'export const value = 1;\n'); await fs.writeFile(path.join(repo, 'types.ts'), 'export const typed: string = "ok";\n');
  await fs.mkdir(path.join(repo, 'test'));
  await fs.writeFile(path.join(repo, 'helper.mjs'), 'export function label(value) { return String(value); }\n');
  await fs.writeFile(path.join(repo, 'test/helper.test.mjs'), 'import { test } from "node:test"; import assert from "node:assert/strict"; import { label } from "../helper.mjs"; test("label", () => assert.equal(label("Ada"), "Ada"));\n');
  await run('git', ['init', '-q']); await run('git', ['add', '.']); await run('git', ['-c', 'user.name=Disposable', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture']);
  const { createServer } = await import('node:http');
  const received = [];
  const unrelated = createServer((request, response) => {
    received.push([request.method, request.url]);
    response.end(JSON.stringify({ projects: [] }));
  });
  await new Promise(resolve => unrelated.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(run(cli, ['init', '--url', 'http://127.0.0.1:' + unrelated.address().port]), error => error.code === 1);
    assert.deepEqual(received, [['GET', '/api/local-lease']]);
  } finally {
    await new Promise(resolve => unrelated.close(resolve));
  }
  const initial = JSON.parse(await run(cli, ['init'])); assert.equal(initial.understanding.status, 'CURRENT');
  assert.equal(initial.connection.readOnly, 'ec-archaitech mcp config');
  assert.equal(JSON.parse(await run(cli, ['init'])).project.id, initial.project.id);
  const observed = (await fetch(`${origin}/api/projects/${initial.project.id}/workspace`).then(r => r.json())).workspace.profile.freshnessAssessment.sourceContentDigests;
  assert(observed['helper.mjs']); assert(observed['test/helper.test.mjs']);
  const config = JSON.parse(await run(cli, ['mcp', 'config'])), settings = config.mcpServers['ec-archaitech'];
  evidence.project = initial.project; evidence.config = config; evidence.origin = origin; evidence.cli = cli; evidence.env = env;
  evidence.codexConfig = await run(cli, ['mcp', 'config', '--client', 'codex']);
  assert(evidence.codexConfig.includes(installed));
  assert.equal(await run(cli, ['connect', '--client', 'codex']), evidence.codexConfig);
  await fs.mkdir(path.join(repo, '.codex'));
  await fs.writeFile(path.join(repo, '.codex/config.toml'), evidence.codexConfig);
  await assert.rejects(run(cli, ['connect', '--client', 'codex', '--check']));
  assert.equal(JSON.parse(await run(cli, ['projects', 'refresh'])).scanCurrent, true);
  await run(cli, ['connect', '--client', 'codex', '--check']);
  assert.equal(await fs.readFile(path.join(repo, '.codex/config.toml'), 'utf8'), evidence.codexConfig);
  for (const client of ['claude-code', 'cursor']) assert.deepEqual(JSON.parse(await run(cli, ['mcp', 'config', '--client', client])).mcpServers, config.mcpServers);
  async function mcp(messages, selected = settings) {
    const invocation = confined(selected.command, selected.args);
    const child = spawn(invocation.cmd, invocation.args, { cwd: repo, env: { ...env, ...selected.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => errors += b);
    child.stdin.end(messages.map(JSON.stringify).join('\n') + '\n');
    assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0, errors);
    return output.trim().split('\n').map(JSON.parse);
  }
  const call = (name, args = {}) => mcp([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }]).then(r => r[0].result);
  const discovered = await mcp([{ jsonrpc: '2.0', id: 1, method: 'initialize' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  assert.equal(discovered[1].result.tools.length, 10); evidence.discovery = discovered;
  evidence.context = JSON.parse((await call('project_context')).content[0].text); assert.equal(evidence.context.project.id, initial.project.id); assert.equal(evidence.context.project.repositoryRoot, repo);
  evidence.guidance = JSON.parse((await call('guidance')).content[0].text); assert.equal(evidence.guidance.nextAction, 'BEGIN_GUIDED_DISCOVERY'); assert.equal(evidence.guidance.providerDispatch, 'DISABLED');
  assert.equal((await call('project_context', { projectId: '11111111-1111-4111-8111-111111111111' })).content[0].text, 'MCP_PROJECT_BINDING_INVALID');
  const draftConfig = JSON.parse(await run(cli, ['mcp', 'config', '--allow-discovery']));
  const draftSettings = draftConfig.mcpServers['ec-archaitech'];
  const draft = async (name, args = {}) => { const reply = (await mcp([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }], draftSettings))[0].result; assert(!reply.isError, reply.content[0].text); return JSON.parse(reply.content[0].text); };
  assert.equal((await call('discovery_begin')).isError, true);
  const began = await draft('discovery_begin', { objective: 'Add notifications to app.js when account settings change', intent: 'improve', expectedRevision: 0, inputProvenance: 'user-provided' });
  for (const q of began.session.questions) {
    const state = await draft('discovery_state', { sessionId: began.session.sessionId });
    await draft('discovery_answer', { sessionId: began.session.sessionId, questionId: q.questionId, response: 'User-requested in-app notifications for account owner only; existing node tests must establish behavior; no email or external providers.', expectedRevision: state.discovery.revision, inputProvenance: 'user-provided' });
  }
  let proposal = await draft('discovery_state', { sessionId: began.session.sessionId });
  await draft('discovery_formulate', { sessionId: began.session.sessionId, expectedRevision: proposal.discovery.revision, expectedRequirementsRevision: proposal.requirements.revision });
  proposal = await draft('discovery_state', { sessionId: began.session.sessionId });
  assert(proposal.requirements.requirements.every(r => r.status === 'proposed'));
  assert.equal(proposal.session.requirementsDigest, proposal.requirements.integrityDigest);
  evidence.discoveryProposal = proposal;
  const planConfig = JSON.parse(await run(cli, ['mcp', 'config', '--allow-planning']));
  assert(!planConfig.mcpServers['ec-archaitech'].args.includes('--allow-discovery'));
  const planning = async (name, args = {}, errorExpected = false) => {
    const result = (await mcp([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }], planConfig.mcpServers['ec-archaitech']))[0].result;
    assert.equal(result.isError === true, errorExpected, result.content[0].text); return JSON.parse(result.content[0].text);
  };
  const sessionId = began.session.sessionId;
  await planning('planning_context', { sessionId }, true);
  // Isolated synthetic human decision through the supported local workflow.
  const confirm = await fetch(`${origin}/api/projects/${initial.project.id}/guided-discovery/${sessionId}/confirm`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ requirementsRevision: proposal.requirements.revision, expectedRevision: proposal.discovery.revision }) });
  assert(confirm.ok, await confirm.clone().text());
  const { context: planningContext } = await planning('planning_context', { sessionId });
  const evidenceItems = planningContext.observations.filter(item => item.reference === 'repository:app.js').map(({ reference, kind, digest, status }) => ({ reference, kind, digest, status }));
  const architecture = await planning('architecture_propose', { sessionId, expectedRevision: 0, expectedContextDigest: planningContext.contextDigest, decisionId: 'ADR-INSTALLED',
    requirementIds: planningContext.requirements.map(item => item.requirementId), evidence: evidenceItems,
    alternatives: ['reuse', 'separate'].map(id => ({ id, description: id, approach: 'Keep notification responsibilities within the approved existing app.js boundary', evidence: ['repository:app.js'], advantages: ['No dependency'], disadvantages: ['Requires focused tests'] })),
    selectedAlternativeId: 'reuse', rationale: 'Prefer the smaller observed file scope.' });
  const planId = crypto.randomUUID();
  const planned = await planning('plan_propose', { sessionId, planId, expectedRevision: 0, expectedContextDigest: planningContext.contextDigest, architectureDecisionIds: ['ADR-INSTALLED'],
    tasks: ['test', 'implement', 'verify'].map((id, index) => ({ id, objective: `${id} notifications`, dependencies: index ? [index === 1 ? 'test' : 'implement'] : [], acceptanceCriteria: ['Match confirmed behavior'], verificationRequirements: ['npm run test'], requiredApproval: true,
      requirementIds: planningContext.requirements.map(item => item.requirementId), criterionRefs: planningContext.requirements.flatMap(item => item.acceptanceCriteria.map((_, criterionIndex) => ({ requirementId: item.requirementId, criterionIndex }))) })),
    authorizedImplementationScope: { files: ['app.js'], tasks: ['test', 'implement', 'verify'], verificationCommands: ['npm run test'] }, deliveryCriteria: ['Review notification behavior and unchanged scope'] });
  await planning('schedule_plan', { planId, planRevision: 1, planDigest: planned.plan.planDigest, expectedRegistryRevision: 1 }, true);
  const approval = await fetch(`${origin}/api/projects/${initial.project.id}/engineering-plans/${planId}/approve`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ planRevision: 1, planDigest: planned.plan.planDigest, authorizedImplementationScope: planned.plan.authorizedImplementationScope, explicitExclusions: planned.plan.explicitExclusions }) });
  assert(approval.ok, await approval.clone().text());
  await planning('schedule_plan', { planId, planRevision: 1, planDigest: planned.plan.planDigest, expectedRegistryRevision: 1 });
  const planningState = await planning('planning_state', { sessionId });
  assert.deepEqual(planningState.schedule.readyTaskIds, ['test']); assert.equal(planningState.executionAuthorization, 'NOT_GRANTED');
  const handoff = await call('task_context');
  assert.equal(handoff.isError, undefined);
  const packet = JSON.parse(handoff.content[0].text);
  assert.equal(packet.task.taskId, 'test'); assert.equal(packet.task.state, 'READY');
  assert.equal(packet.scope.kind, 'PLAN_WIDE_CEILING'); assert.deepEqual(packet.scope.files, ['app.js']);
  assert.equal(packet.implementationAuthorization, 'NOT_GRANTED'); assert.equal(packet.verification.status, 'NOT_RUN');
  assert.equal(packet.developerControlled.workObserved, false);
  const waiting = JSON.parse((await call('task_context', { taskId: 'implement' })).content[0].text);
  assert.equal(waiting.task.state, 'WAITING'); assert.deepEqual(waiting.task.dependencies, ['test']);
  const review = JSON.parse((await call('task_reconciliation', { taskId: 'test' })).content[0].text);
  assert.equal(review.acceptance, 'BLOCKED');
  assert.equal(review.evidence, 'UNAVAILABLE');
  assert.deepEqual(JSON.parse(await run(cli, ['tasks', 'reconcile', '--task', 'test'])).reconciliation, review);
  await assert.rejects(run(cli, ['tasks', 'reconcile', '--task', 'unknown']));
  const next = JSON.parse(await run(cli, ['tasks', 'next'])); assert.deepEqual(next.context, packet);
  assert.deepEqual(JSON.parse(await run(cli, ['tasks', 'context', '--task', 'implement'])).context, waiting);
  const readiness = JSON.parse(await run(cli, ['execution', 'readiness']));
  assert.equal(readiness.readiness.developerControlled.status, 'READY'); assert.equal(readiness.readiness.controlledExecution.status, 'BLOCKED');
  await assert.rejects(run(cli, ['tasks', 'context', '--task', 'missing']));
  await assert.rejects(run(cli, ['tasks', 'context', '--task', 'test', '--plan', planId]));
  assert.equal((await call('task_context', { taskId: 'test', role: 'OWNER' })).isError, true);
  assert.deepEqual((await fetch(`${origin}/api/projects/${initial.project.id}/workspace/tasks`).then(r => r.json())).tasks, []);
  evidence.taskHandoff = { packet, waiting, readiness };
  await stop(); await start();
  assert.deepEqual(JSON.parse((await call('task_context')).content[0].text), packet);
  const recoveredPlanning = await planning('planning_state', { sessionId });
  assert.equal(recoveredPlanning.plans.record.plans.at(-1).planDigest, planned.plan.planDigest);
  assert.equal(recoveredPlanning.schedule.schedule.scheduleId, planningState.schedule.schedule.scheduleId);
  evidence.interactivePlanning = { architecture, plan: planned.plan, schedule: recoveredPlanning.schedule };
  proposal = await draft('discovery_state', { sessionId });
  evidence.browserFixtureData = path.join(root, 'browser-data');
  await fs.cp(data, evidence.browserFixtureData, { recursive: true });

  await fs.writeFile(path.join(repo, 'app.js'), 'export const value = 2;\n'); assert.equal((await call('project_context')).isError, true);
  const staleReview = JSON.parse((await call('task_reconciliation', { taskId: 'test' })).content[0].text);
  const refreshAction = 'Run ec-archaitech projects refresh, then reopen the review.';
  assert.equal(review.feedbackEligible, true);
  assert.match(review.profileDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(staleReview, { ...review, feedbackEligible: false, profileDigest: null, nextAction: refreshAction,
    deliveryReview: { ...review.deliveryReview, nextAction: refreshAction,
      reasons: [refreshAction, 'Review the current approved plan and its requirements.', ...review.deliveryReview.reasons] } });
  assert.deepEqual(JSON.parse(await run(cli, ['tasks', 'reconcile', '--task', 'test'])).reconciliation, staleReview);
  assert.equal((await call('task_context')).isError, true);
  assert.equal(JSON.parse((await call('execution_readiness')).content[0].text).developerControlled.status, 'BLOCKED');
  assert.equal(JSON.parse(await run(cli, ['projects', 'refresh'])).understanding.status, 'CURRENT'); assert.equal((await call('project_context')).isError, undefined);
  assert.equal((await fetch(origin)).status, 200); for (const asset of ['app.js', 'styles.css', 'workhub-model.mjs']) assert.equal((await fetch(origin + '/assets/' + asset)).status, 200);
  await stop(); await start(); assert.equal((await call('project_context')).isError, undefined); const resumed = await draft('discovery_state', { sessionId: began.session.sessionId }); assert.equal(resumed.requirements.integrityDigest, proposal.requirements.integrityDigest); assert.equal(resumed.discovery.integrityDigest, proposal.discovery.integrityDigest); evidence.discoveryResumed = true; await stop();
  // Exercise the installed executable in a clean Git project with no
  // server. Never stop another process or borrow an unrelated listener.
  const coldRepo = path.join(root, 'cold'), coldHome = path.join(root, 'cold-home');
  await fs.mkdir(coldRepo); await fs.mkdir(coldHome);
  const cold = { ...env, HOME: coldHome };
  delete cold.AIDF_DATA_DIR; delete cold.EC_WORKSPACE_URL;
  const isolated = { cwd: coldRepo, env: cold };
  await fs.writeFile(path.join(coldRepo, 'alert.ts'), 'export const alert = (id: number) => id;\n');
  for (const args of [['init','-q'],['add','alert.ts'],['-c','user.name=Local','-c','user.email=test@example.invalid','commit','-qm','Fixture']])
    await run('git',args,isolated);
  const connect = async (mode, input) => {
    const invocation = confined(cli, ['connect','--client','codex',mode]);
    const result = execute(invocation.cmd, invocation.args, { ...isolated, timeout: 20000 });
    result.child.stdin.end(input);
    return (await result).stderr;
  };
  assert.match(await connect('--install','yes\nyes\n'), /scan CURRENT/);
  const settingsFile = path.join(coldRepo,'.codex/config.toml');
  const saved = await fs.readFile(settingsFile,'utf8');
  assert.match(saved,/mcp_servers.ec-archaitech/); assert.doesNotMatch(saved,/--allow-/);
  assert.match(await connect('--install',''), /already installed/);
  assert.equal(await fs.readFile(settingsFile,'utf8'),saved);
  assert.match(await connect('--rollback','yes\n'), /Rollback verified/);
  await assert.rejects(fs.access(settingsFile), {code:'ENOENT'});
  evidence.automaticConnection = true;
  const before = await inventory(data);
  evidence.upgradeOutput = await run('npm', ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', artifact]); assert.deepEqual(await inventory(data), before);
  evidence.removeOutput = await run('npm', ['uninstall', '--global', '--prefix', prefix, 'ec-archaitech-local']); assert.deepEqual(await inventory(data), before); await assert.rejects(fs.access(cli));
  // Leave a qualified installed artifact for separate browser and real-client checks.
  await run('npm', ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', artifact]); assert.deepEqual(await inventory(data), before);
  await start();
  await fs.writeFile(path.join(repo, 'helper.mjs'), 'export function label(value) { return String(value).trim(); }\n');
  assert.equal((await call('project_context')).isError, true, 'genuine .mjs modifications invalidate qualified context');
  assert.equal(JSON.parse(await run(cli, ['projects', 'refresh'])).understanding.status, 'CURRENT');
  assert.equal((await call('project_context')).isError, undefined);
  await stop();
  evidence.retainedDataHashes = before; evidence.result = 'PASS';
});

test('packaging refuses source/data overlap and existing outputs before writing', async () => {
  const { packDistribution } = await import('./pack-local-distribution.mjs');
  const source = path.resolve(new URL('..', import.meta.url).pathname);
  await assert.rejects(packDistribution(path.join(source, 'forbidden-output')), /OUTPUT_OVERLAPS/);
  await assert.rejects(packDistribution('relative-output'), /absolute/);
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-pack-existing-'));
  try { await assert.rejects(packDistribution(output), error => error.code === 'EEXIST'); assert.deepEqual(await fs.readdir(output), []); }
  finally { await fs.rmdir(output); }
});
