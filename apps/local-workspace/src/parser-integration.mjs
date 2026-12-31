import crypto from 'node:crypto';
import { parseConfigurationV1, parseSourceV1 } from '../../../packages/core/dist/index.js';
import { readStableBatch } from './stable-source-read.mjs';

const POLICY_VERSION = 'verified-parser-input-1';
const SOURCE_CATEGORIES = new Set(['javascript-source', 'jsx-source', 'typescript-source', 'tsx-source']);
const CONFIG_CATEGORIES = new Set(['package-metadata', 'typescript-configuration', 'javascript-configuration']);

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
// A request/run identifier is operational provenance, not logical content
// identity. Excluding it keeps parser/index/graph identities stable when the
// same verified bytes are read again for a later request.
export function stableReadEvidenceReference(read) { return sha256(canonical({ schema: read.schema, projectIdentityDigest: read.projectIdentityDigest, manifestDigest: read.manifestDigest, path: read.path, category: read.category, contentSha256: read.contentSha256, byteLength: read.byteLength, readPolicyVersion: read.readPolicyVersion })); }
const stableReference = stableReadEvidenceReference;
function diagnostic(code, message, path) { return { code, message, path }; }

function reject(code, message, stableRead = null, status = 'READ_REJECTED') {
  return { schema: 'EC-ARCHAITECT-PARSE-EVIDENCE-V1', version: 1, projectIdentityDigest: stableRead?.projectIdentityDigest ?? null, manifestDigest: stableRead?.manifestDigest ?? null, path: stableRead?.path ?? null, contentSha256: null, stableReadEvidenceRef: null, adapterId: 'tree-sitter', adapterVersion: '0.21.1', grammarIdentity: null, status, nodes: [], relationships: [], diagnostics: [diagnostic(code, message, stableRead?.path ?? null)], origin: 'stable-read-boundary', resolution: 'unverified', confidence: 'none', freshness: 'not-current' };
}

function validateParserResultBinding(parserResult, input) {
  if (parserResult.inputDigest !== input.contentSha256) throw new Error('PARSER_DIGEST_MISMATCH');
  if (parserResult.path !== input.path) throw new Error('PARSER_PATH_MISMATCH');
  if (parserResult.projectIdentityDigest && parserResult.projectIdentityDigest !== input.projectIdentityDigest) throw new Error('PARSER_PROJECT_MISMATCH');
}

function evidence({ stableRead, parserResult, status = parserResult.status, nodes = parserResult.nodes, relationships = parserResult.relationships, diagnostics = parserResult.diagnostics, grammarIdentity = `${parserResult.adapterId}:${parserResult.adapterVersion}` }) {
  const resolvedStatus = status === 'UNSUPPORTED_LANGUAGE' ? 'UNSUPPORTED_LANGUAGE' : status === 'PARSER_FAILURE' ? 'PARSER_FAILURE' : status === 'PARTIAL' ? 'PARTIAL' : 'PARSED';
  return { schema: 'EC-ARCHAITECT-PARSE-EVIDENCE-V1', version: 1, projectIdentityDigest: stableRead.projectIdentityDigest, manifestDigest: stableRead.manifestDigest, path: stableRead.path, category: stableRead.category, contentSha256: stableRead.contentSha256, byteLength: stableRead.byteLength, stableReadEvidenceRef: stableReference(stableRead), adapterId: parserResult.adapterId ?? 'tree-sitter', adapterVersion: parserResult.adapterVersion ?? '0.21.1', grammarIdentity, status: resolvedStatus, nodes: [...nodes].sort((a, b) => a.id.localeCompare(b.id)), relationships: [...relationships].sort((a, b) => a.id.localeCompare(b.id)), diagnostics: [...diagnostics].sort((a, b) => String(a.path).localeCompare(String(b.path)) || a.code.localeCompare(b.code)), origin: 'syntax', resolution: resolvedStatus === 'PARSED' || resolvedStatus === 'PARTIAL' ? 'observed' : 'unverified', confidence: resolvedStatus === 'PARSER_FAILURE' ? 'low' : 'high', freshness: 'current-at-stable-read' };
}

export function createVerifiedParserInput({ stableRead, projectIdentity, manifestDigest, entryPath = null } = {}) {
  if (!stableRead || stableRead.status !== 'STABLE') throw new Error('VERIFIED_PARSER_INPUT_STABLE_READ_REQUIRED');
  if (!projectIdentity?.identityDigest || stableRead.projectIdentityDigest !== projectIdentity.identityDigest) throw new Error('VERIFIED_PARSER_INPUT_PROJECT_MISMATCH');
  if (!manifestDigest || stableRead.manifestDigest !== manifestDigest) throw new Error('VERIFIED_PARSER_INPUT_MANIFEST_MISMATCH');
  if (entryPath !== null && stableRead.path !== entryPath) throw new Error('VERIFIED_PARSER_INPUT_PATH_MISMATCH');
  if (!(stableRead.bytes instanceof Uint8Array)) throw new Error('VERIFIED_PARSER_INPUT_BYTES_REQUIRED');
  if (stableRead.bytes.byteLength !== stableRead.byteLength) throw new Error('VERIFIED_PARSER_INPUT_LENGTH_MISMATCH');
  const digest = sha256(stableRead.bytes);
  if (digest !== stableRead.contentSha256) throw new Error('VERIFIED_PARSER_INPUT_DIGEST_MISMATCH');
  return { schema: 'EC-ARCHAITECT-VERIFIED-PARSER-INPUT-V1', version: 1, projectIdentityDigest: projectIdentity.identityDigest, manifestDigest, readRequestId: stableRead.readRequestId, path: stableRead.path, category: stableRead.category, bytes: new Uint8Array(stableRead.bytes), contentSha256: digest, byteLength: stableRead.byteLength, stableReadEvidenceRef: stableReference(stableRead), readPolicyVersion: stableRead.readPolicyVersion, parserPolicyVersion: POLICY_VERSION };
}

