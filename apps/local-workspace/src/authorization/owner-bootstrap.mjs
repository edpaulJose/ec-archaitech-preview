import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { authorizationDigest } from './authorization-repository.mjs';
import { assertGitHubSessionIdentity, assertSessionIdentity, githubPrincipalId } from './human-identity.mjs';

const CHALLENGE_TTL_MS = 2 * 60_000;
const MAX_CHALLENGES = 64;
const githubRepository = /^github:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const hash = value => createHash('sha256').update(value).digest('hex');

export class OwnerBootstrapError extends Error {
  constructor(code, status = 409) { super(code); this.code = code; this.status = status; }
}

function assertProjectContext({ context, initialOwnerPrincipalId, expectedRepositoryId, targetRepositoryRoot }) {
  const { project, identity, binding, membership, localOwner } = context ?? {};
  if (!project || !identity || !binding || !membership || !localOwner) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_CONTEXT_UNAVAILABLE', 503);
  try { assertSessionIdentity(localOwner); } catch { throw new OwnerBootstrapError('OWNER_BOOTSTRAP_LOCAL_OWNER_INVALID', 403); }
  if (project.ownerIdentityDigest !== localOwner.identityDigest) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_LOCAL_OWNER_MISMATCH', 403);
  if (binding.projectId !== project.id || binding.projectIdentityDigest !== identity.identityDigest ||
      binding.repositoryRoot !== identity.repositoryRoot || identity.repositoryRoot !== project.repositoryPath ||
      identity.repositoryRoot !== targetRepositoryRoot || path.resolve(identity.repositoryRoot) !== identity.repositoryRoot ||
      binding.repositoryIdentity !== expectedRepositoryId) {
    throw new OwnerBootstrapError('OWNER_BOOTSTRAP_PROJECT_BINDING_MISMATCH', 403);
  }
  if (typeof initialOwnerPrincipalId !== 'string' || !/^github:[1-9][0-9]{0,15}$/.test(initialOwnerPrincipalId)) {
    throw new OwnerBootstrapError('OWNER_BOOTSTRAP_CONFIGURATION_INVALID', 503);
  }
  if (context.repositoryIdentity !== expectedRepositoryId) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_REPOSITORY_MISMATCH', 403);
  return { project, identity, binding, membership, localOwner };
}

function exactOwner(session, expectedPrincipal) {
  try { assertGitHubSessionIdentity(session); } catch { throw new OwnerBootstrapError('GITHUB_SESSION_REQUIRED', 401); }
  if (session.principalId !== expectedPrincipal) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_PRINCIPAL_MISMATCH', 403);
  const match = /^github:([1-9][0-9]{0,15})$/.exec(session.principalId);
  if (!match) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_PRINCIPAL_INVALID', 403);
  return Number(match[1]);
}

export class ProjectOwnerBootstrap {
  #challenges = new Map();

  constructor({ expectedPrincipalId, expectedRepositoryId, targetRepositoryRoot, now = Date.now }) {
    if (!githubRepository.test(expectedRepositoryId) || !Number.isFinite(now()) || typeof targetRepositoryRoot !== 'string' || !path.isAbsolute(targetRepositoryRoot)) {
      throw new OwnerBootstrapError('OWNER_BOOTSTRAP_CONFIGURATION_INVALID', 503);
    }
    this.expectedRepositoryId = expectedRepositoryId;
    this.expectedPrincipalId = expectedPrincipalId;
    this.targetRepositoryRoot = targetRepositoryRoot;
    this.now = now;
  }

