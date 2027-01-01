import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const inside = (parent, value) => value === parent || value.startsWith(parent + path.sep);
const assets = ['app.js', 'brand-mark.svg', 'favicon.svg', 'index.html', 'owner-bootstrap.html', 'owner-bootstrap.js', 'styles.css', 'workhub-model.mjs'];
async function enumerate(directory, extension) {
  const found = [];
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, item.name);
    if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile())) throw Error('PACKAGE_INPUT_NOT_REGULAR');
    if (item.isDirectory()) found.push(...await enumerate(file, extension));
    else if (file.endsWith(extension)) found.push(file);
  }
  return found.sort();
}
export async function packDistribution(output) {
  if (process.versions.node !== '26.13.0') throw Error('Use Node 26.13.0 for packaging.');
  if (!output || !path.isAbsolute(output)) throw Error('Use --output /absolute/new/directory.');
  const parent = await fs.realpath(path.dirname(output));
  output = path.join(parent, path.basename(output));
  const forbidden = [root, path.join(os.homedir(), '.ec-archaitech'), path.join(os.homedir(), '.ec-airchitect'), ...(process.env.AIDF_DATA_DIR ? [path.resolve(process.env.AIDF_DATA_DIR)] : [])];
  for (const candidate of forbidden) {
    const real = await fs.realpath(candidate).catch(() => candidate);
    if (inside(real, output) || inside(output, real)) throw Error('OUTPUT_OVERLAPS_SOURCE_OR_APPLICATION_DATA');
  }
  // The caller selects a new output. Never reuse/delete a caller's directory.
  await fs.mkdir(output, { mode: 0o700 });
  const stage = path.join(output, 'package'); await fs.mkdir(stage, { mode: 0o700 });
  const pnpm = await run('pnpm', ['--version'], { cwd: root });
  if (pnpm.stdout.trim() !== '12.16.1') throw Error('Use pnpm 12.16.1 for packaging.');
  await run('pnpm', ['--filter', '@ec/aidf-core', 'build'], { cwd: root, maxBuffer: 1024 * 1024 });
  const template = JSON.parse(await fs.readFile(path.join(root, 'apps/local-workspace/distribution/package.json')));
  const core = JSON.parse(await fs.readFile(path.join(root, 'packages/core/package.json')));
  if (template.private !== true || template.scripts || Object.values(core.dependencies).some(version => !/^\d+\.\d+\.\d+$/.test(version))) throw Error('PACKAGE_MANIFEST_INVALID');
  const manifest = { ...template, dependencies: core.dependencies };
  await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const sources = await enumerate(path.join(root, 'apps/local-workspace/src'), '.mjs');
  // Only build outputs corresponding to checked-in TypeScript sources are inputs.
  const coreJs = (await enumerate(path.join(root, 'packages/core/src'), '.ts')).filter(file => !file.endsWith('.d.ts')).map(file => file.replace('/src/', '/dist/').replace(/\.ts$/, '.js'));
  const files = ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'packages/core/package.json', ...sources.map(file => path.relative(root, file)), ...coreJs.map(file => path.relative(root, file)), ...assets.map(file => `apps/local-workspace/public/${file}`)];
  for (const file of files.sort()) {
    const from = path.join(root, file), to = path.join(stage, file);
    if ((await fs.realpath(from)) !== from || !(await fs.lstat(from)).isFile()) throw Error('PACKAGE_INPUT_SYMLINK_OR_SPECIAL_FILE');
    let bytes = await fs.readFile(from);
    if (file === 'README.md') {
      // Ship the consumer quickstart, not source-only links/build instructions.
      const sections = bytes.toString('utf8').split('## Standalone local installation\n')[1]?.split('## Development reference\n');
      const section = sections?.length === 2 ? sections[0] : null;
      if (!section?.includes('### Troubleshooting and removal')) throw Error('DISTRIBUTION_QUICKSTART_MISSING');
      bytes = Buffer.from('# EC ArchAItect — Developer Preview\n\nThink. Architect. Build.\n\n## Standalone local installation\n' + section);
    }
    if (/\.(?:js|mjs)$/.test(file)) bytes = Buffer.from(bytes.toString('utf8').replace(/^\/\/# sourceMappingURL=.*$/gm, ''));
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b|\/Users\/(?!you\/)[A-Za-z0-9._-]+\//.test(bytes.toString('utf8'))) throw Error(`PACKAGE_SENSITIVE_INPUT: ${file}`);
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.writeFile(to, bytes, { mode: file.endsWith('/cli.mjs') ? 0o755 : 0o644 });
  }
  // Validate static/dynamic literal runtime imports against staged files/dependencies.
  for (const file of [...sources.map(file => path.relative(root, file)), ...coreJs.map(file => path.relative(root, file))]) {
    const text = await fs.readFile(path.join(stage, file), 'utf8');
    const imports = [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^import\s+)["']([^"']+)["']/gm)].map(match => match[1]);
    for (const specifier of imports) {
      if (specifier.startsWith('node:')) continue;
      if (specifier.startsWith('.')) { const target = path.resolve(stage, path.dirname(file), specifier); if (!inside(stage, target) || !(await fs.stat(target).catch(() => null))?.isFile()) throw Error(`PACKAGE_IMPORT_MISSING: ${file} -> ${specifier}`); }
      else { const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]; if (!Object.hasOwn(manifest.dependencies, name)) throw Error(`PACKAGE_DEPENDENCY_UNDECLARED: ${name}`); }
    }
  }
  const entries = [];
  for (const file of ['package.json', ...files].sort()) { const bytes = await fs.readFile(path.join(stage, file)); entries.push({ path: file, bytes: bytes.length, sha256: hash(bytes) }); }
  await fs.writeFile(path.join(stage, 'artifact-manifest.json'), JSON.stringify({ schema: 'EC-ARCHAITECT-LOCAL-ARTIFACT-V1', files: entries }, null, 2) + '\n');
  const env = { ...process.env, npm_config_ignore_scripts: 'true', npm_config_update_notifier: 'false' };
  const dry = JSON.parse((await run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: stage, env, maxBuffer: 4 * 1024 * 1024 })).stdout);
  const expected = [...entries.map(entry => entry.path), 'artifact-manifest.json'].sort();
  if (JSON.stringify(dry[0].files.map(file => file.path).sort()) !== JSON.stringify(expected)) throw Error('NPM_PACKAGE_INVENTORY_MISMATCH');
  const packed = JSON.parse((await run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', output], { cwd: stage, env, maxBuffer: 4 * 1024 * 1024 })).stdout)[0];
  const artifact = path.join(output, packed.filename), bytes = await fs.readFile(artifact);
  const result = { artifact, bytes: bytes.length, sha256: hash(bytes), files: expected.length, dependencies: manifest.dependencies, node: process.versions.node, platform: process.platform, arch: process.arch, npm: (await run('npm', ['--version'])).stdout.trim(), pnpm: pnpm.stdout.trim() };
  await fs.writeFile(path.join(output, 'pack-dry-run.json'), JSON.stringify(dry, null, 2));
  await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  return result;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4 || process.argv[2] !== '--output') throw Error('Usage: node scripts/pack-local-distribution.mjs --output /absolute/new/directory');
  console.log(JSON.stringify(await packDistribution(process.argv[3]), null, 2));
}
