import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROVENANCE } from './platform-contracts.mjs';

export const MEMORY_CATEGORIES = Object.freeze(['architecture', 'decision', 'constraint', 'investigation', 'plan', 'risk']);
export const MEMORY_STATUSES = Object.freeze(['current', 'historical', 'stale', 'superseded', 'unverified', 'invalidated']);

function processStartIdentity(pid = process.pid) {
  try {
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000 });
    if (result.status !== 0) return null;
    return result.stdout.trim() || null;
  } catch { return null; }
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const memoryDigest = value => crypto.createHash('sha256').update(stable(value)).digest('hex');

export function createMemoryEntry({ projectIdentity, category, content, provenance, evidenceReferences = [], sourceTaskOrDecision = null, scanIdentityDigest = null, contextDigest = null, status = 'current', memoryId = crypto.randomUUID(), revision = 1, createdAt = new Date().toISOString(), lastValidatedAt = createdAt, supersedes = null, subject = null }) {
  if (!projectIdentity?.identityDigest) throw new Error('MEMORY_PROJECT_IDENTITY_REQUIRED');
  if (!MEMORY_CATEGORIES.includes(category)) throw new Error('MEMORY_CATEGORY_INVALID');
  if (!PROVENANCE.includes(provenance)) throw new Error('MEMORY_PROVENANCE_INVALID');
  if (!MEMORY_STATUSES.includes(status)) throw new Error('MEMORY_STATUS_INVALID');
  if (content == null || (typeof content === 'string' && !content.trim())) throw new Error('MEMORY_CONTENT_REQUIRED');
  const body = { schema: 'EC-ARCHAITECT-MEMORY-ENTRY-V1', memoryId: String(memoryId), projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, category, subject: subject == null ? null : String(subject), content, provenance, evidenceReferences: [...new Set(evidenceReferences.map(String))].sort(), sourceTaskOrDecision, createdAt, lastValidatedAt, scanIdentityDigest, contextDigest, revision, status, supersedes };
  return { ...body, contentDigest: memoryDigest(body) };
}

export function validateMemoryEntry(entry, projectIdentity) {
  if (!entry || entry.schema !== 'EC-ARCHAITECT-MEMORY-ENTRY-V1') throw new Error('MEMORY_ENTRY_INVALID');
  if (entry.projectId !== projectIdentity?.projectId || entry.projectIdentityDigest !== projectIdentity?.identityDigest) throw new Error('MEMORY_PROJECT_BINDING_MISMATCH');
  if (!MEMORY_CATEGORIES.includes(entry.category) || !MEMORY_STATUSES.includes(entry.status) || !PROVENANCE.includes(entry.provenance)) throw new Error('MEMORY_ENTRY_INVALID');
  const { contentDigest, ...body } = entry;
  if (memoryDigest(body) !== contentDigest) throw new Error('MEMORY_INTEGRITY_INVALID');
  return entry;
}

function effectiveStatus(entry, currentScanIdentityDigest) {
  if (entry.status === 'superseded' || entry.status === 'invalidated') return entry.status;
  if (entry.scanIdentityDigest && currentScanIdentityDigest && entry.scanIdentityDigest !== currentScanIdentityDigest) return 'stale';
  return entry.status;
}

export class EngineeringMemoryStore {
  constructor(dataDirectory, projectIdentity) { this.dataDirectory = dataDirectory; this.projectIdentity = projectIdentity; }
  #file() { return path.join(this.dataDirectory, 'memory', `${this.projectIdentity.projectId}.jsonl`); }

