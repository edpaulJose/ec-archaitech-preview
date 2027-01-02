import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createWorkspaceServer } from '../src/server.mjs';
const run = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ec-cli space-')));
  const repo = path.join(root, 'unrelated project'); await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
  const data = path.join(root, 'data');
  const server = createWorkspaceServer({ dataDirectory: data, assistantProvider: { configured: false, label: 'disabled' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
  const env = { ...process.env, AIDF_DATA_DIR: data }; for (const key of Object.keys(env)) if (key.startsWith('EC_GITHUB_OAUTH_')) delete env[key];
  const call = async (...args) => JSON.parse((await run(process.execPath, [cli, ...args, '--url', origin], { cwd: repo, env })).stdout);
  return { root, repo, data, server, origin, env, call };
}
test('CLI help/usage works outside checkout and doctor never initializes missing data', async t => {
  const f = await fixture(t);
  assert.match((await run(process.execPath, [cli, '--', 'help'], { cwd: f.repo })).stdout, /projects register/);
  const linked = path.join(f.root, 'linked-cli.mjs'); await fs.symlink(cli, linked);
  assert.match((await run(process.execPath, [linked, 'help'], { cwd: f.repo })).stdout, /projects register/);
  await assert.rejects(run(process.execPath, [cli, 'nonsense'], { cwd: f.repo }), error => error.code === 2);
  await assert.rejects(run(process.execPath, [cli, 'doctor', '--url', 'http://user:SECRET@example.com:12'], { cwd: f.repo }), error => error.code === 2 && !error.stderr.includes('SECRET'));
  const missing = path.join(f.root, 'absent');
  await assert.rejects(run(process.execPath, [cli, 'doctor', '--url', 'http://127.0.0.1:1'], { cwd: f.repo, env: { ...f.env, AIDF_DATA_DIR: missing } }), error => error.code === 1 && JSON.parse(error.stdout).data === 'NOT_INITIALIZED');
  await assert.rejects(fs.access(missing), { code: 'ENOENT' });
});
test('CLI registers without OAuth, resolves repository identity and emits read-only configuration', async t => {
  const f = await fixture(t), first = await f.call('projects', 'register', '--path', f.repo);
  assert.equal(first.project.repositoryPath, f.repo);
  assert.equal((await f.call('projects', 'register', '--path', f.repo)).project.id, first.project.id);
  await assert.rejects(f.call('projects', 'register', '--path', f.repo, '--name', 'conflict'), /Command failed/);
  assert.equal((await f.call('projects', 'list')).projects[0].projectId, first.project.id);
  const before = await fs.readFile(path.join(f.data, 'projects.json'));
  const config = await f.call('mcp', 'config', '--repo', f.repo);
  assert.equal(config.project.projectId, first.project.id); assert.equal(config.mcpServers['ec-archaitech'].command, process.execPath);
  assert.equal((await f.call('doctor')).githubOAuth, 'OPTIONAL_FOR_ORDINARY_LOCAL_PROJECTS');
  assert.deepEqual(await fs.readFile(path.join(f.data, 'projects.json')), before);
  await assert.rejects(f.call('mcp', 'config', '--project', 'foreign-project'), /Command failed/);
  assert.equal((await fs.readdir(f.repo)).join(','), 'package.json');
  const child = spawn(config.mcpServers['ec-archaitech'].command, config.mcpServers['ec-archaitech'].args, { cwd: f.repo, env: { ...f.env, ...config.mcpServers['ec-archaitech'].env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = ''; child.stdout.on('data', chunk => stdout += chunk); let stderr = ''; child.stderr.on('data', chunk => stderr += chunk);
  child.stdin.end([
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_context', arguments: { projectId: first.project.id } } },
  ].map(JSON.stringify).join('\n') + '\n');
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0, stderr);
  const messages = stdout.trim().split('\n').map(JSON.parse);
  assert.equal(messages[1].result.tools.length, 10);
  assert.equal(messages[2].result.isError, true, 'new project profile is unavailable and must not be promoted');
  assert.match(messages[2].result.content[0].text, /MCP_(CONTEXT_STALE|REPOSITORY_BINDING_INVALID)/);
});
test('start refuses occupied ports and foreground cancellation stops its own backend', async t => {
  const f = await fixture(t);
  await assert.rejects(run(process.execPath, [cli, 'start', '--url', f.origin], { cwd: f.repo, env: f.env }), error => error.code === 1 && /Port occupied/.test(error.stderr));
  assert.equal((await fetch(f.origin + '/api/projects')).status, 200);
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));const port = probe.address().port;await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, [cli, 'start', '--url', `http://127.0.0.1:${port}`], { cwd: f.repo, env: { ...f.env, AIDF_DATA_DIR: path.join(f.root, 'separate') }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGTERM'));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => { let output = ''; const timeout = setTimeout(() => reject(Error('startup timeout')), 10000);child.stdout.on('data', chunk => {output += chunk;if(output.includes('running at')){clearTimeout(timeout);resolve();}});child.once('error',reject); });
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/projects`)).status, 200);
  child.kill('SIGTERM');assert.equal((await exited).code, 0);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/projects`));
});

test('new Git project completes CLI understanding, genuine MCP context/guidance, source refresh and isolation', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.repo, 'app.js'), 'export const value = 1;\n');
  await fs.writeFile(path.join(f.repo, 'types.ts'), 'export const typed: string = "ok";\n');
  await run('git', ['init', '-q'], { cwd: f.repo }); await run('git', ['add', '.'], { cwd: f.repo });
  await run('git', ['-c', 'user.name=Disposable', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture'], { cwd: f.repo });
  const registration = await f.call('projects', 'register', '--path', f.repo, '--understand');
  assert.equal(registration.understanding.status, 'CURRENT');
  const config = await f.call('mcp', 'config', '--repo', f.repo), projectId = config.project.projectId;
  async function invoke(name, id = projectId) {
    const settings = config.mcpServers['ec-archaitech'];
    const child = spawn(settings.command, settings.args, { cwd: f.repo, env: { ...f.env, ...settings.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '';child.stdout.on('data', b => output += b);child.stderr.on('data', b => errors += b);
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { projectId: id } } }) + '\n');
    assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0, errors);
    return JSON.parse(output).result;
  }
  const context = await invoke('project_context'); assert.equal(context.isError, undefined);
  const value = JSON.parse(context.content[0].text); assert.equal(value.project.id, projectId); assert.equal(value.project.repositoryRoot, f.repo);assert.equal(value.profile.status, 'CURRENT');
  const guidance = JSON.parse((await invoke('guidance')).content[0].text);
  assert.equal(guidance.nextAction, 'BEGIN_GUIDED_DISCOVERY');assert.equal(guidance.plan, null);assert.equal(guidance.executionAuthorization, 'NOT_GRANTED');
  assert.equal((await invoke('plan')).isError, undefined, 'absent planning is returned honestly, never represented as an approved plan');
  await assert.rejects(fs.access(path.join(f.data, 'requirements', projectId + '.json')), { code: 'ENOENT' });
  await fs.writeFile(path.join(f.repo, 'app.js'), 'export const value = 2;\n');assert.equal((await invoke('project_context')).isError, true);
  const refresh = await f.call('projects', 'refresh', '--repo', f.repo);assert.equal(refresh.understanding.status, 'CURRENT');
  assert.equal((await invoke('project_context')).isError, undefined);
  assert.equal((await f.call('projects', 'refresh', '--project', projectId)).understanding.idempotent, true);
  assert.equal((await invoke('project_context', '11111111-1111-4111-8111-111111111111')).isError, true);
  assert.deepEqual((await fs.readdir(f.repo)).sort(), ['.git', 'app.js', 'package.json', 'types.ts']);
});

