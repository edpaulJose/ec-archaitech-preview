import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createProjectIdentity } from '../platform-contracts.mjs';
import { assertSessionIdentity } from './human-identity.mjs';
import { loadRegistry, saveRegistry } from '../registry.mjs';

function fail(code) { throw new Error(code); }

export async function registerAuthenticatedProject({ dataDirectory, repositoryPath, name, description = '', session, membershipRegistry, repositoryIdentity = null }) {
  assertSessionIdentity(session);
  if (!membershipRegistry || (typeof membershipRegistry !== 'function' && typeof membershipRegistry.setMember !== 'function')) fail('REGISTRATION_MEMBERSHIP_REQUIRED');
  const canonicalPath = await fs.realpath(repositoryPath).catch(() => fail('PROJECT_ROOT_UNAVAILABLE'));
  const stat = await fs.stat(canonicalPath); if (!stat.isDirectory()) fail('PROJECT_ROOT_UNAVAILABLE');
  const identity = await createProjectIdentity({ id: 'pending', repositoryPath: canonicalPath });
  const registry = await loadRegistry(dataDirectory);
  const existing = registry.projects.find(item => item.repositoryPath === canonicalPath);
  if (existing) {
    if (existing.ownerIdentityDigest !== session.identityDigest) fail('PROJECT_REGISTRATION_CONFLICT');
    if (repositoryIdentity && existing.repositoryIdentity !== repositoryIdentity) fail('PROJECT_IDENTITY_MISMATCH');
    const membership = typeof membershipRegistry === 'function' ? await membershipRegistry(existing) : membershipRegistry;
    await membership.setMember({ session, role: 'OWNER' }).catch(error => { if (error.code !== 'AUTHORIZATION_REQUEST_CONFLICT') throw error; });
    return { project: existing, idempotent: true, projectIdentity: { ...identity, projectId: existing.id } };
  }
  if (typeof name !== 'string' || !name.trim()) fail('PROJECT_NAME_INVALID');
  const project = {
    id: crypto.randomUUID(), name: name.trim(), description: String(description), repositoryPath: canonicalPath,
    repositoryIdentity: repositoryIdentity ?? canonicalPath, ownerIdentityDigest: session.identityDigest,
    registeredAt: new Date().toISOString(), lastScanAt: null, lastScan: null, scanHistory: [],
  };
  registry.projects.push(project);
  await saveRegistry(registry, dataDirectory);
  const membership = typeof membershipRegistry === 'function' ? await membershipRegistry(project) : membershipRegistry;
  await membership.setMember({ session, role: 'OWNER' });
  return { project, idempotent: false, projectIdentity: { ...identity, projectId: project.id } };
}

export async function assertRegisteredProjectOwner(project, session) {
  assertSessionIdentity(session);
  if (!project || project.ownerIdentityDigest !== session.identityDigest) fail('PROJECT_OWNER_REQUIRED');
  return true;
}
