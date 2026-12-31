import { spawnSync } from 'node:child_process';
import { mkdir, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '../..');
const source = path.join(here, 'evidence-fs-helper.m');
const testing = process.argv.includes('--testing');
if (!testing) {
  throw new Error('EVIDENCE_CAPABILITY_DEFERRED: production helper build is disabled pending independent containment qualification');
}
const outputArg = process.argv.findIndex(value => value === '--output');
const output = outputArg >= 0 ? path.resolve(process.argv[outputArg + 1]) : path.join(here, 'build/test/evidence-fs-helper');
const args = ['-fblocks', '-Wall', '-Wextra', '-Werror', '-framework', 'Foundation'];
if (testing) args.push('-DEVIDENCE_FS_TESTING=1', '-fsanitize=address,undefined', '-fno-omit-frame-pointer');
args.push(source, '-o', output);
if (testing) args.push('-fsanitize=address,undefined');
await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
const result = spawnSync('clang', args, { cwd: appRoot, encoding: 'utf8' });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
await chmod(output, 0o700);
process.stdout.write(`test helper built: ${output}\n`);