test('init and refresh resolve the current Git root and emit repository-bound client configurations', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.repo, 'app.js'), 'export const value = 1;\n');
  await run('git', ['init', '-q'], { cwd: f.repo }); await run('git', ['add', '.'], { cwd: f.repo });
  await run('git', ['-c', 'user.name=Disposable', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture'], { cwd: f.repo });
  const initialized = await f.call('init'); assert.equal(initialized.understanding.status, 'CURRENT');
  assert.equal(initialized.connection.readOnly, 'ec-archaitech mcp config');
  assert.match(initialized.connection.discovery, /--allow-discovery/);
  assert.match(initialized.connection.planning, /--allow-planning/);
  assert.match(initialized.connection.instructions, /Workhub/);
  assert.equal((await f.call('init')).project.id, initialized.project.id);
  const nested = path.join(f.repo, 'nested'); await fs.mkdir(nested);
  const invoke = args => run(process.execPath, [cli, ...args, '--url', f.origin], { cwd: nested, env: f.env });
  const generic = JSON.parse((await invoke(['mcp', 'config'])).stdout);
  const settings = generic.mcpServers['ec-archaitech']; assert(settings.args.includes('serve')); assert(settings.args.includes(f.repo));
  const codex = (await invoke(['mcp', 'config', '--client', 'codex'])).stdout;
  assert.match(codex, /^\[mcp_servers\.ec-archaitech\]/); assert(codex.includes(JSON.stringify(process.execPath)));
  for (const client of ['claude-code', 'cursor']) assert.deepEqual(JSON.parse((await invoke(['mcp', 'config', '--client', client])).stdout), { mcpServers: generic.mcpServers });
  await assert.rejects(invoke(['mcp', 'config', '--client', 'unknown']), error => error.code === 2);
  const child = spawn(settings.command, settings.args, { cwd: nested, env: { ...f.env, ...settings.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', b => output += b);
  child.stdin.end([
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_context', arguments: {} } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'guidance', arguments: { projectId: '11111111-1111-4111-8111-111111111111' } } },
  ].map(JSON.stringify).join('\n') + '\n');
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0);
  const replies = output.trim().split('\n').map(JSON.parse);
  assert.deepEqual(replies[0].result.tools[0].inputSchema.required, []);
  assert.equal(JSON.parse(replies[1].result.content[0].text).project.id, initialized.project.id);
  assert.equal(replies[2].result.content[0].text, 'MCP_PROJECT_BINDING_INVALID');
  await fs.writeFile(path.join(f.repo, 'app.js'), 'export const value = 2;\n');
  assert.equal(JSON.parse((await invoke(['projects', 'refresh'])).stdout).understanding.status, 'CURRENT');
  await assert.rejects(run(process.execPath, [cli, 'init', '--url', f.origin], { cwd: f.root, env: f.env }), error => error.code === 2 && /Git root/.test(error.stderr));
});

test('discovery write enablement is explicit, scoped to MCP and carried into generated configuration', async t => {
  const f=await fixture(t);await f.call('projects','register','--path',f.repo);
  const normal=await f.call('mcp','config','--repo',f.repo);assert.equal(normal.discoveryWrites,'DISABLED');assert(!normal.mcpServers['ec-archaitech'].args.includes('--allow-discovery'));
  const enabled=await f.call('mcp','config','--repo',f.repo,'--allow-discovery');assert.equal(enabled.discoveryWrites,'PROPOSED_ONLY_HUMAN_CONFIRMATION_REQUIRED');assert(enabled.mcpServers['ec-archaitech'].args.includes('--allow-discovery'));
  await assert.rejects(run(process.execPath,[cli,'init','--allow-discovery'],{env:f.env,cwd:f.repo}),error=>error.code===2);
  await assert.rejects(run(process.execPath,[cli,'mcp','config','--allow-discovery','--allow-discovery'],{env:f.env,cwd:f.repo}),error=>error.code===2);
  const toml=(await run(process.execPath,[cli,'mcp','config','--repo',f.repo,'--client','codex','--allow-discovery','--url',f.origin],{env:f.env,cwd:f.repo})).stdout;assert(toml.includes('--allow-discovery'));assert(!toml.includes('approval_mode'));
});

test('planning opt-in is separate from discovery and never changes client consent', async t => {
  const f = await fixture(t); await f.call('projects', 'register', '--path', f.repo);
  const config = await f.call('mcp', 'config', '--repo', f.repo, '--allow-planning');
  assert(config.mcpServers['ec-archaitech'].args.includes('--allow-planning'));
  assert(!config.mcpServers['ec-archaitech'].args.includes('--allow-discovery'));
  assert.equal(config.discoveryWrites, 'DISABLED');
  const toml = (await run(process.execPath, [cli, 'mcp', 'config', '--repo', f.repo, '--client', 'codex', '--allow-planning', '--url', f.origin], { env: f.env, cwd: f.repo })).stdout;
  assert(toml.includes('--allow-planning')); assert(!toml.includes('approval_mode'));
  await assert.rejects(run(process.execPath, [cli, 'init', '--allow-planning'], { env: f.env, cwd: f.repo }), error => error.code === 2);
});


test('task CLI reports unavailable context without OAuth, grants or repository writes', async t => {
  const f = await fixture(t); await f.call('projects', 'register', '--path', f.repo);
  const before = await fs.readFile(path.join(f.data, 'projects.json'));
  const readiness = await f.call('execution', 'readiness', '--repo', f.repo);
  assert.equal(readiness.readiness.developerControlled.status, 'BLOCKED');
  assert.equal(readiness.readiness.controlledExecution.status, 'BLOCKED');
  for (const args of [['tasks', 'reconcile'], ['tasks', 'reconcile', '--task', 'unknown'],
    ['tasks', 'reconcile', '--task', 'one', '--role', 'OWNER'], ['tasks', 'next'], ['tasks', 'context'], ['tasks', 'context', '--task', 'one', '--revision', '1'], ['tasks', 'next', '--role', 'OWNER']]) {
    await assert.rejects(f.call(...args, '--repo', f.repo));
  }
  assert.deepEqual(await fs.readFile(path.join(f.data, 'projects.json')), before);
  assert.deepEqual(await fs.readdir(f.repo), ['package.json']);
  assert.equal((await f.call('doctor')).githubOAuth, 'OPTIONAL_FOR_ORDINARY_LOCAL_PROJECTS');
});

test('partial understanding directs users to recovery without connection guidance', async t => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.repo, 'package.json'));
  await fs.writeFile(path.join(f.repo, 'example.py'), 'print(42)');
  await run('git', ['init', '-q'], { cwd: f.repo });
  await run('git', ['add', 'example.py'], { cwd: f.repo });
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture'], { cwd: f.repo });
  await assert.rejects(f.call('init'), error => {
    const result = JSON.parse(error.stdout);
    assert.notEqual(result.understanding.status, 'CURRENT');
    assert.equal(result.connection, undefined);
    assert.match(result.nextAction, /projects refresh/);
    return error.code === 1;
  });
});

