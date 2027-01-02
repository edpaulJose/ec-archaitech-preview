#!/usr/bin/env node
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { constants } from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workspaceEndpoint, serveMcp } from './codex-mcp-server.mjs';
import { recoveryAction } from './project-lifecycle.mjs';
import { defaultDataDirectory } from './registry.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const help = `EC ArchAItect — local engineering guidance (Node 26.13.0)
Usage: ec-archaitech <command> [options]
  help                         Show this help
  doctor                       Read-only environment and backend diagnostics
  start                        Run the existing loopback backend; Ctrl+C stops it
  connect [--client CLIENT] [--print | --install | --rollback | --check]
                               Guided Codex setup, preview, restore or readiness
  init                         Register/understand the current Git project
  projects list                List registered project IDs and repository roots
  projects register --path DIR [--name NAME] [--description TEXT] [--understand]
                               Explicitly register and scan a local project
  projects refresh [--repo DIR] Revalidate current Git project or selected root
  tasks next                   Read the next approved task; grants no authority
  tasks context --task ID       Read an approved task, including waiting dependencies
  tasks reconcile --task ID     Review external changes and verification (--operation SHA256)
  execution readiness          Read developer readiness and controlled-execution blockers
  mcp config [--client generic|codex|claude-code|cursor] [--repo DIR | --project UUID]
                               Print configuration; defaults to current Git project
  mcp serve [--repo DIR | --project UUID]
                               Serve repository-bound tools (read-only by default)
  --allow-planning             Opt in to planning proposals/scheduling; never human approval or execution
  --allow-discovery            Opt in to proposed discovery writes for connect/config/serve only
