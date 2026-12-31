import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SKIP_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'vendor', 'dist', 'build', 'coverage',
  'target', 'out', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.venv',
  'venv', '__pycache__', 'Pods', 'DerivedData', 'playwright-report', 'test-results',
]);
const CONFIG_FILES = new Set([
  'package.json', 'tsconfig.json', 'jsconfig.json', 'pyproject.toml', 'setup.py',
  'requirements.txt', 'cargo.toml', 'go.mod', 'composer.json', 'gemfile',
  'dockerfile', 'makefile', 'vite.config.js', 'vite.config.ts', 'next.config.js',
  'next.config.mjs', 'next.config.ts', 'astro.config.mjs', 'angular.json',
  'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json',
  'bun.lockb', 'bun.lock', 'cargo.lock', 'poetry.lock', 'pipfile',
]);
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.adoc', '.txt']);
const ASSISTANT_SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.swift', '.rb', '.php', '.cs', '.cpp', '.cc', '.c', '.h', '.vue', '.svelte', '.html', '.css', '.scss', '.json', '.yaml', '.yml', '.toml', '.xml', '.sql']);
const LIMITS = Object.freeze({ files: 2500, treeEntries: 1200, depth: 5, configBytes: 400_000, docs: 16, docBytes: 48_000, totalDocBytes: 180_000 });

export function isSensitiveName(name) {
  const lower = name.toLowerCase();
  return lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env') ||
    ['.npmrc', '.pypirc', '.netrc', '.git-credentials', '.dockerconfigjson'].includes(lower) ||
    /\.(tfstate|tfvars|secret|secrets|credentials?)($|\.)/i.test(lower) ||
    /(^|[._-])(secret|secrets|credential|credentials|passwords?)([._-]|$)/i.test(name) ||
    /(^|\.)id_(rsa|ed25519)$/.test(lower) || /\.(pem|key|p12|pfx|keystore|jks)$/i.test(lower) ||
    /(^|[._-])private([._-]|$)/i.test(name);
}

export function shouldSkipDirectory(name) {
  return name.startsWith('.') || SKIP_DIRECTORIES.has(name.toLowerCase()) || isSensitiveName(name);
}

export function redactSensitiveText(text) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED AWS KEY]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED TOKEN]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|secret|client[_-]?secret)\s*[:=]\s*["']?)[^\s,"'`]+/gi, '$1[REDACTED]');
}

function extensionLanguage(file) {
  const ext = path.extname(file).toLowerCase();
  const names = {
    '.ts': 'TypeScript', '.tsx': 'TypeScript', '.js': 'JavaScript', '.jsx': 'JavaScript',
    '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.py': 'Python', '.go': 'Go',
    '.rs': 'Rust', '.java': 'Java', '.kt': 'Kotlin', '.swift': 'Swift', '.rb': 'Ruby',
    '.php': 'PHP', '.cs': 'C#', '.cpp': 'C++', '.cc': 'C++', '.c': 'C', '.h': 'C/C++',
    '.html': 'HTML', '.css': 'CSS', '.scss': 'SCSS', '.sql': 'SQL', '.sh': 'Shell',
    '.yaml': 'YAML', '.yml': 'YAML', '.json': 'JSON', '.md': 'Markdown', '.mdx': 'MDX',
    '.toml': 'TOML', '.xml': 'XML', '.vue': 'Vue', '.svelte': 'Svelte',
  };
  return names[ext];
}

function parseTomlDependencies(text) {
  const block = text.match(/^\s*\[project\.dependencies\]([\s\S]*?)(?=^\s*\[|$)/m)?.[1] ?? '';
  return [...block.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)].map(match => match[1]).filter(Boolean);
}

async function readSafeText(root, relativePath, limit) {
  const candidate = path.resolve(root, relativePath);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) return null;
  try {
    const real = await fs.realpath(candidate);
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) return null;
    const st = await fs.lstat(candidate);
    if (!st.isFile() || st.isSymbolicLink() || st.size > limit || isSensitiveName(path.basename(candidate))) return null;
    return redactSensitiveText(await fs.readFile(real, 'utf8'));
  } catch { return null; }
}

