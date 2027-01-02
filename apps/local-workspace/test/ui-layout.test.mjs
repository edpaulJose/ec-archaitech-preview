import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const cssPath = fileURLToPath(new URL('../public/styles.css', import.meta.url));
const css = await fs.readFile(cssPath, 'utf8');
const appJsPath = fileURLToPath(new URL('../public/app.js', import.meta.url));
const appJs = await fs.readFile(appJsPath, 'utf8');
const indexHtml = await fs.readFile(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');

test('GF-01 requirements review shows stable IDs and sends GitHub session CSRF for governed confirmation', () => {
  assert.match(appJs, /requirement\.requirementId/);
  assert.match(appJs, /requirement\.dependencies/);
  assert.match(appJs, /\/api\/auth\/github\/session/);
  assert.match(appJs, /confirm-github/);
  assert.match(appJs, /'x-ec-csrf': auth\.csrf/);
});

test('SDLC-01C Workhub separates historical enrollment from CURRENT, STALE and CONFLICT validity', () => {
  assert.match(appJs, /developmentWorkspaceEnrollment/);
  assert.doesNotMatch(appJs, /Current workspace validity/);
  assert.match(appJs, /Historical OWNER enrollment/);
  assert.match(appJs, /Enrollment does not grant execution authority/);
  assert.match(appJs, /statusPill\(validity\?\.status \?\? 'UNAVAILABLE'\)/);
  assert.match(appJs, /item\.eventId === record\.eventId/);
  assert.match(appJs, /item\.workspaceId === record\.workspaceId/);
  assert.match(appJs, /enrollment\?\.history/);
  assert.match(css, /\.path-text\{[^}]*overflow-wrap:anywhere/);
  assert.match(css, /workhub-overview :focus-visible/);
});

function expectedCardLayout(viewportWidth) {
  const sidebar = viewportWidth <= 650 ? 0 : viewportWidth <= 900 ? 220 : 260;
  const horizontalPadding = viewportWidth <= 650 ? 32 : viewportWidth <= 900 ? 50 : viewportWidth * 0.106;
  const contentWidth = Math.max(320, viewportWidth - sidebar - horizontalPadding);
  const columns = Math.max(1, Math.floor((contentWidth + 16) / (320 + 16)));
  const trackWidth = (contentWidth - 16 * (columns - 1)) / columns;
  return { columns, cardWidth: Math.min(trackWidth, 440) };
}

test('homepage cards use a bounded responsive grid at desktop, tablet, and mobile widths', () => {
  assert.match(css, /\.grid\{[^}]*grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,320px\),1fr\)\)/);
  assert.match(css, /\.grid>\.card\{[^}]*max-width:440px/);
  assert.match(css, /@media\(max-width:900px\)/);
  assert.match(css, /@media\(max-width:650px\)/);
  assert.match(css, /\.grid>\.card>\.card-head h2\{[^}]*flex:1[^}]*overflow-wrap:anywhere/);
  assert.match(css, /\.grid>\.card>\.stack-row\{align-self:flex-start\}/);
  assert.match(css, /\.path-text\{[^}]*overflow-wrap:anywhere/);
  assert.match(css, /\.provider-strip\{/);
  assert.match(css, /\.assistant-panel\{min-height:0/);
  assert.match(css, /\.app-footer\{/);

  const desktop = expectedCardLayout(1440);
  assert.equal(desktop.columns, 3);
  assert(desktop.cardWidth >= 320 && desktop.cardWidth <= 440);
  const tablet = expectedCardLayout(768);
  assert.equal(tablet.columns, 1);
  assert(tablet.cardWidth >= 320 && tablet.cardWidth <= 440);
  const mobile = expectedCardLayout(390);
  assert.equal(mobile.columns, 1);
  assert(mobile.cardWidth >= 320 && mobile.cardWidth <= 440);
});

test('Tasks tab distinguishes the approved schedule from runtime task records', () => {
  assert(appJs.includes("panel('Approved plan task schedule'"));
  assert(appJs.includes("panel('Task dependency graph · observed runtime'"));
  assert(appJs.includes("Execution authorization: not granted"));
  assert(appJs.includes('Lease: ${leaseStatus}'));
  assert(appJs.includes("el('strong', 'data-row-title', 'Admission evidence')"));
  assert(appJs.includes("el('strong', 'data-row-title', 'Required next actions')"));
  assert(appJs.includes('ADMITTED means eligibility only, not RUNNING or permission to launch'));
  assert(appJs.includes('Execution workspace: ${state.admissionEvaluation?.conditions?.workspace'));
  assert(appJs.includes("leaseId: currentSchedule.schedule.leases.findLast"));
  assert(appJs.includes("scheduled.readyTaskIds.includes(task.taskId)"));
  assert(appJs.includes("task.dependencies.map(dependency"));
  assert.match(css, /@media\(max-width:700px\)\{\.task-workspace \.button\.small\{white-space:normal;overflow-wrap:anywhere\}\}/);
});

test('Workhub explains deferred qualification evidence without hiding planning', () => {
  assert.match(appJs, /Work-package evidence: \$\{capability\?\.status \?\? 'DEFERRED'\}/);
  assert.match(appJs, /EVIDENCE_CAPABILITY_DEFERRED/);
  assert.match(appJs, /Planning, requirements, approvals, and scheduling remain available/);
  assert.match(appJs, /Required future qualification/);
});

test('Workhub command center uses persisted lifecycle, task, activity, and capability read models', async () => {
  const workhub = await fs.readFile(fileURLToPath(new URL('../public/workhub-model.mjs', import.meta.url)), 'utf8');
  assert.match(appJs, /buildWorkhubModel\(\{ project, workspace \}\)/);
  assert.match(appJs, /Engineering lifecycle/);
  assert.match(appJs, /Next recommended action/);
  assert.match(appJs, /Task progress/);
  assert.match(appJs, /Recent activity/);
  assert.match(appJs, /Capability boundaries/);
  assert.match(workhub, /confirmedRequirementsRevision/);
  assert.match(workhub, /planIdentity ===/);
  assert.match(workhub, /providerDispatch/);
  assert.match(workhub, /exitCode === 0/);
  assert.match(appJs, /Approved plan work packages and tasks/);
  assert.match(appJs, /'aria-label': project\.name/);
  assert.match(appJs, /planRecord\?\.plans\?\.findLast\(plan => plan\.planStatus === 'proposed'/);
  assert.match(appJs, /item\.requirementMapping/);
  assert.match(appJs, /Authorized files: /);
  assert.match(appJs, /Acceptance criteria/);
  assert.match(appJs, /Independent verification: \$\{check\.independentStatus\}/);
  assert.match(appJs, /No package is marked accepted without an authoritative acceptance record/);
  assert.match(appJs, /Provider dispatch: \$\{model\.capabilities\.providerDispatch\}/);
  assert.match(workhub, /acceptanceRecords: 'UNAVAILABLE'/);
  assert.match(workhub, /taskEvidencePercent/);
  assert.match(css, /workhub-stage-completed/);
  assert.match(css, /workhub-stage-blocked/);
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(css, /workhub-overview :focus-visible/);
  assert.match(css, /work-package-card/);
  for (const width of [1100, 900, 700, 360]) assert(css.includes(`max-width:${width}px`), `missing responsive breakpoint ${width}px`);
});

test('assistant UI exposes all modes and labels plans as unapplied proposals', () => {
  for (const mode of ['ASK', 'ANALYZE', 'PLAN', 'IMPLEMENT']) assert(appJs.includes(`['${mode}',`), `missing ${mode} mode`);
  assert.match(appJs, /No project files were changed/);
  assert.match(appJs, /PLAN RESPONSE · Proposed only/);
  assert.match(appJs, /IMPLEMENT records an exact-file plan and requires separate approval/);
  assert.match(appJs, /provider-details/);
  assert.match(appJs, /Repository intelligence profile/);
  assert.match(appJs, /Engineering journey/);
  assert.match(appJs, /Review exact plan and scope/);
  assert.match(appJs, /Create dependent task schedule/);
  assert.match(appJs, /Provider execution requires separate authorization/);
  assert.doesNotMatch(appJs, /Approve this exact plan/);
  assert.doesNotMatch(appJs, /Execute approved task/);
  assert.match(appJs, /Profile readiness/);
  assert.match(appJs, /Git evidence/);
  assert.match(appJs, /Freshness/);
  assert.match(appJs, /assistant-setting-control/);
  assert.match(appJs, /modelCatalog/);
  assert.match(indexHtml, /class="app-footer"/);
});

test('assistant settings and Markdown response rendering stay bounded and safe', () => {
  assert.match(appJs, /\/api\/assistant\/settings/);
  assert.match(appJs, /renderMarkdown\(/);
  assert.match(appJs, /Copy response/);
  assert.match(appJs, /Copy code/);
  assert.match(appJs, /safeLink/);
  assert.doesNotMatch(appJs, /\.innerHTML\s*=/);
  assert.match(css, /\.markdown-table-wrap\{[^}]*overflow-x:auto/);
  assert.match(css, /\.markdown-code pre\{[^}]*overflow:auto/);
  assert.match(css, /\.assistant-settings-form\{[^}]*grid-template-columns:repeat\(2/);
});

test('planning review shows per-decision validity, alternatives and recommendation-only authority', async () => {
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  for (const text of ['workspaceValidity?.find', 'historical unqualified binding', 'Evidence references', 'Rankings and trade-offs are inferred', 'No implementation or execution authority', 'task.criterionRefs']) assert(source.includes(text), text);
  assert(source.includes("workspace.engineeringPlans?.status === 'CURRENT' && decision?.status === 'PENDING'"));
});


test('developer task handoff presents scope and separate client permissions without a start control', () => {
  for (const text of ['Review next task context', 'External work is unobserved by Workhub', 'Plan-wide scope ceiling:', 'context.task.criteria', 'context.verification.status', 'Workhub grants no implementation or execution authority']) assert(appJs.includes(text), text);
  assert(appJs.includes('/task-context'));
});

test('external review is an on-demand, keyboard-operable disclosure independent of current scheduling', () => {
  const section = appJs.slice(appJs.indexOf('function externalReview'), appJs.indexOf('function renderTasks'));
  for (const text of ["el('details'", "el('summary'", 'Review external work', 'task-reconciliation?', 'Historical outcome', 'Source now', 'Unexpected', 'Acceptance blocked', 'review.nextAction', 'Review unavailable']) assert(section.includes(text), text);
  assert.doesNotMatch(section, /innerHTML|method:|execution-grant/);
});

test('preview prioritizes current stage, next action and actionable decisions', () => {
  const overview = appJs.slice(appJs.indexOf('function renderOverview('));
  assert.match(overview, /overview.append\(renderLifecyclePanel\(model\), renderNextAction\(model, project\)\)/);
  assert(overview.indexOf('renderRuntimeApprovals') < overview.indexOf('renderEngineeringProgress'));
  assert.doesNotMatch(appJs, /No project description has been recorded|No implementation plans are awaiting approval/);
  assert.match(appJs, /Retry approval discovery/);
  assert.match(appJs, /Review planning records/);
  assert.match(css, /\.sidebar \.project-nav-name \{ display: block/);
  assert.match(appJs, /ArrowLeft: index - 1, ArrowRight: index \+ 1/);
});

test('connection review distinguishes stale decisions, exact approval and unavailable external evidence', () => {
  assert.doesNotMatch(appJs, /is ready for separate review and approval/);
  for (const part of ['item.planDigest === current?.planDigest', 'Source is current.', 'Plan approved and scheduled',
    'Full wording and supporting evidence', 'Architecture alternatives and trade-offs', 'Tests run outside Workhub',
    "unified ? 'understanding' : 'scan'", 'Refresh incomplete']) assert(appJs.includes(part), part);
  assert.match(css, /section-scroll-hint/);
});

test('shared Workhub actions use native keyboard-operable buttons', () => {
  assert.match(appJs, /function button\([^)]*\) \{\s*const node = el\('button', className, text\); node.type = 'button'/);
  assert.match(appJs, /node\.addEventListener\('click', onClick\)/);
  assert.match(css, /:focus-visible/);
});

test('feedback separates fields, announces submissions and preserves review bindings', () => {
  const form = appJs.slice(appJs.indexOf('function reviewFeedbackForm'));
  for (const text of ['feedback-form', 'What needs correction?', 'Expected behavior', 'field.maxLength = 1200',
    "setAttribute('role', 'status')", 'Submitting…', 'FEEDBACK_REVIEW_STALE', 'review.reviewDigest',
    'feedbackProfileDigest', 'requestId', 'entry.requirementId', 'entry.requestId']) assert(form.includes(text), text);
  assert.match(css, /\.feedback-form textarea\s*\{ min-height: 108px/);
  assert.match(css, /\.delivery-review :focus-visible/);
  assert.match(appJs, /Checks on current source/);
  assert.match(appJs, /Other snapshots and historical checks/);
  assert(appJs.indexOf('Proposed scope and checks') < appJs.indexOf('Review exact plan and scope'));
});

test('review distinguishes verifier start order, unknown chronology and current source', () => {
  const review = appJs.slice(appJs.indexOf('const matched = review.attempts'), appJs.indexOf('for (const check of review.criterionChecks)'));
  for (const text of ["attempt.startOrder === 'LATEST'", 'Latest verification by start time',
    "attempt.startOrder === 'TIED'", 'Latest start unknown', 'Start time unavailable',
    'Previous checks on current source', 'Stale source', 'Review the failed check',
    'new Date(attempt.startedAt).toLocaleString()']) assert(review.includes(text), text);
  assert.doesNotMatch(review, /review\.attempts\[0\]|\.sort\(/);
});

test('follow-up review uses current applicability and retains an accessible explicit reassessment', () => {
  for (const label of ['Reassess against current source', 'Record reassessment', 'Use this review for my draft',
    'Recheck current source', 'entry.replacedBy', 'entry.current', 'item.current']) assert(appJs.includes(label));
  const draft = appJs.slice(appJs.indexOf('function followUpButton'), appJs.indexOf('function userTestForm'));
  assert.match(draft, /state.objectiveDraft = entry.requested;/);
  assert.doesNotMatch(draft, /Follow up on feedback/);
});
