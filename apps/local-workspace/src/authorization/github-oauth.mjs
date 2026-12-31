import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createGitHubSessionIdentity } from './human-identity.mjs';

export const GITHUB_CALLBACK_PATH = '/api/auth/github/callback';
// Pinned from GitHub's OAuth authorization-server metadata; never derived from callback input.
export const GITHUB_OAUTH_ISSUER = 'https://github.com/login/oauth';
const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const TOKEN = 'https://github.com/login/oauth/access_token';
const USER = 'https://api.github.com/user';
const LOGIN_MS = 5 * 60_000;
const SESSION_MS = 30 * 60_000;
const MAX_ENTRIES = 1024;
const DIAGNOSTIC_CAPACITY = 256;
const DIAGNOSTIC_TTL_MS = 15 * 60_000;
// Temporary A1 callback-shape investigation data: names only, held briefly in memory.
const CALLBACK_PARAMETER_DIAGNOSTIC_CAPACITY = 32;
const CALLBACK_PARAMETER_DIAGNOSTIC_TTL_MS = 5 * 60_000;
const CALLBACK_PARAMETER_NAME_LIMIT = 64;
const CALLBACK_PARAMETER_DISTINCT_LIMIT = 32;
const opaque = () => randomBytes(32).toString('base64url');
const sha256 = value => createHash('sha256').update(value).digest();
const cookieKey = value => /^[A-Za-z0-9_-]{43}$/.test(value ?? '') ? sha256(value).toString('hex') : null;

export class GitHubIdentityError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function sameOpaque(left, right) {
  return typeof left === 'string' && typeof right === 'string' &&
    timingSafeEqual(sha256(left), sha256(right));
}

function prune(entries) {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= Date.now()) entries.delete(key);
  }
}

async function githubJson(fetchImpl, endpoint, options) {
  try {
    const response = await fetchImpl(endpoint, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok || !response.body || response.redirected) throw new Error();
    let size = 0;
    const parts = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error();
      parts.push(chunk);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new GitHubIdentityError('GITHUB_AUTHENTICATION_FAILED', 401);
  }
}

