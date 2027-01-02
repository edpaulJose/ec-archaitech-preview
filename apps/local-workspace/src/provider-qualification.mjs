import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createProviderContract, PROVIDER_PERMISSION_STATES } from './provider-integration-contract.mjs';

export const PROVIDER_QUALIFICATION_SCHEMA = 'EC-ARCHAITECT-PROVIDER-QUALIFICATION-REGISTRY-V1';
const STATES = Object.freeze(['qualified', 'unavailable', 'denied', 'unsupported', 'expired']);
const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const canonicalJson = value => JSON.stringify(canonicalize(value));
const digest = value => crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
const now = () => new Date().toISOString();
const binding = identity => { const root = identity?.repositoryRoot ?? identity?.canonicalRepositoryRoot; const identityDigest = identity?.identityDigest ?? identity?.projectIdentityDigest; if (!identity?.projectId || !root || !identityDigest) throw new Error('PROVIDER_QUALIFICATION_PROJECT_REQUIRED'); return { projectId: String(identity.projectId), projectIdentityDigest: String(identityDigest), canonicalRepositoryRoot: String(root) }; };
const recordDigest = record => digest(Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'integrityDigest')));

export class ProviderQualificationError extends Error { constructor(code) { super(code); this.code = code; } }

function validate(record, projectIdentity) {
  const expected = binding(projectIdentity);
  if (!record || record.schema !== PROVIDER_QUALIFICATION_SCHEMA) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_SCHEMA_INVALID');
  if (record.projectId !== expected.projectId || record.projectIdentityDigest !== expected.projectIdentityDigest || record.canonicalRepositoryRoot !== expected.canonicalRepositoryRoot) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_PROJECT_MISMATCH');
  if (!Number.isInteger(record.revision) || record.revision < 0 || !Array.isArray(record.records) || record.integrityDigest !== recordDigest(record)) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_INTEGRITY_INVALID');
  for (const item of record.records) {
    if (!item.providerId || !STATES.includes(item.status) || !['not-granted'].includes(item.executionAuthorization) || !Array.isArray(item.evidence)) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_RECORD_INVALID');
    if (item.contract?.projectId !== expected.projectId || item.contract?.projectIdentityDigest !== expected.projectIdentityDigest) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_PROJECT_MISMATCH');
  }
  return record;
}

async function atomicWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); const temp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`; const handle = await fs.open(temp, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temp, file); try { await fs.chmod(file, 0o600); } catch {} const directory = await fs.open(path.dirname(file), 'r'); try { await directory.sync(); } catch {} finally { await directory.close(); }
}

export class ProviderQualificationStore {
  constructor(dataDirectory, projectIdentity) { this.dataDirectory = dataDirectory; this.projectIdentity = binding(projectIdentity); }
  #file() { return path.join(this.dataDirectory, 'provider-qualifications', `${this.projectIdentity.projectId}.json`); }
  async #lock() { const lock = `${this.#file()}.lock`; await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 }); for (let i = 0; i < 100; i += 1) { try { const handle = await fs.open(lock, 'wx', 0o600); return async () => { await handle.close(); await fs.rm(lock, { force: true }); }; } catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 5)); } } throw new ProviderQualificationError('PROVIDER_QUALIFICATION_BUSY'); }
  async read() { try { return validate(JSON.parse(await fs.readFile(this.#file(), 'utf8')), this.projectIdentity); } catch (error) { if (error.code === 'ENOENT') { const empty = { schema: PROVIDER_QUALIFICATION_SCHEMA, ...this.projectIdentity, revision: 0, records: [], createdAt: null, updatedAt: null }; return { ...empty, integrityDigest: recordDigest(empty) }; } if (error instanceof SyntaxError) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_PERSISTENCE_INVALID'); throw error; } }
  async qualify({ providerId, capabilities = {}, permissionState = {}, health = 'unavailable', authentication = 'unavailable', expiresAt = null, evidence = [] } = {}, { expectedRevision = null } = {}) {
    const release = await this.#lock(); try { const current = await this.read(); if (expectedRevision != null && current.revision !== expectedRevision) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_REVISION_CONFLICT'); if (typeof providerId !== 'string' || !providerId.trim()) throw new ProviderQualificationError('PROVIDER_ID_INVALID'); if (!['healthy', 'unavailable', 'denied', 'unsupported'].includes(health) || !['authenticated', 'unavailable', 'denied'].includes(authentication)) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_STATE_INVALID');
      if (expiresAt !== null && (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) ||
          new Date(expiresAt).toISOString() !== expiresAt)) throw new ProviderQualificationError('PROVIDER_QUALIFICATION_EXPIRY_INVALID');
      const contract = createProviderContract({ providerId: providerId.trim(), projectId: this.projectIdentity.projectId, projectIdentityDigest: this.projectIdentity.projectIdentityDigest, capabilities, permissionState });
      const status = health !== 'healthy' ? health : authentication !== 'authenticated' ? authentication : expiresAt && Date.parse(expiresAt) <= Date.now() ? 'expired' : 'qualified';
      const record = { schema: 'EC-ARCHAITECT-PROVIDER-QUALIFICATION-V1', qualificationId: crypto.randomUUID(), providerId: providerId.trim(), contract, health, authentication, status, expiresAt: expiresAt == null ? null : String(expiresAt), evidence: [...evidence].map(String).sort(), executionAuthorization: 'not-granted', qualifiedAt: now() };
      const next = { schema: PROVIDER_QUALIFICATION_SCHEMA, ...this.projectIdentity, revision: current.revision + 1, records: [...current.records.filter(item => item.providerId !== record.providerId), record], createdAt: current.createdAt ?? now(), updatedAt: now() }; next.integrityDigest = recordDigest(next); await atomicWrite(this.#file(), next); return record;
    } finally { await release(); }
  }
}

export { validate as validateProviderQualification, PROVIDER_PERMISSION_STATES };
