import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const POLICY_VERSION = 'repository-discovery-1';
const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 64;
const BUILTIN_DIRECTORIES = new Set(['.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt', '.cache', 'out', 'target', 'tmp', 'temp']);
const CATEGORIES = new Map([
  ['.js', 'javascript-source'], ['.mjs', 'javascript-source'], ['.jsx', 'jsx-source'], ['.ts', 'typescript-source'], ['.tsx', 'tsx-source'],
]);
const CONFIG_NAMES = new Map([['package.json', 'package-metadata'], ['tsconfig.json', 'typescript-configuration'], ['jsconfig.json', 'javascript-configuration']]);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function isRelative(relative) {
  return relative && !path.isAbsolute(relative) && !relative.includes('\\') && !relative.split('/').some(part => part === '..' || part === '');
}

function classify(name) {
  const lower = name.toLowerCase();
  if (CONFIG_NAMES.has(lower)) return CONFIG_NAMES.get(lower);
  return CATEGORIES.get(path.extname(lower)) ?? null;
}

function sensitive(name) {
  const lower = name.toLowerCase();
  return lower === '.env' || lower.startsWith('.env.') || ['.npmrc', '.pypirc', '.netrc', '.git-credentials', '.dockerconfigjson'].includes(lower) || /(?:secret|credential|password|private|token).*(?:pem|key|json)?$/i.test(lower) || /\.(pem|key|p12|pfx|jks)$/i.test(lower);
}

function globToRegExp(pattern) {
  const normalized = pattern.replace(/^\//, '').replace(/\*\*/g, '§§').replace(/\*/g, '[^/]*').replace(/§§/g, '.*').replace(/\?/g, '[^/]');
  return new RegExp(`^${normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&')}$`);
}

function compileIgnore(lines) {
  const rules = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const rawPattern = negated ? line.slice(1) : line;
    const directoryRule = rawPattern.endsWith('/');
    const pattern = rawPattern.replace(/\/$/, '');
    try { rules.push({ negated, pattern, directoryRule, regex: globToRegExp(pattern) }); } catch { /* invalid rules are diagnosed by caller */ }
  }
  return rules;
}

function ignored(relative, rules) {
  let result = false;
  for (const rule of rules) if (rule.regex.test(relative) || rule.regex.test(path.basename(relative)) || (rule.directoryRule && relative.startsWith(`${rule.pattern}/`))) result = !rule.negated;
  return result;
}

function mayContainNegation(relative, rules) {
  const prefix = `${relative}/`;
  return rules.some(rule => rule.negated && (rule.pattern.startsWith(prefix) || rule.pattern.startsWith('**')));
}

async function readIgnore(directory) {
  try { return compileIgnore((await fs.readFile(path.join(directory, '.gitignore'), 'utf8')).split(/\r?\n/)); } catch { return []; }
}

function statFingerprint(stat) { return `${stat.dev}:${stat.mode}:${stat.size}:${stat.mtimeMs}`; }

function fail(code, message, projectIdentityDigest = null) {
  return { version: 1, status: 'FAILED', projectIdentityDigest, manifest: null, manifestDigest: null, diagnostics: [{ code, message, path: null }], exclusions: [] };
}

