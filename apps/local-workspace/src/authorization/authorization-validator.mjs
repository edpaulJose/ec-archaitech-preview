import { resolvePlanEvidence } from './evidence-resolver.mjs';

export class AuthorizationValidationError extends Error { constructor(code) { super(code); this.code = code; } }

export function validateAuthorizationRequest({ context, plan, expectedPlanRevision, expectedPlanDigest, authorizedImplementationScope, evidence = [] } = {}) {
  if (!context?.projectId || !context?.projectIdentityDigest || !context?.canonicalRepositoryRoot || !context.sessionIdentityDigest) throw new AuthorizationValidationError('AUTHORIZATION_CONTEXT_INVALID');
  const resolved = resolvePlanEvidence(plan, { projectId: context.projectId, identityDigest: context.projectIdentityDigest, repositoryRoot: context.canonicalRepositoryRoot }, { planRevision: expectedPlanRevision, planDigest: expectedPlanDigest });
  if (authorizedImplementationScope != null && JSON.stringify(authorizedImplementationScope) !== JSON.stringify(resolved.authorizedImplementationScope)) throw new AuthorizationValidationError('AUTHORIZATION_SCOPE_MISMATCH');
  for (const item of evidence) {
    if (!item || item.projectId !== context.projectId || item.projectIdentityDigest !== context.projectIdentityDigest) throw new AuthorizationValidationError('AUTHORIZATION_EVIDENCE_PROJECT_MISMATCH');
    if (String(item.status ?? '').toUpperCase() !== 'CURRENT') throw new AuthorizationValidationError('AUTHORIZATION_EVIDENCE_NOT_CURRENT');
  }
  return Object.freeze({ schema: 'EC-ARCHAITECT-AUTHORIZATION-VALIDATION-V1', projectId: context.projectId, projectIdentityDigest: context.projectIdentityDigest, sessionIdentityDigest: context.sessionIdentityDigest, plan: resolved, evidenceCount: evidence.length, executionAuthorization: 'not-granted', providerAuthorization: 'not-granted', developerAuthorization: 'not-granted', deploymentAuthorization: 'not-granted' });
}