  async #validate({ context, session, isSessionCurrent }) {
    if (isSessionCurrent() !== true) throw new OwnerBootstrapError('GITHUB_SESSION_REQUIRED', 401);
    const targetRepositoryRoot = await fs.realpath(this.targetRepositoryRoot).catch(() => null);
    if (!targetRepositoryRoot) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_ROOT_MISMATCH', 403);
    const local = assertProjectContext({ context, initialOwnerPrincipalId: this.expectedPrincipalId,
      expectedRepositoryId: this.expectedRepositoryId, targetRepositoryRoot });
    exactOwner(session, this.expectedPrincipalId);
    const actualRoot = await fs.realpath(local.project.repositoryPath).catch(() => null);
    if (!actualRoot || actualRoot !== local.identity.repositoryRoot || actualRoot !== targetRepositoryRoot) {
      throw new OwnerBootstrapError('OWNER_BOOTSTRAP_ROOT_MISMATCH', 403);
    }
    const state = await local.membership.read();
    if (state.githubOwnerBootstrap || state.githubMembers?.[session.principalId]) {
      throw new OwnerBootstrapError('OWNER_BOOTSTRAP_ALREADY_COMPLETED', 409);
    }
    if (isSessionCurrent() !== true) throw new OwnerBootstrapError('GITHUB_SESSION_REQUIRED', 401);
    return { local, state };
  }

  async challenge({ context, session, isSessionCurrent }) {
    const { local, state } = await this.#validate({ context, session, isSessionCurrent });
    const now = this.now();
    for (const [key, value] of this.#challenges) if (Date.parse(value.expiresAt) <= now) this.#challenges.delete(key);
    if (this.#challenges.size >= MAX_CHALLENGES) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_BUSY', 429);
    const expiresAt = new Date(Math.min(now + CHALLENGE_TTL_MS, session.expiresAt)).toISOString();
    const pairing = Object.freeze({ projectId: local.project.id, projectName: local.project.name,
      projectIdentityDigest: local.identity.identityDigest, repositoryRoot: local.identity.repositoryRoot,
      repositoryIdentity: this.expectedRepositoryId, githubPrincipalId: session.principalId,
      role: 'OWNER', localOwnerIdentityDigest: localOwnerDigest(local.localOwner),
      membershipRevision: state.sequence });
    const intentDigest = authorizationDigest({ schema: 'EC-ARCHAITECT-INITIAL-OWNER-PAIRING-V1', pairing, expiresAt,
      sessionIdentityDigest: session.sessionIdentityDigest });
    const challenge = randomBytes(32).toString('base64url');
    const challengeHash = hash(challenge);
    this.#challenges.set(challengeHash, { pairing, intentDigest, expiresAt,
      sessionIdentityDigest: session.sessionIdentityDigest, principalId: session.principalId });
    return Object.freeze({ challenge, intentDigest, expiresAt, pairing });
  }

  async confirm({ context, session, isSessionCurrent, challenge, intentDigest, confirm }) {
    if (confirm !== true || typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
        typeof intentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(intentDigest)) {
      throw new OwnerBootstrapError('OWNER_BOOTSTRAP_CONFIRMATION_INVALID', 400);
    }
    const challengeHash = hash(challenge);
    const record = this.#challenges.get(challengeHash);
    if (!record || record.intentDigest !== intentDigest || record.sessionIdentityDigest !== session?.sessionIdentityDigest ||
        record.principalId !== session?.principalId) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_CHALLENGE_INVALID', 409);
    if (this.now() >= Date.parse(record.expiresAt)) {
      this.#challenges.delete(challengeHash);
      throw new OwnerBootstrapError('OWNER_BOOTSTRAP_CHALLENGE_EXPIRED', 409);
    }
    // Burn before asynchronous revalidation and durable publication. An interrupted attempt cannot replay.
    this.#challenges.delete(challengeHash);
    const { local } = await this.#validate({ context, session, isSessionCurrent });
    const currentPairing = Object.freeze({ projectId: local.project.id, projectName: local.project.name,
      projectIdentityDigest: local.identity.identityDigest, repositoryRoot: local.identity.repositoryRoot,
      repositoryIdentity: this.expectedRepositoryId, githubPrincipalId: session.principalId, role: 'OWNER',
      localOwnerIdentityDigest: localOwnerDigest(local.localOwner), membershipRevision: record.pairing.membershipRevision });
    const recomputed = authorizationDigest({ schema: 'EC-ARCHAITECT-INITIAL-OWNER-PAIRING-V1',
      pairing: currentPairing, expiresAt: record.expiresAt, sessionIdentityDigest: session.sessionIdentityDigest });
    const currentMembership = await local.membership.read();
    if (currentMembership.sequence !== record.pairing.membershipRevision) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_CONTEXT_CHANGED', 409);
    if (recomputed !== record.intentDigest || recomputed !== intentDigest) throw new OwnerBootstrapError('OWNER_BOOTSTRAP_INTENT_CHANGED', 409);
    const userId = Number(session.principalId.slice('github:'.length));
    const confirmedAt = new Date(this.now()).toISOString();
    const result = await local.membership.bootstrapGitHubOwner({ userId, principalId: session.principalId,
      projectIdentityDigest: local.identity.identityDigest, canonicalRepositoryRoot: local.identity.repositoryRoot,
      repositoryIdentity: this.expectedRepositoryId, localOwnerIdentityDigest: local.localOwner.identityDigest,
      sessionIdentityDigest: session.sessionIdentityDigest,
      confirmedAt });
    return Object.freeze({ projectId: local.project.id, principalId: session.principalId, role: 'OWNER',
      membershipSequence: result.view.state.githubMembers[session.principalId].sequence,
      auditEventId: result.event?.eventId ?? null, duplicate: result.duplicate === true,
      executionAuthorization: 'not-granted' });
  }
}

