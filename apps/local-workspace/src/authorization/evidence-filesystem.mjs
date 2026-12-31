import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const protocol = 'EC-ARCHAITECT-EVIDENCE-FS-V1';
const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const productionHelper = path.join(moduleRoot, 'native/evidence-fs/build/evidence-fs-helper');
let testConfiguration = null;

export const WORK_PACKAGE_EVIDENCE_CAPABILITY = Object.freeze({
  status: 'DEFERRED',
  code: 'EVIDENCE_CAPABILITY_DEFERRED',
  reason: 'Native evidence filesystem security qualification is incomplete.',
  requiredFutureQualification: 'Independent same-user directory-relocation containment review',
});

export function configureEvidenceFilesystemForTests(configuration) {
  if (configuration === null && process.env.NODE_TEST_CONTEXT !== undefined) { testConfiguration = null; return; }
  if (process.env.NODE_TEST_CONTEXT === undefined || !configuration || typeof configuration.helperPath !== 'string' || typeof configuration.testRoot !== 'string') {
    throw new EvidenceFilesystemError('EVIDENCE_TEST_ADAPTER_UNAVAILABLE');
  }
  testConfiguration = { ...configuration };
}
export function evidenceFilesystemTestRoot() { return process.env.NODE_TEST_CONTEXT !== undefined ? testConfiguration?.testRoot ?? null : null; }

export class EvidenceFilesystemError extends Error {
  constructor(code) { super(code); this.name = 'EvidenceFilesystemError'; this.code = code; }
}

async function invoke(helperPath, request, timeout = 15000) {
  if (process.platform !== 'darwin') throw new EvidenceFilesystemError('EVIDENCE_FILESYSTEM_UNSUPPORTED');
  const result = await new Promise((resolve, reject) => {
    const testing = testConfiguration?.helperPath === helperPath;
    const child = spawn(helperPath, [], { stdio: testing ? ['pipe', 'pipe', 'ignore', 'pipe'] : ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let length = 0;
    let settled = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new EvidenceFilesystemError('EVIDENCE_HELPER_TIMEOUT')); }, timeout);
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    child.on('error', error => finish(new EvidenceFilesystemError(error.code === 'ENOENT' || error.code === 'EACCES' ? 'EVIDENCE_FILESYSTEM_UNAVAILABLE' : 'EVIDENCE_FILESYSTEM_FAILED')));
    if (testing && testConfiguration.testPauseAt) {
      let barrierHandled = false;
      child.stdio[3].on('data', async data => {
        if (barrierHandled) return;
        barrierHandled = true;
        try {
          const line = data.toString('utf8').trim();
          if (line !== `READY ${testConfiguration.testPauseAt}`) throw new Error('Unexpected test barrier');
          await testConfiguration.onBarrier?.(line.slice('READY '.length));
          child.stdio[3].write('G');
        } catch {
          child.kill('SIGKILL');
          finish(new EvidenceFilesystemError(testConfiguration.testPauseAt === 'after-publication' ? 'EVIDENCE_PUBLICATION_INDETERMINATE' : 'EVIDENCE_TEST_INTERRUPTED'));
        }
      });
    }
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length > 24 * 1024 * 1024) { child.kill('SIGKILL'); finish(new EvidenceFilesystemError('EVIDENCE_HELPER_RESPONSE_TOO_LARGE')); return; }
      chunks.push(chunk);
    });
    child.on('close', code => {
      const output = Buffer.concat(chunks).toString('utf8');
      let parsed;
      try { parsed = JSON.parse(output); } catch { finish(new EvidenceFilesystemError('EVIDENCE_HELPER_PROTOCOL_INVALID')); return; }
      if (code !== 0 || parsed?.ok !== true) finish(new EvidenceFilesystemError(parsed?.code ?? 'EVIDENCE_FILESYSTEM_FAILED'));
      else finish(null, parsed);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ protocol, ...request }));
  });
  return result;
}

export async function publishEvidenceFile(relativePath, bytes) {
  if (!testConfiguration) throw new EvidenceFilesystemError(WORK_PACKAGE_EVIDENCE_CAPABILITY.code);
  if (typeof relativePath !== 'string' || !Buffer.isBuffer(bytes) || bytes.length > 16 * 1024 * 1024) {
    throw new EvidenceFilesystemError('EVIDENCE_REQUEST_INVALID');
  }
  const helper = testConfiguration?.helperPath ?? productionHelper;
  const testOptions = testConfiguration ? { testRoot: testConfiguration.testRoot, ...(testConfiguration.testPauseAt ? { testPauseAt: testConfiguration.testPauseAt } : {}), ...(testConfiguration.testFailAt ? { testFailAt: testConfiguration.testFailAt } : {}) } : {};
  return invoke(helper, { operation: 'publish', relativePath, bytesBase64: bytes.toString('base64'), ...testOptions });
}

export async function readEvidenceFile(relativePath) {
  if (!testConfiguration) throw new EvidenceFilesystemError(WORK_PACKAGE_EVIDENCE_CAPABILITY.code);
  if (typeof relativePath !== 'string') throw new EvidenceFilesystemError('EVIDENCE_REQUEST_INVALID');
  const helper = testConfiguration?.helperPath ?? productionHelper;
  const testOptions = testConfiguration ? { testRoot: testConfiguration.testRoot, ...(testConfiguration.testPauseAt ? { testPauseAt: testConfiguration.testPauseAt } : {}), ...(testConfiguration.testFailAt ? { testFailAt: testConfiguration.testFailAt } : {}) } : {};
  const response = await invoke(helper, { operation: 'resolve', relativePath, ...testOptions });
  if (typeof response.bytesBase64 !== 'string') throw new EvidenceFilesystemError('EVIDENCE_HELPER_PROTOCOL_INVALID');
  const bytes = Buffer.from(response.bytesBase64, 'base64');
  if (bytes.length > 16 * 1024 * 1024 || bytes.toString('base64') !== response.bytesBase64) throw new EvidenceFilesystemError('EVIDENCE_HELPER_PROTOCOL_INVALID');
  return bytes;
}

export const evidenceFilesystemBuildPath = productionHelper;
