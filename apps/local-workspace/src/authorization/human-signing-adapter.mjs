import { spawn } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

const SCHEMA = 'EC-ARCHAITECT-MAC-SIGNER-V1';
const LIMIT = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const PROTECTION = 'secure-enclave';
const ALGORITHM = 'ECDSA-P256-SHA256';
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const ERRORS = new Set([
  'INVALID_REQUEST', 'IDENTITY_SIGNING_UNAVAILABLE', 'IDENTITY_CONFIRMATION_CANCELLED',
  'IDENTITY_OS_AUTHENTICATION_DENIED', 'IDENTITY_KEY_CREATION_INDETERMINATE',
]);

function check(condition, code = 'IDENTITY_SIGNER_PROTOCOL_INVALID') {
  if (!condition) throw new Error(code);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function base64(text, maximum) {
  check(typeof text === 'string');
  const bytes = Buffer.from(text, 'base64');
  check(bytes.length > 0 && bytes.length <= maximum && bytes.toString('base64') === text);
  return bytes;
}

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

export function decodeSigningPublicKey(publicKeySpki, fingerprint) {
  const raw = base64(publicKeySpki, 91);
  check(raw.length === 91 && sha256(raw) === fingerprint);
  const key = createPublicKey({ key: raw, format: 'der', type: 'spki' });
  check(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1' &&
    key.export({ format: 'der', type: 'spki' }).equals(raw));
  return key;
}

function decodeSignature(signature) {
  const der = base64(signature, 72);
  check(der.length >= 8 && der[0] === 0x30 && der[1] === der.length - 2);
  let index = 2;
  const integers = [];
  for (let i = 0; i < 2; i += 1) {
    check(der[index] === 2);
    const length = der[index + 1];
    index += 2;
    const value = der.subarray(index, index + length);
    check(length > 0 && length <= 33 && value.length === length &&
      (value[0] & 0x80) === 0 && (value[0] !== 0 || (length > 1 && (value[1] & 0x80) !== 0)) &&
      (length < 33 || value[0] === 0));
    integers.push({ encoded: Buffer.from([2, length, ...value]), value: BigInt('0x' + value.toString('hex')) });
    index += length;
  }
  check(index === der.length && integers.every(integer => integer.value < P256_ORDER));
  return { der, r: integers[0], s: integers[1] };
}

export function verifyHumanSignature(message, signature, key) {
  const { der, s } = decodeSignature(signature);
  check(s.value <= P256_ORDER / 2n);
  return verify('sha256', message, decodeSigningPublicKey(key.publicKeySpki, key.fingerprint), der);
}

function normalizeSignature(signature) {
  const { r, s } = decodeSignature(signature);
  if (s.value <= P256_ORDER / 2n) return signature;
  const hex = (P256_ORDER - s.value).toString(16);
  let value = Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
  if (value[0] & 0x80) value = Buffer.from([0, ...value]);
  const normalized = Buffer.from([2, value.length, ...value]);
  return Buffer.concat([Buffer.from([0x30, r.encoded.length + normalized.length]), r.encoded, normalized])
    .toString('base64');
}

function validateReceipt(receipt, keyId, runId) {
  check(hasFields(receipt, ['keyId', 'runId', 'reference', 'publicKeySpki', 'fingerprint', 'protection', 'algorithm']) &&
    UUID.test(keyId) && receipt.keyId === keyId && receipt.runId === runId &&
    receipt.protection === PROTECTION && receipt.algorithm === ALGORITHM);
  base64(receipt.reference, 4096);
  decodeSigningPublicKey(receipt.publicKeySpki, receipt.fingerprint);
  return Object.freeze({ ...receipt });
}

async function pinExecutable(executable, expectedSha256) {
  check(process.platform === 'darwin', 'IDENTITY_SIGNING_UNAVAILABLE');
  check(path.isAbsolute(executable) && HASH.test(expectedSha256), 'IDENTITY_SIGNER_UNTRUSTED');
  const directory = path.dirname(executable);
  check(await fs.realpath(directory) === directory, 'IDENTITY_SIGNER_UNTRUSTED');
  const parent = await fs.lstat(directory);
  check(parent.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o077) === 0,
    'IDENTITY_SIGNER_UNTRUSTED');
  const handle = await fs.open(executable, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    check(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 &&
      (stat.mode & 0o022) === 0 && (stat.mode & 0o100) !== 0 && stat.size <= 32 * 1024 * 1024 &&
      sha256(await handle.readFile()) === expectedSha256, 'IDENTITY_SIGNER_UNTRUSTED');
  } finally {
    await handle.close();
  }
}

