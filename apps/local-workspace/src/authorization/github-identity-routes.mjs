import { PROTECTED_VERIFICATION_CAPABILITY } from '../protected-verification.mjs';
import { validateCompletionChoice } from './authorization-validator.mjs';
import { randomUUID } from 'node:crypto';
import { createGitHubOAuth, GITHUB_CALLBACK_PATH, GITHUB_OAUTH_ISSUER, GitHubIdentityError, sameOpaque } from './github-oauth.mjs';
import { GrantConfirmation } from './grant-confirmation.mjs';
import { exactFields, GrantConfirmationError } from './grant-intent.mjs';
import { TrustedContextError } from './trusted-context.mjs';
import { completionDecisionRetry, approveGitHubOwnerPlan, requirementsConfirmationEvent, requirementsDeferralEvent, developmentWorkspaceEnrollmentEvent } from './approval-lifecycle.mjs';
import { PlanApprovalError } from '../engineering-plan-approval.mjs';
import { OwnerBootstrapError } from './owner-bootstrap.mjs';
import { resolveGitHubProjectApprover } from './trusted-context.mjs';
import { RequirementsError } from '../requirements-registry.mjs';
import { captureDevelopmentWorkspaceSnapshot } from '../development-workspace-enrollment.mjs';

const SESSION_COOKIE = 'ec_github_session';
const FLOW_COOKIE = 'ec_github_oauth';
const routePrefix = '/api/auth/github/';
const confirmationRoute = /^\/api\/projects\/([a-zA-Z0-9_-]{1,128})\/grant-confirmation\/(challenge|confirm)$/;
const githubApprovalRoute = /^\/api\/projects\/([a-zA-Z0-9_-]{1,128})\/engineering-plans\/([a-zA-Z0-9_-]{1,128})\/github-approval$/;
const ownerBootstrapRoute = /^\/api\/projects\/([a-zA-Z0-9_-]{1,128})\/owner-bootstrap\/(challenge|confirm)$/;
const requirementsConfirmRoute = /^\/api\/projects\/([a-zA-Z0-9_-]{1,128})\/guided-discovery\/([a-zA-Z0-9_-]{1,128})\/confirm-github$/;
const initiativeTransitionRoute = /^\/api\/projects\/([a-zA-Z0-9_-]{1,128})\/requirements-initiatives\/core-sdlc\/transition-github$/;
const completionRoute = /^\/api\/projects\/([a-zA-Z0-9_-]{1,128})\/(external-task|delivery)-decisions\/confirm-github$/;
const workspaceRoute = /^\/api\/projects\/([a-zA-Z0-9_-]{1,128})\/development-workspaces\/(preview-github|enroll-github)$/;
const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

function readCookie(header, name) {
  const values = (header ?? '').split(';').map(entry => entry.trim())
    .filter(entry => entry.startsWith(name + '='));
  if (values.length > 1) throw new GitHubIdentityError('GITHUB_COOKIE_INVALID');
  return values[0]?.slice(name.length + 1);
}

function redirect(response, location) {
  response.writeHead(303, { location, 'cache-control': 'no-store' });
  response.end();
}

function hasOnlyOptionalUtmSource(url) {
  const keys = [...url.searchParams.keys()];
  return keys.every(key => key === 'utm_source') && url.searchParams.getAll('utm_source').length <= 1;
}