test('connect requires consent, reuses one root, keeps config untouched and separates readiness from trust', async t => {
  const f = await fixture(t);
  for (const args of [['init', '-q'], ['add', 'package.json'], ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']])
    await run('git', args, { cwd: f.repo });
  const connect = (answer, ...flags) => {
    const result = run(process.execPath, [cli, 'connect', '--client', 'codex', '--url', f.origin, ...flags], { cwd: f.repo, env: f.env });
    result.child.stdin.end(answer + '\n');
    return result;
  };
  await assert.rejects(connect('no'), /Registration declined/);
  assert.equal((await f.call('projects', 'list')).projects.length, 0);
  const first = await connect('yes');
  assert.match(first.stderr, /client connection not verified/);
  assert.match(first.stderr, /Trust only/);
  assert.doesNotMatch(first.stdout, /--allow-/);
  assert.equal((await connect('')).stdout, first.stdout);
  assert.equal((await f.call('projects', 'list')).projects.length, 1);
  await fs.mkdir(path.join(f.repo, '.codex'));
  const file = path.join(f.repo, '.codex/config.toml');
  await fs.writeFile(file, first.stdout);
  await assert.rejects(connect('', '--check'), /projects refresh/);
  assert.match((await connect('', '--allow-discovery')).stdout, /--allow-discovery/);
  assert.equal((await connect('', '--check')).stdout, '');
  assert.equal(await fs.readFile(file, 'utf8'), first.stdout);
});

test('guided installation preserves settings, protects consent, refreshes and guards rollback', async t => {
  const f = await fixture(t);
  const home = path.join(f.root, 'home'), directory = path.join(f.repo, '.codex'), file = path.join(directory, 'config.toml');
  await fs.mkdir(home); await fs.mkdir(directory);
  for (const args of [['init','-q'],['add','package.json'],['-c','user.name=Local','-c','user.email=test@example.invalid','commit','-qm','start']])
    await run('git', args, { cwd: f.repo });
  const invoke = (input, ...flags) => {
    const result = run(process.execPath, [cli,'connect','--client','codex','--url',f.origin,...flags], { cwd: f.repo, env: { ...f.env, HOME: home } });
    result.child.stdin.end(input);
    return result;
  };
  const original = '# local settings\nmodel = "local"\n[mcp_servers.other]\ncommand = "other"\nargs = ["a", "b"]';
  await fs.writeFile(file, original, { mode: 0o640 });
  await assert.rejects(invoke('yes\nno\n','--install'), /No configuration change/);
  assert.equal(await fs.readFile(file,'utf8'), original);
  const setup = await invoke('yes\n','--install');
  assert.equal(setup.stdout,''); assert.match(setup.stderr,/client connection not verified/);
  const installed = await fs.readFile(file,'utf8');
  assert(installed.startsWith(original)); assert(!installed.includes('--allow-'));
  assert.equal((await fs.stat(file)).mode & 0o777,0o640);
  await invoke('','--check');
  const registry = await fs.readFile(path.join(f.data,'projects.json'));
  assert.match((await invoke('','--install')).stderr,/already installed/);
  assert.deepEqual(await fs.readFile(path.join(f.data,'projects.json')), registry);
  await invoke('y\n','--install','--allow-discovery');
  assert.match(await fs.readFile(file,'utf8'),/--allow-discovery/);
  await invoke('y\n','--rollback'); assert.equal(await fs.readFile(file,'utf8'),installed);
  await fs.appendFile(file,'# changed');
  await assert.rejects(invoke('y\n','--rollback'), /changed since review/);
  await fs.writeFile(file,installed);
  await invoke('y\n','--rollback'); assert.equal(await fs.readFile(file,'utf8'),original);
  for (const invalid of ['[invalid','a = 1\na = 2','a = "unterminated','[mcp_servers.ec-archaitech]\ncommand="unmanaged"', 'a = "x"\n[a.child]']) {
    await fs.writeFile(file,invalid);
    await assert.rejects(invoke('y\n','--install'),/conflict/);
    assert.equal(await fs.readFile(file,'utf8'),invalid);
  }
  await fs.unlink(file); await fs.symlink('../package.json',file);
  await assert.rejects(invoke('y\n','--install'));
  assert((await fs.lstat(file)).isSymbolicLink());
});

test('connect rejects mismatched local data even on an EC workspace port', async t => {
  const f = await fixture(t);
  await run('git',['init','-q'],{cwd:f.repo});
  await assert.rejects(run(process.execPath,[cli,'connect','--client','codex','--url',f.origin,'--check'],
    { cwd:f.repo, env:{ ...f.env,AIDF_DATA_DIR:path.join(f.root,'wrong') } }),/incompatible/);
  await assert.rejects(fs.access(f.data));
});

test('interrupted configuration replacement and concurrent edits preserve user bytes', async t => {
  const f = await fixture(t);
  const directory = path.join(f.repo,'.codex'), file = path.join(directory,'config.toml');
  const home = path.join(f.root,'home');
  await fs.mkdir(home); await fs.mkdir(directory);
  const original = '# preserve\nmodel = "example"\n';
  await fs.writeFile(file,original);
  for (const args of [['init','-q'],['add','package.json'],['-c','user.name=Local','-c','user.email=test@example.invalid','commit','-qm','start']])
    await run('git',args,{cwd:f.repo});
  const env = { ...f.env, HOME: home };
  const args = [cli,'connect','--install','--url',f.origin];
  // Fault the last rename only, after the backup has been published.
  const fault = `import fs from 'node:fs/promises';
    const rename = fs.rename;
    fs.rename = (from,to) => to === ${JSON.stringify(file)} ? Promise.reject(Error('write failure')) : rename(from,to);`;
  const failed = run(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(fault),...args],{cwd:f.repo,env});
  failed.child.stdin.end('yes\nyes\n');
  await assert.rejects(failed,/Cannot safely update/);
  assert.equal(await fs.readFile(file,'utf8'),original);
  assert.deepEqual(await fs.readdir(directory),['config.toml']);
  const edited = run(process.execPath,args,{cwd:f.repo,env,timeout:15000});
  let output = '';
  edited.child.stderr.on('data', chunk => {
    output += chunk;
    if (output.includes('Install this project entry?') && !edited.child.stdin.writableEnded) {
      output = '';
      void fs.appendFile(file,'# simultaneous edit').then(()=>edited.child.stdin.end('yes\n'));
    }
  });
  await assert.rejects(edited,/changed since review/);
  assert.equal(await fs.readFile(file,'utf8'),original+'# simultaneous edit');
  await fs.chmod(file,0o400);
  await assert.rejects(run(process.execPath,args,{cwd:f.repo,env}),/Read-only configuration/);
});

test('explicit commands withhold project metadata until the backend matches the data root', async t => {
  const f = await fixture(t);
  const { createServer } = await import('node:http');
  const received = [];
  const other = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push([request.method, request.url, body]);
    response.writeHead(200, { 'content-type': 'application/json', 'x-ec-workspace': '1' });
    response.end(JSON.stringify({ projects: [] }));
  });
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => other.close(resolve)));
  const origin = 'http://127.0.0.1:' + other.address().port;
  for (const args of [['doctor'], ['projects','list'], ['projects','register','--path',f.repo,'--description','private fixture']]) {
    await assert.rejects(run(process.execPath, [cli, ...args, '--url', origin], { cwd: f.repo, env: f.env }), error => error.code === 1);
  }
  assert.deepEqual(received, Array.from({ length: 3 }, () => ['GET','/api/local-lease','']));
  await assert.rejects(run(process.execPath, [cli, 'doctor', '--url', f.origin], {
    cwd: f.repo, env: { ...f.env, AIDF_DATA_DIR: path.join(f.root, 'other-data') }
  }), error => JSON.parse(error.stdout).backend === 'INCOMPATIBLE_OR_UNVERIFIED');
});

test('a stale plan points to plan recovery, not registration or unconditional refresh', async () => {
  const { recoveryAction } = await import('../src/project-lifecycle.mjs');
  const advice = recoveryAction('TASK_CONTEXT_PLANNING_STALE');
  assert.match(advice, /plan.*requirements.*architecture/);
  assert.doesNotMatch(advice, /registration|refresh|init/);
});
