import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSdlcGuidance } from '../src/sdlc-guidance.mjs';

const base = () => ({
  project: { identity: { projectId: 'project-1', identityDigest: 'a'.repeat(64) } },
  profile: { status: 'CURRENT', readiness: 'CURRENT' }, planningFreshness: { status: 'CURRENT' },
  lifecycle: { record: { state: 'AWAITING_PLAN_REVIEW' } },
  planning: { requirements: { status: 'CURRENT' }, plans: { status: 'CURRENT', record: { plans: [{ planId: 'plan-1', planRevision: 1, planStatus: 'proposed', planDigest: 'b'.repeat(64) }], approvalProjection: { decisions: [] } } }, taskSchedule: { status: 'NOT_STARTED' } }, verification: [],
});

test('guidance remains advisory and requires a human plan decision', () => {
  const result = buildSdlcGuidance(base(), { audience: 'beginner' });
  assert.equal(result.nextAction, 'REQUEST_HUMAN_PLAN_APPROVAL');
  assert.equal(result.authority, 'ADVISORY_ONLY');
  assert.equal(result.executionAuthorization, 'NOT_GRANTED');
});

test('contradictory evidence takes precedence and never creates progress', () => {
  const workspace = base(); workspace.planning.plans.status = 'CONFLICT';
  const result = buildSdlcGuidance(workspace);
  assert.equal(result.nextAction, 'RESOLVE_CONTRADICTORY_EVIDENCE');
  assert.deepEqual(result.taskSchedule.readyTaskIds, []);
});

test('invalid audience and missing project identity fail closed', () => {
  assert.throws(() => buildSdlcGuidance(base(), { audience: 'administrator' }), /GUIDANCE_AUDIENCE_INVALID/);
  assert.throws(() => buildSdlcGuidance({ project: {} }), /GUIDANCE_PROJECT_IDENTITY_REQUIRED/);
});

test('current repository without planning yields initial discovery advice and no fictional progress', () => {
  const workspace = base(); workspace.planning = { requirements: { status: 'UNAVAILABLE', record: null }, plans: { status: 'UNAVAILABLE', record: null } };workspace.planningFreshness.status = 'PARTIAL';workspace.lifecycle = { record: null };
  const result = buildSdlcGuidance(workspace);
  assert.equal(result.nextAction, 'BEGIN_GUIDED_DISCOVERY'); assert.equal(result.plan, null); assert.equal(result.verification.observed, 0); assert.equal(result.providerDispatch, 'DISABLED');
});

test('guidance resumes actual persisted discovery and stops at proposed requirements review', () => {
  const w=base();w.planning.discovery={record:{sessions:[{sessionId:'session-1',objective:'Add notifications',status:'QUESTIONING',questions:[{questionId:'Q-1',resolution:'open'}],requirementIds:[]}]}};
  let result=buildSdlcGuidance(w);assert.equal(result.nextAction,'RESUME_GUIDED_DISCOVERY');assert.deepEqual(result.discovery.openQuestionIds,['Q-1']);assert.equal(result.discovery.humanConfirmation,'OUTSTANDING');
  const session=w.planning.discovery.record.sessions[0];session.status='REQUIREMENTS_REVIEW';assert.equal(buildSdlcGuidance(w).nextAction,'FORMULATE_PROPOSED_REQUIREMENTS');session.requirementIds=['R1'];assert.equal(buildSdlcGuidance(w).nextAction,'REVIEW_PROPOSED_REQUIREMENTS');
  w.discoveryFreshness='STALE';assert.equal(buildSdlcGuidance(w).nextAction,'REVIEW_STALE_DISCOVERY');assert.equal(buildSdlcGuidance(w).discovery.freshness,'STALE');
  w.profile.status='STALE';assert.equal(buildSdlcGuidance(w).nextAction,'REFRESH_REPOSITORY_PROFILE');
});


test('task handoff guidance never presents external reports as observed execution', () => {
  const workspace = base(); workspace.developerTaskReadiness = { developerControlled: { status: 'WAITING', nextAction: 'WAIT_FOR_DEPENDENCIES' } };
  const result = buildSdlcGuidance(workspace);
  assert.equal(result.developerControlled.status, 'WAITING');
  assert.equal(result.developerControlled.workObserved, false);
  assert.equal(result.developerControlled.nextAction, 'WAIT_FOR_DEPENDENCIES');
  assert.equal(result.controlledExecution.status, 'BLOCKED');
  assert.equal(result.executionAuthorization, 'NOT_GRANTED');
});
