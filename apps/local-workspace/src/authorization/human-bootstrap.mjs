import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { decodeSigningPublicKey, verifyHumanSignature } from './human-signing-adapter.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = /^[0-9a-f]{64}$/;
const DOMAIN = 'EC-ARCHAITECT-HUMAN-INTENT-V1\n';
const LIFETIME_MS = 5 * 60 * 1000;
const KEY_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

function check(condition, code = 'IDENTITY_BOOTSTRAP_INVALID') {
  if (!condition) throw new Error(code);
}

function requireFields(value, fields) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)));
}

const isUuid = value => typeof value === 'string' && UUID.test(value);
const isHash = value => typeof value === 'string' && HEX.test(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function bootstrapIntent(installationId, challenge) {
  const { candidate, ceremonyId, challengeId, nonce, issuedAt, expiresAt, authorizationDigest } = challenge;
  // All values are validated scalars. Sorted keys and domain separation bind the
  // exact bytes shown by the native helper to the verified enrollment record.
  const fields = {
    authorizationDigest, ceremonyId, challengeId, expiresAt, fingerprint: candidate.fingerprint,
    installationId, issuedAt, keyId: candidate.keyId, nonce, operation: 'BOOTSTRAP',
    role: 'INSTALLATION_ENROLLMENT_AND_REGISTRATION', subjectId: candidate.subjectId,
  };
  return Buffer.from(DOMAIN + JSON.stringify(Object.fromEntries(Object.entries(fields).sort())));
}

function validateCandidate(candidate, at) {
  requireFields(candidate, ['subjectId', 'keyId', 'publicKeySpki', 'fingerprint', 'keyExpiresAt']);
  const end = Date.parse(candidate.keyExpiresAt);
  const now = Date.parse(at);
  check(isUuid(candidate.subjectId) && isUuid(candidate.keyId) && isHash(candidate.fingerprint) &&
    Number.isFinite(end) && new Date(end).toISOString() === candidate.keyExpiresAt &&
    end > now && end - now <= KEY_LIFETIME_MS);
  decodeSigningPublicKey(candidate.publicKeySpki, candidate.fingerprint);
}

function beginTransition({ binding, state, event }) {
  check(state?.bootstrapState !== 'CLOSED', 'IDENTITY_BOOTSTRAP_CLOSED');
  const payload = event.payload;
  requireFields(payload, ['candidate', 'ceremonyId', 'challengeId', 'nonce', 'issuedAt', 'expiresAt', 'authorizationDigest']);
  validateCandidate(payload.candidate, event.recordedAt);
  const issued = Date.parse(payload.issuedAt);
  const expires = Date.parse(payload.expiresAt);
  const persisted = Date.parse(event.recordedAt);
  check(binding.kind === 'host' && !binding.installationId.startsWith('TEST_ONLY') &&
    isUuid(payload.ceremonyId) && isUuid(payload.challengeId) && isHash(payload.nonce) &&
    isHash(payload.authorizationDigest) && Number.isFinite(issued) && Number.isFinite(expires) &&
    new Date(issued).toISOString() === payload.issuedAt && new Date(expires).toISOString() === payload.expiresAt &&
    issued <= persisted && persisted < expires && expires - issued === LIFETIME_MS);
  if (state) {
    check(state.bootstrapState === 'PENDING' && persisted >= Date.parse(state.challenge.expiresAt) &&
      state.challenge.ceremonyId !== payload.ceremonyId, 'IDENTITY_BOOTSTRAP_PENDING');
  }
  return { bootstrapState: 'PENDING', challenge: payload };
}

function closeTransition({ binding, state, event }) {
  check(state?.bootstrapState === 'PENDING', 'IDENTITY_BOOTSTRAP_NOT_PENDING');
  const payload = event.payload;
  requireFields(payload, ['challengeId', 'signature', 'intentDigest']);
  const challenge = state.challenge;
  check(payload.challengeId === challenge.challengeId && Date.parse(event.recordedAt) < Date.parse(challenge.expiresAt),
    'IDENTITY_BOOTSTRAP_CHALLENGE_INVALID');
  const bytes = bootstrapIntent(binding.installationId, challenge);
  check(payload.intentDigest === digest(bytes) && verifyHumanSignature(bytes, payload.signature, challenge.candidate),
    'IDENTITY_BOOTSTRAP_SIGNATURE_INVALID');
  validateCandidate(challenge.candidate, event.recordedAt);
  return {
    bootstrapState: 'CLOSED',
    enrollment: {
      ...challenge.candidate, enrolledAt: event.recordedAt,
      assurance: 'LOCAL_WITNESSED_ACCOUNT_KEY', registrationEligible: true,
    },
    consumedChallengeId: challenge.challengeId,
  };
}

export const bootstrapOperations = Object.freeze({
  'bootstrap-begin': Object.freeze({ kind: 'host', terminal: false, transition: beginTransition }),
  'bootstrap-close': Object.freeze({ kind: 'host', terminal: false, transition: closeTransition }),
});

/**
 * Local maintenance seam. The verifier must be supplied by trusted maintenance
 * code and check the exact commissioning approval and witnessed key enrollment.
 * There is deliberately no default verifier or HTTP route.
 */
export class HumanBootstrap {
  #repository;
  #binding;
  #verifyCeremony;

  constructor({ repository, installationId, verifyCeremony }) {
    check(typeof verifyCeremony === 'function' && isUuid(installationId), 'IDENTITY_BOOTSTRAP_AUTHORITY_REQUIRED');
    this.#repository = repository;
    this.#binding = { kind: 'host', installationId };
    this.#verifyCeremony = verifyCeremony;
  }

  async commission(authorizationDigest) {
    check(isHash(authorizationDigest));
    return this.#repository.initialize(this.#binding, ({ binding }) =>
      this.#verifyCeremony({ operation: 'commission', binding, authorizationDigest }));
  }

  async begin({ candidate, ceremonyId, authorizationDigest }) {
    check(isUuid(ceremonyId) && isHash(authorizationDigest));
    const pinnedCandidate = Object.freeze({ ...candidate });
    const result = await this.#repository.transact(this.#binding, async ({ current }) => {
      check(current.state?.bootstrapState !== 'CLOSED', 'IDENTITY_BOOTSTRAP_CLOSED');
      const authorized = await this.#verifyCeremony({
        operation: 'begin', binding: current.binding, authorizationDigest, candidate: pinnedCandidate, ceremonyId,
      });
      check(authorized === true, 'IDENTITY_BOOTSTRAP_AUTHORITY_REQUIRED');
      const now = Date.now();
      return {
        requestId: ceremonyId, expectedSequence: current.sequence, type: 'bootstrap-begin',
        payload: {
          candidate: pinnedCandidate, ceremonyId, challengeId: randomUUID(), nonce: randomBytes(32).toString('hex'),
          authorizationDigest, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + LIFETIME_MS).toISOString(),
        },
      };
    });
    const challenge = result.view.state.challenge;
    return { challenge, intent: bootstrapIntent(this.#binding.installationId, challenge) };
  }

  async complete({ requestId, challengeId, signature, expectedSequence }) {
    check(isUuid(requestId) && isUuid(challengeId) && typeof signature === 'string');
    return this.#repository.transact(this.#binding, async ({ current }) => {
      const prior = current.events.find(event => event.command.requestId === requestId);
      const challenge = current.state?.challenge ??
        current.events.find(event => event.command.type === 'bootstrap-begin' &&
          event.command.payload.challengeId === challengeId)?.command.payload;
      check(challenge?.challengeId === challengeId, 'IDENTITY_BOOTSTRAP_CHALLENGE_INVALID');
      check(verifyHumanSignature(bootstrapIntent(this.#binding.installationId, challenge), signature, challenge.candidate),
        'IDENTITY_BOOTSTRAP_SIGNATURE_INVALID');
      if (!prior) {
        const authorized = await this.#verifyCeremony({
          operation: 'complete', binding: current.binding, authorizationDigest: challenge.authorizationDigest,
          candidate: challenge.candidate, ceremonyId: challenge.ceremonyId,
        });
        check(authorized === true, 'IDENTITY_BOOTSTRAP_AUTHORITY_REQUIRED');
      }
      return {
        requestId, expectedSequence, type: 'bootstrap-close',
        payload: { challengeId, signature, intentDigest: digest(bootstrapIntent(this.#binding.installationId, challenge)) },
      };
    });
  }
}
