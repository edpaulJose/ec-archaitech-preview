import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { fileURLToPath } from 'node:url';
const app = await fs.readFile(fileURLToPath(new URL('../public/app.js', import.meta.url)), 'utf8');
const css = await fs.readFile(fileURLToPath(new URL('../public/styles.css', import.meta.url)), 'utf8');

test('visual workspace consumes real intelligence APIs and exposes read-only sections', () => {
  for (const section of ['agents', 'tasks', 'architecture', 'activity', 'changes', 'verification', 'intelligence']) assert.match(app, new RegExp(`runTab\\('${section}'`));
  assert.match(app, /\/workspace`/);
  assert.match(app, /\/workspace\/architecture`/);
  assert.match(app, /executionHistory/);
  assert.match(app, /workspace\.project\.totalTaskCount/);
  assert.match(app, /workspace\.agents/);
  assert.match(app, /workspace\.verification/);
  assert.match(app, /architecture\.relationships/);
  assert.match(app, /Inspect impact/);
  assert.doesNotMatch(app.match(/const tabs = el\('div', 'tabbar workspace-tabs'[\s\S]*?main\.append\(tabs\);/)?.[0] ?? '', /runTab\('assistant'/);
});

test('visual workspace styles are responsive, bounded, and keyboard-visible', () => {
  assert.match(css, /\.metric-grid\{/);
  assert.match(css, /\.workspace-grid\{/);
  assert.match(css, /\.architecture-graph\{/);
  assert.match(css, /\.relationship-graph,\.architecture-graph\{/);
  assert.match(css, /\.timeline-item\{/);
  assert.match(css, /@media\(max-width:700px\)/);
  assert.match(css, /:focus-visible\{/);
  assert.match(css, /overflow-x:auto/);
});

test('project state keeps its status badge as a DOM node', () => {
  assert.match(app, /summaryStatus\.append\(statusPill\(status\.status\)\)/);
  assert.doesNotMatch(app, /el\('div', 'summary-status', statusPill/);
});

test('workspace refinement keeps branding and long verification commands usable', () => {
  assert.doesNotMatch(fsSync.readFileSync(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8'), /class="brand-mark"/);
  assert.match(app, /verification-command/);
  assert.match(css, /\.verification-command\{/);
  assert.match(css, /\.architecture-workspace/);
});

test('engineering diagrams are interactive, read-only, and evidence-aware', () => {
  assert.match(app, /interactiveGraph\(\{/);
  assert.match(app, /Zoom out/);
  assert.match(app, /Zoom in/);
  assert.match(app, /Fit view/);
  assert.match(app, /pointerdown/);
  assert.match(app, /pointermove/);
  assert.match(app, /graph-edge-\$\{graphClass\(edge\.provenance/);
  assert.match(app, /graph-node-\$\{graphClass\(node\.category/);
  assert.match(app, /Unresolved relationship endpoint/);
  assert.match(app, /ariaLabel: 'Interactive architecture component graph'/);
  assert.match(app, /ariaLabel: 'Interactive task dependency graph'/);
  assert.match(css, /\.graph-viewport\{/);
  assert.match(css, /\.graph-edge-inferred/);
  assert.match(css, /\.graph-node-selected/);
});

test('engineering diagrams use full-width modal inspection without mutating state', () => {
  assert.match(app, /openInspectionModal\(\{/);
  assert.match(app, /aria-modal/);
  assert.match(app, /event\.key === 'Escape'/);
  assert.match(app, /inspection-modal-backdrop/);
  assert.match(app, /Focus|focus/);
  assert.match(app, /taskModal\(/);
  assert.match(app, /architectureModal\(/);
  assert.match(app, /onSelect: \(id, trigger\)/);
  assert.match(css, /\.architecture-workspace,\.task-workspace\{display:block/);
  assert.match(css, /\.inspection-modal-backdrop/);
  assert.match(css, /\.modal-open\{overflow:hidden/);
});

test('architecture explorer exposes evidence-backed selection and filtering controls', () => {
  assert.match(app, /selectedArchitectureEdgeId/);
  assert.match(app, /onSelectEdge/);
  assert.match(app, /Search architecture components/);
  assert.match(app, /Filter architecture by category/);
  assert.match(app, /Filter architecture by relationship type/);
  assert.match(app, /Filter architecture by evidence classification/);
  assert.match(app, /Reset filters/);
  assert.match(app, /Selected relationship/);
  assert.match(app, /Direct dependents/);
  assert.match(app, /No architecture items match these filters/);
  assert.match(app, /legend-observed/);
  assert.match(css, /\.graph-edge-dimmed/);
  assert.match(css, /\.relationship-detail-row/);
  assert.match(css, /\.architecture-filter-form/);
});

test('task dependency explorer preserves read-only relationships and readiness evidence', () => {
  assert.match(app, /Task dependency graph/);
  for (const kind of ['parent-child', 'depends-on', 'blocks', 'relates-to']) assert.match(app, new RegExp(kind));
  for (const readiness of ['waiting-prerequisites', 'awaiting-approval', 'awaiting-verification']) assert.match(app, new RegExp(readiness));
  assert.match(app, /Search task dependencies/);
  assert.match(app, /Filter tasks by readiness/);
  assert.match(app, /Filter tasks by relationship type/);
  assert.match(app, /Independent group/);
  assert.match(app, /Advisory sequence/);
  assert.match(app, /authorizationGranted/);
  assert.match(app, /Selected task/);
  assert.match(app, /Selected task relationship/);
  assert.match(app, /Direct dependents/);
  assert.match(app, /transitive/);
  assert.match(css, /\.task-filter-form/);
  assert.match(css, /\.task-status-legend/);
  assert.match(css, /\.task-edge-kind/);
});

test('agent and activity views expose evidence-backed lifecycle inspection', () => {
  assert.match(app, /Explore agent activity/);
  assert.match(app, /Registered agents/);
  assert.match(app, /Observed sessions/);
  assert.match(app, /Selected agent/);
  assert.match(app, /Selected session/);
  assert.match(app, /managed/);
  assert.match(app, /external/);
  assert.match(app, /Monitoring is observation-only/);
  assert.match(app, /Explore observed activity/);
  assert.match(app, /Observed activity timeline/);
  assert.match(app, /Selected activity/);
  assert.match(app, /No task association/);
  assert.match(app, /Filter activity by/);
  assert.match(app, /ordering timestamp,eventId/);
  assert.match(app, /activity-payload/);
  assert.match(css, /\.agent-filter-form/);
  assert.match(css, /\.activity-filter-form/);
  assert.match(css, /\.activity-event/);
  assert.match(css, /\.selected-inspection/);
});