Options: --url http://127.0.0.1:4173 (or EC_WORKSPACE_URL)
Data: AIDF_DATA_DIR or canonical ~/.ec-archaitech/data
No provider is launched; configuration files are never edited automatically.
Exit codes: 0 success, 1 unavailable/invalid state, 2 invalid usage/runtime.
`;
function failure(code, exitCode = 1) { const error = new Error(code); error.exitCode = exitCode; throw error; }
function options(args) {
  const values = {}, commands = [];
  for (let i = 0; i < args.length; i++) {
    const value = args[i];
    if (['--install','--rollback','--print'].includes(value)) {
      if (values[value.slice(2)]) failure('Duplicate option.', 2);
      values[value.slice(2)] = true; continue;
    }
    if (value === '--check') { if (values.check) failure('Duplicate --check.', 2); values.check = true; continue; }
    if (value === '--allow-planning') { if (values.allowPlanning) failure('Duplicate --allow-planning.', 2); values.allowPlanning = true; continue; }
    if (value === '--allow-discovery') { if (values.allowDiscovery) failure('Duplicate --allow-discovery.', 2); values.allowDiscovery = true; continue; }
    if (value === '--understand') { if (values.understand) failure('Duplicate --understand.', 2); values.understand = true; continue; }
    if (!value.startsWith('--')) { commands.push(value); continue; }
    const name = value.slice(2);
    if (!['url', 'path', 'name', 'description', 'repo', 'project', 'client', 'task', 'plan', 'revision', 'digest', 'operation'].includes(name) || values[name] !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) failure('Invalid or duplicate option. Run ec-archaitech help.', 2);
    values[name] = args[++i];
  }
  return { values, command: commands.join(' ') };
}
async function jsonRequest(origin, route, body, requireWorkspace = false) {
  let response;
  try { response = await fetch(origin + route, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: body ? { 'content-type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) }); }
  catch { failure('Backend unavailable. Run ec-archaitech start using the same --url.'); }
  if (requireWorkspace && response.headers.get('x-ec-workspace') !== '1')
    failure('Unexpected backend. Check the port and start the matching EC ArchAItect version.');
  let bytes = 0; const chunks = [];
  for await (const chunk of response.body) { bytes += chunk.length; if (bytes > 1024 * 1024) failure('Backend response exceeds the supported limit.'); chunks.push(Buffer.from(chunk)); }
  let result;
  try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { failure('Backend returned an invalid response. Verify the loopback service.'); }
  if (!response.ok) failure(`Backend rejected request (${response.status}, ${/^[A-Z0-9_]+$/.test(result.code ?? '') ? result.code : 'REQUEST_REJECTED'}). ${recoveryAction(result.code) ?? 'Review project identity, policy, and existing registration.'}`);
  return result;
}
async function occupied(url) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) });
    socket.setTimeout(1000);
    const finish = result => { socket.destroy(); resolve(result); };
    socket.once('connect', () => finish(true)); socket.once('error', () => finish(false)); socket.once('timeout', () => finish(true));
  });
}
async function currentRepository() {
  try {
    const { stdout } = await promisify(execFile)('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd(), timeout: 5000, maxBuffer: 64 * 1024 });
    return await fs.realpath(stdout.trim());
  } catch { failure('No usable Git root in the current directory. Use an existing Git project or an explicit --repo/--path.', 2); }
}
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const conflict = 'Configuration conflict or unsupported TOML. No automatic edit. Run ec-archaitech connect --client codex --print and merge manually.';
const changed = 'Configuration changed since review. Inspect .codex/config.toml before trying again.';
const missing = error => { if (error.code === 'ENOENT') return null; throw error; };

async function privateDirectory(directory, create) {
  if (create) await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const stat = await fs.lstat(directory).catch(missing);
  if (stat && (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) || await fs.realpath(directory) !== directory))
    failure('Unsafe directory or permissions. Check ownership and links before configuring manually.');
  return stat;
}
async function readConfig(file, maxBytes = 262144) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(missing);
  if (!handle) return { text: null, mode: null };
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || info.size > maxBytes || (info.mode & 0o7022)) failure(conflict);
    const bytes = await handle.readFile(), text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) failure(conflict);
    return { text, mode: info.mode & 0o777 };
  } finally { await handle.close(); }
}

// Deliberately small TOML subset. Only append to simple, unambiguous
// unrelated tables. Never reinterpret multiline values or dotted assignments.
function validateUnrelated(text) {
  const keys = new Set(), tables = new Set(), parents = new Set();
  let table = '';
  for (const line of text.split(/\r?\n/)) {
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(line)) failure(conflict);
    const trimmed = line.replace(/^[ \t]+|[ \t]+$/g, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = /^\[([\w-]+(?:\.[\w-]+)*)\][ \t]*(?:#.*)?$/.exec(trimmed);
    const item = /^([\w-]+)[ \t]*=[ \t]*(?:true|false|0|[1-9]\d{0,8}|"[^"\\]*"|\[[ \t]*(?:"[^"\\]*"[ \t]*(?:,[ \t]*"[^"\\]*"[ \t]*)*)?\])[ \t]*(?:#.*)?$/.exec(trimmed);
    if (!header && !item) failure(conflict);
    const name = header ? header[1] : table + item[1];
    if (/^mcp_servers(?:$|\.ec-archaitech(?:\.|$))/.test(name) || keys.has(name) || tables.has(name)) failure(conflict);
    if (header) {
      const parts = name.split('.');
      const partsLimit = 32;
      if (parts.length > partsLimit) failure(conflict);
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('.');
        if (keys.has(parent)) failure(conflict);
        parents.add(parent);
      }
      tables.add(name);
      table = name + '.';
    } else {
      if (parents.has(name)) failure(conflict);
      keys.add(name);
    }
  }
}

async function backupPath(root) {
  const home = await fs.realpath(os.homedir());
  const parent = path.join(home, '.ec-archaitech'), directory = path.join(parent, 'connection-backups');
  for (let p = directory; ; p = path.dirname(p)) {
    if (p === root || await fs.lstat(path.join(p, '.git')).catch(missing)) failure('Backup location overlaps a repository. Use manual configuration.');
    if (p === path.dirname(p)) break;
  }
  await privateDirectory(parent, true);
  const info = await privateDirectory(directory, true);
  if (info.mode & 0o077) failure('Connection backups require a private directory.');
  return path.join(directory, hash(root) + '.json');
}

async function replaceConfig(file, before, after, backup, record) {
  const directory = path.dirname(file);
  const lock = await fs.open(backup + '.lock', 'wx', 0o600).catch(() => failure('Configuration busy. Check for another installer or interrupted backup before retrying.'));
  const temp = file + '.' + crypto.randomUUID(), pending = backup + '.' + crypto.randomUUID();
  try {
    const original = await privateDirectory(directory, true);
    const check = async () => {
      const current = await privateDirectory(directory, false);
      if (original.ino !== current?.ino || original.dev !== current.dev || JSON.stringify(await readConfig(file)) !== JSON.stringify(before)) failure(changed);
    };
    await check();
    if (after.text !== null) {
      await fs.writeFile(temp, after.text, { mode: 0o600, flag: 'wx', flush: true });
      await fs.chmod(temp, after.mode);
    }
    if (record) {
      await fs.writeFile(pending, JSON.stringify({ record, digest: hash(JSON.stringify(record)) }), { mode: 0o600, flag: 'wx', flush: true });
      await check();
      await fs.rename(pending, backup + '.' + record.installed);
    }
    await check();
    if (after.text === null) await fs.unlink(file);
    else if (before.text === null) { await fs.link(temp, file); await fs.unlink(temp); }
    else await fs.rename(temp, file);
    if (JSON.stringify(await readConfig(file)) !== JSON.stringify(after)) failure(changed);
  } finally {
    await Promise.all([temp, pending].map(name => fs.unlink(name).catch(missing)));
    await lock.close(); await fs.unlink(backup + '.lock');
  }
}

async function configure(root, entry, values, ask) {
  const directory = path.join(root, '.codex'), file = path.join(directory, 'config.toml');
  await privateDirectory(directory, false);
  const before = await readConfig(file);
  const snapshot = data => hash(JSON.stringify(data));
  const rollback = values.rollback;
  if (!rollback && before.mode !== null && !(before.mode & 0o200)) failure('Read-only configuration. Inspect file permissions or use --print.');
  let after, backup, record, summary, permissions = 'no EC ArchAItect entry';
  if (rollback || before.text?.includes('[mcp_servers.ec-archaitech]')) {
    backup = await backupPath(root);
    const saved = await readConfig(backup + '.' + snapshot(before), 2097152);
    if (!saved.text || saved.mode !== 0o600) failure(rollback ? changed : conflict);
    const { record: prior, digest } = JSON.parse(saved.text);
    if (!prior || digest !== hash(JSON.stringify(prior))) failure('Backup integrity check failed. Review settings manually.');
    if (prior.file !== file || prior.installed !== snapshot(before)) failure(changed);
    permissions = prior.access;
    if (rollback) {
      after = prior.before;
      summary = 'Restore the previous server permissions: ' + prior.permissions + '. Other entries stay unchanged.';
      if (prior.previousEntry) summary += '\n' + prior.previousEntry;
    } else {
      if (prior.entry === entry) { process.stderr.write('Matching configuration already installed.\n'); return; }
      if (!before.text.endsWith(prior.entry)) failure(conflict);
      after = { text: before.text.slice(0, -prior.entry.length) + entry, mode: before.mode };
      summary = 'Replace only the managed entry. Previous access: ' + prior.access;
    }
  } else {
    validateUnrelated(before.text ?? '');
    after = { text: (before.text ? before.text + '\n' : '') + entry, mode: before.mode ?? 0o600 };
    summary = 'Add one server entry. Preserve existing settings.';
  }
  if (after.text !== null && Buffer.byteLength(after.text) > 262144) failure(conflict);
  const access = [values.allowDiscovery && 'discovery drafts', values.allowPlanning && 'planning drafts and scheduling'].filter(Boolean).join(', ') || 'read-only';
  process.stderr.write('Destination: ' + JSON.stringify(file) + '\n' + summary + '\n');
  if (!rollback) process.stderr.write(entry);
  if (!/^y(es)?$/i.test(await ask(rollback ? 'Roll back this installation? [y/N] ' : 'Install this project entry? [y/N] ')))
    failure('No configuration change authorized. Use --print for manual setup.');
  backup ??= await backupPath(root);
  if (!rollback) record = { file, before, installed: snapshot(after), entry, access,
    permissions, previousEntry: permissions === 'no EC ArchAItect entry' ? null : before.text.slice(before.text.indexOf('[mcp_servers.ec-archaitech]')) };
  await replaceConfig(file, before, after, backup, record);
  process.stderr.write('Configuration saved. Checking repository and discovery freshness.\n');
  return true;
}

async function compatibleSession(origin, allowStart = false) {
  const { localWorkspaceSession } = await import('./server.mjs');
  const session = localWorkspaceSession(origin, allowStart);
  try {
    await session.ready();
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

export async function runCli(args = process.argv.slice(2)) {
  const { command, values } = options(args[0] === '--' ? args.slice(1) : args);
  if (!command || command === 'help') { process.stdout.write(help); return; }
  const allowed = { connect: ['install', 'rollback', 'print', 'client', 'allowDiscovery', 'allowPlanning', 'check'], 'tasks reconcile': ['repo', 'project', 'task', 'plan', 'revision', 'digest', 'operation'], 'tasks next': ['repo', 'project'], 'tasks context': ['repo', 'project', 'task', 'plan', 'revision', 'digest'], 'execution readiness': ['repo', 'project', 'task', 'plan', 'revision', 'digest'], doctor: [], start: [], 'projects list': [], 'projects register': ['path', 'name', 'description', 'understand'], init: ['name', 'description'], 'projects refresh': ['repo', 'project'], 'mcp config': ['repo', 'project', 'client', 'allowDiscovery', 'allowPlanning'], 'mcp serve': ['repo', 'project', 'allowDiscovery', 'allowPlanning'] };
  if (!Object.hasOwn(allowed, command) || Object.keys(values).some(key => key !== 'url' && !allowed[command].includes(key))) failure('Unsupported command or option. Run ec-archaitech help.', 2);
  let origin;
  try { origin = workspaceEndpoint(values.url ?? process.env.EC_WORKSPACE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 4173}`); } catch { failure('Use a literal loopback HTTP URL with a port and no credentials, query or path.', 2); }
  if (Number(new URL(origin).port) < 1) failure('Use a nonzero loopback port.', 2);
  const supported = process.versions.node === '26.13.0';
  const print = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  if (command === 'doctor') {
    let data = 'READY', backend = 'UNAVAILABLE';
    try { const directory = defaultDataDirectory(); const info = await fs.lstat(directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (!info) data = 'NOT_INITIALIZED';
      else { if (!info.isDirectory() || info.isSymbolicLink()) throw Error(); const registry = JSON.parse(await fs.readFile(path.join(directory, 'projects.json'), 'utf8')); if (registry.schema !== 'EC-AIRCHITECT-PROJECT-REGISTRY-V1' || !Array.isArray(registry.projects)) throw Error(); }
    } catch { data = 'INVALID_OR_MISSING_REGISTRY'; }
    let session;
    try {
      session = await compatibleSession(origin);
      const result = await jsonRequest(origin, '/api/projects', undefined, true);
      if (Array.isArray(result.projects)) backend = 'AVAILABLE';
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') backend = 'INCOMPATIBLE_OR_UNVERIFIED';
    } finally {
      session?.close();
    }
    print({ node: process.versions.node, supportedRuntime: supported, backend, endpoint: origin, data,
      githubOAuth: 'OPTIONAL_FOR_ORDINARY_LOCAL_PROJECTS', protectedProject: 'GITHUB_OWNER_REQUIRED', providerDispatch: 'DISABLED',
      nextAction: !supported ? 'Use Node 26.13.0.' : backend === 'INCOMPATIBLE_OR_UNVERIFIED' ? 'Check the listener, selected data directory and installed runtime.' : backend !== 'AVAILABLE' ? 'Run ec-archaitech start; resolve invalid canonical data first.' : 'List or register a project, then generate MCP configuration.' });
    if (!supported || backend !== 'AVAILABLE' || data === 'INVALID_OR_MISSING_REGISTRY') process.exitCode = 1;
    return;
  }
  if (!supported) failure('Use Node 26.13.0 (fnm exec --using=26.13.0 node ...).', 2);
  if (command === 'start') {
    const url = new URL(origin);
    if (url.hostname !== '127.0.0.1') failure('The existing backend binds to 127.0.0.1; use that host for start.', 2);
    if (await occupied(url)) failure('Port occupied. Reuse the existing backend or choose another --url; no process was stopped.');
    const child = spawn(process.execPath, [path.join(here, 'server.mjs')], { cwd: path.resolve(here, '../../..'), env: { ...process.env, PORT: url.port }, shell: false, stdio: 'inherit' });
    const interrupt = () => child.kill('SIGINT'), terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
    try { const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' || signal === 'SIGTERM' ? 0 : 1))); }); process.exitCode = code; }
    finally { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); }
    return;
  }
  if (values.client && !['generic', 'codex', 'claude-code', 'cursor'].includes(values.client)) failure('Unknown MCP client. Choose generic, codex, claude-code or cursor.', 2);
  if (command === 'projects register' || command === 'init') {
    if (command === 'init') { values.path = await currentRepository(); values.understand = true; }
    if (!values.path) failure('Registration requires --path DIR.', 2);
    const repositoryPath = await fs.realpath(path.resolve(values.path)).catch(() => failure('Repository path does not exist.', 2));
    let session;
    try {
      session = await compatibleSession(origin).catch(() => failure('Backend unavailable or incompatible. Check the port and data directory.'));
      const result = await jsonRequest(origin, '/api/projects/onboard', { repositoryPath, name: values.name ?? path.basename(repositoryPath), description: values.description ?? '' });
      const understanding = values.understand ? await jsonRequest(origin, `/api/projects/${result.project.id}/understanding`, {}) : null;
      const ready = understanding?.understanding.status === 'CURRENT';
      if (understanding && !ready) process.exitCode = 1;
      const nextAction = ready ? `mcp config --repo ${JSON.stringify(repositoryPath)}`
        : 'Check Git history and supported sources, then run ec-archaitech projects refresh from the registered repository.';
      const connection = {
        readOnly: 'ec-archaitech mcp config',
        discovery: 'Add --allow-discovery for draft requirements.',
        planning: 'Add --allow-planning for plan proposals and scheduling after approval.',
        instructions: 'Choose --client codex, claude-code or cursor. Review the output and configure your client. Confirm requirements and approve plans separately in Workhub.'
      };
      print({ project: result.project, idempotent: result.idempotent, ...(understanding ?? {}), nextAction,
        ...(command === 'init' && ready ? { connection } : {}) });
    } finally {
      session?.close();
    }
    return;
  }
  const connecting = command === 'connect';
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  let prompt, lines, session;
  const ask = async message => {
    process.stderr.write(message);
    prompt ??= createInterface({ input: process.stdin, terminal: false });
    lines ??= prompt[Symbol.asyncIterator]();
    return ((await lines.next()).value ?? '').trim();
  };
  try {
    if (connecting) {
      values.repo = await currentRepository();
      if (!values.client && (values.rollback || values.install)) values.client = 'codex';
      if (!values.client && interactive) values.client = (await ask('Client [codex / claude-code / cursor / generic] (codex): ')) || 'codex';
      if (!['generic','claude-code','cursor','codex'].includes(values.client)) failure('Choose --client codex, claude-code, cursor or generic.', 2);
      if ([values.check, values.print, values.install, values.rollback].filter(Boolean).length > 1 ||
          ((values.install || values.rollback) && values.client !== 'codex') ||
          (values.rollback && (values.allowPlanning || values.allowDiscovery))) failure('Choose one mode. Only Codex supports installation and rollback.', 2);
      process.stderr.write('Project: ' + JSON.stringify(values.repo) + ' · Client: ' + values.client + '\n');
    }
    {
      delete process.env.EC_GITHUB_OAUTH_CLIENT_SECRET;
      try {
        const allowStart = (connecting || command === 'mcp serve' || command === 'projects refresh') && !values.check;
        session = await compatibleSession(origin, allowStart);
      } catch (error) {
        if (['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','ERR_DLOPEN_FAILED'].includes(error.code))
          failure('Missing runtime modules. Reinstall the complete package with Node 26.13.0 and its native parsers.');
        failure('Backend unavailable or port occupied by an incompatible instance. Check the data directory, Node installation and port. For custom URLs run ec-archaitech start with the same URL.');
      }
    }
    await projectCommand({ origin, command, values, connecting, interactive, print, ask, session });
  } finally { prompt?.close(); session?.close(); }
}

