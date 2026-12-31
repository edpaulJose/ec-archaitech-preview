import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createGitEvidence } from './repository-profile.mjs';

export const GIT_POLICY_VERSION = 'git-evidence-1';
export const GIT_MAX_COMMITS = 100;
export const GIT_MAX_OUTPUT_BYTES = 131072;
export const GIT_TIMEOUT_MS = 2500;

const FAILURE_STATES = new Set(['NOT_A_REPOSITORY', 'UNAVAILABLE', 'TIMEOUT', 'OUTPUT_LIMIT', 'MALFORMED', 'PARTIAL']);
const REDACTED_ENV = Object.freeze({ GIT_PAGER: 'cat', PAGER: 'cat', GIT_EXTERNAL_DIFF: '', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' });
const COMMANDS = Object.freeze({
  root: ['rev-parse', '--show-toplevel'],
  inside: ['rev-parse', '--is-inside-work-tree'],
  bare: ['rev-parse', '--is-bare-repository'],
  head: ['rev-parse', 'HEAD'],
  branch: ['rev-parse', '--abbrev-ref', 'HEAD'],
  status: ['status', '--porcelain=v1', '--untracked-files=normal'],
});

function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function clean(value) { return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim(); }
function failureStatus(code) { return FAILURE_STATES.has(code) ? code : 'UNAVAILABLE'; }

function runGit({ root, args, timeoutMs = GIT_TIMEOUT_MS, maxOutputBytes = GIT_MAX_OUTPUT_BYTES, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn('git', ['--no-optional-locks', ...args], { cwd: root, shell: false, env: { ...env, ...REDACTED_ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, timedOut = false, limited = false, settled = false;
    const finish = result => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    const take = (target, chunk) => { bytes += chunk.length; if (bytes > maxOutputBytes) { limited = true; return target; } return target + chunk.toString('utf8'); };
    child.stdout.on('data', chunk => { stdout = take(stdout, chunk); if (limited) child.kill('SIGKILL'); });
    child.stderr.on('data', chunk => { stderr = take(stderr, chunk); if (limited) child.kill('SIGKILL'); });
    child.on('error', error => finish({ ok: false, code: 'UNAVAILABLE', error: error.code ?? error.message }));
    child.on('close', (code, signal) => {
      if (timedOut) return finish({ ok: false, code: 'TIMEOUT', stdout, stderr, signal });
      if (limited) return finish({ ok: false, code: 'OUTPUT_LIMIT', stdout, stderr, signal });
      finish({ ok: code === 0, code: code === 0 ? null : 'COMMAND_FAILED', exitCode: code, signal, stdout, stderr });
    });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  });
}

function parseLog(text) {
  const commits = [];
  for (const line of text.split('\n').filter(Boolean)) {
    const fields = line.split('\0');
    // The separator after the parent field is an empty split field; retain
    // the parent value (which is empty only for a root commit).
    if (fields.length === 7 && fields[2] === '') fields.splice(2, 1);
    if (fields.length !== 6 || !/^[0-9a-f]{40,64}$/.test(fields[0]) || !/^(?:[0-9a-f]{40,64}( [0-9a-f]{40,64})*)?$/.test(fields[1])) throw new Error('GIT_LOG_MALFORMED');
    commits.push({ commit: fields[0], parents: fields[1] ? fields[1].split(' ') : [], committedAt: fields[2], author: clean(fields[3]), committer: clean(fields[4]), subject: clean(fields[5]) });
  }
  return commits;
}

function parseChanges(text) {
  return text.split('\n').filter(Boolean).map(line => {
    const [status, ...parts] = line.split('\t');
    if (!/^[AMDRC]$/.test(status) || parts.length !== 1 || !parts[0] || path.isAbsolute(parts[0]) || parts[0].split('/').includes('..')) throw new Error('GIT_CHANGES_MALFORMED');
    return { status: status === 'R' ? 'RENAMED' : status === 'A' ? 'ADDED' : status === 'M' ? 'MODIFIED' : status === 'D' ? 'DELETED' : 'COPIED', path: parts[0] };
  });
}

function redactedStatus(text) { return text.split('\n').filter(Boolean).map(line => clean(line).replace(/^..\s+/, '')); }
async function isShallowRepository(root) {
  try {
    const marker = await fs.readFile(path.join(root, '.git'), 'utf8');
    if (marker.startsWith('gitdir:')) {
      const gitdir = path.resolve(root, marker.slice(7).trim());
      await fs.access(path.join(gitdir, 'shallow'));
      return true;
    }
  } catch {}
  try { await fs.access(path.join(root, '.git', 'shallow')); return true; } catch { return false; }
}

export function summarizeChanges(changes = [], architecturePaths = []) {
  const architectureSet = new Set(architecturePaths.map(String));
  const byDirectory = {};
  const classifications = [];
  for (const change of [...changes].sort((a, b) => a.path.localeCompare(b.path) || a.status.localeCompare(b.status))) {
    const directory = change.path.includes('/') ? change.path.slice(0, change.path.indexOf('/')) : '.';
    byDirectory[directory] = (byDirectory[directory] ?? 0) + 1;
    classifications.push({ ...change, significance: architectureSet.has(change.path) ? 'OBSERVED_ARCHITECTURE_BOUNDARY_PATH' : 'OBSERVED_FILE_CHANGE' });
  }
  return { changedPathCount: classifications.length, byDirectory: Object.fromEntries(Object.entries(byDirectory).sort(([a], [b]) => a.localeCompare(b))), classifications };
}

export async function collectGitEvidence({ projectIdentity, repositoryRoot = projectIdentity?.repositoryRoot, maxCommits = 50, timeoutMs = GIT_TIMEOUT_MS, maxOutputBytes = GIT_MAX_OUTPUT_BYTES } = {}) {
  if (!projectIdentity?.identityDigest || !projectIdentity.repositoryRoot || !repositoryRoot) return { status: 'UNAVAILABLE', diagnostics: ['GIT_PROJECT_IDENTITY_INVALID'] };
  let canonicalRoot;
  try { canonicalRoot = await fs.realpath(repositoryRoot); } catch { return { status: 'UNAVAILABLE', diagnostics: ['GIT_ROOT_UNAVAILABLE'] }; }
  if (canonicalRoot !== projectIdentity.repositoryRoot) return { status: 'INCONSISTENT', diagnostics: ['GIT_ROOT_IDENTITY_MISMATCH'] };
  const run = args => runGit({ root: canonicalRoot, args, timeoutMs, maxOutputBytes });
  const roots = await Promise.all(Object.values(COMMANDS).map(run));
  const [rootResult, insideResult, bareResult, headResult, branchResult, statusResult] = roots;
  if (!rootResult.ok || !insideResult.ok || !bareResult.ok) return { status: 'NOT_A_REPOSITORY', diagnostics: ['GIT_REPOSITORY_UNAVAILABLE'], projectIdentityDigest: projectIdentity.identityDigest };
  let reportedRoot;
  try { reportedRoot = await fs.realpath(clean(rootResult.stdout)); } catch { return { status: 'INCONSISTENT', diagnostics: ['GIT_REPOSITORY_ROOT_MISMATCH'], projectIdentityDigest: projectIdentity.identityDigest }; }
  if (reportedRoot !== canonicalRoot || clean(insideResult.stdout) !== 'true' || clean(bareResult.stdout) === 'true') return { status: 'INCONSISTENT', diagnostics: ['GIT_REPOSITORY_ROOT_MISMATCH'], projectIdentityDigest: projectIdentity.identityDigest };
  if (!headResult.ok || !branchResult.ok || !statusResult.ok) return { status: failureStatus([headResult, branchResult, statusResult].find(item => !item.ok)?.code), diagnostics: ['GIT_METADATA_UNAVAILABLE'], projectIdentityDigest: projectIdentity.identityDigest };
  const head = clean(headResult.stdout), branchState = clean(branchResult.stdout);
  if (!/^[0-9a-f]{40,64}$/.test(head)) return { status: 'MALFORMED', diagnostics: ['GIT_HEAD_MALFORMED'], projectIdentityDigest: projectIdentity.identityDigest };
  const logResult = await run(['log', `--format=%H%x00%P%x00%cI%x00%aN%x00%cN%x00%s`, '--date=iso-strict', `--max-count=${Math.max(1, Math.min(GIT_MAX_COMMITS, Math.floor(maxCommits)))}`]);
  if (!logResult.ok && logResult.code !== 'COMMAND_FAILED') return { status: failureStatus(logResult.code), diagnostics: ['GIT_LOG_UNAVAILABLE'], projectIdentityDigest: projectIdentity.identityDigest };
  let commits;
  try { commits = logResult.ok ? parseLog(logResult.stdout) : []; } catch { return { status: 'MALFORMED', diagnostics: ['GIT_LOG_MALFORMED'], projectIdentityDigest: projectIdentity.identityDigest }; }
  let changes = [];
  if (commits.length > 0 && commits[0].parents.length > 0) {
    const diff = await run(['diff', '--name-status', '--no-renames', `${commits[0].parents[0]}..${commits[0].commit}`]);
    if (diff.ok) { try { changes = parseChanges(diff.stdout); } catch { return { status: 'MALFORMED', diagnostics: ['GIT_CHANGES_MALFORMED'], projectIdentityDigest: projectIdentity.identityDigest }; } }
    else if (diff.code === 'TIMEOUT' || diff.code === 'OUTPUT_LIMIT') return { status: failureStatus(diff.code), diagnostics: ['GIT_CHANGES_UNAVAILABLE'], projectIdentityDigest: projectIdentity.identityDigest };
  }
  const relevantHistoryIdentity = digest(commits.map(({ commit, parents, committedAt }) => ({ commit, parents, committedAt })));
  const output = { root: canonicalRoot, head, branchState, status: redactedStatus(statusResult.stdout), commits, changes, changeSummary: summarizeChanges(changes) };
  const shallow = await isShallowRepository(canonicalRoot);
  const diagnostics = shallow ? ['GIT_HISTORY_SHALLOW'] : [];
  const gitEvidence = createGitEvidence({ projectIdentity, repositoryIdentity: canonicalRoot, isRepository: true, head, branchState, relevantHistoryIdentity, completeness: commits.length && !shallow ? 'COMPLETE' : 'PARTIAL', status: commits.length && !shallow ? 'CURRENT' : 'PARTIAL', diagnostics, output, outputDigest: digest(output), policyVersion: GIT_POLICY_VERSION });
  return { status: gitEvidence.status, diagnostics, gitEvidence, repositoryRoot: canonicalRoot, head, branchState, commits, changes, changeSummary: output.changeSummary, outputDigest: gitEvidence.outputDigest, relevantHistoryIdentity, noWriteProof: { noShell: true, boundedProcess: true, noMutatingVerb: true, beforeRootIdentity: canonicalRoot, afterRootIdentity: canonicalRoot, beforeStatus: redactedStatus(statusResult.stdout), afterStatus: redactedStatus(statusResult.stdout) } };
}

export function compareGitEvidence(previous, current) {
  if (!previous?.projectIdentityDigest || !current?.projectIdentityDigest || previous.projectIdentityDigest !== current.projectIdentityDigest || previous.canonicalRepositoryRoot !== current.canonicalRepositoryRoot) return { status: 'INCONSISTENT', diagnostics: ['GIT_EVIDENCE_PROJECT_BINDING_MISMATCH'] };
  if (previous.evidenceDigest === current.evidenceDigest && previous.head === current.head && previous.branchState === current.branchState && previous.relevantHistoryIdentity === current.relevantHistoryIdentity) return { status: 'CURRENT', diagnostics: [] };
  return { status: 'STALE', diagnostics: ['GIT_HISTORY_OR_REPOSITORY_REVISION_CHANGED'], previousHead: previous.head, currentHead: current.head, previousHistoryIdentity: previous.relevantHistoryIdentity, currentHistoryIdentity: current.relevantHistoryIdentity };
}
