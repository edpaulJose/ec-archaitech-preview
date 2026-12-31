import os from 'node:os';
import crypto from 'node:crypto';

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const githubSessions = new WeakSet();

export function githubPrincipalId(userId) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('GITHUB_USER_ID_INVALID');
  return `github:${userId}`;
}

// Server-only. Call after the authenticated GitHub user endpoint succeeds.
export function createGitHubSessionIdentity(userId, expiresAt) {
  const identity = Object.freeze({
    principalId: githubPrincipalId(userId),
    sessionIdentityDigest: crypto.randomBytes(32).toString('hex'),
    assurance: 'GITHUB_OAUTH_USER',
    expiresAt,
  });
  githubSessions.add(identity);
  return identity;
}

export function assertGitHubSessionIdentity(identity) {
  if (!githubSessions.has(identity) || !(Date.now() < identity.expiresAt)) {
    throw new Error('GITHUB_SESSION_REQUIRED');
  }
  return identity;
}

export function resolveLocalSessionIdentity({ sessionId = crypto.randomUUID(), platform = process.platform } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('SESSION_IDENTITY_INVALID');
  const user = os.userInfo();
  const identity = {
    schema: 'EC-ARCHAITECT-LOCAL-SESSION-IDENTITY-V1', sessionId,
    osUser: user.username, uid: typeof process.getuid === 'function' ? process.getuid() : null,
    platform, assurance: 'LOCAL_OS_SESSION',
  };
  return Object.freeze({ ...identity, identityDigest: digest(identity) });
}

export function assertSessionIdentity(identity) {
  if (!identity || identity.schema !== 'EC-ARCHAITECT-LOCAL-SESSION-IDENTITY-V1' ||
      typeof identity.sessionId !== 'string' || !identity.sessionId ||
      identity.assurance !== 'LOCAL_OS_SESSION' || identity.osUser !== os.userInfo().username ||
      identity.uid !== (typeof process.getuid === 'function' ? process.getuid() : null) ||
      identity.identityDigest !== digest({ schema: identity.schema, sessionId: identity.sessionId, osUser: identity.osUser, uid: identity.uid, platform: identity.platform, assurance: identity.assurance })) {
    throw new Error('SESSION_IDENTITY_MISMATCH');
  }
  return identity;
}