async function projectCommand({ origin, command, values, connecting, interactive, print, ask, session }) {
  const result = await jsonRequest(origin, connecting ? '/api/projects?connect=1' : ['tasks reconcile', 'mcp serve'].includes(command) ? '/api/projects?review=1' : '/api/projects', undefined, connecting);
  if (!Array.isArray(result.projects)) failure('Backend returned no valid project list.');
  if (command === 'projects list') { print({ projects: result.projects.map(item => ({ projectId: item.id, name: item.name, repositoryPath: item.repositoryPath, lastScanAt: item.lastScanAt })) }); return; }
  if (values.repo && values.project) failure('Choose --repo or --project, not both.', 2);
  let project;
  if (!values.repo && !values.project) values.repo = await currentRepository();
  if (values.repo) {
    const root = await fs.realpath(path.resolve(values.repo)).catch(() => failure('Repository path does not exist.', 2));
    const matches = result.projects.filter(item => item.repositoryPath === root);
    if (connecting && !matches.length && !values.check) {
      if (values.rollback) failure('Rollback requires the existing registered project.');
      const answer = await ask(`Register and scan ${JSON.stringify(root)} locally? [y/N] `);
      if (!/^y(es)?$/i.test(answer.trim())) failure('Registration declined. No configuration generated.');
      const registration = await jsonRequest(origin, '/api/projects/onboard', { repositoryPath: root, name: path.basename(root), description: '' });
      if (registration.project?.repositoryPath !== root) failure('Registration did not match this repository.');
      matches.push(registration.project);
    }
    if (matches.length !== 1) failure('Repository is unregistered or ambiguous. Use projects register or projects list.');
    project = matches[0];
  }
  else if (values.project) { project = result.projects.find(item => item.id === values.project); if (!project) failure('Project is not registered on this backend. Use projects list.'); }
  if (connecting) {
    if (!/^[0-9a-f-]{36}$/i.test(project.id)) failure('Invalid project binding.');
    if (!values.rollback) await ensureCurrent(origin, project.id, values.check);
    if (values.check) { process.stderr.write('Repository and scan CURRENT · client connection not verified.\n'); return; }
    const permissions = [values.allowDiscovery && 'discovery drafts', values.allowPlanning && 'planning drafts and explicit scheduling'].filter(Boolean);
    if (!values.rollback) process.stderr.write('Access: ' + (permissions.join(', ') || 'read-only') + '. Human confirmation and approval stay in Workhub.\n');
  }
  if (command === 'projects refresh') {
    if (!project) failure('Refresh requires --repo DIR or --project UUID.', 2);
    const result = await jsonRequest(origin, `/api/projects/${project.id}/understanding`, {});
    print(result); if (result.understanding.status !== 'CURRENT') process.exitCode = 1; return;
  }
  if (['tasks next', 'tasks context', 'tasks reconcile', 'execution readiness'].includes(command)) {
    if (command === 'tasks reconcile' && !values.task) failure('Choose an approved task with --task ID.', 2);
    if (command === 'tasks context' && !values.task) failure('Use tasks context --task ID; tasks next returns the next ready task.', 2);
    if (values.revision && !/^[1-9][0-9]*$/.test(values.revision)) failure('Use a positive plan revision.', 2);
    if ([values.plan, values.revision, values.digest].some(Boolean) && ![values.plan, values.revision, values.digest].every(Boolean)) failure('Supply --plan, --revision and --digest together.', 2);
    const selection = { ...(values.operation ? { operationId: values.operation } : {}), ...(values.task ? { taskId: values.task } : {}), ...(values.plan ? { planId: values.plan, planRevision: values.revision, planDigest: values.digest } : {}) };
    const query = new URLSearchParams(selection).toString();
    const route = { 'tasks reconcile': 'task-reconciliation', 'execution readiness': 'execution-readiness' }[command] ?? 'task-context';
    const data = await jsonRequest(origin, `/api/projects/${project.id}/${route}${query ? '?' + query : ''}`);
    print(data); return;
  }
  if (command === 'mcp serve') {
    const fetcher = async (url, options) => {
      await session.ready();
      return fetch(url, options);
    };
    const stop = () => process.stdin.push(null);
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
    try { await serveMcp({ origin, fetcher, projectId: project.id, allowDiscovery: values.allowDiscovery === true, allowPlanning: values.allowPlanning === true }); }
    finally { process.off('SIGTERM', stop); process.off('SIGINT', stop); }
    return;
  }
  const settings = { command: process.execPath, args: [path.join(here, 'cli.mjs'), 'mcp', 'serve', '--repo', project.repositoryPath, ...(values.allowDiscovery ? ['--allow-discovery'] : []), ...(values.allowPlanning ? ['--allow-planning'] : [])], env: { EC_WORKSPACE_URL: origin, ...(process.env.AIDF_DATA_DIR ? { AIDF_DATA_DIR: path.resolve(defaultDataDirectory()) } : {}) } };
  if (values.client === 'codex') {
    const quote = JSON.stringify;
    const entry = `[mcp_servers.ec-archaitech]\ncommand = ${quote(settings.command)}\nargs = [${settings.args.map(quote).join(', ')}]\n\n[mcp_servers.ec-archaitech.env]\n${Object.entries(settings.env).map(([key, value]) => key + ' = ' + quote(value)).join('\n')}\n`;
    if (connecting && !values.print && (interactive || values.install || values.rollback)) {
      if (!values.rollback && !await Promise.any((process.env.PATH ?? '').split(path.delimiter)
        .filter(Boolean).map(dir => fs.access(path.join(dir, 'codex'), constants.X_OK).then(() => true))).catch(() => false))
        process.stderr.write('Codex CLI not found on PATH. Open a compatible Codex client or install its CLI separately.\n');
      try {
        if (await configure(project.repositoryPath, entry, values, ask)) {
          try { await ensureCurrent(origin, project.id, false); }
          catch { failure('Settings saved but recovery is incomplete. Check repository state and retry ec-archaitech projects refresh.'); }
        }
      } catch (error) {
        if (error.exitCode) throw error;
        failure('Cannot safely update configuration. Inspect permissions and links. Use --print for manual setup and projects refresh after saving.');
      }
      if (values.rollback) { process.stderr.write('Rollback verified. Reload Codex.\n'); return; }
    } else process.stdout.write(entry);
  } else if (values.client === 'claude-code' || values.client === 'cursor') print({ mcpServers: { 'ec-archaitech': settings } });
  else print({ mcpServers: { 'ec-archaitech': settings }, project: { projectId: project.id, repositoryPath: project.repositoryPath },
    planningWrites: values.allowPlanning ? 'PROPOSALS_AND_EXPLICIT_SCHEDULING_ONLY' : 'DISABLED',
    discoveryWrites: values.allowDiscovery ? 'PROPOSED_ONLY_HUMAN_CONFIRMATION_REQUIRED' : 'DISABLED',
    instructions: 'Tools are bound to this registered repository; projectId can be omitted. Repository evidence must be CURRENT for handoff. Historical task_reconciliation is read-only; absent planning stays absent. Default loopback starts on demand. No client settings were changed.' });
  if (connecting) {
    const manual = values.client !== 'codex' || values.print || (!values.install && !interactive);
    process.stderr.write('Repository and scan CURRENT · client connection not verified.\n' +
      (manual ? 'Review and merge the entry manually. After saving run ec-archaitech projects refresh.\n' : '') +
      'Keep local paths out of Git. Trust only the intended project. Open or reload your client, inspect its MCP tools and call project_context and guidance.\n' +
      (origin === 'http://127.0.0.1:4173' ? 'Workhub starts on demand at ' + origin + '.\n' : 'Keep your custom backend running.\n'));
  }
}
async function ensureCurrent(origin, id, check) {
  const route = `/api/projects/${id}/understanding`;
  let state = await jsonRequest(origin, route, undefined, true);
  if (!check && state.projectId === id && (state.understanding?.status !== 'CURRENT' || state.scanCurrent !== true))
    state = await jsonRequest(origin, route, {}, true);
  if (state.projectId !== id || state.understanding?.status !== 'CURRENT' || state.scanCurrent !== true)
    failure('Repository or discovery scan is incomplete or stale. Check Git history and supported sources, then run ec-archaitech projects refresh.');
}
if (process.argv[1] && await fs.realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url)) runCli().catch(error => {
  process.stderr.write(`${error.exitCode ? error.message : 'Command failed. Check local paths, backend configuration and permissions.'}\n`); process.exitCode = error.exitCode ?? 1;
});