export function createGitHubOAuth({ clientId, clientSecret, redirectUri, fetchImpl = fetch,
  onDiagnostic = event => process.stderr.write(`${JSON.stringify({ type: 'github_oauth_diagnostic', ...event })}\n`),
  now = Date.now }) {
  let callback;
  try { callback = new URL(redirectUri); } catch { throw new GitHubIdentityError('GITHUB_REDIRECT_CONFIGURATION_INVALID'); }
  // The workspace is a loopback HTTP server. Bind to a single literal host and port.
  if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' ||
      callback.pathname !== GITHUB_CALLBACK_PATH || callback.href !== redirectUri ||
      redirectUri !== callback.origin + GITHUB_CALLBACK_PATH) {
    throw new GitHubIdentityError('GITHUB_REDIRECT_CONFIGURATION_INVALID');
  }
  if (typeof clientId !== 'string' || !clientId.trim() || typeof clientSecret !== 'string' || !clientSecret.trim()) {
    throw new GitHubIdentityError('GITHUB_OAUTH_CONFIGURATION_INVALID');
  }
  const flows = new Map();
  const sessions = new Map();
  const diagnosticEvents = [];
  const callbackParameterEvents = new Map();

  function session(cookie) {
    prune(sessions);
    return sessions.get(cookieKey(cookie)) ?? null;
  }
  const diagnostic = (correlationId, stage, category, status = null, details = {}) => {
    const safe = { correlationId, stage, category, status };
    for (const key of ['flowExists', 'expired', 'statePresent', 'codePresent', 'flowCookiePresent',
      'stateDuplicate', 'codeDuplicate', 'unexpectedParameterPresent', 'providerErrorPresent', 'issPresent', 'issuerMatch']) {
      if (typeof details[key] === 'boolean') safe[key] = details[key];
    }
    if (Number.isSafeInteger(details.issCount) && details.issCount >= 0) safe.issCount = details.issCount;
    if (Number.isSafeInteger(details.remainingMs) && details.remainingMs >= 0) safe.remainingMs = details.remainingMs;
    const event = Object.freeze({ ...safe, timestamp: new Date(now()).toISOString() });
    diagnosticEvents.push(event);
    while (diagnosticEvents.length > DIAGNOSTIC_CAPACITY) diagnosticEvents.shift();
    onDiagnostic(event);
  };
  const pruneCallbackParameterEvents = () => {
    for (const [correlationId, event] of callbackParameterEvents) {
      if (event.expiresAt <= now()) callbackParameterEvents.delete(correlationId);
    }
    while (callbackParameterEvents.size > CALLBACK_PARAMETER_DIAGNOSTIC_CAPACITY) {
      callbackParameterEvents.delete(callbackParameterEvents.keys().next().value);
    }
  };
  const pruneFlows = () => {
    for (const [key, flow] of flows) {
      if (flow.expiresAt <= now()) {
        diagnostic(flow.correlationId, 'flow_expiry', 'expired', 400, { flowExists: true, expired: true });
        flows.delete(key);
      }
    }
  };

  return Object.freeze({
    origin: callback.origin,
    host: callback.host,
    redirectUri,
    session,
    recordDiagnostic(correlationId, stage, category, status = null, details = {}) {
      diagnostic(correlationId, stage, category, status, details);
    },
    diagnosticEvents(correlationId) {
      const retained = diagnosticEvents.filter(event => event.correlationId === correlationId &&
        now() - Date.parse(event.timestamp) <= DIAGNOSTIC_TTL_MS);
      if (!retained.length) return Object.freeze({ available: false, reason: 'UNKNOWN_OR_EXPIRED' });
      const safeEvents = retained.map(event => Object.freeze({
        correlationId: event.correlationId,
        timestamp: event.timestamp,
        stage: event.stage,
        outcomeCategory: event.category,
        httpStatus: event.status,
        ...(typeof event.flowExists === 'boolean' ? { flowExists: event.flowExists } : {}),
        ...(typeof event.expired === 'boolean' ? { expired: event.expired } : {}),
        ...(typeof event.statePresent === 'boolean' ? { statePresent: event.statePresent } : {}),
        ...(typeof event.codePresent === 'boolean' ? { codePresent: event.codePresent } : {}),
        ...(typeof event.flowCookiePresent === 'boolean' ? { flowCookiePresent: event.flowCookiePresent } : {}),
        ...(typeof event.stateDuplicate === 'boolean' ? { stateDuplicate: event.stateDuplicate } : {}),
        ...(typeof event.codeDuplicate === 'boolean' ? { codeDuplicate: event.codeDuplicate } : {}),
        ...(typeof event.unexpectedParameterPresent === 'boolean' ? { unexpectedParameterPresent: event.unexpectedParameterPresent } : {}),
        ...(typeof event.providerErrorPresent === 'boolean' ? { providerErrorPresent: event.providerErrorPresent } : {}),
        ...(typeof event.issPresent === 'boolean' ? { issPresent: event.issPresent } : {}),
        ...(Number.isSafeInteger(event.issCount) ? { issCount: event.issCount } : {}),
        ...(typeof event.issuerMatch === 'boolean' ? { issuerMatch: event.issuerMatch } : {}),
      }));
      return Object.freeze({ available: true, events: Object.freeze(safeEvents) });
    },
    recordCallbackParameterNames(correlationId, names, source) {
      if (typeof correlationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(correlationId) ||
          !Array.isArray(names) || !['synthetic_test', 'browser_navigation_indicated', 'nonbrowser_loopback'].includes(source)) return;
      pruneCallbackParameterEvents();
      const counts = new Map();
      let omittedDistinctNames = 0;
      for (const rawName of names) {
        if (typeof rawName !== 'string') continue;
        const name = rawName.length <= CALLBACK_PARAMETER_NAME_LIMIT ? rawName : `${rawName.slice(0, CALLBACK_PARAMETER_NAME_LIMIT)}…`;
        if (!counts.has(name) && counts.size >= CALLBACK_PARAMETER_DISTINCT_LIMIT) {
          omittedDistinctNames += 1;
          continue;
        }
        counts.set(name, Math.min(255, (counts.get(name) ?? 0) + 1));
      }
      const event = Object.freeze({
        correlationId,
        timestamp: new Date(now()).toISOString(),
        source,
        browserNavigationIndicated: source === 'browser_navigation_indicated',
        parameterNames: Object.freeze([...counts].map(([name, count]) => Object.freeze({ name, count }))),
        omittedDistinctNames,
        expiresAt: now() + CALLBACK_PARAMETER_DIAGNOSTIC_TTL_MS,
      });
      callbackParameterEvents.delete(correlationId);
      callbackParameterEvents.set(correlationId, event);
      pruneCallbackParameterEvents();
    },
    callbackParameterDiagnostics(correlationId) {
      pruneCallbackParameterEvents();
      const event = callbackParameterEvents.get(correlationId);
      if (!event) return Object.freeze({ available: false, reason: 'UNKNOWN_OR_EXPIRED' });
      return Object.freeze({ available: true, correlationId: event.correlationId, timestamp: event.timestamp,
        source: event.source, browserNavigationIndicated: event.browserNavigationIndicated,
        parameterNames: event.parameterNames, omittedDistinctNames: event.omittedDistinctNames });
    },
    diagnose(flowCookie) {
      const flow = flows.get(cookieKey(flowCookie));
      return flow ? Object.freeze({ correlationId: flow.correlationId, exists: true,
        expired: flow.expiresAt <= now(), claimed: flow.claimed === true,
        remainingMs: Math.max(0, flow.expiresAt - now()) })
        : Object.freeze({ exists: false, expired: null, claimed: null, remainingMs: 0 });
    },
    clearSession(cookie, flowCookie) {
      sessions.delete(cookieKey(cookie));
      flows.delete(cookieKey(flowCookie));
    },
    start(flowCookie, sessionCookie) {
      pruneFlows();
      flows.delete(cookieKey(flowCookie));
      if (flows.size >= MAX_ENTRIES) throw new GitHubIdentityError('GITHUB_OAUTH_BUSY', 429);
      const state = opaque();
      const verifier = opaque();
      const cookie = opaque();
      const correlationId = randomUUID();
      const previous = session(sessionCookie);
      const priorKey = previous ? cookieKey(sessionCookie) : null;
      flows.set(cookieKey(cookie), { state, verifier, priorKey, expiresAt: now() + LOGIN_MS, correlationId });
      diagnostic(correlationId, 'authentication_attempt', 'started');
      const url = new URL(AUTHORIZE);
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, scope: '', state,
        code_challenge: sha256(verifier).toString('base64url'), code_challenge_method: 'S256',
        prompt: 'select_account', allow_signup: 'false',
      });
      return { authorizationUrl: url.href, cookie, maxAge: LOGIN_MS / 1000 };
    },
    finishProviderError({ flowCookie, callbackUri, state, correlationId: requestCorrelationId, errorCategory }) {
      const key = cookieKey(flowCookie);
      const flow = flows.get(key);
      const correlationId = flow?.correlationId ?? requestCorrelationId ?? randomUUID();
      const reject = (stage, category, status = 400, details = {}) => {
        diagnostic(correlationId, stage, category, status, details);
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      };
      if (callbackUri !== redirectUri) reject('redirect_uri_matching', 'mismatch');
      diagnostic(correlationId, 'redirect_uri_matching', 'matched', null);
      if (!flowCookie) reject('flow_cookie_presence', 'missing', 400, { flowExists: false });
      diagnostic(correlationId, 'flow_cookie_presence', 'present', null);
      if (!flow || flow.claimed) reject('flow_record_lookup', flow ? 'already_claimed' : 'unknown', 400, { flowExists: Boolean(flow) });
      if (flow.expiresAt <= now()) {
        flows.delete(key);
        reject('flow_expiry', 'expired', 400, { flowExists: true, expired: true });
      }
      pruneFlows();
      if (typeof state !== 'string' || !state || !sameOpaque(state, flow.state)) {
        reject('state_validation', typeof state === 'string' && state ? 'mismatch' : 'missing', 400,
          { flowExists: true, expired: false, statePresent: typeof state === 'string' && Boolean(state) });
      }
      diagnostic(correlationId, 'state_validation', 'matched', null);
      flow.claimed = true;
      if (flows.get(key) !== flow || flow.expiresAt <= now()) {
        flows.delete(key);
        reject('flow_expiry', 'expired_during_callback', 400, { flowExists: true, expired: true });
      }
      flows.delete(key);
      const safeCategory = ['access_denied', 'redirect_uri_mismatch'].includes(errorCategory) ? errorCategory : 'provider_error';
      diagnostic(correlationId, 'provider_authorization_result', safeCategory, 400, { flowExists: true, expired: false });
      throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
    },
    async finish({ flowCookie, sessionCookie, callbackUri, state, code, correlationId: requestCorrelationId }) {
      const key = cookieKey(flowCookie);
      const flow = flows.get(key);
      const correlationId = flow?.correlationId ?? requestCorrelationId ?? randomUUID();
      if (callbackUri !== redirectUri) {
        diagnostic(correlationId, 'redirect_uri_matching', 'mismatch', 400, { flowExists: Boolean(flow) });
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      diagnostic(correlationId, 'redirect_uri_matching', 'matched', null);
      if (!flowCookie) {
        diagnostic(correlationId, 'flow_cookie_presence', 'missing', 400, { flowExists: false });
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      diagnostic(correlationId, 'flow_cookie_presence', 'present', null);
      if (!flow || flow.claimed) {
        diagnostic(correlationId, 'flow_record_lookup', flow ? 'already_claimed' : 'unknown', 400, { flowExists: Boolean(flow) });
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      if (flow.expiresAt <= now()) {
        diagnostic(correlationId, 'flow_record_lookup', 'found', null, { flowExists: true, expired: true });
        diagnostic(correlationId, 'flow_expiry', 'expired', 400, { flowExists: true, expired: true });
        flows.delete(key);
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      pruneFlows();
      diagnostic(correlationId, 'flow_record_lookup', 'found', null, { flowExists: true, expired: false });
      diagnostic(correlationId, 'callback_parameter_validation', state ? 'valid_candidate' : 'state_missing', null,
        { codePresent: typeof code === 'string' && code.length > 0, statePresent: typeof state === 'string' && state.length > 0 });
      if (!code || !/^[A-Za-z0-9._~-]{1,512}$/.test(code)) {
        diagnostic(correlationId, 'authorization_code_validation', 'missing_or_invalid', 400);
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      diagnostic(correlationId, 'authorization_code_validation', 'present_and_well_formed', null);
      if (typeof state !== 'string' || !state) {
        diagnostic(correlationId, 'state_validation', 'missing', 400);
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      if (!sameOpaque(state, flow.state)) {
        diagnostic(correlationId, 'state_validation', 'mismatch', 400, { flowExists: true, expired: flow.expiresAt <= now() });
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      diagnostic(correlationId, 'state_validation', 'matched', null);
      if (flow.expiresAt <= now()) {
        diagnostic(correlationId, 'flow_expiry', 'expired', 400, { flowExists: true, expired: true });
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      diagnostic(correlationId, 'flow_expiry', 'valid', null, { flowExists: true, expired: false });
      if (typeof flow.verifier !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(flow.verifier)) {
        diagnostic(correlationId, 'pkce_verifier_retrieval', 'missing_or_invalid', 400);
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      diagnostic(correlationId, 'pkce_verifier_retrieval', 'available', null);
      // Claim the state before the first await. Retries require a new login.
      flow.claimed = true;
      const prior = session(sessionCookie);
      const priorKey = prior ? cookieKey(sessionCookie) : null;
      if (priorKey !== flow.priorKey || typeof code !== 'string' || !/^[A-Za-z0-9._~-]{1,512}$/.test(code)) {
        diagnostic(correlationId, 'session_binding', 'mismatch', 400);
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      let token;
      try { token = await githubJson(fetchImpl, TOKEN, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
          code, code_verifier: flow.verifier,
        }),
      }); } catch (error) {
        diagnostic(correlationId, 'token_exchange', error instanceof GitHubIdentityError ? 'provider_or_transport_error' : 'failed', 401);
        throw error;
      }
      diagnostic(correlationId, 'token_exchange', 'completed', null);
      if (token?.scope !== '' || typeof token?.access_token !== 'string' ||
          !/^[A-Za-z0-9_-]{1,1024}$/.test(token.access_token) ||
          typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer') {
        diagnostic(correlationId, 'token_response_validation', 'invalid', 401);
        throw new GitHubIdentityError('GITHUB_TOKEN_INVALID', 401);
      }
      diagnostic(correlationId, 'token_response_validation', 'valid', null);
      let user;
      try { user = await githubJson(fetchImpl, USER, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token.access_token}` },
      }); } catch (error) {
        diagnostic(correlationId, 'authenticated_user_verification', 'provider_or_transport_error', 401);
        throw error;
      }
      if (user?.type !== 'User' || !Number.isSafeInteger(user.id) || user.id <= 0) {
        diagnostic(correlationId, 'authenticated_user_verification', 'invalid_identity', 401);
        throw new GitHubIdentityError('GITHUB_USER_ID_INVALID', 401);
      }
      diagnostic(correlationId, 'authenticated_user_verification', 'verified_user', null);
      const expiresAt = now() + SESSION_MS;
      if (Number.isSafeInteger(token.expires_in) && token.expires_in <= 0) {
        diagnostic(correlationId, 'token_response_validation', 'invalid_expiry', 401);
        throw new GitHubIdentityError('GITHUB_TOKEN_INVALID', 401);
      }
      const sessionExpiry = Number.isSafeInteger(token.expires_in) && token.expires_in < SESSION_MS / 1000
        ? now() + token.expires_in * 1000 : expiresAt;
      const identity = createGitHubSessionIdentity(user.id, sessionExpiry);
      if (flows.get(key) !== flow || flow.expiresAt <= now()) {
        diagnostic(correlationId, 'flow_expiry', 'expired_during_exchange', 400, { flowExists: true, expired: true });
        flows.delete(key);
        throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
      }
      flows.delete(key);
      if (prior && (sessions.get(priorKey) !== prior || prior.identity.expiresAt <= Date.now() ||
          prior.identity.principalId !== identity.principalId)) {
        diagnostic(correlationId, 'session_establishment', 'existing_session_mismatch', 409);
        throw new GitHubIdentityError('GITHUB_ACCOUNT_CHANGED', 409);
      }
      prune(sessions);
      if (!prior && sessions.size >= MAX_ENTRIES) throw new GitHubIdentityError('GITHUB_OAUTH_BUSY', 429);
      sessions.delete(priorKey);
      const cookie = opaque();
      sessions.set(cookieKey(cookie), Object.freeze({ identity, csrf: opaque(), expiresAt: identity.expiresAt }));
      diagnostic(correlationId, 'session_establishment', 'established', 200);
      return { cookie, maxAge: Math.floor((identity.expiresAt - Date.now()) / 1000) };
    },
  });
}