export function createGitHubIdentityRoutes({ configuration, projectContext, readJson, sendJson }) {
  const oauth = configuration ? createGitHubOAuth(configuration) : null;

  return async function handleGitHubIdentity(request, response, url) {
    const projectRoute = url.pathname.match(confirmationRoute);
    const bootstrapRoute = url.pathname.match(ownerBootstrapRoute);
    const approvalRoute = url.pathname.match(githubApprovalRoute);
    const requirementsRoute = url.pathname.match(requirementsConfirmRoute);
    const initiativeRoute = url.pathname.match(initiativeTransitionRoute);
    const completion = url.pathname.match(completionRoute);
    const enrollmentRoute = url.pathname.match(workspaceRoute);
    if (!url.pathname.startsWith(routePrefix) && !projectRoute && !bootstrapRoute && !approvalRoute && !requirementsRoute && !initiativeRoute && !enrollmentRoute && !completion) return false;
    if (approvalRoute || completion) response.setHeader('cache-control', 'no-store');
    let callbackDiagnosticId = null;
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    try {
      if (!oauth) throw new GitHubIdentityError('GITHUB_OAUTH_UNAVAILABLE', 503);
      const [rawPath] = (request.url ?? '').split('?');
      if (request.headers.host !== oauth.host || rawPath !== url.pathname ||
          !['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) {
        throw new GitHubIdentityError('GITHUB_REQUEST_TARGET_INVALID', 403);
      }
      if (request.method === 'POST' && request.headers.origin !== oauth.origin) {
        throw new GitHubIdentityError('GITHUB_CSRF_REJECTED', 403);
      }
      const sessionCookie = readCookie(request.headers.cookie, SESSION_COOKIE);
      const flowCookie = readCookie(request.headers.cookie, FLOW_COOKIE);

      const browserStart = request.method === 'GET' && url.pathname === routePrefix + 'start' &&
        [...url.searchParams.keys()].every(key => key === 'utm_source');
      const apiStart = request.method === 'POST' && url.pathname === routePrefix + 'start' && !url.search;
      if (browserStart || apiStart) {
        const flow = oauth.start(flowCookie, sessionCookie);
        response.setHeader('set-cookie', cookie(FLOW_COOKIE, flow.cookie, flow.maxAge));
        if (browserStart) redirect(response, flow.authorizationUrl);
        else sendJson(response, 200, { authorizationUrl: flow.authorizationUrl });
        return true;
      }

      if (request.method === 'GET' && url.pathname === GITHUB_CALLBACK_PATH) {
        const flowStatus = oauth.diagnose(flowCookie);
        const correlationId = flowStatus.correlationId ?? randomUUID();
        callbackDiagnosticId = correlationId;
        const state = url.searchParams.getAll('state');
        const code = url.searchParams.getAll('code');
        const issuers = url.searchParams.getAll('iss');
        const providerErrors = url.searchParams.getAll('error');
        const errorDescriptions = url.searchParams.getAll('error_description');
        const errorUris = url.searchParams.getAll('error_uri');
        const queryKeys = [...url.searchParams.keys()];
        const fetchMode = request.headers['sec-fetch-mode'];
        const fetchDestination = request.headers['sec-fetch-dest'];
        const source = configuration.diagnosticSource === 'synthetic_test' ? 'synthetic_test' :
          fetchMode === 'navigate' && fetchDestination === 'document'
            ? 'browser_navigation_indicated' : 'nonbrowser_loopback';
        oauth.recordCallbackParameterNames(correlationId, queryKeys, source);
        const statePresent = state.some(value => Boolean(value));
        const codePresent = code.some(value => Boolean(value));
        const stateDuplicate = state.length > 1;
        const codeDuplicate = code.length > 1;
        const providerErrorPresent = providerErrors.length > 0 || errorDescriptions.length > 0 || errorUris.length > 0;
        const denialUnexpectedParameter = queryKeys.some(key => !['state', 'error', 'error_description', 'error_uri', 'iss'].includes(key));
        const successUnexpectedParameterIncludingIssuer = queryKeys.some(key => !['state', 'code', 'iss'].includes(key));
        const issuerMatch = issuers.length === 1 && issuers[0] === GITHUB_OAUTH_ISSUER;
        const issuerValid = issuers.length === 0 || issuerMatch;
        const issuerOutcome = issuers.length === 0 ? 'absent' : issuers.length > 1 ? 'duplicate' :
          issuers[0] === '' ? 'empty' : issuerMatch ? 'matched' : 'mismatch';
        const errorMetadataValid = errorDescriptions.length <= 1 && errorUris.length <= 1 &&
          errorDescriptions.every(value => value.length > 0 && value.length <= 2048) &&
          errorUris.every(value => value.length > 0 && value.length <= 2048);
        const denialShapeValid = state.length === 1 && statePresent && code.length === 0 && issuerValid &&
          providerErrors.length === 1 && Boolean(providerErrors[0]) && providerErrors[0].length <= 128 &&
          errorMetadataValid && !denialUnexpectedParameter;
        const unexpectedParameterPresent = providerErrorPresent ? denialUnexpectedParameter : successUnexpectedParameterIncludingIssuer;
        const shapeValid = state.length === 1 && statePresent && code.length === 1 && codePresent && issuerValid && !unexpectedParameterPresent;
        const shapeDetails = { statePresent, codePresent, stateDuplicate, codeDuplicate, unexpectedParameterPresent,
          providerErrorPresent, flowCookiePresent: Boolean(flowCookie), flowExists: flowStatus.exists,
          issPresent: issuers.length > 0, issCount: issuers.length, ...(issuers.length ? { issuerMatch } : {}) };
        oauth.recordDiagnostic(correlationId, 'issuer_parameter_validation', issuerOutcome,
          issuerValid ? null : 400, shapeDetails);
        oauth.recordDiagnostic(correlationId, 'flow_cookie_presence', flowCookie ? 'present' : 'missing',
          flowCookie ? null : 400, shapeDetails);
        if (!codePresent) oauth.recordDiagnostic(correlationId, 'authorization_code_presence', 'missing', 400, shapeDetails);
        else if (codeDuplicate) oauth.recordDiagnostic(correlationId, 'authorization_code_presence', 'duplicate', 400, shapeDetails);
        else oauth.recordDiagnostic(correlationId, 'authorization_code_presence', 'present', null, shapeDetails);
        if (!statePresent) oauth.recordDiagnostic(correlationId, 'state_parameter_presence', 'missing', 400, shapeDetails);
        else if (stateDuplicate) oauth.recordDiagnostic(correlationId, 'state_parameter_presence', 'duplicate', 400, shapeDetails);
        else oauth.recordDiagnostic(correlationId, 'state_parameter_presence', 'present', null, shapeDetails);
        if (unexpectedParameterPresent) {
          oauth.recordDiagnostic(correlationId, 'callback_parameter_validation', 'unexpected_parameter_present', 400, shapeDetails);
        }
        if (providerErrorPresent) {
          if (denialShapeValid) {
            oauth.recordDiagnostic(correlationId, 'callback_parameter_validation', 'provider_error_shape_valid', null, shapeDetails);
            const category = providerErrors[0] === 'access_denied' ? 'access_denied' :
              providerErrors[0] === 'redirect_uri_mismatch' ? 'redirect_uri_mismatch' : 'provider_error';
            await oauth.finishProviderError({ flowCookie, callbackUri: oauth.origin + rawPath,
              state: state[0], correlationId, errorCategory: category });
          }
          oauth.recordDiagnostic(correlationId, 'callback_parameter_validation',
            codePresent ? 'provider_error_conflicts_with_code' : 'invalid_provider_error_shape', 400, shapeDetails);
          throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
        }
        if (!shapeValid) {
          oauth.recordDiagnostic(correlationId, 'callback_parameter_validation', 'invalid_shape', 400, shapeDetails);
          throw new GitHubIdentityError('GITHUB_OAUTH_CALLBACK_INVALID');
        }
        oauth.recordDiagnostic(correlationId, 'callback_parameter_validation', 'valid_shape', null,
          shapeDetails);
        const login = await oauth.finish({
          flowCookie, sessionCookie, state: state[0], code: code[0], callbackUri: oauth.origin + rawPath, correlationId,
        });
        response.setHeader('x-ec-oauth-diagnostic-id', correlationId);
        response.setHeader('set-cookie', [cookie(FLOW_COOKIE, '', 0), cookie(SESSION_COOKIE, login.cookie, login.maxAge)]);
        redirect(response, routePrefix + 'session');
        return true;
      }

      if (request.method === 'GET' && url.pathname === routePrefix + 'diagnostics/events') {
        const ids = url.searchParams.getAll('correlationId');
        if (ids.length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ids[0]) ||
            [...url.searchParams.keys()].some(key => key !== 'correlationId')) {
          response.setHeader('cache-control', 'no-store');
          sendJson(response, 400, { available: false, reason: 'INVALID_DIAGNOSTIC_REFERENCE' });
          return true;
        }
        response.setHeader('cache-control', 'no-store');
        sendJson(response, 200, oauth.diagnosticEvents(ids[0]));
        return true;
      }

      if (request.method === 'GET' && url.pathname === routePrefix + 'diagnostics/callback-parameters') {
        const ids = url.searchParams.getAll('correlationId');
        if (ids.length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ids[0]) ||
            [...url.searchParams.keys()].some(key => key !== 'correlationId')) {
          response.setHeader('cache-control', 'no-store');
          sendJson(response, 400, { available: false, reason: 'INVALID_DIAGNOSTIC_REFERENCE' });
          return true;
        }
        response.setHeader('cache-control', 'no-store');
        sendJson(response, 200, oauth.callbackParameterDiagnostics(ids[0]));
        return true;
      }

      if (request.method === 'GET' && url.pathname === routePrefix + 'diagnostics' && !url.search) {
        sendJson(response, 200, { flow: oauth.diagnose(flowCookie) });
        return true;
      }

      const session = oauth.session(sessionCookie);
      if (request.method === 'GET' && url.pathname === routePrefix + 'session' && hasOnlyOptionalUtmSource(url)) {
        sendJson(response, 200, session ? { authenticated: true, principalId: session.identity.principalId,
          assurance: session.identity.assurance, expiresAt: new Date(session.identity.expiresAt).toISOString(), csrf: session.csrf }
          : { authenticated: false });
        return true;
      }

      if (request.method === 'POST' && !url.search && (projectRoute || bootstrapRoute || approvalRoute || requirementsRoute || initiativeRoute || enrollmentRoute || completion || url.pathname === routePrefix + 'logout')) {
        if (!session) throw new GitHubIdentityError('GITHUB_SESSION_REQUIRED', 401);
        if (!sameOpaque(request.headers['x-ec-csrf'], session.csrf)) throw new GitHubIdentityError('GITHUB_CSRF_REJECTED', 403);
        if (url.pathname === routePrefix + 'logout') {
          oauth.clearSession(sessionCookie, flowCookie);
          response.setHeader('set-cookie', [cookie(SESSION_COOKIE, '', 0), cookie(FLOW_COOKIE, '', 0)]);
          sendJson(response, 200, { authenticated: false });
          return true;
        }
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          throw new GitHubIdentityError('GITHUB_JSON_REQUIRED', 415);
        }
        const input = await readJson(request);
        if (completion) {
          try { validateCompletionChoice(input); }
          catch { throw new GitHubIdentityError('COMPLETION_CHOICE_INVALID', 400); }
          const context = await projectContext(completion[1]);
          if (!context.repositoryIdentity || context.binding.projectId !== completion[1] ||
              context.binding.repositoryIdentity !== context.repositoryIdentity)
            throw new GitHubIdentityError('COMPLETION_PROJECT_CONFLICT', 409);
          let historical;
          await context.repository.transact(context.binding, ({ current }) => {
            if (oauth.session(sessionCookie) !== session || !(Date.now() < session.identity.expiresAt))
              throw new GitHubIdentityError('GITHUB_SESSION_REQUIRED', 401);
            const actor = resolveGitHubProjectApprover({ session: session.identity, current, requiredRoles: ['OWNER'] });
            historical = completionDecisionRetry(current, actor, completion[2] === 'delivery' ? 'delivery' : 'task', input);
            if (historical) return null;
            if (current.sequence !== input.expectedSequence)
              throw new GitHubIdentityError('COMPLETION_SEQUENCE_CONFLICT', 409);
            // No qualified custody or protected ledger is available in this
            // release. Even an authenticated OWNER cannot assert either.
            throw new GitHubIdentityError(PROTECTED_VERIFICATION_CAPABILITY.code, 409);
          });
          sendJson(response, 200, { ...historical, acceptance: 'BLOCKED', executionAuthorization: 'NOT_GRANTED' });
          return true;
        }
        if (enrollmentRoute) {
          const preview = enrollmentRoute[2] === 'preview-github';
          exactFields(input, preview ? ['workspacePath'] :
            ['workspacePath', 'workspaceId', 'purpose', 'decisionId', 'expectedInventoryDigest', 'expectedHead']);
          if (typeof input.workspacePath !== 'string' || input.workspacePath.length > 4096 ||
              (!preview && (typeof input.workspaceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.workspaceId) ||
                typeof input.purpose !== 'string' || !input.purpose.trim() || input.purpose.length > 500 ||
                typeof input.decisionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.decisionId) ||
                typeof input.expectedInventoryDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedInventoryDigest) ||
                typeof input.expectedHead !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.expectedHead))))
            throw new GitHubIdentityError('WORKSPACE_ENROLLMENT_INPUT_INVALID', 400);
          const context = await projectContext(enrollmentRoute[1]);
          if (!context.repositoryIdentity || context.binding.repositoryIdentity !== context.repositoryIdentity)
            throw new GitHubIdentityError('WORKSPACE_PROJECT_CONFLICT', 409);
          const requireSession = () => {
            if (oauth.session(sessionCookie) !== session || !(Date.now() < session.identity.expiresAt))
              throw new GitHubIdentityError('GITHUB_SESSION_REQUIRED', 401);
          };
          requireSession();
          const requestId = preview ? null : developmentWorkspaceEnrollmentEvent.requestId(input.decisionId);
          let historicalEvent = null;
          await context.repository.transact(context.binding, ({ current }) => {
            const actor = resolveGitHubProjectApprover({ session: session.identity, current, requiredRoles: ['OWNER'] });
            if (requestId) {
              const previous = current.events.find(event => event.command.requestId === requestId);
              if (previous) {
                const record = previous.command.payload.record;
                if (previous.command.type !== developmentWorkspaceEnrollmentEvent.type ||
                    record.principalId !== actor.principalId || record.workspaceId !== input.workspaceId ||
                    record.purpose !== input.purpose || record.workspaceRealpath !== input.workspacePath ||
                    record.inventoryDigest !== input.expectedInventoryDigest || record.currentCommit !== input.expectedHead)
                  throw new GitHubIdentityError('WORKSPACE_ENROLLMENT_CONFLICT', 409);
                historicalEvent = previous;
              }
            }
            return null;
          });
          if (historicalEvent) {
            sendJson(response, 200, { eventId: historicalEvent.eventId, sequence: historicalEvent.sequence,
              eventHash: historicalEvent.eventHash, record: historicalEvent.command.payload.record,
              executionAuthorization: 'NOT_GRANTED', idempotent: true });
            return true;
          }
          const snapshotInput = { workspacePath: input.workspacePath, publishedRoot: context.identity.repositoryRoot,
            repositoryIdentity: context.repositoryIdentity };
          const snapshot = await captureDevelopmentWorkspaceSnapshot(snapshotInput);
          if (preview) {
            sendJson(response, 200, { projectId: context.identity.projectId, repositoryIdentity: context.repositoryIdentity,
              snapshot, executionAuthorization: 'NOT_GRANTED' });
            return true;
          }
          if (snapshot.inventoryDigest !== input.expectedInventoryDigest || snapshot.currentCommit !== input.expectedHead)
            throw new GitHubIdentityError('WORKSPACE_INVENTORY_STALE', 409);
          let existing = null;
          const result = await context.repository.transact(context.binding, async ({ current }) => {
            requireSession();
            const actor = resolveGitHubProjectApprover({ session: session.identity, current, requiredRoles: ['OWNER'] });
            const member = current.state.githubMembers[actor.principalId];
            const fresh = await captureDevelopmentWorkspaceSnapshot(snapshotInput);
            if (JSON.stringify(fresh) !== JSON.stringify(snapshot)) throw new GitHubIdentityError('WORKSPACE_INVENTORY_STALE', 409);
            const previous = current.view?.events?.find(event => event.command.requestId === requestId) ??
              current.events.find(event => event.command.requestId === requestId);
            if (previous) {
              const record = previous.command.payload.record;
              if (record.principalId !== actor.principalId || record.workspaceId !== input.workspaceId ||
                  record.purpose !== input.purpose || Object.keys(snapshot).some(key => record[key] !== snapshot[key]))
                throw new GitHubIdentityError('WORKSPACE_ENROLLMENT_CONFLICT', 409);
              existing = previous;
              return null;
            }
            return { requestId, expectedSequence: current.sequence, type: developmentWorkspaceEnrollmentEvent.type,
              payload: { record: { schema: developmentWorkspaceEnrollmentEvent.schema, decisionId: input.decisionId,
                requestId, projectId: context.identity.projectId, projectIdentityDigest: context.identity.identityDigest,
                repositoryIdentity: context.repositoryIdentity, publishedRepositoryRoot: context.identity.repositoryRoot,
                workspaceId: input.workspaceId, purpose: input.purpose, ...snapshot, decision: 'ENROLLED',
                principalId: actor.principalId, role: actor.role, assurance: actor.assurance,
                membershipSequence: member.sequence, requestedAt: new Date().toISOString() } } };
          }, { beforePublish: requireSession });
          const event = result.event ?? existing;
          sendJson(response, existing ? 200 : 201, { eventId: event.eventId, sequence: event.sequence,
            eventHash: event.eventHash, record: event.command.payload.record,
            executionAuthorization: 'NOT_GRANTED', idempotent: Boolean(existing) });
          return true;
        }
        if (initiativeRoute) {
          exactFields(input, ['transitionId', 'reason', 'requirements', 'objective',
            'expectedRevision', 'expectedDigest', 'expectedDiscoveryRevision', 'expectedDiscoveryDigest']);
          if (![input.expectedRevision, input.expectedDiscoveryRevision].every(value => Number.isSafeInteger(value) && value > 0) ||
              ![input.expectedDigest, input.expectedDiscoveryDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
              typeof input.transitionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.transitionId))
            throw new GitHubIdentityError('GITHUB_INITIATIVE_INPUT_INVALID', 400);
          const context = await projectContext(initiativeRoute[1]);
          if (!context.repositoryIdentity || context.repositoryIdentity !== context.binding.repositoryIdentity)
            throw new GitHubIdentityError('GITHUB_PROJECT_BINDING_CONFLICT', 409);
          const requireSession = () => {
            if (oauth.session(sessionCookie) !== session || !(Date.now() < session.identity.expiresAt))
              throw new GitHubIdentityError('GITHUB_SESSION_REQUIRED', 401);
          };
          requireSession();
          const readAuthorization = () => context.repository.transact(context.binding);
          const investigation = await context.investigateCoreObjective(input.objective);
          const result = await context.requirements.transitionToCoreInitiative({ ...input,
            investigation, repositoryIdentity: context.binding.repositoryIdentity, readAuthorization, requireSession,
            authorizeDeferral: async ({ deferral, requestId, replay }) => context.repository.transact(context.binding, async ({ current }) => {
              requireSession();
              const actor = resolveGitHubProjectApprover({ session: session.identity, current, requiredRoles: ['OWNER'] });
              const member = current.state.githubMembers[actor.principalId];
              if (replay) {
                const previous = current.state.githubRequirementsDeferrals?.EER;
                if (previous?.requestId !== requestId || previous.principalId !== actor.principalId ||
                    previous.coreRequirementsDigest !== deferral.coreRequirementsDigest)
                  throw new RequirementsError('REQUIREMENTS_OWNER_REQUIRED');
                return null;
              }
              const currentInvestigation = await context.investigateCoreObjective(input.objective);
              if (currentInvestigation.scanIdentity !== investigation.scanIdentity ||
                  currentInvestigation.scanAt !== investigation.scanAt)
                throw new RequirementsError('REQUIREMENTS_REPOSITORY_STALE');
              return { requestId, expectedSequence: current.sequence, type: requirementsDeferralEvent.type,
                payload: { record: { ...deferral, principalId: actor.principalId, role: actor.role,
                  assurance: actor.assurance, membershipSequence: member.sequence } } };
            }, { beforePublish: requireSession }) });
          const event = result.authorization?.event;
          sendJson(response, result.idempotent ? 200 : 201, {
            requirements: result.registry, discovery: result.discovery,
            deferralEvent: event ? { eventId: event.eventId, sequence: event.sequence,
              eventHash: event.eventHash, recordedAt: event.recordedAt, record: event.command.payload.record } : null,
            eerStatus: 'DEFERRED', coreStatus: 'PROPOSED', confirmation: 'PENDING',
            planApproval: 'NOT_APPROVED', executionAuthorization: 'NOT_GRANTED', idempotent: result.idempotent,
          });
          return true;
        }
        if (requirementsRoute) {
          exactFields(input, ['confirmationId', 'expectedRevision', 'expectedDigest', 'expectedDiscoveryRevision', 'expectedDiscoveryDigest']);
          if (![input.expectedRevision, input.expectedDiscoveryRevision].every(value => Number.isSafeInteger(value) && value >= 0) ||
              ![input.expectedDigest, input.expectedDiscoveryDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
              typeof input.confirmationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.confirmationId)) {
            throw new GitHubIdentityError('GITHUB_REQUIREMENTS_INPUT_INVALID', 400);
          }
          const context = await projectContext(requirementsRoute[1]);
          if (!context.repositoryIdentity || context.repositoryIdentity !== context.binding.repositoryIdentity) {
            throw new GitHubIdentityError('GITHUB_PROJECT_BINDING_CONFLICT', 409);
          }
          const requireSession = () => {
            if (oauth.session(sessionCookie) !== session || !(Date.now() < session.identity.expiresAt)) throw new GitHubIdentityError('GITHUB_SESSION_REQUIRED', 401);
          };
          requireSession();
          const readAuthorization = () => context.repository.transact(context.binding);
          const result = await context.requirements.confirmWithDiscovery({ sessionId: requirementsRoute[2], ...input,
            repositoryIdentity: context.binding.repositoryIdentity, readAuthorization, requireSession,
            authorizeConfirmation: async ({ confirmation, requestId, replay }) => context.repository.transact(context.binding, ({ current }) => {
              requireSession();
              const actor = resolveGitHubProjectApprover({ session: session.identity, current, requiredRoles: ['OWNER'] });
              const member = current.state.githubMembers[actor.principalId];
              if (replay) {
                if (confirmation.principalId !== actor.principalId || confirmation.role !== 'OWNER' ||
                    confirmation.assurance !== 'GITHUB_OAUTH_USER' ||
                    current.state.githubRequirementsConfirmations?.[confirmation.discoverySessionId]?.confirmationId !== confirmation.confirmationId) {
                  throw new RequirementsError('REQUIREMENTS_OWNER_REQUIRED');
                }
                return null;
              }
              return { requestId, expectedSequence: current.sequence,
                type: requirementsConfirmationEvent.type,
                payload: { record: { ...confirmation, principalId: actor.principalId, role: actor.role,
                  assurance: actor.assurance, membershipSequence: member.sequence } } };
            }, { beforePublish: requireSession }) });
          const authorization = result.authorization;
          const event = authorization?.event;
          sendJson(response, result.idempotent ? 200 : 201, { requirements: result.registry,
            discovery: result.discovery,
            confirmationEvent: event ? { eventId: event.eventId, sequence: event.sequence,
              eventHash: event.eventHash, recordedAt: event.recordedAt,
              record: event.command.payload.record } : authorization?.view?.state?.githubRequirementsConfirmations?.[requirementsRoute[2]],
            confirmation: 'CONFIRMED', planApproval: 'NOT_APPROVED', executionAuthorization: 'NOT_GRANTED',
            authorizationSequence: authorization?.view?.sequence ?? null,
            idempotent: result.idempotent });
          return true;
        }
        if (approvalRoute) {
          const fields = ['decision', 'planRevision', 'planDigest', 'expectedRegistryRevision'];
          if (!input || typeof input !== 'object' || Array.isArray(input) ||
              Object.keys(input).length !== fields.length || !fields.every(key => Object.hasOwn(input, key)) ||
              input.decision !== 'APPROVED' || typeof input.planDigest !== 'string' ||
              !/^[a-f0-9]{64}$/.test(input.planDigest) ||
              ![input.planRevision, input.expectedRegistryRevision].every(n => Number.isSafeInteger(n) && n > 0)) {
            throw new GitHubIdentityError('GITHUB_PLAN_APPROVAL_INPUT_INVALID', 400);
          }
          const context = await projectContext(approvalRoute[1]);
          const approval = await approveGitHubOwnerPlan({
            context, planId: approvalRoute[2], input, session: session.identity,
            isSessionCurrent: () => oauth.session(sessionCookie) === session,
          });
          sendJson(response, 201, { approval });
          return true;
        }
        if (bootstrapRoute) {
          const begin = bootstrapRoute[2] === 'challenge';
          exactFields(input, begin ? [] : ['challenge', 'intentDigest', 'confirm']);
          const context = await projectContext(bootstrapRoute[1]);
          const payload = { context, session: session.identity, isSessionCurrent: () => oauth.session(sessionCookie) === session };
          const result = begin ? await context.ownerBootstrap.challenge(payload) : await context.ownerBootstrap.confirm({
            ...payload, challenge: input.challenge, intentDigest: input.intentDigest, confirm: input.confirm,
          });
          sendJson(response, begin ? 201 : 200, result);
          return true;
        }
        const begin = projectRoute[2] === 'challenge';
        exactFields(input, begin ? ['intent'] : ['intent', 'challenge', 'confirm']);
        if (!begin && input.confirm !== true) throw new GrantConfirmationError('GRANT_EXPLICIT_CONFIRMATION_REQUIRED');
        const context = await projectContext(projectRoute[1]);
        const confirmation = new GrantConfirmation(context);
        const payload = {
          intent: input.intent, challenge: input.challenge, session: session.identity,
          isSessionCurrent: () => oauth.session(sessionCookie) === session,
        };
        const result = begin ? await confirmation.begin(payload) : await confirmation.confirm(payload);
        sendJson(response, begin ? 201 : 200, result);
        return true;
      }
      sendJson(response, 404, { error: 'NOT_FOUND' });
    } catch (error) {
      if (error instanceof GitHubIdentityError || error instanceof GrantConfirmationError) {
        if (callbackDiagnosticId && url.pathname === GITHUB_CALLBACK_PATH) {
          response.setHeader('x-ec-oauth-diagnostic-id', callbackDiagnosticId);
        }
        sendJson(response, error.status, { code: error.code });
      } else if (error instanceof TrustedContextError) {
        sendJson(response, 403, { code: error.code });
      } else if (error instanceof OwnerBootstrapError) {
        sendJson(response, error.status, { code: error.code });
      } else if (completion) {
        sendJson(response, 409, { code: 'COMPLETION_AUTHORITY_UNAVAILABLE' });
      } else if (enrollmentRoute) {
        const code = error.code ?? error.message;
        const status = code === 'PROJECT_NOT_FOUND' ? 404 : code === 'WORKSPACE_SECRET_PRESENT' ||
          code === 'WORKSPACE_SPECIAL_FILE' || code === 'WORKSPACE_SYMLINK_ESCAPE' ||
          code === 'WORKSPACE_PATH_INVALID' || code === 'WORKSPACE_ORIGIN_INVALID' ||
          code === 'WORKSPACE_GIT_INVALID' ? 400 : 409;
        sendJson(response, status, { code: typeof code === 'string' &&
          (code.startsWith('WORKSPACE_') || code === 'PROJECT_NOT_FOUND') ? code : 'WORKSPACE_ENROLLMENT_UNAVAILABLE' });
      } else if (requirementsRoute || initiativeRoute) {
        const code = error.code ?? error.message;
        sendJson(response, error instanceof RequirementsError || code?.startsWith('AUTHORIZATION_') || code === 'PROJECT_STATE_STALE' ? 409 : 403,
          { code: error instanceof RequirementsError || code === 'PROJECT_STATE_STALE' ? code :
            code?.startsWith('AUTHORIZATION_') ? 'REQUIREMENTS_AUTHORIZATION_CONFLICT' : 'GITHUB_OWNER_REQUIRED' });
      } else if (error.message === 'GITHUB_SESSION_REQUIRED') {
        sendJson(response, 401, { code: 'GITHUB_SESSION_REQUIRED' });
      } else if (approvalRoute) {
        const code = error.code ?? error.message;
        if (['PROJECT_NOT_FOUND', 'PLAN_NOT_FOUND'].includes(code)) {
          sendJson(response, 404, { code });
        } else if (error instanceof PlanApprovalError && [
          'PLAN_REVISION_CONFLICT', 'PLAN_REPOSITORY_BINDING_CONFLICT',
          'PLAN_APPROVAL_PROJECTION_CONFLICT', 'APPROVAL_ALREADY_DECIDED',
        ].includes(code)) {
          sendJson(response, 409, { code });
        } else if (code === 'REQUEST_JSON_INVALID') {
          sendJson(response, 400, { code });
        } else {
          sendJson(response, 503, { code: code === 'AUTHORIZATION_INDETERMINATE'
            ? 'APPROVAL_OUTCOME_INDETERMINATE' : 'APPROVAL_STATE_UNAVAILABLE' });
        }
      } else if (error.code?.startsWith('AUTHORIZATION_')) {
        sendJson(response, 409, { code: 'GRANT_AUTHORIZATION_STATE_UNAVAILABLE' });
      } else {
        throw error;
      }
    }
    return true;
  };
}