function gitStatus(root) {
  const run = args => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 2500, maxBuffer: 128_000 });
  const top = run(['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return { isRepository: false, branch: null, dirty: false, changedFileCount: 0 };
  const branchResult = run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const status = run(['status', '--porcelain=v1', '--untracked-files=normal']);
  const changedFileCount = status.status === 0 ? status.stdout.split('\n').filter(Boolean).length : 0;
  return { isRepository: true, branch: branchResult.status === 0 ? branchResult.stdout.trim() : 'detached HEAD', dirty: changedFileCount > 0, changedFileCount };
}

export async function scanRepository(repositoryPath) {
  const root = await fs.realpath(repositoryPath);
  const rootStat = await fs.stat(root);
  if (!rootStat.isDirectory()) throw new Error('REPOSITORY_PATH_NOT_DIRECTORY');
  const languages = new Map(), directories = [], files = [], configFiles = [], warnings = [];
  let visitedFiles = 0;
  const queue = [{ absolute: root, relative: '.', depth: 0 }];
  while (queue.length && visitedFiles < LIMITS.files && files.length < LIMITS.treeEntries) {
    const current = queue.shift();
    let entries;
    try { entries = await fs.readdir(current.absolute, { withFileTypes: true }); }
    catch { warnings.push('Some repository paths could not be listed because of filesystem permissions.'); continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (isSensitiveName(entry.name)) continue;
      const relative = current.relative === '.' ? entry.name : `${current.relative}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (shouldSkipDirectory(entry.name)) continue;
        directories.push(relative);
        if (current.depth < LIMITS.depth) queue.push({ absolute: path.join(current.absolute, entry.name), relative, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      visitedFiles += 1;
      files.push(relative);
      const language = extensionLanguage(entry.name);
      if (language) languages.set(language, (languages.get(language) ?? 0) + 1);
      if (CONFIG_FILES.has(entry.name.toLowerCase())) configFiles.push(relative);
    }
  }
  if (visitedFiles >= LIMITS.files || files.length >= LIMITS.treeEntries) warnings.push('The repository listing reached the scan limit; results are partial.');

  const packageFiles = files.filter(file => path.basename(file).toLowerCase() === 'package.json').slice(0, 8);
  const dependencyNames = new Set(), frameworks = new Set(), packageManagers = new Set();
  for (const relative of packageFiles) {
    const text = await readSafeText(root, relative, LIMITS.configBytes);
    if (!text) continue;
    try {
      const data = JSON.parse(text);
      if (typeof data.packageManager === 'string') packageManagers.add(data.packageManager.split('@')[0]);
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        for (const name of Object.keys(data[section] ?? {})) dependencyNames.add(name);
      }
    } catch { warnings.push(`A package manifest could not be parsed: ${relative}`); }
  }
  if (files.some(f => path.basename(f) === 'pnpm-lock.yaml')) packageManagers.add('pnpm');
  if (files.some(f => path.basename(f) === 'yarn.lock')) packageManagers.add('Yarn');
  if (files.some(f => path.basename(f) === 'package-lock.json')) packageManagers.add('npm');
  if (files.some(f => path.basename(f) === 'bun.lock' || path.basename(f) === 'bun.lockb')) packageManagers.add('Bun');
  if (files.some(f => path.basename(f) === 'poetry.lock')) packageManagers.add('Poetry');
  if (files.some(f => path.basename(f) === 'requirements.txt')) packageManagers.add('pip');
  if (files.some(f => path.basename(f) === 'Cargo.lock')) packageManagers.add('Cargo');
  if (files.some(f => path.basename(f) === 'go.mod')) packageManagers.add('Go modules');
  if (files.some(f => path.basename(f) === 'composer.lock')) packageManagers.add('Composer');
  const frameworkMap = new Map([
    ['next', 'Next.js'], ['react', 'React'], ['vue', 'Vue'], ['@angular/core', 'Angular'],
    ['svelte', 'Svelte'], ['express', 'Express'], ['fastify', 'Fastify'], ['astro', 'Astro'],
    ['vite', 'Vite'], ['nuxt', 'Nuxt'], ['@nestjs/core', 'NestJS'], ['electron', 'Electron'],
    ['tailwindcss', 'Tailwind CSS'], ['prisma', 'Prisma'],
  ]);
  for (const [dependency, framework] of frameworkMap) if (dependencyNames.has(dependency)) frameworks.add(framework);
  for (const relative of files.filter(f => path.basename(f).toLowerCase() === 'pyproject.toml').slice(0, 4)) {
    const text = await readSafeText(root, relative, LIMITS.configBytes); if (!text) continue;
    for (const dependency of parseTomlDependencies(text)) dependencyNames.add(dependency);
    if (/\[tool\.poetry\]/.test(text)) packageManagers.add('Poetry');
  }
  if (files.some(f => path.basename(f) === 'Dockerfile')) frameworks.add('Docker');

  const docCandidates = files.filter(file => {
    const base = path.basename(file).toLowerCase();
    const ext = path.extname(file).toLowerCase();
    return (base.startsWith('readme') || file.toLowerCase().startsWith('docs/')) && DOC_EXTENSIONS.has(ext);
  }).slice(0, LIMITS.docs);
  let docsBudget = LIMITS.totalDocBytes;
  const documents = [];
  for (const relative of docCandidates) {
    if (docsBudget <= 0) break;
    const text = await readSafeText(root, relative, Math.min(LIMITS.docBytes, docsBudget));
    if (text === null) continue;
    const content = text.slice(0, Math.min(LIMITS.docBytes, docsBudget));
    documents.push({ path: relative, content, truncated: text.length > content.length });
    docsBudget -= Buffer.byteLength(content, 'utf8');
  }

  return {
    scannedAt: new Date().toISOString(),
    repositoryRoot: root,
    git: gitStatus(root),
    technologies: {
      languages: [...languages].sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, fileCount]) => ({ name, fileCount })),
      frameworks: [...frameworks].sort(),
      packageManagers: [...packageManagers].sort(),
    },
    dependencies: [...dependencyNames].sort().slice(0, 120),
    directories: directories.slice(0, 400),
    files: files.slice(0, LIMITS.treeEntries),
    configFiles: [...new Set(configFiles)].sort(),
    documents,
    totalFilesObserved: visitedFiles,
    warnings: [...new Set(warnings)],
  };
}

export async function readProjectDocument(repositoryPath, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath) || relativePath.includes('\\')) throw new Error('DOCUMENT_PATH_INVALID');
  const pieces = relativePath.split('/');
  if (pieces.some(p => !p || p === '.' || p === '..' || isSensitiveName(p))) throw new Error('DOCUMENT_PATH_INVALID');
  const ext = path.extname(relativePath).toLowerCase();
  if (!DOC_EXTENSIONS.has(ext)) throw new Error('DOCUMENT_TYPE_UNSUPPORTED');
  const root = await fs.realpath(repositoryPath), text = await readSafeText(root, relativePath, 96_000);
  if (text === null) throw new Error('DOCUMENT_UNAVAILABLE');
  return { path: relativePath, content: text };
}

function questionTerms(question = '') {
  return [...new Set(String(question).toLowerCase().split(/[^a-z0-9@_-]+/).flatMap(term => {
    const pieces = term.split(/[-_/@]/).filter(piece => piece.length >= 3);
    return [term, ...pieces];
  }).filter(term => term.length >= 3))];
}

function importSpecifiers(text) {
  const specs = [];
  for (const match of text.matchAll(/(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+[\s\S]*?\s+from\s+|require\s*\(|import\s*\()(['"])([^'"]+)\1/g)) specs.push(match[2]);
  return [...new Set(specs)].filter(spec => spec.startsWith('.') || spec.startsWith('@/') || spec.startsWith('~/'));
}

function resolveImportPath(relative, specifier, allPaths, aliases = new Map([['@/', 'src/'], ['~/', 'src/']])) {
  const aliased = [...aliases].find(([prefix]) => specifier.startsWith(prefix));
  const base = aliased
    ? path.posix.normalize(path.posix.join(aliased[1], specifier.slice(aliased[0].length)))
    : path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier));
  const extensions = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'];
  for (const extension of extensions) if (allPaths.has(`${base}${extension}`)) return `${base}${extension}`;
  for (const extension of extensions.slice(1)) if (allPaths.has(`${base}/index${extension}`)) return `${base}/index${extension}`;
  return null;
}

function categoryBoost(relative, terms) {
  const lower = relative.toLowerCase();
  let score = 0;
  if (lower === 'package.json' || /(^|\/)(tsconfig|next\.config|vite\.config|pyproject|cargo\.toml|go\.mod|composer\.json)/i.test(lower)) score += 35;
  if (terms.some(term => ['auth', 'login', 'session', 'supabase', 'security'].includes(term)) && /auth|session|supabase|middleware|env|callback|login/i.test(lower)) score += 55;
  if (terms.some(term => ['market', 'cache', 'coin', 'price', 'data'].includes(term)) && /market|cache|coin|price|data/i.test(lower)) score += 45;
  if (terms.some(term => ['error', 'api', 'route', 'endpoint'].includes(term)) && /api|route|service|validator|error/i.test(lower)) score += 40;
  if (/\/test(?:s)?\/|\.test\.|\.spec\.|fixtures?\//i.test(lower)) score += 18;
  if (/\/types?\/|schema|validator/i.test(lower)) score += 24;
  if (/\/services?\/|\/repositories?\/|\/agents?\//i.test(lower)) score += 22;
  if (/^(src\/)?(index|main|app|server|cli)\.[^.]+$/i.test(relative)) score += 18;
  if (/^(src|app|lib)\//i.test(relative)) score += 8;
  for (const term of terms) if (lower.includes(term)) score += Math.min(24, term.length + 5);
  return score;
}

export async function collectAssistantSourceContext(repositoryPath, scan, { question = '', maxFiles = 24, maxTotalBytes = 120_000, maxFileBytes = 16_000 } = {}) {
  const root = await fs.realpath(repositoryPath);
  const candidates = (scan.files ?? []).filter(relative => {
    const base = path.basename(relative).toLowerCase();
    return !isSensitiveName(base) && ASSISTANT_SOURCE_EXTENSIONS.has(path.extname(relative).toLowerCase()) &&
      !/(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|cargo\.lock|poetry\.lock)$/i.test(relative);
  });
  const allPaths = new Set(candidates);
  const terms = questionTerms(question);
  const previews = new Map();
  const readPreview = async relative => {
    if (previews.has(relative)) return previews.get(relative);
    const text = await readSafeText(root, relative, Math.min(maxFileBytes, 12_000));
    previews.set(relative, text);
    return text;
  };
  const imports = new Map();
  const reverseImports = new Map();
  const aliases = new Map([['@/', 'src/'], ['~/', 'src/']]);
  for (const relative of candidates.slice(0, 260)) {
    const text = await readPreview(relative);
    if (text === null) continue;
    const resolved = importSpecifiers(text).map(specifier => resolveImportPath(relative, specifier, allPaths, aliases)).filter(Boolean);
    imports.set(relative, resolved);
    for (const target of resolved) reverseImports.set(target, [...(reverseImports.get(target) ?? []), relative]);
  }
  const scores = new Map(candidates.map(relative => [relative, categoryBoost(relative, terms)]));
  for (const [relative, resolved] of imports) {
    if (resolved.length) scores.set(relative, (scores.get(relative) ?? 0) + Math.min(18, resolved.length * 3));
    for (const target of resolved) scores.set(target, (scores.get(target) ?? 0) + 10);
  }
  const selectedSeeds = candidates.filter(relative => scores.get(relative) >= 30).sort((a, b) => scores.get(b) - scores.get(a) || a.localeCompare(b)).slice(0, 12);
  const selected = new Set(selectedSeeds);
  for (const seed of selectedSeeds) {
    for (const related of imports.get(seed) ?? []) selected.add(related);
    for (const related of reverseImports.get(seed) ?? []) selected.add(related);
  }
  candidates.sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || a.localeCompare(b));
  for (const relative of candidates) {
    if (selected.size >= maxFiles) break;
    if ((scores.get(relative) ?? 0) >= 18) selected.add(relative);
  }
  for (const relative of candidates) {
    if (selected.size >= Math.min(maxFiles, 24)) break;
    if (['package.json', 'tsconfig.json'].includes(path.basename(relative).toLowerCase())) selected.add(relative);
  }
  const files = [];
  let remaining = maxTotalBytes;
  for (const relative of [...selected].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || a.localeCompare(b))) {
    if (remaining <= 0 || files.length >= maxFiles) break;
    const allowance = Math.min(maxFileBytes, remaining);
    const content = await readSafeText(root, relative, allowance);
    if (content === null) continue;
    const bounded = content.slice(0, allowance), bytes = Buffer.byteLength(bounded, 'utf8');
    if (bytes > remaining) continue;
    files.push({ path: relative, content: bounded, truncated: content.length > bounded.length, relevance: scores.get(relative) ?? 0 });
    remaining -= bytes;
  }
  const included = new Set(files.map(file => file.path));
  const relationships = [];
  const relationshipKeys = new Set();
  const addRelationship = (from, to) => {
    const key = `${from}\0${to}`;
    if (relationshipKeys.has(key)) return;
    relationshipKeys.add(key);
    relationships.push({ from, to, kind: 'source-import', evidence: 'observed' });
  };
  for (const file of files) {
    for (const target of imports.get(file.path) ?? []) if (included.has(target)) addRelationship(file.path, target);
    for (const caller of reverseImports.get(file.path) ?? []) if (included.has(caller)) addRelationship(caller, file.path);
  }
  return {
    files,
    relationships: relationships.sort((a, b) => `${a.from}\0${a.to}`.localeCompare(`${b.from}\0${b.to}`)),
    selection: { questionTerms: terms, candidatesConsidered: candidates.length, filesSelected: files.length, maxFiles, maxTotalBytes, omittedRelevant: candidates.filter(relative => !included.has(relative) && (scores.get(relative) ?? 0) >= 30).slice(0, 40) },
  };
}