function invoke(executable, request) {
  const bytes = Buffer.from(JSON.stringify(request));
  check(bytes.length <= LIMIT);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], {
      shell: false, cwd: path.dirname(executable), env: { LANG: 'en_US.UTF-8' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    let outputSize = 0;
    let failure;
    const stop = code => {
      failure ??= new Error(code);
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop('IDENTITY_SIGNER_TIMEOUT'), 120_000);
    child.stdout.on('data', chunk => {
      outputSize += chunk.length;
      if (outputSize > LIMIT) stop('IDENTITY_SIGNER_OUTPUT_LIMIT');
      else stdout.push(chunk);
    });
    child.stderr.on('data', chunk => {
      outputSize += chunk.length;
      if (outputSize > LIMIT) stop('IDENTITY_SIGNER_OUTPUT_LIMIT');
    });
    child.stdin.on('error', () => stop('IDENTITY_SIGNER_UNAVAILABLE'));
    child.on('error', () => stop('IDENTITY_SIGNER_UNAVAILABLE'));
    child.once('close', code => {
      clearTimeout(timer);
      if (failure || code !== 0) reject(failure ?? new Error('IDENTITY_SIGNER_UNAVAILABLE'));
      else resolve(Buffer.concat(stdout).toString('utf8'));
    });
    child.stdin.end(bytes);
  });
}

export class MacHumanSigningAdapter {
  #executable;
  #sha;
  #runId;

  constructor({ executable, sha256: artifactHash, testRunId = null }) {
    check(typeof executable === 'string' && HASH.test(artifactHash) &&
      (testRunId === null || (typeof testRunId === 'string' && UUID.test(testRunId))));
    this.#executable = executable;
    this.#sha = artifactHash;
    this.#runId = testRunId;
  }

  async #request(operation, fields = {}) {
    const requestId = randomUUID();
    await pinExecutable(this.#executable, this.#sha);
    const output = await invoke(this.#executable, { schema: SCHEMA, requestId, operation, ...fields });
    check(output.endsWith('\n') && !output.slice(0, -1).includes('\n'));
    const answer = JSON.parse(output);
    check(answer.schema === SCHEMA && answer.requestId === requestId && answer.operation === operation);
    const responseFields = ['schema', 'requestId', 'operation', 'status'];
    if (answer.status === 'error') {
      check(hasFields(answer, [...responseFields, 'code']) && ERRORS.has(answer.code));
      throw new Error(answer.code);
    }
    check(answer.status === 'ok' && hasFields(answer, [...responseFields, 'result']));
    return answer.result;
  }

  async capability() {
    const result = await this.#request('capability');
    check(hasFields(result, ['accountAuthenticationAvailable', 'protection']) &&
      typeof result.accountAuthenticationAvailable === 'boolean' &&
      result.protection === 'secure-enclave-required');
    return result;
  }

  async createProtectedKey({ keyId, ceremonyId }) {
    check(typeof keyId === 'string' && UUID.test(keyId) && typeof ceremonyId === 'string' && UUID.test(ceremonyId));
    const result = await this.#request('create-protected-key', { keyId, ceremonyId, runId: this.#runId });
    return validateReceipt(result, keyId, this.#runId);
  }

  #reference(input) {
    const { keyId, runId, reference, fingerprint } = validateReceipt(input, input.keyId, this.#runId);
    return { keyId, runId, reference, fingerprint };
  }

  async signIntent(input, intent) {
    check(Buffer.isBuffer(intent) && intent.length > 0 && intent.length <= 40 * 1024);
    const result = await this.#request('sign-intent', { ...this.#reference(input), intent: intent.toString('base64') });
    check(hasFields(result, ['signature']));
    const signature = normalizeSignature(result.signature);
    check(verifyHumanSignature(intent, signature, input));
    return signature;
  }

  async publicKey(input) {
    const result = await this.#request('public-key', this.#reference(input));
    const observed = validateReceipt(result, input.keyId, this.#runId);
    check(observed.fingerprint === input.fingerprint && observed.reference === input.reference);
    return observed;
  }

  async deleteDisposableKey(input) {
    check(this.#runId !== null, 'IDENTITY_TEST_PERMISSION_REQUIRED');
    const result = await this.#request('delete-test-key', this.#reference(input));
    check(hasFields(result, ['absent']) && result.absent === true);
    return result;
  }
}