function localOwnerDigest(identity) { return identity.identityDigest; }

export { CHALLENGE_TTL_MS };

// Only the trusted launcher supplies this tuple. An origin, request, or registry
// record can contradict it but cannot select a principal or commission a store.
export function installationBinding(input, directory) {
  if (input === undefined) return null;
  const fail = () => { throw new OwnerBootstrapError('PROTECTED_INSTALLATION_CONFLICT', 409); };
  let value;
  try { value = typeof input === 'string' ? JSON.parse(input) : input; } catch { fail(); }
  if (!value || Object.keys(value).sort().join() !== 'dataDirectory,principalId,projectId,repositoryIdentity,repositoryRoot') fail();
  const { dataDirectory, principalId, projectId, repositoryIdentity, repositoryRoot } = value;
  if (!Object.values(value).every(v => typeof v === 'string') ||
      !githubRepository.test(repositoryIdentity) || /\/(?:\.|\.\.)$/.test(repositoryIdentity) ||
      !/^github:[1-9]\d{0,15}$/.test(principalId) || !Number.isSafeInteger(Number(principalId.slice(7))) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(projectId) ||
      dataDirectory !== path.resolve(directory) || repositoryRoot !== path.resolve(repositoryRoot) ||
      dataDirectory === repositoryRoot || dataDirectory.startsWith(repositoryRoot + path.sep)) fail();
  return Object.freeze({ dataDirectory, principalId, projectId, repositoryIdentity, repositoryRoot });
}

// An independent write-once pin survives lost registry fields. Commissioning
// is explicit, including upgrades. Normal restarts never recreate missing pins.
export async function checkInstallation(directory, projects, binding, commission = false) {
  const fail = () => { throw new OwnerBootstrapError('PROTECTED_INSTALLATION_CONFLICT', 409); };
  const file = path.join(directory, 'protected-installation.sha256');
  const protectedRows = projects.filter(p => Object.hasOwn(p, 'repositoryIdentity') ||
    (binding && (p.id === binding.projectId || p.repositoryPath === binding.repositoryRoot)));
  if (protectedRows.length > 1 || protectedRows.some(p => !binding ||
      p.id !== binding.projectId || p.repositoryPath !== binding.repositoryRoot ||
      p.repositoryIdentity !== binding.repositoryIdentity)) fail();
  if (binding && (await fs.realpath(directory) !== binding.dataDirectory ||
      await fs.realpath(binding.repositoryRoot) !== binding.repositoryRoot)) fail();
  const expected = binding && authorizationDigest(binding);
  if (binding && commission) {
    const handle = await fs.open(file, 'wx', 0o600).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (handle) {
      try { await handle.writeFile(expected); await handle.sync(); }
      finally { await handle.close(); }
      const parent = await fs.open(directory, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    }
  }
  const reader = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== 'ENOENT') fail(); });
  if (!reader) {
    if (binding) fail();
    return;
  }
  try {
    const stat = await reader.stat();
    if (!binding || !stat.isFile() || stat.nlink !== 1 || stat.size !== 64 ||
        (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()) ||
        await reader.readFile('utf8') !== expected) fail();
  } finally { await reader.close(); }
}
