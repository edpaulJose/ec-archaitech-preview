import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EngineeringPlanStore, PLAN_ENVELOPE_V2, PROPOSED_CONFIRMATION_SCHEMA } from '../../src/engineering-plan-approval.mjs';
import { bindGrantIntent } from '../../src/authorization/grant-intent.mjs';

const ids = Array.from({ length: 6 }, (_, index) => `A1P-0${index + 1}`);
const bindings = ['challengeId', 'exclusionsDigest', 'expiresAt', 'intentDigest', 'intentType',
  'membershipRevision', 'planDigest', 'planId', 'planRevision', 'principalId', 'projectId',
  'scopeDigest', 'sessionId'];

test('valid V2 governance plan is integrity-checked but never treated as execution approval', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ec-grant-v2-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binding = { projectId: 'project-one', projectIdentityDigest: 'a'.repeat(64),
    repositoryRoot: directory, repositoryIdentity: 'fixture:project-one' };
  const store = new EngineeringPlanStore(directory, binding);
  const input = {
    schema: PLAN_ENVELOPE_V2, planId: 'A1-PLAN-01', title: 'Qualification only',
    objective: 'Define non-executing confirmation for a project owner.',
    proposedConfirmationContract: { schema: PROPOSED_CONFIRMATION_SCHEMA,
      contractId: 'EC-HUMAN-INTENT-CONFIRMATION-V1', status: 'PROPOSED_NOT_IMPLEMENTED',
      intentTypes: ['PLAN_APPROVAL', 'QUALIFICATION_ONLY'], requiredBindings: bindings,
      securityAcceptanceCriteria: Array.from({ length: 14 }, (_, index) => ({
        id: `AC-${String(index + 1).padStart(2, '0')}`, text: `Criterion ${index + 1} verified.`,
      })) },
    tasks: ids.map((id, index) => ({ id, title: `Package ${index + 1}`,
      objective: `Define package ${index + 1}`, scope: `Scope ${index + 1}`,
      dependencies: index ? [ids[index - 1]] : [], acceptanceCriteria: ['Verified'],
      verificationRequirements: [], requiredApproval: true })),
    authorizedImplementationScope: { files: [], tasks: ids, verificationCommands: [] },
    explicitExclusions: ['provider execution', 'execution grants'],
  };
  const plan = await store.publish(input, { expectedRevision: 0 });
  const candidate = { repository: { repositoryIdentity: binding.repositoryIdentity,
    canonicalRoot: binding.repositoryRoot }, plan: { planId: plan.planId,
    revision: plan.planRevision, planDigest: plan.planDigest },
  };
  const args = { candidate, binding, current: { state: {}, events: [] }, plan,
    approver: { sessionIdentityDigest: 'b'.repeat(64) }, grantId: 'grant-one',
    confirmationId: 'confirmation-one' };
  assert.throws(() => bindGrantIntent(args), /GRANT_EXECUTION_EXCLUDED/);
  assert.throws(() => bindGrantIntent({ ...args, candidate: { ...candidate,
    plan: { ...candidate.plan, revision: 2 } } }), /GRANT_PLAN_UNAVAILABLE/);
  assert.throws(() => bindGrantIntent({ ...args, candidate: { ...candidate,
    plan: { ...candidate.plan, planDigest: 'f'.repeat(64) } } }), /GRANT_PLAN_UNAVAILABLE/);
  assert.throws(() => bindGrantIntent({ ...args, plan: { ...plan,
    objective: 'Changed without a new digest' } }), /GRANT_PLAN_UNAVAILABLE/);
  assert.deepEqual((await store.read()).plans, [plan]);
});
