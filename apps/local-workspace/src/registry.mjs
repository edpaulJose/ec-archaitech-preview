import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export function defaultDataDirectory() {
  if (process.env.AIDF_DATA_DIR) return process.env.AIDF_DATA_DIR;
  const canonical = path.join(os.homedir(), '.ec-archaitech', 'data');
  const legacy = path.join(os.homedir(), '.ec-airchitect', 'data');
  const canonicalFile = path.join(canonical, 'projects.json');
  const legacyFile = path.join(legacy, 'projects.json');
  const parentInfo = fsSync.lstatSync(path.dirname(canonical), { throwIfNoEntry: false });
  const directoryInfo = fsSync.lstatSync(canonical, { throwIfNoEntry: false });
  const registryInfo = fsSync.lstatSync(canonicalFile, { throwIfNoEntry: false });
  if ((parentInfo && !parentInfo.isDirectory()) ||
      (directoryInfo && !directoryInfo.isDirectory()) ||
      (registryInfo && !registryInfo.isFile())) {
    throw new Error('CANONICAL_PROJECT_DATA_INVALID');
  }
  if (!registryInfo && (directoryInfo || fsSync.existsSync(legacyFile))) {
    throw new Error('CANONICAL_PROJECT_DATA_MISSING');
  }
  return canonical;
}

async function ensureDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  try { await fs.chmod(directory, 0o700); } catch {}
}

export async function loadRegistry(dataDirectory = defaultDataDirectory()) {
  await ensureDirectory(dataDirectory);
  const file = path.join(dataDirectory, 'projects.json');
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    if (parsed.schema !== 'EC-AIRCHITECT-PROJECT-REGISTRY-V1' || !Array.isArray(parsed.projects)) {
      throw new Error('PROJECT_REGISTRY_INVALID');
    }
    return parsed;
  } catch (error) {
    if (error?.code === 'ENOENT') return { schema: 'EC-AIRCHITECT-PROJECT-REGISTRY-V1', projects: [] };
    if (error instanceof SyntaxError) throw new Error('PROJECT_REGISTRY_INVALID');
    throw error;
  }
}

export async function saveRegistry(registry, dataDirectory = defaultDataDirectory()) {
  await ensureDirectory(dataDirectory);
  const file = path.join(dataDirectory, 'projects.json');
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(registry, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
  try { await fs.chmod(file, 0o600); } catch {}
  const directory = await fs.open(dataDirectory, 'r');
  try { await directory.sync(); } catch {} finally { await directory.close(); }
}

export function publicProject(project) {
  const scan = project.lastScan;
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    repositoryPath: project.repositoryPath,
    registeredAt: project.registeredAt,
    lastScanAt: project.lastScanAt,
    lastScan: scan ? {
      scannedAt: scan.scannedAt,
      technologies: scan.technologies,
      git: scan.git,
      fileCount: scan.totalFilesObserved,
      directoryCount: scan.directories.length,
      configFiles: scan.configFiles,
      documents: scan.documents.map(document => ({ path: document.path, truncated: document.truncated })),
      warnings: scan.warnings,
    } : null,
    scanHistory: project.scanHistory ?? [],
  };
}
