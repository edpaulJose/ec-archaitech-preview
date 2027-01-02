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

// Only the human's choice and the version they saw cross the HTTP boundary.
// Project, member, plan, custody, proof and task bindings are server inputs.
export function validateCompletionChoice(input) {
  const fields = ['requestId', 'reviewDigest', 'expectedSequence', 'decision', 'reason'];
  if (!input || Object.keys(input).length !== fields.length || !fields.every(key => Object.hasOwn(input, key)) ||
      typeof input.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(input.requestId) ||
      typeof input.reviewDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.reviewDigest) ||
      !Number.isSafeInteger(input.expectedSequence) || input.expectedSequence < 1 ||
      !['ACCEPT', 'REJECT'].includes(input.decision) || typeof input.reason !== 'string' ||
      input.reason.length > 2000 || (input.decision === 'REJECT' && !input.reason.trim())) {
    throw new AuthorizationValidationError('COMPLETION_CHOICE_INVALID');
  }
  return Object.freeze({ ...input });
}