export async function discoverRepositoryManifest({ projectIdentity, repositoryRoot, authorizedRepositoryRoot = null, maxEntries = MAX_ENTRIES, maxDepth = MAX_DEPTH, hooks = {} } = {}) {
  if (!projectIdentity?.identityDigest || !projectIdentity?.repositoryRoot) return fail('PROJECT_IDENTITY_INVALID', 'A validated project identity is required.');
  if (!repositoryRoot || !isAbsolutePath(repositoryRoot)) return fail('AUTHORIZED_ROOT_REQUIRED', 'Repository discovery requires a caller-authorized absolute root.', projectIdentity.identityDigest);
  let root;
  let registered;
  try { root = await fs.realpath(repositoryRoot); } catch { return fail('REPOSITORY_ROOT_UNAVAILABLE', 'The authorized repository root is unavailable.', projectIdentity.identityDigest); }
  if (root !== projectIdentity.repositoryRoot) return fail('PROJECT_IDENTITY_MISMATCH', 'Requested root does not match the registered canonical project root.', projectIdentity.identityDigest);
  try { registered = await fs.realpath(authorizedRepositoryRoot ?? projectIdentity.repositoryRoot); } catch { return fail('REPOSITORY_ROOT_UNAVAILABLE', 'The authorized repository root is unavailable.', projectIdentity.identityDigest); }
  if (root !== registered || root !== projectIdentity.repositoryRoot) return fail('PROJECT_IDENTITY_MISMATCH', 'Requested root does not match the registered canonical project root.', projectIdentity.identityDigest);
  let rootStat;
  try { rootStat = await fs.lstat(root); } catch { return fail('REPOSITORY_ROOT_UNAVAILABLE', 'The canonical root cannot be inspected.', projectIdentity.identityDigest); }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return fail('REPOSITORY_ROOT_INVALID', 'The canonical root must be a real directory.', projectIdentity.identityDigest);
  const entries = [];
  const exclusions = [];
  const diagnostics = [];
  let complete = true;
  let visited = 0;
  const walk = async (directory, relativeDirectory, depth, inheritedRules) => {
    if (depth > maxDepth) { complete = false; diagnostics.push({ code: 'DISCOVERY_DEPTH_LIMIT', message: 'Traversal depth limit reached.', path: relativeDirectory || '.' }); return; }
    const rules = [...inheritedRules, ...(await (hooks.readIgnore ?? readIgnore)(directory))];
    let before;
    let dirEntries;
    try { before = await fs.lstat(directory); dirEntries = await (hooks.readdir ?? fs.readdir)(directory, { withFileTypes: true }); } catch (error) { complete = false; diagnostics.push({ code: error.code === 'EACCES' ? 'PERMISSION_DENIED' : 'DIRECTORY_LIST_FAILED', message: 'Directory could not be enumerated.', path: relativeDirectory || '.' }); return; }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirEntries) {
      if (++visited > maxEntries) { complete = false; diagnostics.push({ code: 'DISCOVERY_ENTRY_LIMIT', message: 'Discovery entry limit reached.', path: relativeDirectory || '.' }); return; }
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (!isRelative(relative)) { complete = false; diagnostics.push({ code: 'INVALID_RELATIVE_PATH', message: 'Discovery produced an invalid relative path.', path: relative }); continue; }
      if (BUILTIN_DIRECTORIES.has(entry.name.toLowerCase()) || sensitive(entry.name)) { exclusions.push({ code: 'EXCLUDED_BY_POLICY', path: relative }); continue; }
      if (ignored(relative, rules) && !(entry.isDirectory() && mayContainNegation(relative, rules))) { exclusions.push({ code: 'EXCLUDED_BY_POLICY', path: relative }); continue; }
      const absolute = path.join(directory, entry.name);
      let stat;
      try { stat = await fs.lstat(absolute); } catch (error) { complete = false; diagnostics.push({ code: error.code === 'EACCES' ? 'PERMISSION_DENIED' : 'ENTRY_INSPECTION_FAILED', message: 'Entry could not be inspected.', path: relative }); continue; }
      if (stat.isSymbolicLink()) { complete = false; exclusions.push({ code: 'SYMLINK_EXCLUDED', path: relative }); continue; }
      if (stat.isDirectory()) { await walk(absolute, relative, depth + 1, rules); continue; }
      if (!stat.isFile()) { complete = false; exclusions.push({ code: 'SPECIAL_FILE_EXCLUDED', path: relative }); continue; }
      const category = classify(entry.name);
      if (!category) { exclusions.push({ code: 'UNSUPPORTED_FILE_EXCLUDED', path: relative }); continue; }
      entries.push({ path: relative, category, extension: path.extname(entry.name).toLowerCase() || null, eligible: true, metadata: { kind: 'regular-file', size: stat.size, mode: stat.mode & 0o777 } });
    }
    let after;
    try { after = await fs.lstat(directory); } catch { complete = false; diagnostics.push({ code: 'DIRECTORY_RECHECK_FAILED', message: 'Directory could not be rechecked.', path: relativeDirectory || '.' }); return; }
    if (statFingerprint(before) !== statFingerprint(after)) { complete = false; diagnostics.push({ code: 'DIRECTORY_CHANGED_DURING_DISCOVERY', message: 'Directory changed during enumeration.', path: relativeDirectory || '.' }); }
  };
  await walk(root, '', 0, []);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const manifest = { version: 1, projectIdentityDigest: projectIdentity.identityDigest, discoveryPolicyVersion: POLICY_VERSION, repositoryRootBinding: sha256(projectIdentity.identityDigest), status: complete ? 'COMPLETE' : 'PARTIAL', entries, exclusions: exclusions.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code)), diagnostics: diagnostics.sort((a, b) => String(a.path).localeCompare(String(b.path)) || a.code.localeCompare(b.code)) };
  return { version: 1, status: manifest.status, projectIdentityDigest: projectIdentity.identityDigest, manifest, manifestDigest: sha256(canonical(manifest)), diagnostics: manifest.diagnostics, exclusions: manifest.exclusions };
}

function isAbsolutePath(value) { return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0'); }