export async function parseVerifiedSource({ stableRead, projectIdentity, manifestDigest, entryPath = null, parser = parseSourceV1, configurationParser = parseConfigurationV1 } = {}) {
  let input;
  try { input = createVerifiedParserInput({ stableRead, projectIdentity, manifestDigest, entryPath }); } catch (error) { return reject(error.message, error.message.includes('PROJECT') ? 'Project identity did not match stable evidence.' : 'Stable source evidence could not authorize parsing.', stableRead); }
  try {
    const parserResult = CONFIG_CATEGORIES.has(input.category) ? await configurationParser({ path: input.path, bytes: input.bytes }) : SOURCE_CATEGORIES.has(input.category) ? await parser({ projectIdentityDigest: input.projectIdentityDigest, path: input.path, bytes: input.bytes }) : null;
    if (!parserResult) return reject('UNSUPPORTED_LANGUAGE', 'Manifest category is not supported by the parser adapter.', stableRead);
    const recomputed = sha256(input.bytes);
    if (recomputed !== input.contentSha256) return reject('VERIFIED_PARSER_INPUT_DIGEST_MISMATCH', 'Verified bytes changed before parsing.', stableRead);
    validateParserResultBinding(parserResult, input);
    if ('sourceType' in parserResult) return evidence({ stableRead, parserResult });
    const status = parserResult.status === 'PARSED' ? 'PARSED' : parserResult.status === 'MALFORMED' ? 'PARTIAL' : 'UNSUPPORTED_LANGUAGE';
    return evidence({ stableRead, parserResult: { ...parserResult, adapterId: 'static-json', adapterVersion: '1', nodes: [], relationships: [], diagnostics: parserResult.diagnostics }, status });
  } catch (error) {
    return reject(error?.message === 'PARSER_DIGEST_MISMATCH' || error?.message === 'PARSER_PATH_MISMATCH' || error?.message === 'PARSER_PROJECT_MISMATCH' ? error.message : 'PARSER_INFRASTRUCTURE_FAILURE', error instanceof Error ? error.message : 'Parser infrastructure failed.', stableRead, 'PARSER_FAILURE');
  }
}

export async function parseVerifiedBatch({ stableReads, projectIdentity, manifestDigest, concurrency = 2, signal } = {}) {
  if (!Array.isArray(stableReads)) throw new Error('PARSE_BATCH_INPUT_INVALID');
  const results = Array(stableReads.length); let next = 0;
  async function worker() {
    while (true) { const index = next++; if (index >= stableReads.length) return; if (signal?.aborted) { results[index] = reject('PARSE_CANCELLED', 'Parser batch was cancelled.', stableReads[index]); continue; } results[index] = await parseVerifiedSource({ stableRead: stableReads[index], projectIdentity, manifestDigest }); }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), stableReads.length) }, worker));
  const parsed = results.filter(item => item.status === 'PARSED' || item.status === 'PARTIAL');
  return { schema: 'EC-ARCHAITECT-PARSE-BATCH-V1', version: 1, projectIdentityDigest: projectIdentity?.identityDigest ?? null, manifestDigest, results, totalEntries: results.length, parsedFiles: parsed.length, parserFailures: results.filter(item => item.status === 'PARSER_FAILURE').length, readFailures: results.filter(item => item.status === 'READ_REJECTED').length, unsupportedFiles: results.filter(item => item.status === 'UNSUPPORTED_LANGUAGE').length, complete: results.length > 0 && results.every(item => item.status === 'PARSED' || item.status === 'PARTIAL'), concurrency };
}

export async function readAndParseBatch({ manifest, manifestDigest, projectIdentity, readRequestId, maxFileSize, maxTotalBytes, readConcurrency = 2, parseConcurrency = 2, signal, readHooks = {} } = {}) {
  const reads = await readStableBatch({ manifest, manifestDigest, projectIdentity, readRequestId, maxFileSize, maxTotalBytes, concurrency: readConcurrency, signal, hooks: readHooks });
  const parsed = await parseVerifiedBatch({ stableReads: reads.results, projectIdentity, manifestDigest, concurrency: parseConcurrency, signal });
  return { schema: 'EC-ARCHAITECT-READ-PARSE-BATCH-V1', version: 1, reads, parsed, complete: reads.complete && parsed.complete };
}

export const verifiedParserPolicy = Object.freeze({ version: POLICY_VERSION, adapter: 'tree-sitter@0.21.1', sourceCategories: [...SOURCE_CATEGORIES].sort(), configurationCategories: [...CONFIG_CATEGORIES].sort() });