  async #lock(file) {
    const lockFile = `${file}.lock`;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const handle = await fs.open(lockFile, 'wx', 0o600);
        const ownerToken = crypto.randomUUID();
        const owner = { ownerToken, pid: process.pid, processStartIdentity: processStartIdentity(), acquiredAt: new Date().toISOString() };
        await handle.writeFile(JSON.stringify(owner), 'utf8');
        await handle.sync();
        await handle.close();
        return async () => {
          try {
            const current = JSON.parse(await fs.readFile(lockFile, 'utf8'));
            if (current.ownerToken === ownerToken) await fs.rm(lockFile, { force: true });
          } catch {}
        };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let owner;
        try {
          const text = await fs.readFile(lockFile, 'utf8');
          if (!text.trim()) { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
          owner = JSON.parse(text);
        } catch { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
        const observedStart = owner?.pid ? processStartIdentity(owner.pid) : null;
        if (owner?.pid && owner.processStartIdentity && observedStart === owner.processStartIdentity) { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
        if (owner?.pid && owner.processStartIdentity && observedStart && observedStart !== owner.processStartIdentity) {
          await fs.rm(lockFile, { force: true });
          continue;
        }
        if (owner?.pid && !observedStart) {
          try { process.kill(owner.pid, 0); throw new Error('MEMORY_STORE_BUSY'); }
          catch (probeError) {
            if (probeError.message === 'MEMORY_STORE_BUSY' || probeError.code === 'EPERM') { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
            if (probeError.code !== 'ESRCH') throw probeError;
            await fs.rm(lockFile, { force: true });
            continue;
          }
        }
        throw new Error('MEMORY_STORE_BUSY');
      }
    }
    throw new Error('MEMORY_STORE_BUSY');
  }

  async read() {
    let text;
    try { text = await fs.readFile(this.#file(), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return text.split('\n').filter(Boolean).map((line, index) => { let entry; try { entry = JSON.parse(line); } catch { throw new Error(`MEMORY_LOG_CORRUPT:${index + 1}`); } return validateMemoryEntry(entry, this.projectIdentity); });
  }

  async append(entry) {
    validateMemoryEntry(entry, this.projectIdentity);
    const file = this.#file();
    const release = await this.#lock(file);
    try {
      const existing = await this.read();
      const duplicate = existing.find(item => item.memoryId === entry.memoryId && item.revision === entry.revision);
      if (duplicate) {
        if (duplicate.contentDigest !== entry.contentDigest) throw new Error('MEMORY_REVISION_CONFLICT');
        return { appended: false, duplicate: true, entry: duplicate };
      }
      if (entry.supersedes && !existing.some(item => item.memoryId === entry.supersedes)) throw new Error('MEMORY_SUPERSESSION_TARGET_MISSING');
      if (entry.supersedes && existing.some(item => item.supersedes === entry.supersedes)) throw new Error('MEMORY_SUPERSESSION_CONFLICT');
      const handle = await fs.open(file, 'a', 0o600);
      try { await handle.write(`${JSON.stringify(entry)}\n`, null, 'utf8'); await handle.sync(); } finally { await handle.close(); }
      try { await fs.chmod(file, 0o600); } catch {}
      return { appended: true, duplicate: false, entry };
    } finally { await release(); }
  }

  async retrieve({ objective = '', category = null, currentScanIdentityDigest = null, includeHistorical = false, limit = 50 } = {}) {
    const entries = await this.read(); const terms = String(objective).toLowerCase().split(/[^a-z0-9]+/).filter(term => term.length >= 3);
    const superseded = new Set(entries.filter(entry => entry.supersedes).map(entry => entry.supersedes));
    return entries.map(entry => ({ entry, freshness: effectiveStatus(entry, currentScanIdentityDigest), score: terms.reduce((score, term) => score + (JSON.stringify(entry.content).toLowerCase().includes(term) || entry.subject?.toLowerCase().includes(term) ? 1 : 0), 0) }))
      .filter(item => !category || item.entry.category === category)
      .filter(item => includeHistorical || !['historical', 'superseded', 'invalidated'].includes(item.freshness))
      .filter(item => !superseded.has(item.entry.memoryId) || includeHistorical)
      .sort((a, b) => b.score - a.score || b.entry.revision - a.entry.revision || a.entry.memoryId.localeCompare(b.entry.memoryId))
      .slice(0, Math.max(0, limit)).map(item => ({ ...item.entry, freshness: item.freshness, relevance: item.score, memoryAuthority: item.entry.provenance === 'observed' && item.freshness === 'current' ? 'current-evidence-linked' : 'non-authoritative' }));
  }
}

export function detectMemoryConflicts(entries) {
  const bySubject = new Map();
  for (const entry of entries.filter(item => item.subject)) bySubject.set(entry.subject, [...(bySubject.get(entry.subject) ?? []), entry]);
  return [...bySubject].filter(([, values]) => new Set(values.map(value => value.contentDigest)).size > 1).map(([subject, values]) => ({ subject, memoryIds: values.map(value => value.memoryId), status: 'conflict' }));
}

export function memoryContext(entries) { return entries.map(entry => ({ memoryId: entry.memoryId, category: entry.category, content: entry.content, provenance: entry.provenance, freshness: entry.freshness ?? entry.status, evidenceReferences: entry.evidenceReferences, memoryAuthority: entry.memoryAuthority ?? 'non-authoritative' })); }
