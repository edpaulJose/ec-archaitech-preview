import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAuthorizationRequest } from '../../src/authorization/authorization-validator.mjs';

test('authorization validator binds exact plan and evidence without granting execution', () => {
  const context = { projectId: 'p', projectIdentityDigest: 'a'.repeat(64), canonicalRepositoryRoot: '/tmp/p', sessionIdentityDigest: 'b'.repeat(64) };
  const plan = { schema: 'EC-ARCHAITECT-ENGINEERING-PLAN-ENVELOPE-V1', projectId: 'p', projectIdentityDigest: context.projectIdentityDigest, canonicalRepositoryRoot: '/tmp/p', planId: 'plan', planRevision: 1, planDigest: 'c'.repeat(64), tasks: [], authorizedImplementationScope: { files: [], tasks: [], verificationCommands: [] }, explicitExclusions: [], permittedRoutineActions: [], executionAuthorization: 'not-granted', providerAuthorization: 'not-granted', developerAuthorization: 'not-granted', deploymentAuthorization: 'not-granted' };
  const original = plan.planDigest;
  // The plan digest is validated by the canonical plan validator; this negative fixture
  // ensures malformed plans cannot be accepted as authorization evidence.
  assert.throws(() => validateAuthorizationRequest({ context, plan, expectedPlanRevision: 1, expectedPlanDigest: original }), /PLAN_INTEGRITY_INVALID/);
});
