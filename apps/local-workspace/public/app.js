import { buildWorkhubModel } from './workhub-model.mjs';

const main = document.querySelector('#main-content');
const projectList = document.querySelector('#project-list');
const projectCount = document.querySelector('#project-count');
const toast = document.querySelector('#toast');
const state = { projects: [], selectedId: null, view: 'overview', scan: null, workspace: null, architecture: null, workspaceError: null, recentActivityKey: null, recentActivity: null, recentActivityLoading: false, recentActivityError: null, provider: null, admissionEvaluation: null, admissionBusyTaskId: null, documentPath: null, document: null, exchange: null, assistantMode: 'ASK', draftQuestion: '', objectiveDraft: '', discoveryIntent: 'continue', pending: false, streamController: null, task: null, taskFiles: '', taskCommands: '', modal: null, runtimeApprovals: null, runtimeApproval: null, runtimeApprovalBusy: false, runtimeApprovalError: null, selectedComponentId: null, selectedArchitectureEdgeId: null, architectureImpact: null, architectureImpactLoading: false, architectureFilters: { query: '', category: '', relationshipType: '', provenance: '' }, selectedTaskId: null, selectedTaskEdgeId: null, taskImpact: null, taskImpactLoading: false, taskFilters: { query: '', readiness: '', status: '', approval: '', verification: '', relationshipType: '', blockedOnly: false, independentOnly: false }, selectedAgentId: null, selectedSessionId: null, selectedActivityEventId: null, agentFilters: { query: '', provider: '', origin: '', availability: '', activity: '' } , activityFilters: { agent: '', session: '', task: '', category: '' } };

const array = value => Array.isArray(value) ? value : [];
function el(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(text, className, onClick, attrs = {}) {
  const node = el('button', className, text); node.type = 'button';
  for (const [key, value] of Object.entries(attrs)) { if (key === 'disabled') node.disabled = value === true || value === 'true'; else node.setAttribute(key, value); }
  if (onClick) node.addEventListener('click', onClick);
  return node;
}
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(data.error || 'Request failed.'); error.details = data; throw error; }
  return data;
}
function notify(message) {
  toast.textContent = message; toast.classList.add('visible');
  clearTimeout(notify.timer); notify.timer = setTimeout(() => toast.classList.remove('visible'), 3000);
}
function safeLink(url) {
  const value = String(url || '').trim();
  if (/^(https?:|mailto:|#|\/)/i.test(value) && !/^javascript:/i.test(value)) return value;
  return null;
}
function inlineMarkdown(parent, value) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^\s)]+\))/g;
  let cursor = 0;
  for (const match of String(value).matchAll(pattern)) {
    if (match.index > cursor) parent.append(document.createTextNode(value.slice(cursor, match.index)));
    const token = match[0];
    if (token.startsWith('`')) { const code = el('code', 'inline-code', token.slice(1, -1)); parent.append(code); }
    else if (token.startsWith('**') || token.startsWith('__')) { const strong = document.createElement('strong'); inlineMarkdown(strong, token.slice(2, -2)); parent.append(strong); }
    else if (token.startsWith('*') || token.startsWith('_')) { const em = document.createElement('em'); inlineMarkdown(em, token.slice(1, -1)); parent.append(em); }
    else {
      const matchLink = token.match(/^\[([^\]]+)\]\(([^\s)]+)\)$/); const href = safeLink(matchLink?.[2]);
      if (!href) parent.append(document.createTextNode(matchLink?.[1] || token));
      else { const link = el('a', 'markdown-link', matchLink[1]); link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer'; parent.append(link); }
    }
    cursor = match.index + token.length;
  }
  if (cursor < String(value).length) parent.append(document.createTextNode(String(value).slice(cursor)));
}
function markdownBlock(parent, lines) {
  const text = lines.join('\n').trim(); if (!text) return;
  const paragraph = el('p'); inlineMarkdown(paragraph, text.replace(/\n/g, ' ')); parent.append(paragraph);
}
function renderMarkdown(parent, source) {
  parent.replaceChildren();
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      const language = fence[1] || 'text'; const body = []; index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) body.push(lines[index++]);
      if (index < lines.length) index += 1;
      const wrapper = el('div', 'markdown-code'); const head = el('div', 'markdown-code-head'); head.append(el('span', 'markdown-language', language));
      const copy = button('Copy code', 'button small copy-code', async () => { await copyText(body.join('\n')); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy code'; }, 1200); });
      head.append(copy); const pre = document.createElement('pre'); pre.append(el('code', '', body.join('\n'))); wrapper.append(head, pre); parent.append(wrapper); continue;
    }
    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) { const headingNode = document.createElement(`h${headingMatch[1].length}`); inlineMarkdown(headingNode, headingMatch[2]); parent.append(headingNode); index += 1; continue; }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { parent.append(document.createElement('hr')); index += 1; continue; }
    if (/^\s*>/.test(line)) { const quote = el('blockquote'); const quoteLines = []; while (index < lines.length && /^\s*>/.test(lines[index])) quoteLines.push(lines[index++].replace(/^\s*>\s?/, '')); markdownBlock(quote, quoteLines); parent.append(quote); continue; }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line); const list = document.createElement(ordered ? 'ol' : 'ul');
      while (index < lines.length) { const item = lines[index].match(ordered ? /^\s*\d+[.)]\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/); if (!item) break; const li = el('li'); inlineMarkdown(li, item[1]); list.append(li); index += 1; }
      parent.append(list); continue;
    }
    if (lines[index + 1] && /^\s*\|?.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[index + 1])) {
      const table = el('div', 'markdown-table-wrap'); const tableNode = document.createElement('table'); const rows = [];
      const cells = value => value.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim()); rows.push(cells(line)); index += 2;
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) { rows.push(cells(lines[index++])); }
      const thead = document.createElement('thead'); const tr = document.createElement('tr'); rows[0].forEach(cell => { const th = el('th'); inlineMarkdown(th, cell); tr.append(th); }); thead.append(tr); tableNode.append(thead);
      const tbody = document.createElement('tbody'); rows.slice(1).forEach(row => { const rowNode = document.createElement('tr'); row.forEach(cell => { const td = el('td'); inlineMarkdown(td, cell); rowNode.append(td); }); tbody.append(rowNode); }); tableNode.append(tbody); table.append(tableNode); parent.append(table); continue;
    }
    const paragraphLines = [line]; index += 1;
    while (index < lines.length && lines[index].trim() && !/^\s*(#{1,6})\s|^\s*```|^\s*>|^\s*[-*+]\s+|^\s*\d+[.)]\s+/.test(lines[index])) paragraphLines.push(lines[index++]);
    markdownBlock(parent, paragraphLines);
  }
}
async function copyText(value) {
  try { await navigator.clipboard.writeText(String(value)); notify('Copied to clipboard.'); }
  catch { notify('Clipboard access is unavailable.'); }
}
async function streamAssistant(project, payload) {
  state.streamController = new AbortController();
  const response = await fetch(`/api/projects/${project.id}/assistant/stream`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify(payload), signal: state.streamController.signal });
  if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || 'Assistant request failed.'); }
  const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = ''; let done = false;
  while (!done) { const part = await reader.read(); done = part.done; buffer += decoder.decode(part.value || new Uint8Array(), { stream: !done }); let boundary; while ((boundary = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2); const dataLine = block.split('\n').find(line => line.startsWith('data:')); if (!dataLine) continue; let event; try { event = JSON.parse(dataLine.slice(5).trim()); } catch { continue; }
      if (event.type === 'delta') { state.exchange.answer += event.text || ''; state.exchange.incomplete = true; renderProject(); }
      else if (event.type === 'started') { state.exchange.model = event.model; state.exchange.generating = true; renderProject(); }
      else if (event.type === 'completed') { state.exchange.answer = event.answer || state.exchange.answer; state.exchange.diagnostics = event.diagnostics; state.exchange.generating = false; state.exchange.incomplete = false; state.exchange.completed = true; renderProject(); }
      else if (event.type === 'cancelled' || event.type === 'error') { state.exchange.answer = event.answer || state.exchange.answer; state.exchange.diagnostics = event.diagnostics; state.exchange.generating = false; state.exchange.incomplete = true; state.exchange.error = event.type === 'error'; state.exchange.errorCode = event.code; renderProject(); }
    } }
  state.streamController = null; return state.exchange;
}
function currentProject() { return state.projects.find(p => p.id === state.selectedId) || null; }
function heading(title, right) {
  const row = el('div', 'card-head'); row.append(el('h2', '', title));
  if (right) row.append(right);
  return row;
}
function nav() {
  projectList.replaceChildren();
  for (const project of state.projects) {
    const item = button('', 'project-nav-item', () => openProject(project.id), { 'aria-label': project.name, 'aria-current': String(project.id === state.selectedId) });
    item.title = project.name;
    const initials = el('span', 'project-initials', project.name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase());
    initials.setAttribute('aria-hidden', 'true');
    item.append(el('span', 'project-dot'), initials, el('span', 'project-nav-name', project.name));
    projectList.append(item);
  }
  projectCount.textContent = `${state.projects.length} ${state.projects.length === 1 ? 'project' : 'projects'}`;
}
function topbar(label = 'Workspace') {
  const bar = el('header', 'topbar');
  const crumb = el('div', 'breadcrumb', label); crumb.setAttribute('aria-label', 'Current location');
  const tools = el('div', 'topbar-tools'); tools.append(el('span', 'local-badge', '●  Local workspace'));
  bar.append(crumb, tools); return bar;
}
function pageHead(kicker, title, subtitle, actions = []) {
  const wrap = el('section', 'page-head'), copy = el('div');
  copy.append(el('div', 'eyebrow', kicker), el('h1', 'page-title', title), el('p', 'page-subtitle path-text', subtitle)); wrap.append(copy);
  if (actions.length) { const row = el('div', 'actions'); actions.forEach(item => row.append(item)); wrap.append(row); }
  return wrap;
}
function renderHome() {
  main.replaceChildren(topbar());
  const register = button('＋ Register project', 'button primary', renderRegistration);
  if (!state.projects.length) {
    main.append(pageHead('ENGINEERING WORKSPACE', 'A clear view of your project.', 'Register an existing repository to see its technology stack, structure, documentation, and Git status in one place.'));
    const hero = el('section', 'hero');
    hero.append(el('div', 'eyebrow', 'YOUR PROJECTS, UNDERSTOOD'), el('h2', '', 'Start with a local repository'), el('p', '', 'The workspace scans locally in read-only mode. Dependencies, build output, environment files, credential-like paths, and symbolic links are excluded.'), button('Register your first project', 'button primary', renderRegistration));
    main.append(hero); return;
  }
  main.append(pageHead('ENGINEERING WORKSPACE', 'Your projects', 'Open a project to review its technologies, repository structure, and documentation.', [register]));
  const grid = el('div', 'grid');
  for (const project of state.projects) {
    const card = el('article', 'card'); card.append(heading(project.name, button('Open →', 'button small', () => openProject(project.id))));
    if (project.description) card.append(el('p', 'muted small-text', project.description));
    card.append(el('p', 'small-text muted path-text', project.repositoryPath));
    if (project.lastScan) {
      const chips = el('div', 'stack-row');
      for (const item of project.lastScan.technologies.languages.slice(0, 4)) chips.append(el('span', 'chip', item.name));
      for (const item of project.lastScan.technologies.frameworks.slice(0, 2)) chips.append(el('span', 'chip neutral', item));
      card.append(chips, el('p', 'small-text muted', `Last scanned ${new Date(project.lastScan.scannedAt).toLocaleString()}`));
    } else card.append(el('p', 'small-text muted', 'Not scanned yet'));
    grid.append(card);
  }
  main.append(grid);
}
function renderRegistration() {
  main.replaceChildren(topbar('Workspace / Register project'), pageHead('PROJECT MANAGEMENT', 'Register a project', 'Add an existing local repository. Registration stores a reference; it does not copy or edit project files.'));
  const form = el('form', 'form-card'); form.append(el('h2', '', 'Project details'));
  for (const [name, label, tag, placeholder] of [['name', 'Project name', 'input', 'e.g. Inventory service'], ['repositoryPath', 'Local repository path', 'input', '/Users/you/dev/my-project'], ['description', 'Description', 'textarea', 'What does this project do?']]) {
    const group = el('div', 'field'), id = `field-${name}`, labelNode = el('label', '', label); labelNode.htmlFor = id; group.append(labelNode);
    const input = document.createElement(tag); input.id = id; input.name = name; input.placeholder = placeholder; input.required = name !== 'description';
    if (name === 'repositoryPath') input.autocomplete = 'off'; group.append(input);
    if (name === 'repositoryPath') group.append(el('span', 'field-help', 'Use the full path to the project folder. Symbolic links are not followed during scans.'));
    form.append(group);
  }
  form.append(el('div', 'notice', 'Scans are local and read-only. Common dependency folders, build output, hidden directories, environment files, credential-like filenames, and symlinks are excluded.'));
  const actions = el('div', 'form-actions'); actions.append(button('Cancel', 'button', renderHome));
  const submit = el('button', 'button primary', 'Register project'); submit.type = 'submit'; actions.append(submit); form.append(actions);
  form.addEventListener('submit', async event => {
    event.preventDefault(); submit.disabled = true;
    try { const result = await api('/api/projects/onboard', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) }); await refresh(result.project.id); notify('Project registered and scanned. Review its engineering workspace.'); }
    catch (error) { notify(error.message); submit.disabled = false; }
  });
  main.append(form);
}
async function refresh(selectId = state.selectedId) {
  const result = await api('/api/projects'); state.projects = result.projects;
  state.selectedId = selectId && state.projects.some(p => p.id === selectId) ? selectId : null; nav();
  if (!state.selectedId) { state.scan = null; state.workspace = null; state.architecture = null; renderHome(); return; }
  const project = currentProject(); state.scan = null; state.workspace = null; state.architecture = null; state.workspaceError = null; state.admissionEvaluation = null; state.admissionBusyTaskId = null; state.runtimeApprovals = null; state.runtimeApproval = null; state.runtimeApprovalError = null; state.selectedComponentId = null; state.selectedArchitectureEdgeId = null; state.architectureImpact = null; state.architectureFilters = { query: '', category: '', relationshipType: '', provenance: '' }; state.selectedTaskId = null; state.selectedTaskEdgeId = null; state.taskImpact = null; state.taskFilters = { query: '', readiness: '', status: '', approval: '', verification: '', relationshipType: '', blockedOnly: false, independentOnly: false }; state.selectedAgentId = null; state.selectedSessionId = null; state.selectedActivityEventId = null; state.agentFilters = { query: '', provider: '', origin: '', availability: '', activity: '' }; state.activityFilters = { agent: '', session: '', task: '', category: '' };
  if (project.lastScan) { try { state.scan = (await api(`/api/projects/${project.id}/scan`)).scan; } catch {} }
  await loadRuntimeApprovals(project.id);
  renderProject();
}
async function openProject(id) {
  if (state.selectedId !== id) {
    state.objectiveDraft = '';
    state.correction = null;
    state.discoveryIntent = 'continue';
  }
  state.selectedId = id; state.view = 'overview'; state.documentPath = null; state.document = null; state.exchange = null; state.workspace = null; state.architecture = null; state.workspaceError = null; state.admissionEvaluation = null; state.admissionBusyTaskId = null; state.runtimeApprovals = null; state.runtimeApproval = null; state.runtimeApprovalError = null; state.selectedComponentId = null; state.selectedArchitectureEdgeId = null; state.architectureImpact = null; state.architectureFilters = { query: '', category: '', relationshipType: '', provenance: '' }; state.selectedTaskId = null; state.selectedTaskEdgeId = null; state.taskImpact = null; state.taskFilters = { query: '', readiness: '', status: '', approval: '', verification: '', relationshipType: '', blockedOnly: false, independentOnly: false }; state.selectedAgentId = null; state.selectedSessionId = null; state.selectedActivityEventId = null; state.agentFilters = { query: '', provider: '', origin: '', availability: '', activity: '' }; state.activityFilters = { agent: '', session: '', task: '', category: '' }; nav();
  const project = currentProject(); state.scan = null;
  if (project?.lastScan) { try { state.scan = (await api(`/api/projects/${id}/scan`)).scan; } catch {} }
  await loadRuntimeApprovals(id);
  renderProject();
}
async function loadRuntimeApprovals(projectId) {
  try { state.runtimeApprovals = await api(`/api/projects/${projectId}/agent/runtime?limit=25&offset=0`); state.runtimeApprovalError = null; }
  catch (error) { state.runtimeApprovals = { approvals: [], total: 0 }; state.runtimeApprovalError = error.message; }
}
async function openRuntimeApproval(projectId, runtimeId) {
  state.runtimeApprovalBusy = true; renderProject();
  try { state.runtimeApproval = (await api(`/api/projects/${projectId}/agent/runtime/${runtimeId}`)).task; state.runtimeApprovalError = null; }
  catch (error) { state.runtimeApprovalError = error.message; }
  state.runtimeApprovalBusy = false; renderProject();
}
async function refreshRuntimeApprovals(projectId) {
  state.runtimeApproval = null; state.runtimeApprovalBusy = false; await loadRuntimeApprovals(projectId); renderProject();
}
function renderRuntimeApprovals(project) {
  if (!state.runtimeApprovalError && !state.runtimeApprovalBusy && !state.runtimeApproval &&
      state.runtimeApprovals && !state.runtimeApprovals.approvals?.length) return null;
  const section = el('section', 'card runtime-approval-card');
  section.append(heading('Pending implementation approvals', button('Refresh', 'button small', () => refreshRuntimeApprovals(project.id))));
  section.append(el('p', 'small-text muted', 'Review or reject earlier drafts here. Use the engineering plan for approval.'));
  if (state.runtimeApprovalError) { section.append(el('div', 'notice error-notice', `Approval discovery failed: ${state.runtimeApprovalError}`), button('Retry approval discovery', 'button small', () => refreshRuntimeApprovals(project.id))); return section; }
  const approvals = state.runtimeApprovals?.approvals ?? [];
  if (!approvals.length && !state.runtimeApproval) { section.append(loadingState('Loading implementation approvals')); return section; }
  if (approvals.length) {
    const list = el('div', 'runtime-approval-list');
    for (const item of approvals) {
      const row = button('', 'data-row interactive-row', () => openRuntimeApproval(project.id, item.runtimeId), { 'aria-label': `Review approval ${item.runtimeId}` });
      row.append(el('span', 'data-row-title', item.objective || item.request || item.runtimeId), el('span', 'small-text muted', `${item.runtimeId} · ${item.planDigest}`)); list.append(row);
    }
    section.append(list);
  }
  const task = state.runtimeApproval;
  if (task) {
    const detail = el('div', 'runtime-approval-detail');
    detail.append(el('div', 'eyebrow', 'EXACT PLAN REVIEW'), el('h3', '', task.objective || task.request), el('p', 'small-text muted', `Runtime ${task.runtimeId} · state ${task.state} · digest ${task.planDigest}`));
    const instruction = task.plan?.instruction ?? {};
    const fields = [['Original request', task.request], ['Problem statement', instruction.problemStatement], ['Feedback', (task.feedback ?? []).map(item => item.feedback).join('\n') || 'No feedback recorded'], ['Implementation requirements', (instruction.implementationRequirements ?? []).join('\n')], ['Authorized files', (instruction.authorizedFileScope ?? []).join('\n') || '(none)'], ['Acceptance criteria', (instruction.acceptanceCriteria ?? []).join('\n')], ['Verification requirements', (task.plan?.verificationRequirements ?? instruction.verificationRequirements ?? []).join('\n')], ['Risk', instruction.risk ?? task.plan?.risk ?? 'Not specified'], ['Technical constraints', (instruction.technicalConstraints ?? []).join('\n')], ['Explicit exclusions', (instruction.explicitExclusions ?? []).join('\n')], ['Freshness evidence', task.freshness?.status ?? task.freshnessBinding?.status ?? 'Not available']];
    for (const [label, value] of fields) { const block = el('div', 'runtime-approval-field'); block.append(el('div', 'field-help', label), el('pre', 'runtime-approval-value', String(value ?? 'Not specified'))); detail.append(block); }
    const actions = el('div', 'form-actions');
    if (task.state === 'AWAITING_APPROVAL') {
      actions.append(button(state.runtimeApprovalBusy ? 'Working…' : 'Reject legacy draft', 'button', () => rejectRuntimeApproval(project.id), { disabled: String(state.runtimeApprovalBusy) }));
    }
    actions.append(button('Close', 'button', () => { state.runtimeApproval = null; renderProject(); })); detail.append(actions); section.append(detail);
  }
  return section;
}
async function rejectRuntimeApproval(projectId) {
  const task = state.runtimeApproval; if (!task || state.runtimeApprovalBusy) return;
  state.runtimeApprovalBusy = true; renderProject();
  try { await api(`/api/projects/${projectId}/agent/runtime/${task.runtimeId}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'human-rejected-plan' }) }); notify('Runtime plan rejected and blocked.'); await refreshRuntimeApprovals(projectId); }
  catch (error) { state.runtimeApprovalError = error.message; state.runtimeApprovalBusy = false; renderProject(); }
}
function runTab(id, label) {
  const tab = button(label, 'tab', () => {
    state.view = id;
    state.documentPath = null;
    state.document = null;
    renderProject();
    main.querySelector('.workspace-tabs [aria-selected=true]')?.focus({ preventScroll: true });
  }, { role: 'tab', 'aria-selected': String(state.view === id) });
  tab.addEventListener('keydown', event => {
    const tabs = [...tab.parentElement.children];
    const index = tabs.indexOf(tab);
    const positions = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 };
    if (!Object.hasOwn(positions, event.key)) return;
    event.preventDefault();
    tabs[(positions[event.key] + tabs.length) % tabs.length].click();
  });
  return tab;
}
function renderProject() {
  const project = currentProject(); if (!project) return renderHome();
  main.replaceChildren(topbar('Projects'));
  main.append(pageHead('PROJECT WORKSPACE', project.name, project.description || '', [button('Rescan repository', 'button', () => runScan(project.id))]));
  const tabs = el('div', 'tabbar workspace-tabs'); tabs.setAttribute('role', 'tablist'); tabs.append(runTab('overview', 'Overview'), runTab('agents', 'Agents'), runTab('tasks', 'Tasks'), runTab('architecture', 'Architecture'), runTab('activity', 'Activity'), runTab('changes', 'Changes'), runTab('verification', 'Verification'), runTab('intelligence', 'Intelligence'), runTab('docs', 'Documentation')); main.append(tabs);
  const hint = el('p', 'section-scroll-hint', 'Scroll tabs sideways or use arrow keys for more sections.');
  main.append(hint);
  tabs.setAttribute('aria-label', 'Project sections');
  const active = tabs.querySelector('[aria-selected=true]');
  if (active) tabs.scrollLeft = active.offsetLeft - (tabs.clientWidth - active.offsetWidth) / 2;
  if (!project.lastScan) {
    const model = buildWorkhubModel({ project, workspace: {} });
    main.append(renderLifecyclePanel(model), renderNextAction(model, project), renderWorkhubHeader(project, model));
    const empty = el('section', 'empty-state workhub-empty'); empty.append(el('div', 'eyebrow', 'FIRST STEP'), el('h2', '', 'Understand this repository'), el('p', 'muted', 'A repository scan is the first evidenced stage. It reads project files and Git status without modifying them.')); main.append(empty); return;
  }
  if (!state.scan) { main.append(loadingState('Loading the latest repository scan')); api(`/api/projects/${project.id}/scan`).then(r => { state.scan = r.scan; renderProject(); }).catch(error => notify(error.message)); return; }
  if (state.workspaceError) { main.append(el('section', 'empty-state error-notice', `Workspace intelligence unavailable: ${state.workspaceError}`), button('Retry workspace load', 'button', () => { state.workspace = null; state.workspaceError = null; renderProject(); })); return; }
  if (!state.workspace) { main.append(loadingState('Loading persisted engineering status')); Promise.all([api(`/api/projects/${project.id}/workspace`), api(`/api/projects/${project.id}/workspace/architecture`)]).then(([workspace, architecture]) => { state.workspace = workspace.workspace; state.architecture = architecture.architecture; state.workspaceError = null; renderProject(); }).catch(error => { state.workspaceError = error.message; renderProject(); }); return; }
  if (state.view !== 'overview') {
    const approvals = renderRuntimeApprovals(project);
    if (approvals) main.append(approvals);
  }
  if (state.view === 'docs') renderDocuments(project);
  else if (state.view === 'agents') renderAgents(project);
  else if (state.view === 'tasks') renderTasks(project);
  else if (state.view === 'architecture') renderArchitecture(project);
  else if (state.view === 'activity') renderActivity(project);
  else if (state.view === 'changes') renderChanges(project);
  else if (state.view === 'verification') renderVerification(project);
  else if (state.view === 'intelligence') renderIntelligence(project);
  else renderOverview(project);
}
function loadingState(label) {
  const loading = el('section', 'loading-state workhub-loading'); loading.setAttribute('role', 'status'); loading.setAttribute('aria-live', 'polite'); loading.setAttribute('aria-busy', 'true');
  loading.append(el('span', 'loading-label', label));
  const bars = el('div', 'loading-skeleton'); for (const width of ['72%', '94%', '58%']) { const bar = el('span', 'skeleton-line'); bar.style.width = width; bars.append(bar); }
  loading.append(bars); return loading;
}
function renderWorkhubHeader(project, model) {
  const card = el('details', 'workhub-detail-disclosure');
  card.append(el('summary', '', `Repository details · ${model.health.repositoryFreshness}`));
  const meta = el('div', 'workhub-project-meta');
  const repo = el('div', 'workhub-meta-item'); repo.append(el('span', 'eyebrow', 'REPOSITORY'), el('code', 'workhub-repository', project.repositoryPath || project.repositoryRoot || 'Unavailable')); meta.append(repo);
  const lifecycle = el('div', 'workhub-meta-item'); lifecycle.append(el('span', 'eyebrow', 'ENGINEERING STATUS'), statusPill(model.health.engineeringStatus)); meta.append(lifecycle);
  const freshness = el('div', 'workhub-meta-item'); freshness.append(el('span', 'eyebrow', 'REPOSITORY FRESHNESS'), statusPill(model.health.repositoryFreshness)); meta.append(freshness);
  const lastScan = project.lastScanAt ?? project.lastScan?.scannedAt ?? project.lastScan?.completedAt ?? null;
  const scan = el('div', 'workhub-meta-item'); scan.append(el('span', 'eyebrow', 'LAST SCAN'), el('span', 'small-text', lastScan && Number.isFinite(Date.parse(lastScan)) ? new Date(lastScan).toLocaleString() : project.lastScan ? 'Recorded; timestamp unavailable' : 'Not scanned')); meta.append(scan);
  const activity = el('div', 'workhub-meta-item'); activity.append(el('span', 'eyebrow', 'LAST OBSERVED ACTIVITY'), el('span', 'small-text', formatObservedTime(model.health.observedActivityAt))); meta.append(activity);
  card.append(meta); return card;
}
function formatObservedTime(value) { return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'No persisted activity'; }
function renderLifecyclePanel(model) {
  const node = panel('Engineering lifecycle', null, el('span', 'small-text muted', `${model.progress.completed} of ${model.progress.total} stages evidenced`));
  const visual = el('div', 'workhub-lifecycle'); const progress = document.createElement('progress'); progress.max = model.progress.total; progress.value = model.progress.completed;
  progress.setAttribute('aria-label', `Engineering lifecycle: ${model.progress.completed} of ${model.progress.total} stages have current completion evidence`); visual.append(progress);

  const list = document.createElement('ol'); list.className = 'workhub-stage-list';
  for (const [index, item] of model.stages.entries()) {
    const row = document.createElement('li'); row.className = `workhub-stage workhub-stage-${item.status.toLowerCase().replaceAll('_', '-')}`;
    const body = el('div', 'workhub-stage-body'); body.append(el('strong', '', item.label), el('span', 'small-text muted', item.detail));
    const pill = statusPill(item.status); pill.setAttribute('aria-label', `${item.label}: ${item.status.replaceAll('_', ' ')}`);
    row.append(el('span', 'workhub-stage-number', String(index + 1)), body, pill); list.append(row);
  }
  const detail = el('details', 'stage-details');
  detail.append(el('summary', '', 'Review all stages'), list);
  const stage = model.stages.find(item => item.status !== 'COMPLETED');
  visual.append(detail);
  node.append(el('strong', 'current-stage', stage?.label ?? 'All stages evidenced'), visual);
  return node;
}
function reviewAdvice(workspace) {
  return workspace?.repositoryStatus === 'CURRENT'
    ? 'Source is current. Review the affected requirements and plan. Historical approval does not cover a new revision.'
    : 'Run ec-archaitech projects refresh in the project, then review the affected requirements and plan.';
}
function renderNextAction(model, project) {
  const stale = state.workspace?.engineeringPlans?.status === 'STALE';
  const action = stale ? { title: 'Review the previous plan', target: 'tasks',
    detail: reviewAdvice(state.workspace) } : model.nextAction; const content = el('div', 'workhub-next-action');
  content.append(el('h3', '', action.title), el('p', 'small-text', action.detail));
  const label = action.target === 'scan' ? 'Scan repository' : action.target === 'tasks' ? 'Open Tasks' : action.target === 'activity' ? 'Open Activity' : action.target === 'verification' ? 'Open Verification' : action.target === 'intelligence' ? 'Open project intelligence' : action.target === 'guided-discovery' ? 'Open guided discovery' : 'Review engineering journey';
  content.append(button(label, 'button primary', () => {
    if (action.target === 'scan') return runScan(project.id);
    if (['tasks', 'activity', 'verification', 'intelligence'].includes(action.target)) { state.view = action.target; renderProject(); return; }
    const id = action.target === 'guided-discovery' ? 'guided-discovery-panel' : 'engineering-journey'; const target = document.getElementById(id);
    if (target) { target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }); if (action.id === 'approval' || action.id === 'scope') { const details = target.querySelector('details'); if (details) details.open = true; } target.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); }
  }));
  const panelNode = panel('Next recommended action', content); panelNode.classList.add('workhub-action-panel'); return panelNode;
}
function renderTaskProgress(model) {
  if (state.workspace.engineeringPlans?.status === 'STALE') {
    const content = el('div', 'workhub-task-progress');
    content.append(el('p', 'small-text', 'Schedule counts are unavailable until the plan is current.'),
      el('p', 'small-text', `Observed runtime tasks: ${model.tasks.runtimeObserved}`),
      button('Review task history', 'button small', () => { state.view = 'tasks'; renderProject(); }));
    return panel('Task progress', content);
  }
  const counts = model.tasks; const cards = el('div', 'workhub-task-counts');
  for (const [label, value, description] of [['Approved schedule', counts.approvedScheduled, 'Current plan-bound tasks'], ['Ready', counts.ready, 'Dependencies satisfied'], ['Waiting', counts.waiting, 'Prerequisites remain'], ['Schedule marked complete', counts.completed, 'Orchestration state only; not implementation evidence'], ['Blocked', counts.blocked, 'Current schedule state'], ['Runtime observed', counts.runtimeObserved, 'Separate runtime records']]) {
    const item = el('div', 'workhub-count-card'); item.append(el('span', 'eyebrow', label), el('strong', 'workhub-count-value', String(value)), el('span', 'small-text muted', description)); cards.append(item);
  }
  const content = el('div', 'workhub-task-progress'); content.append(cards, el('p', 'small-text muted', 'Approved scheduled tasks and observed runtime tasks are distinct. A schedule does not authorize execution.'), button('View task dependencies', 'button small', () => { state.view = 'tasks'; renderProject(); }));
  return panel('Task progress', content);
}
function renderEngineeringProgress(model) {
  const content = el('div', 'engineering-progress-content');
  if (!model.plan || model.workPackageState !== 'CURRENT') {
    const message = model.workPackageState === 'WAITING' ? 'The current plan is awaiting exact-plan approval. Work packages and implementation tasks are not yet actionable.'
      : model.workPackageState === 'BLOCKED' ? 'Planning or approval records conflict. Work-package progress is unavailable until the records are reconciled.'
        : model.workPackageState === 'UNAVAILABLE' ? 'The approved plan or its task records could not be verified.'
          : 'No current approved engineering plan is recorded.';
    content.append(emptyPanel(message));
    return panel('Engineering work progress', content);
  }
  const binding = model.plan;
  const identity = el('details', 'stage-details');
  identity.append(el('summary', '', `${binding.title} · revision ${binding.planRevision}`),
    el('p', 'small-text muted detail-break', `Project ${binding.projectId} · Plan ${binding.planId} · ${binding.planDigest}`));
  content.append(identity);
  content.append(el('p', 'notice', `Work-package acceptance records: ${model.workProgress.acceptanceRecords}. Native qualification evidence: ${model.capabilities.evidence}. No package is marked accepted without an authoritative acceptance record.`));
  const percent = model.workProgress.taskEvidencePercent;
  if (percent == null) content.append(el('p', 'small-text muted', 'Verified task progress: NOT_AVAILABLE'));
  else {
    const progress = document.createElement('progress'); progress.max = 100; progress.value = percent; progress.setAttribute('aria-label', `Verified task evidence: ${model.workProgress.verifiedTaskCompletion} of ${model.workProgress.total} plan work items`);
    content.append(progress, el('p', 'small-text muted', `Verified task evidence: ${model.workProgress.verifiedTaskCompletion}/${model.workProgress.total} (${percent}%). Counts require a completed runtime record, completion evidence and passed recorded verification for every task command; this is not package acceptance.`));
  }
  const cards = el('div', 'workhub-task-counts');
  for (const [label, value, description] of [
    ['Plan work items', model.workProgress.total, 'From the current approved plan'],
    ['Ready', model.workProgress.counts.READY, 'Current schedule readiness'],
    ['In progress', model.workProgress.counts.IN_PROGRESS, 'Persisted runtime activity'],
    ['Waiting', model.workProgress.counts.WAITING, 'Prerequisites or verification remain'],
    ['Blocked', model.workProgress.counts.BLOCKED + model.workProgress.counts.FAILED + model.workProgress.counts.INTERRUPTED, 'Blockers, failures or interruptions'],
    ['Verification outstanding', model.workProgress.outstandingVerification, 'Required commands without a passed evidence record'],
    ['Acceptance criteria outstanding', model.workProgress.outstandingAcceptanceCriteria, 'No per-criterion acceptance projection is available'],
  ]) { const item = el('div', 'workhub-count-card'); item.append(el('span', 'eyebrow', label), el('strong', 'workhub-count-value', String(value)), el('span', 'small-text muted', description)); cards.append(item); }
  content.append(cards);
  const blockers = model.workPackages.filter(item => ['BLOCKED', 'FAILED', 'INTERRUPTED'].includes(item.status));
  const blockerList = el('div', 'workhub-blocker-list');
  for (const item of blockers) blockerList.append(el('div', 'data-row', `${item.id}: ${item.statusReason}`));
  if (!blockers.length) blockerList.append(emptyPanel('No current task blockers are recorded.'));
  content.append(panel('Current blockers', blockerList));
  content.append(button('Inspect work packages and verification', 'button small', () => { state.view = 'tasks'; renderProject(); }));
  return panel('Engineering work progress', content);
}

function renderPlanWorkPackages(model) {
  const content = el('div', 'approved-work-items');
  if (!model.plan || model.workPackageState !== 'CURRENT' || !model.workPackages.length) {
    const message = model.workPackageState === 'WAITING' ? 'A plan is pending approval. Work items are shown as a proposal in the Engineering journey, not as actionable approved work.'
      : model.supersededPlans.length ? 'No current approved plan is available. Superseded plan revisions are retained below for history.'
        : 'No current approved plan work items are available.';
    content.append(emptyPanel(message));
    for (const oldPlan of model.supersededPlans) {
      const row = el('div', 'data-row'); row.append(el('strong', 'data-row-title', `${oldPlan.planId} revision ${oldPlan.planRevision}`), statusPill('SUPERSEDED'), el('span', 'small-text muted', oldPlan.objective ?? 'Prior plan revision')); content.append(row);
    }
    return panel('Approved plan work packages and tasks', content);
  }
  content.append(el('p', 'small-text muted detail-break', `Project plan ${model.plan.planId} revision ${model.plan.planRevision} · ${model.plan.planDigest} · Schedule ${model.workProgress.scheduleStatus} · Execution authorization: not granted`));
  for (const item of model.workPackages) {
    const card = document.createElement('details'); card.className = 'work-package-card';
    const summary = document.createElement('summary'); summary.append(el('span', 'work-package-title', `${item.kind === 'WORK_PACKAGE' ? 'Work package' : 'Plan task'} ${item.id} · ${item.name}`), statusPill(item.status.replaceAll('_', '-')));
    const body = el('div', 'work-package-body');
    body.append(el('p', 'small-text', item.purpose || 'Purpose not specified by the plan.'), el('p', 'small-text muted', `Plan ${item.planId} revision ${item.planRevision} · task ${item.taskId} · schedule ${item.scheduleStatus} · readiness ${item.readiness} · runtime ${item.executionStatus}`));
    body.append(el('p', 'small-text muted', `Scope: ${item.description || 'Not specified by the plan.'}`));
    body.append(el('p', 'small-text muted detail-break', `Requirements: ${item.requirementIds.join(', ') || 'None recorded'} · Mapping: ${item.requirementMapping}`));
    const files = item.authorizedFiles.length ? item.authorizedFiles.join(', ') : 'No authorized files recorded';
    body.append(el('p', 'small-text muted detail-break', `Authorized files: ${files} · ${item.authorizedFilesMapping}`));
    body.append(el('p', 'small-text muted', `Dependencies: ${item.dependencies.join(', ') || 'None'}`));
    if (item.blockers.length) body.append(el('p', 'notice', `Blocker: ${item.blockers.join(' ')}`));
    body.append(el('p', 'small-text muted', `Status explanation: ${item.statusReason}`));
    const criteria = el('div', 'work-package-criteria'); criteria.append(el('h4', '', `Acceptance criteria · ${item.outstandingAcceptanceCriteria} outstanding`));
    if (item.acceptanceCriteria.length) {
      const list = document.createElement('ul'); for (const criterion of item.acceptanceCriteria) { const row = document.createElement('li'); row.append(el('span', '', criterion.text), statusPill(criterion.status)); list.append(row); } criteria.append(list);
    } else criteria.append(el('p', 'small-text muted', 'No criteria are recorded.'));
    body.append(criteria);
    const task = el('div', 'work-package-associated-task'); task.append(el('h4', '', `Associated task ${item.taskId}`), el('p', 'small-text muted', `Task status: ${item.executionStatus} · schedule readiness: ${item.readiness}`));
    task.append(el('p', 'small-text muted', `Task counts · total ${item.taskCounts.total} · verified completed ${item.taskCounts.completed} · ready ${item.taskCounts.ready} · waiting ${item.taskCounts.waiting} · blocked ${item.taskCounts.blocked}`));
    task.append(el('p', 'small-text muted', `Next action: ${item.nextAction}`));
    if (item.implementationEvidence) task.append(el('p', 'small-text muted detail-break', `Recorded completion evidence: ${item.implementationEvidence}`));
    else task.append(el('p', 'small-text muted', 'No implementation completion evidence is recorded.'));
    if (item.changedFiles.length) task.append(el('p', 'small-text muted detail-break', `Observed changed files: ${item.changedFiles.map(file => file.path ?? 'path unavailable').join(', ')}`));
    if (item.activity.length) task.append(el('p', 'small-text muted', `Persisted task activity: ${item.activity.map(event => `${event.type ?? 'event'} · ${event.timestamp ?? 'time unavailable'} · ${event.source ?? 'source unavailable'}`).join(' | ')}`));
    const verification = el('div', 'work-package-verification'); verification.append(el('h4', '', `Verification · ${item.verificationStatus}`));
    if (!item.verification.length) verification.append(el('p', 'small-text muted', 'NOT_SPECIFIED · No task-level verification command is recorded.'));
    for (const check of item.verification) {
      const row = el('div', 'verification-evidence-row'); row.append(el('code', 'verification-command', check.command), statusPill(check.status.replaceAll('_', '-')));
      row.append(el('span', 'small-text muted', 'Expected outcome: not specified by the approved plan.'));
      if (check.record) row.append(el('span', 'small-text muted', `Last recorded: ${check.record.completedAt ?? check.record.startedAt ?? 'timestamp unavailable'} · exit ${check.record.exitCode ?? 'unknown'} · ${check.evidence.join(', ') || 'no evidence reference'}`));
      else row.append(el('span', 'small-text muted', 'NOT_RUN · This command exists in the approved plan; no matching persisted execution record was found.'));
      row.append(el('span', 'small-text muted', `Independent verification: ${check.independentStatus}`)); verification.append(row);
    }
    task.append(verification); task.append(el('p', 'notice', `Execution authorization: not granted · Provider dispatch: ${model.capabilities.providerDispatch}. Schedule readiness does not start a provider.`));
    body.append(task); card.append(summary, body); content.append(card);
  }
  if (model.planVerification.length) {
    const planChecks = el('div', 'work-package-verification'); planChecks.append(el('h4', '', 'Plan-level verification requirements'));
    for (const check of model.planVerification) {
      const row = el('div', 'verification-evidence-row'); row.append(el('code', 'verification-command', check.command), statusPill(check.status.replaceAll('_', '-')), el('span', 'small-text muted', `${check.association === 'TASK_BOUND' ? `Tasks: ${check.taskIds.join(', ')}` : 'Task mapping not specified'} · independent verification: UNVERIFIED`)); planChecks.append(row);
    }
    content.append(planChecks);
  }
  if (model.supersededPlans.length) {
    const historical = document.createElement('details'); historical.className = 'superseded-plan-list'; const summary = document.createElement('summary'); summary.textContent = `Superseded revisions · ${model.supersededPlans.length}`; historical.append(summary);
    for (const oldPlan of model.supersededPlans) historical.append(el('p', 'small-text muted detail-break', `${oldPlan.planId} revision ${oldPlan.planRevision} · ${oldPlan.planDigest} · ${oldPlan.objective ?? 'prior revision'}`)); content.append(historical);
  }
  return panel('Approved plan work packages and tasks', content);
}
function renderProjectHealth(model, workspace) {
  const health = model.health; const list = el('div', 'data-list workhub-health-list');
  for (const [label, value, detail] of [['Engineering status', health.engineeringStatus, 'Workspace status projection'], ['Open blockers', health.blockers, 'Observed risk records'], ['Known risks', health.risks, 'Risk register entries'], ['Verification', health.verification, 'Recorded command evidence only'], ['Planning consistency', health.planningConsistency, 'Read-model consistency result'], ['Active agents', health.activeAgents, 'Persisted activity projection']]) {
    const row = el('div', 'data-row'); row.append(el('span', 'data-row-title', label), statusPill(value), el('span', 'small-text muted', detail)); list.append(row);
  }
  const persistedTaskCount = workspace.project ? workspace.project.totalTaskCount : null;
  const persistedTasks = el('div', 'data-row');
  persistedTasks.append(el('span', 'data-row-title', 'Persisted workspace tasks'), el('strong', '', Number.isSafeInteger(persistedTaskCount) && persistedTaskCount >= 0 ? String(persistedTaskCount) : 'Unknown'), el('span', 'small-text muted', 'Workspace task records; separate from approved schedule and runtime counts'));
  list.append(persistedTasks);
  for (const issue of array(workspace.risks).filter(item => ['open', 'blocked'].includes(String(item.status ?? '').toLowerCase()) || item.severity === 'blocker').slice(0, 4)) list.append(el('p', 'small-text workhub-risk', `${issue.description} · ${issue.severity ?? 'unknown'} severity`));
  return panel('Project health', list);
}
function renderRecentActivity(model) {
  const list = el('div', 'workhub-activity-list');
  for (const event of model.activity) {
    const row = el('article', 'workhub-activity-item'); row.append(el('time', 'small-text muted', formatObservedTime(event.observedAt)), el('strong', '', event.type ?? event.kind ?? 'Unknown event'));
    const details = [event.provider ?? event.source ?? event.origin, event.taskId ? `Task ${event.taskId}` : null].filter(Boolean).join(' · ') || 'No task or provider association';
    row.append(el('span', 'small-text muted', details), provenanceLine(event.provenance)); list.append(row);
  }
  const content = el('div', 'workhub-recent-activity-content');
  if (state.recentActivityLoading) content.append(el('p', 'small-text muted', 'Loading latest persisted activity…'));
  else if (state.recentActivityError) content.append(el('p', 'notice error-notice', `Recent activity unavailable: ${state.recentActivityError}`), button('Retry recent activity', 'button small', () => { state.recentActivityKey = null; renderProject(); }));
  else if (list.childElementCount) content.append(list);
  else content.append(emptyPanel('No persisted activity has been observed for this project.'));
  content.append(button('Open full Activity history', 'button small', () => { state.view = 'activity'; renderProject(); }));
  return panel('Recent activity', content);
}
function renderCapabilities(model) {
  const list = el('div', 'data-list');
  for (const [label, value, detail] of [['Work-package evidence', model.capabilities.evidence, `${model.capabilities.evidenceCode} · qualification remains deferred`], ['Codex/provider dispatch', model.capabilities.providerDispatch, 'No provider is launched from the Workhub.'], ['Execution authorization', model.capabilities.executionAuthorization, 'Plan approval and task scheduling grant no execution authority.']]) {
    const row = el('div', 'data-row'); row.append(el('span', 'data-row-title', label), statusPill(value), el('span', 'small-text muted', detail)); list.append(row);
  }
  return panel('Capability boundaries', list);
}
function ensureRecentActivity(project, workspace) {
  const total = Number(workspace.activity?.total ?? 0);
  const key = `${project.id}:${workspace.freshness?.sourceDigest ?? ''}:${total}`;
  if (state.recentActivityKey === key) return;
  state.recentActivityKey = key; state.recentActivity = null; state.recentActivityError = null; state.recentActivityLoading = true;
  api(`/api/projects/${project.id}/workspace/activity?offset=${Math.max(0, total - 5)}&limit=5`).then(result => {
    if (state.recentActivityKey !== key) return;
    state.recentActivity = array(result.items); state.recentActivityLoading = false;
    if (currentProject()?.id === project.id && state.view === 'overview') renderProject();
  }).catch(error => {
    if (state.recentActivityKey !== key) return;
    state.recentActivityError = error.message; state.recentActivityLoading = false;
    if (currentProject()?.id === project.id && state.view === 'overview') renderProject();
  });
}
function statusPill(value, extra = '') { const text = String(value ?? 'unknown'); return el('span', `status-pill status-${text.toLowerCase().replaceAll('_', '-')}${extra ? ` ${extra}` : ''}`, text.replaceAll('-', ' ')); }
function provenanceLine(value) { const kind = value?.kind ?? 'unverified'; return el('span', `provenance provenance-${kind}`, `${kind} · ${(value?.evidence ?? []).slice(0, 2).join(', ') || 'no evidence'}`); }
function panel(title, content, right = null) { const card = el('section', 'card workspace-panel'); card.append(heading(title, right)); if (content) card.append(content); return card; }
function emptyPanel(message = 'No data is available for this project yet.') { return el('div', 'empty-state compact-empty', message); }
function svgElement(tag, attributes = {}) { const node = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value)); return node; }
function graphText(value, fallback = 'Unknown') { const text = String(value ?? fallback); return text.length > 28 ? `${text.slice(0, 25)}…` : text; }
function graphClass(value) { return String(value ?? 'default').toLowerCase().replace(/[^a-z0-9_-]+/g, '-'); }
function graphLayout(nodes, edges) {
  const width = 920, rowHeight = 104, columns = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(Math.max(nodes.length, 1))))), spacing = width / (columns + 1), positions = new Map();
  nodes.forEach((node, index) => positions.set(node.id, { x: spacing * ((index % columns) + 1), y: 70 + Math.floor(index / columns) * rowHeight }));
  return { width, height: Math.max(220, 120 + Math.ceil(Math.max(nodes.length, 1) / columns) * rowHeight), positions, edges };
}
function interactiveGraph({ nodes, edges, selectedId, selectedEdgeId = null, onSelect, onSelectEdge = null, onClearSelection = null, ariaLabel, emptyMessage = 'No relationships are available.' }) {
  const graphNodes = [...nodes];
  const known = new Set(graphNodes.map(node => node.id));
  for (const edge of edges) for (const endpoint of [edge.source, edge.target]) {
    if (endpoint && !known.has(endpoint)) {
      graphNodes.push({ id: endpoint, label: endpoint, meta: 'Unresolved relationship endpoint', category: 'unresolved' });
      known.add(endpoint);
    }
  }
  if (!graphNodes.length) return emptyPanel(emptyMessage);
  const graph = graphLayout(graphNodes, edges), shell = el('div', 'graph-shell'), toolbar = el('div', 'graph-toolbar');
  const status = el('span', 'small-text muted graph-status', 'Drag to pan · scroll to zoom · select a node or relationship');
  const zoomOut = button('−', 'button small graph-control', () => zoomBy(0.85), { 'aria-label': 'Zoom out' });
  const zoomIn = button('+', 'button small graph-control', () => zoomBy(1.18), { 'aria-label': 'Zoom in' });
  const fit = button('Fit view', 'button small graph-control', () => resetView(), { 'aria-label': 'Fit graph to view' });
  toolbar.append(status, zoomOut, zoomIn, fit);
  if (selectedId || selectedEdgeId) toolbar.append(button('Clear selection', 'button small graph-control', () => onClearSelection?.(), { 'aria-label': 'Clear graph selection' }));
  shell.append(toolbar);
  const viewport = el('div', 'graph-viewport'); viewport.tabIndex = 0; viewport.setAttribute('role', 'application'); viewport.setAttribute('aria-label', ariaLabel);
  const svg = svgElement('svg', { viewBox: `0 0 ${graph.width} ${graph.height}`, role: 'img', 'aria-label': ariaLabel });
  const defs = svgElement('defs'); const marker = svgElement('marker', { id: `arrow-${ariaLabel.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' }); marker.append(svgElement('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'currentColor' })); defs.append(marker); svg.append(defs);
  const layer = svgElement('g'); svg.append(layer); let scale = 1, offsetX = 0, offsetY = 0, dragging = false, dragStart;
  function applyTransform() { layer.setAttribute('transform', `translate(${offsetX} ${offsetY}) scale(${scale})`); }
  function resetView() { scale = 1; offsetX = 0; offsetY = 0; applyTransform(); }
  function zoomBy(factor, point = { x: graph.width / 2, y: graph.height / 2 }) { const next = Math.min(8, Math.max(.55, scale * factor)); const ratio = next / scale; offsetX = point.x - (point.x - offsetX) * ratio; offsetY = point.y - (point.y - offsetY) * ratio; scale = next; applyTransform(); }
  function pointFromEvent(event) { const rect = svg.getBoundingClientRect(); return { x: ((event.clientX - rect.left) / rect.width) * graph.width, y: ((event.clientY - rect.top) / rect.height) * graph.height }; }
  for (const edge of edges) {
    const source = graph.positions.get(edge.source), target = graph.positions.get(edge.target);
    if (!source || !target) continue;
    const edgeId = edge.id ?? `${edge.source}:${edge.target}:${edge.label ?? 'relationship'}`;
    const touches = selectedId && (edge.source === selectedId || edge.target === selectedId);
    const selectedClass = selectedEdgeId === edgeId ? ' graph-edge-selected' : '';
    const connectedClass = touches ? ' graph-edge-connected' : selectedId ? ' graph-edge-dimmed' : '';
    const line = svgElement('line', { x1: source.x, y1: source.y, x2: target.x, y2: target.y, class: `graph-edge-line graph-edge-${graphClass(edge.provenance ?? 'unresolved')}${selectedClass}${connectedClass}`, 'data-edge-id': edgeId, 'data-source': edge.source, 'data-target': edge.target, 'marker-end': `url(#${marker.id})`, role: 'button', tabindex: 0, 'aria-label': `${edge.label || 'relationship'} from ${edge.source} to ${edge.target}` });
    const edgeTitle = svgElement('title'); edgeTitle.textContent = `${edge.label || 'relationship'}: ${edge.source} → ${edge.target}`; line.append(edgeTitle);
    const selectEdge = event => { event?.stopPropagation?.(); line.focus?.(); onSelectEdge?.(edge, line); };
    line.addEventListener('click', selectEdge); line.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectEdge(event); } }); layer.append(line);
  }
  for (const node of graphNodes) {
    const position = graph.positions.get(node.id), connected = selectedId && edges.some(edge => (edge.source === selectedId && edge.target === node.id) || (edge.target === selectedId && edge.source === node.id));
    const dimmed = selectedId && selectedId !== node.id && !connected ? ' graph-node-dimmed' : '';
    const group = svgElement('g', { class: `graph-node graph-node-${graphClass(node.category)}${selectedId === node.id ? ' graph-node-selected' : ''}${connected ? ' graph-node-connected' : ''}${dimmed}`, transform: `translate(${position.x} ${position.y})`, tabindex: 0, role: 'button', 'aria-label': `${node.label}${node.meta ? `, ${node.meta}` : ''}`, 'data-node-id': node.id });
    const rect = svgElement('rect', { x: -112, y: -28, width: 224, height: 56, rx: 9 }); const title = svgElement('title'); title.textContent = `${node.label}${node.meta ? ` · ${node.meta}` : ''}`; const label = svgElement('text', { x: 0, y: -2, 'text-anchor': 'middle', class: 'graph-node-label' }); label.textContent = graphText(node.label); const meta = svgElement('text', { x: 0, y: 17, 'text-anchor': 'middle', class: 'graph-node-meta' }); meta.textContent = graphText(node.meta, ''); group.append(rect, title, label, meta);
    const selectNode = () => { group.focus(); onSelect?.(node.id, group); }; group.addEventListener('click', selectNode); group.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectNode(); } }); layer.append(group);
  }
  svg.addEventListener('wheel', event => { event.preventDefault(); zoomBy(event.deltaY < 0 ? 1.1 : .9, pointFromEvent(event)); }, { passive: false });
  svg.addEventListener('pointerdown', event => { if (event.target.closest?.('.graph-node, .graph-edge-line')) return; dragging = true; dragStart = { x: event.clientX, y: event.clientY, offsetX, offsetY }; svg.setPointerCapture(event.pointerId); });
  svg.addEventListener('pointermove', event => { if (!dragging) return; offsetX = dragStart.offsetX + (event.clientX - dragStart.x) * (graph.width / svg.getBoundingClientRect().width); offsetY = dragStart.offsetY + (event.clientY - dragStart.y) * (graph.height / svg.getBoundingClientRect().height); applyTransform(); });
  svg.addEventListener('pointerup', event => { dragging = false; svg.releasePointerCapture?.(event.pointerId); });
  applyTransform(); viewport.append(svg); shell.append(viewport); return shell;
}

function planningPanel(workspace) {
  const planning = el('div', 'data-list planning-record-list');
  const entries = [
    ['Lifecycle', workspace.lifecycle, value => value?.record?.state ?? 'No lifecycle record'],
    ['Requirements', workspace.requirements, value => value?.record ? `${value.record.requirements.length} requirements · revision ${value.record.revision}` : 'No requirements register'],
    ['Architecture decisions', workspace.architectureDecisions, value => value?.record ? `${value.record.decisions.length} decisions · revision ${value.record.revision}` : 'No architecture decisions'],
    ['Engineering plans', workspace.engineeringPlans, value => value?.record ? `${value.record.plans.length} plans · ${value.status === 'CONFLICT' || value.status === 'UNAVAILABLE' ? 'approval status unavailable' : value.record.approvals.length + ' approvals'}` : 'No engineering plans'],
    ['Delivery and feedback evidence', workspace.deliveryFeedback, value => value?.record ? `${value.record.deliveries.length} delivery snapshots · ${value.record.feedback.length} feedback records` : 'No delivery/feedback evidence'],
  ];
  for (const [label, value, summary] of entries) {
    const row = el('div', 'data-row');
    row.append(el('span', 'data-row-title', label), statusPill(value?.status ?? 'UNAVAILABLE'), el('span', 'small-text muted', summary(value)));
    if (value?.diagnostics?.length) row.append(el('span', 'small-text muted', value.diagnostics.join(' · ')));
    planning.append(row);
  }
  appendAlternatives(planning, workspace);
  planning.append(el('p', 'small-text muted', 'Planning records are persisted, project-bound read models. Approval is displayed for traceability only and does not grant execution authority.'));
  const capability = workspace.authorization?.workPackageEvidence;
  planning.append(el('div', 'notice', `Work-package evidence: ${capability?.status ?? 'DEFERRED'} · ${capability?.code ?? 'EVIDENCE_CAPABILITY_DEFERRED'}. ${capability?.reason ?? 'Native evidence filesystem security qualification is incomplete.'} Planning, requirements, approvals, and scheduling remain available. Required future qualification: ${capability?.requiredFutureQualification ?? 'independent containment review'}.`));
  return panel('Planning workspace', planning);
}

function reviewDetails(label, ...children) {
  const details = el('details', 'execution-details detail-break');
  details.append(el('summary', '', label), ...children);
  return details;
}

function guidedDiscoveryPanel(project, workspace) {
  const record = workspace.planning?.discovery?.record, session = record?.sessions?.at(-1) ?? null;
  const content = el('div', 'guided-discovery');
  const reqRegistry = workspace.requirements?.record;
  const initiativeProjection = workspace.planning?.requirementInitiatives;
  if (initiativeProjection?.status === 'CONFLICT') {
    content.append(el('div', 'notice error-notice', 'Requirements initiative authority conflicts with the stored records. Review is unavailable until recovery.'));
    return panel('Guided engineering discovery', content);
  }
  if (initiativeProjection?.status === 'CURRENT') {
    const archive = el('section', 'requirements-review');
    archive.append(heading('Requirements initiatives', statusPill('CURRENT')));
    for (const initiative of initiativeProjection.initiatives) {
      archive.append(heading(`${initiative.name} · ${initiative.initiativeId}`, statusPill(initiative.status)));
      archive.append(el('p', 'small-text muted path-text', `Requirements revision ${initiative.requirementsRevision} · ${initiative.digestKind} digest ${initiative.requirementsDigest} · discovery ${initiative.discoverySessionId}`));
      if (initiative.initiativeId === 'EER') {
        const decision = initiativeProjection.deferral;
        archive.append(el('p', 'small-text path-text', `Deferred by ${decision.principalId} · membership sequence ${decision.membershipSequence} · event ${decision.eventId} · ${decision.recordedAt}`));
        archive.append(el('p', 'small-text muted', `Reason: ${decision.reason}`));
        for (const requirement of initiative.requirements) {
          archive.append(heading(`${requirement.requirementId} · ${requirement.classification}`, statusPill(requirement.status)),
            el('p', 'small-text', requirement.text));
          const criteria = el('ul', 'small-text');
          for (const criterion of requirement.acceptanceCriteria) criteria.append(el('li', '', criterion));
          archive.append(criteria);
          if (requirement.dependencies?.length) archive.append(el('p', 'small-text muted', `Depends on ${requirement.dependencies.join(', ')}`));
        }
      }
    }
    content.append(archive);
  }
  const scanStale = session && session.scanIdentity?.scanAt !== project.lastScanAt;
  const stage = session?.status === 'CONFIRMED' ? 'Requirements confirmed' : session?.status === 'REQUIREMENTS_REVIEW' && session.requirementIds?.length ? 'Requirements review' : session?.status === 'REQUIREMENTS_REVIEW' ? 'Ready to formulate requirements' : session ? 'Clarifying questions' : 'Describe the outcome';
  const header = el('div', 'guided-discovery-head'); header.append(el('div', 'eyebrow', 'PROJECT UNDERSTANDING'), statusPill(scanStale ? 'STALE_SCAN' : stage.replaceAll(' ', '_'))); content.append(header);
  if (!session || session.status === 'CONFIRMED' || state.correction?.projectId === project.id) {
    const label = el('label', 'filter-field', session ? 'Describe the next objective' : 'What would you like to accomplish?');
    const objective = document.createElement('textarea'); objective.rows = 3; objective.value = state.objectiveDraft; objective.setAttribute('aria-label', 'Project objective'); objective.placeholder = 'Describe the outcome in your own words…'; objective.addEventListener('input', () => { state.objectiveDraft = objective.value; }); label.append(objective); content.append(label);
    const intentLabel = el('label', 'filter-field', 'Project intent'); const intent = document.createElement('select'); intent.setAttribute('aria-label', 'Project intent');
    for (const [value, text] of [['new', 'Create a new project'], ['continue', 'Continue this project'], ['improve', 'Fix or improve this project']]) intent.append(new Option(text, value)); intent.value = state.discoveryIntent ?? 'continue'; intent.addEventListener('change', () => { state.discoveryIntent = intent.value; }); intentLabel.append(intent); content.append(intentLabel);
    const correction = state.correction?.projectId === project.id ? state.correction : null;
    if (correction) {
      intent.disabled = true;
      content.append(el('p', 'small-text', 'Following up on ' + correction.taskId + '. Starting discovery creates a new proposal only.'),
        button('Detach feedback', 'button small', () => { state.correction = null; renderProject(); }));
    }
    content.append(button('Start guided understanding', 'button primary', async () => {
      if (!state.objectiveDraft.trim()) return notify('Describe the outcome you want first.');
      try {
        await api(`/api/projects/${project.id}/guided-discovery`, { method: 'POST', body: JSON.stringify({ intent: state.discoveryIntent ?? 'continue', objective: state.objectiveDraft.trim(), feedbackId: correction?.requestId, expectedRevision: record?.revision ?? 0 }) });
        if (state.selectedId !== project.id) return;
        state.correction = null;
        state.objectiveDraft = '';
        state.workspace = null; renderProject();
      } catch (error) { notify(error.details?.message || error.message); }
    }));
  }
  if (!session) { content.append(el('p', 'small-text muted', 'The repository is inspected before requirements are drafted. No project files are changed.')); return panel('Guided engineering discovery', content); }
  content.append(el('strong', '', 'Engineering objective'), el('p', 'review-copy', session.objective));
  if (scanStale) content.append(el('div', 'notice error-notice', reviewAdvice(workspace)));
  const observed = session.investigation?.observed ?? {};
  const findings = document.createElement('details'); findings.className = 'discovery-findings'; const findingsTitle = document.createElement('summary'); findingsTitle.textContent = `Repository findings · ${observed.fileCount ?? 0} files observed`; findings.append(findingsTitle);
  findings.append(el('p', 'small-text muted', `Languages: ${(observed.languages ?? []).join(', ') || 'not detected'} · Frameworks: ${(observed.frameworks ?? []).join(', ') || 'not detected'}`));
  for (const file of (observed.relevantFiles ?? []).slice(0, 12)) findings.append(el('p', 'small-text muted', `${file.path} · observed source · ${file.digest.slice(0, 12)}`));
  for (const edge of observed.relationships ?? []) findings.append(el('p', 'small-text muted', `${edge.from} → ${edge.to} · ${edge.kind}`));
  if (observed.omittedRelevantFiles?.length) findings.append(el('p', 'small-text muted', `Bounded context omitted: ${observed.omittedRelevantFiles.join(', ')}`));
  content.append(findings);
  const stepLabels = ['Investigation', 'Clarification', 'Requirements', 'Confirmation', 'Engineering plan']; const currentIndex = session.status === 'CONFIRMED' ? 4 : session.status === 'REQUIREMENTS_REVIEW' ? 2 : 1;
  const steps = el('div', 'discovery-steps'); for (const [index, label] of stepLabels.entries()) steps.append(el('span', `discovery-step${index <= currentIndex ? ' complete' : ''}`, `${index + 1}. ${label}`)); content.append(steps);
  if (session.questions?.length) {
    const questionList = el('div', 'discovery-questions');
    for (const item of session.questions) {
      const card = el('article', 'discovery-question'); card.append(heading(item.text, statusPill(item.resolution)));
      if (item.resolution === 'answered') card.append(el('p', 'review-copy', 'Your answer · ' + item.response));
      else if (item.resolution === 'deferred') card.append(el('p', 'small-text muted', 'Deferred and recorded as an assumption.'));
      {
        const editor = document.createElement('details'); editor.className = 'discovery-response-editor'; const editSummary = document.createElement('summary'); editSummary.textContent = item.resolution === 'open' ? 'Add your answer' : 'Correct or update this response'; editor.append(editSummary);
        const answer = document.createElement('textarea'); answer.rows = 2; answer.value = item.response ?? ''; answer.setAttribute('aria-label', `Answer: ${item.text}`); answer.placeholder = 'Add context in your own words…'; editor.append(answer);
        const actions = el('div', 'actions'); actions.append(button('Save answer', 'button small', async () => {
          try { await api(`/api/projects/${project.id}/guided-discovery/${session.sessionId}/answer`, { method: 'POST', body: JSON.stringify({ questionId: item.questionId, response: answer.value, expectedRevision: record.revision }) }); state.workspace = null; renderProject(); }
          catch (error) { notify(error.details?.message || error.message); }
        }));
        if (item.resolution === 'open') actions.append(button('Defer as assumption', 'button small', async () => {
          try { await api(`/api/projects/${project.id}/guided-discovery/${session.sessionId}/answer`, { method: 'POST', body: JSON.stringify({ questionId: item.questionId, defer: true, expectedRevision: record.revision }) }); state.workspace = null; renderProject(); }
          catch (error) { notify(error.details?.message || error.message); }
        })); editor.append(actions); card.append(editor);
      }
      questionList.append(card);
    }
    content.append(session.questions.some(item => item.resolution === 'open')
      ? questionList : reviewDetails('Clarifications and answers', questionList));
  }
  if (session.status === 'REQUIREMENTS_REVIEW' && !session.requirementIds?.length && !scanStale) content.append(button(session.correction ? 'Prepare revised requirements for review' : 'Form requirements from this review', 'button primary', async () => {
    try { await api(`/api/projects/${project.id}/guided-discovery/${session.sessionId}/requirements`, { method: 'POST', body: JSON.stringify({ expectedRevision: record.revision, expectedRequirementsRevision: reqRegistry?.revision ?? 0, correctionDigest: session.correction?.feedbackDigest }) }); state.workspace = null; renderProject(); }
    catch (error) { notify(error.details?.message || error.message); }
  }));
  const requirements = reqRegistry?.requirements?.filter(item => session.requirementIds?.includes(item.requirementId)) ?? [];
  if (requirements.length) {
    const review = el('div', 'requirements-review'); review.append(heading(`Requirements review · revision ${reqRegistry.revision}`, statusPill(session.status === 'CONFIRMED' ? 'CONFIRMED' : 'PROPOSED')));
    review.append(reviewDetails('Revision and discovery details', el('p', 'small-text muted path-text', `Canonical requirements digest ${reqRegistry.integrityDigest} · discovery revision ${record.revision} · discovery digest ${record.integrityDigest}`)));
    for (const requirement of requirements) {
      const parts = [...new Set(requirement.text.split(/\n(?:Confirmed clarification|Clarification):/).map(part => part.trim()).filter(Boolean))];
      review.append(heading(requirement.classification === 'functional' ? 'What the system should do' : 'Quality and constraints'),
        ...parts.map(part => el('p', 'review-copy', part)), el('strong', '', 'Acceptance criteria'));
      const sources = reviewDetails('Full wording and supporting evidence',
        el('p', '', requirement.requirementId + ' · ' + requirement.status), el('p', 'review-copy', requirement.text));
      const criteria = el('ul', 'small-text'); for (const criterion of requirement.acceptanceCriteria) criteria.append(el('li', '', criterion)); review.append(criteria);
      if (requirement.dependencies?.length) review.append(el('p', 'small-text muted', `Depends on ${requirement.dependencies.join(', ')}`));
      for (const unresolved of requirement.unresolvedQuestions ?? []) review.append(el('p', 'notice', `Unresolved question: ${unresolved}`));
      review.append(sources);
      for (const evidence of requirement.evidence) sources.append(el('p', 'small-text muted', `${evidence.kind} · ${evidence.reference} · ${evidence.status}`));
    }
    for (const assumption of session.assumptions ?? []) review.append(el('p', 'notice', `Assumption: ${assumption}`));
    for (const risk of session.risks ?? []) review.append(el('p', 'notice', `Risk: ${risk}`));
    if (session.status !== 'CONFIRMED' && !scanStale) review.append(button('Confirm these requirements', 'button primary', async () => {
      try {
        const governed = workspace.requirementsConfirmationPolicy === 'GITHUB_OWNER';
        if (governed) {
          const auth = await api('/api/auth/github/session');
          if (!auth.authenticated || !auth.csrf) throw new Error('GitHub OWNER sign-in is required to confirm these requirements.');
          const confirmationKey = `ec-requirements-confirmation:${project.id}:${session.sessionId}:${reqRegistry.revision}:${reqRegistry.integrityDigest}:${record.revision}:${record.integrityDigest}`;
          let confirmationId = localStorage.getItem(confirmationKey);
          if (!confirmationId) { confirmationId = crypto.randomUUID(); localStorage.setItem(confirmationKey, confirmationId); }
          await api(`/api/projects/${project.id}/guided-discovery/${session.sessionId}/confirm-github`, {
            method: 'POST', headers: { 'x-ec-csrf': auth.csrf },
            body: JSON.stringify({ confirmationId, expectedRevision: reqRegistry.revision, expectedDigest: reqRegistry.integrityDigest,
              expectedDiscoveryRevision: record.revision, expectedDiscoveryDigest: record.integrityDigest }),
          });
          localStorage.removeItem(confirmationKey);
        } else {
          await api(`/api/projects/${project.id}/guided-discovery/${session.sessionId}/confirm`, { method: 'POST', body: JSON.stringify({ requirementsRevision: session.requirementsRevision, expectedRevision: record.revision }) });
        }
        state.workspace = null; renderProject();
      }
      catch (error) { notify(error.details?.message || error.message); }
    }));
    if (session.status !== 'CONFIRMED' && !scanStale) {
      const editor = document.createElement('details'); editor.className = 'discovery-response-editor';
      const summary = document.createElement('summary'); summary.textContent = 'Revise the complete requirements set'; editor.append(summary);
      const fields = requirements.map(requirement => {
        const textInput = document.createElement('textarea'); textInput.rows = 4; textInput.value = requirement.text; textInput.setAttribute('aria-label', `${requirement.classification} requirement text`);
        const criteriaInput = document.createElement('textarea'); criteriaInput.rows = Math.max(4, requirement.acceptanceCriteria.length); criteriaInput.value = requirement.acceptanceCriteria.join('\n'); criteriaInput.setAttribute('aria-label', `${requirement.classification} acceptance criteria, one per line`);
        const questionsInput = document.createElement('textarea'); questionsInput.rows = 2; questionsInput.value = (requirement.unresolvedQuestions ?? []).join('\n'); questionsInput.setAttribute('aria-label', `${requirement.classification} unresolved questions, one per line`);
        for (const [label, input] of [['Requirement', textInput], ['Acceptance criteria, one per line', criteriaInput], ['Unresolved questions, one per line', questionsInput]]) { const field = el('label', 'filter-field', `${requirement.classification}: ${label}`); field.append(input); editor.append(field); }
        return { requirement, textInput, criteriaInput, questionsInput };
      });
      editor.append(button('Save complete requirements revision', 'button', async () => {
        const proposed = fields.map(({ requirement, textInput, criteriaInput, questionsInput }) => ({ ...requirement, text: textInput.value.trim(), acceptanceCriteria: criteriaInput.value.split('\n').map(value => value.trim()).filter(Boolean), unresolvedQuestions: questionsInput.value.split('\n').map(value => value.trim()).filter(Boolean) }));
        try { await api(`/api/projects/${project.id}/guided-discovery/${session.sessionId}/revise`, { method: 'POST', body: JSON.stringify({ requirements: proposed, expectedRevision: reqRegistry.revision, expectedDigest: reqRegistry.integrityDigest, expectedDiscoveryRevision: record.revision, expectedDiscoveryDigest: record.integrityDigest }) }); state.workspace = null; renderProject(); }
        catch (error) { notify(error.details?.message || error.message); }
      }));
      review.append(editor);
    }
    if (session.status === 'CONFIRMED') review.append(el('p', 'small-text muted', `Confirmed requirements revision ${session.confirmedRequirementsRevision}. This does not approve an engineering plan.`));
    content.append(review);
  }
  const planRecord = workspace.engineeringPlans?.record;
  const linkedPlan = session.status === 'CONFIRMED' && planRecord?.plans?.findLast(plan => plan.planStatus === 'proposed' && plan.requirementIds?.length === session.requirementIds.length && session.requirementIds.every(id => plan.requirementIds.includes(id)));
  // The exact decision and schedule are rendered by planningJourney below.
  if (session.status === 'CONFIRMED' && !linkedPlan && !scanStale)
    content.append(el('p', 'small-text', 'Architecture observations explain the design. Only files in the bounded discovery context with relevant objective or confirmed answer terms qualify for a plan. Review unsupported paths before approval.'));
  if (session.status === 'CONFIRMED' && !linkedPlan && !scanStale) content.append(button('Prepare engineering plan for separate approval', 'button primary', async () => {
    try {
      await api(`/api/projects/${project.id}/engineering/plan/register`, { method: 'POST', body: JSON.stringify({ objective: session.objective, expectedScanAt: project.lastScanAt, expectedRevision: workspace.engineeringPlans?.record?.revision ?? 0, discoverySessionId: session.sessionId, confirmedRequirementsRevision: session.confirmedRequirementsRevision }) });
      state.workspace = null; renderProject();
    } catch (error) { notify(error.details?.message || error.message); }
  }));
  const node = panel('Guided engineering discovery', content); node.id = 'guided-discovery-panel'; return node;
}

function planningJourney(project, workspace) {
  const record = workspace.planning?.plans?.record;
  const current = record?.plans?.findLast(plan => plan.planStatus === 'proposed');
  const decision = record?.approvalProjection?.decisions?.find(item => item.planId === current?.planId && item.planRevision === current?.planRevision && item.planDigest === current?.planDigest);
  const schedule = workspace.planning?.taskSchedule;
  const content = el('div', 'data-list');
  content.append(el('p', 'small-text muted', `Repository scan: ${project.lastScan ? 'complete' : 'not started'} · Plan registry: ${record?.revision ?? 'unavailable'} · Approval: ${decision?.status ?? 'not started'} · Schedule: ${schedule?.status ?? 'not started'}`));
  content.append(guidedDiscoveryPanel(project, workspace));
  if (current) content.append(el('p', 'small-text muted', `Current plan validity: ${workspace.engineeringPlans?.status ?? 'UNAVAILABLE'}`));
  if (current && workspace.engineeringPlans?.status === 'STALE') content.append(el('p', 'notice', 'The historical plan and approval remain visible, but their current evidence binding is stale. Revalidate and revise before approval or scheduling.'));
  if (!current) {
    return panel('Engineering journey', content);
  }
  if (workspace.engineeringPlans?.status === 'CURRENT' && record.approvalProjection?.status === 'CURRENT') {
    const approved = decision?.status === 'APPROVED' && decision.approval?.bindingStatus === 'EXACT' &&
      decision.approval?.decisionStatus === 'ACTIVE' && workspace.authorization?.status === 'CURRENT';
    if (approved) content.append(el('p', 'notice', schedule?.status === 'CURRENT'
      ? 'Plan approved and scheduled. Review ready tasks. Execution requires separate authorization.'
      : 'Plan approved. Scheduling and implementation permission are separate.'));
    else if (decision?.status === 'PENDING') content.append(el('p', 'notice', current.unresolvedPlanningItems?.length
      ? 'Resolve scope questions before approval.' : 'Proposed plan awaiting human review and approval.'));
  }
  content.append(el('p', 'small-text', current.objective.split('\nConfirmed clarification:')[0]), el('p', 'small-text muted', `Plan revision ${current.planRevision} · ${current.tasks.length} tasks · ${current.risks.length} risks · ${current.assumptions.length} assumptions`));
  const scope = current.authorizedImplementationScope;
  const preview = el('div', 'plan-summary');
  preview.append(el('strong', '', 'Proposed scope and checks'),
    el('p', '', 'Files · ' + (scope.files.join(', ') || 'Scope unresolved')),
    el('p', '', 'Verify · ' + (scope.verificationCommands?.join(', ') || 'Command unresolved')));
  for (const task of current.tasks) preview.append(el('p', '', task.objective +
    (task.dependencies.length ? ' · Requires ' + task.dependencies.join(', ') : ' · No prerequisites')));
  for (const risk of current.risks) preview.append(el('p', '', 'Risk · ' + risk));
  for (const issue of current.unresolvedPlanningItems ?? []) preview.append(el('p', '', 'Open decision · ' + issue));
  content.append(preview);
  const details = el('details', 'execution-details'); const summary = document.createElement('summary'); summary.textContent = 'Review exact plan and scope'; details.append(summary);
  details.append(el('p', 'small-text muted', `Plan digest: ${current.planDigest}`), el('p', 'small-text muted', `Proposed files: ${current.authorizedImplementationScope.files.join(', ') || 'unresolved — repository analysis did not identify files'}`), el('p', 'small-text muted', `Verification strategy: ${current.verificationRequirements.join(', ') || 'unresolved — no verified command was found'}`), el('p', 'small-text muted', `Exclusions: ${current.explicitExclusions.join(', ') || 'none'}`));
  details.append(el('p', 'small-text', current.objective), el('p', 'small-text muted',
    'Observed files can inform architecture without qualifying for edits. Plan files must match the bounded discovery evidence and objective or confirmed answer terms. Narrow unsupported scope or revisit discovery. Approved scope is a ceiling, not permission to edit.'));
  const requirementBinding = current.deliveryCriteria?.find(item => item.startsWith('requirements-binding:'));
  if (requirementBinding) { try { const linked = JSON.parse(requirementBinding.slice('requirements-binding:'.length)); details.append(el('p', 'small-text muted', `Confirmed requirements revision ${linked.revision} · ${linked.ids.length} linked requirements`)); } catch { details.append(el('p', 'notice error-notice', 'The requirements binding could not be read; refresh before approval.')); } }
  for (const finding of current.repositoryFindings ?? []) details.append(el('p', 'small-text muted', `Repository evidence · ${finding.path} · ${finding.status} · ${finding.rationale}`));
  for (const check of current.verificationStrategy ?? []) details.append(el('p', 'small-text muted', `${check.name}: ${check.command} · ${check.status} · ${check.result}`));
  for (const task of current.tasks) details.append(el('p', 'small-text muted', `${task.id}: ${task.objective} · after ${task.dependencies.join(', ') || 'no prerequisites'} · acceptance: ${task.acceptanceCriteria.join('; ')}`));
  for (const task of current.tasks) if (task.requirementIds) details.append(el('p', 'small-text muted', `${task.id} requirements: ${task.requirementIds.join(', ')} · criteria: ${(task.criterionRefs ?? []).map(ref => `${ref.requirementId} #${ref.criterionIndex + 1}`).join(', ')}`));
  for (const risk of current.risks) details.append(el('p', 'small-text muted', `Risk: ${risk}`));
  for (const assumption of current.assumptions) details.append(el('p', 'small-text muted', `Assumption: ${assumption}`));
  const unresolved = current.unresolvedPlanningItems ?? [];
  if (unresolved.length || !current.authorizedImplementationScope.files.length || !current.verificationRequirements.length) details.append(el('div', 'notice', `Needs clarification before approval: ${[...unresolved, ...(!current.authorizedImplementationScope.files.length ? ['implementation files unresolved'] : []), ...(!current.verificationRequirements.length ? ['verification commands unresolved'] : [])].join('; ')}`));
  content.append(details);
  if (workspace.engineeringPlans?.status === 'CURRENT' && decision?.status === 'PENDING' && !unresolved.length && current.authorizedImplementationScope.files.length && current.verificationRequirements.length) content.append(button('Approve exact plan', 'button primary', async () => {
    try { await api(`/api/projects/${project.id}/engineering-plans/${current.planId}/approve`, { method: 'POST', body: JSON.stringify({ planRevision: current.planRevision, planDigest: current.planDigest, authorizedImplementationScope: current.authorizedImplementationScope, explicitExclusions: current.explicitExclusions }) }); state.workspace = null; renderProject(); }
    catch (error) { notify(error.message); }
  }));
  if (workspace.engineeringPlans?.status === 'CURRENT' && decision?.status === 'APPROVED' && schedule?.status === 'NOT_STARTED') content.append(button('Create dependent task schedule', 'button primary', async () => {
    try { await api(`/api/projects/${project.id}/engineering-plans/${current.planId}/schedule`, { method: 'POST', body: JSON.stringify({ planRevision: current.planRevision, planDigest: current.planDigest, expectedRegistryRevision: record.revision }) }); state.workspace = null; renderProject(); }
    catch (error) { notify(error.message); }
  }));
  if (schedule?.status === 'CURRENT') {
    content.append(el('p', 'small-text', `Ready tasks: ${schedule.readyTaskIds.join(', ') || 'none'} · Provider execution requires separate authorization.`));
    for (const task of schedule.schedule.tasks) content.append(el('p', 'small-text muted', `${task.taskId}: ${schedule.readyTaskIds.includes(task.taskId) ? 'Ready' : task.status === 'COMPLETED' ? 'Completed' : 'Waiting for dependencies'} · after ${task.dependencies.join(', ') || 'none'}`));
  }
  if (decision?.status === 'CONFLICT' || schedule?.status === 'UNAVAILABLE') content.append(el('p', 'small-text', 'Planning evidence is inconsistent. Review the project records before continuing.'));
  const node = panel('Engineering journey', content); node.id = 'engineering-journey'; return node;
}

function renderOverview(project) {
  const scan = state.scan, workspace = state.workspace, architecture = state.architecture;
  ensureRecentActivity(project, workspace);
  const activityKey = `${project.id}:${workspace.freshness?.sourceDigest ?? ''}:${Number(workspace.activity?.total ?? 0)}`;
  const model = buildWorkhubModel({ project, workspace });
  model.activity = state.recentActivityKey === activityKey && state.recentActivity && !state.recentActivityLoading && !state.recentActivityError ? state.recentActivity : [];
  const overview = el('div', 'workspace-overview workhub-overview');
  overview.append(renderLifecyclePanel(model), renderNextAction(model, project));
  const approvals = renderRuntimeApprovals(project);
  if (approvals) overview.append(approvals);
  if (workspace.engineeringPlans?.status !== 'STALE' && workspace.engineeringPlans?.record?.plans?.length) overview.append(reviewDetails('Engineering progress breakdown', renderEngineeringProgress(model)));
  const layout = el('div', 'overview-layout workhub-main-grid'), left = el('div', 'workhub-column'), right = el('div', 'workhub-column');
  if (model.tasks.approvedScheduled || model.tasks.runtimeObserved || workspace.engineeringPlans?.status === 'STALE')
    left.append(renderTaskProgress(model));
  left.append(renderProjectHealth(model, workspace));
  right.append(renderRecentActivity(model), reviewDetails('Advanced capabilities', renderCapabilities(model)));
  layout.append(left, right); overview.append(layout, renderWorkhubHeader(project, model));
  const journey = planningJourney(project, workspace); journey.id = 'engineering-journey'; overview.append(journey);
  const detailDisclosure = document.createElement('details'); detailDisclosure.className = 'workhub-detail-disclosure';
  const detailSummary = document.createElement('summary'); detailSummary.textContent = 'Detailed project records'; detailDisclosure.append(detailSummary);
  const detailLayout = el('div', 'overview-layout workhub-detail-grid'), detailLeft = el('div'), detailRight = el('div');
  const status = workspace.project?.status ?? { status: 'UNKNOWN' };
  const summary = el('div', 'overview-summary'), summaryStatus = el('div', 'summary-status'); summaryStatus.append(statusPill(status.status)); summary.append(summaryStatus, provenanceLine(status.provenance)); detailLeft.append(panel('Project state', summary));
  const profile = workspace.profile ?? { status: 'UNAVAILABLE', diagnostics: ['PROFILE_UNAVAILABLE'] };
  const profileSummary = el('div', 'data-list');
  const profileStatus = el('div', 'data-row'); profileStatus.append(el('span', 'data-row-title', 'Profile readiness'), statusPill(profile.readiness ?? profile.status ?? 'UNAVAILABLE'), el('span', 'small-text muted', profile.completeness ?? 'No profile snapshot')); profileSummary.append(profileStatus);
  const git = profile.gitEvidence;
  const gitRow = el('div', 'data-row'); gitRow.append(el('span', 'data-row-title', 'Git evidence'), statusPill(git?.status ?? 'UNAVAILABLE'), el('span', 'small-text muted', git?.branchState ? `${git.branchState} · ${git.head ?? 'HEAD unavailable'}` : 'Branch/HEAD unavailable')); profileSummary.append(gitRow);
  const freshness = el('div', 'data-row'); freshness.append(el('span', 'data-row-title', 'Freshness'), statusPill(profile.freshnessAssessment?.status ?? profile.status ?? 'UNAVAILABLE'), el('span', 'small-text muted', profile.freshnessIdentity ? 'Identity-bound evidence' : 'No freshness identity')); profileSummary.append(freshness);
  if (profile.diagnostics?.length) profileSummary.append(el('p', 'small-text muted', profile.diagnostics.join(' · ')));
  detailLeft.append(panel('Repository intelligence profile', profileSummary), planningPanel(workspace));
  const enrollment = workspace.authorization?.developmentWorkspaceEnrollment;
  const enrollmentRows = el('div', 'data-list');
  if (!enrollment?.history?.length) enrollmentRows.append(el('p', 'small-text muted', 'No development workspace enrollment is recorded.'));
  for (const record of enrollment?.history ?? []) {
    const validity = enrollment.workspaces?.find(item => item.eventId === record.eventId &&
      item.eventSequence === record.eventSequence && item.workspaceId === record.workspaceId &&
      item.decisionId === record.decisionId);
    const row = el('div', 'data-row');
    row.append(el('span', 'data-row-title', `${record.workspaceId} · ${record.purpose}`),
      statusPill(validity?.status ?? 'UNAVAILABLE'),
      el('span', 'small-text muted path-text', `${record.workspaceRealpath} · ${record.currentCommit}`),
      el('span', 'small-text muted', `Historical OWNER enrollment · ${record.principalId} · SA-01 event ${record.eventId}`));
    if (validity?.diagnostics?.length) row.append(el('span', 'small-text muted', validity.diagnostics.join(' · ')));
    enrollmentRows.append(row);
  }
  enrollmentRows.append(el('p', 'small-text muted', 'Historical enrollment authorization is separate from current workspace validity. Enrollment does not grant execution authority.'));
  detailLeft.append(panel('Development workspaces', enrollmentRows));
  const risks = el('div', 'data-list'); for (const risk of workspace.risks.slice(0, 6)) { const item = el('div', 'data-row'); item.append(el('span', 'data-row-title', risk.description), statusPill(risk.status), provenanceLine(risk.provenance)); risks.append(item); } detailLeft.append(panel('Risks and blockers', risks.childElementCount ? risks : emptyPanel('No observed risks or blockers.')));
  const agents = el('div', 'data-list'); for (const agent of workspace.agents.slice(0, 5)) { const item = el('div', 'data-row'); item.append(el('span', 'data-row-title', agent.provider || agent.agentId || 'Unknown agent'), statusPill(agent.activityStatus), el('span', 'small-text muted', `${agent.origin} · ${agent.availability}`)); agents.append(item); } detailRight.append(panel('Agent activity', agents.childElementCount ? agents : emptyPanel('No agent activity has been observed.')));
  const verification = el('div', 'data-list'); for (const result of workspace.verification.slice(0, 5)) { const item = el('div', 'data-row'); item.append(el('span', 'data-row-title', result.description), statusPill(result.result), provenanceLine(result.provenance)); verification.append(item); } detailRight.append(panel('Verification records', verification.childElementCount ? verification : emptyPanel('No verification evidence recorded.')));
  const stack = el('div', 'stack-row'); for (const item of scan.technologies.languages) stack.append(el('span', 'chip', `${item.name} · ${item.fileCount}`)); for (const item of scan.technologies.frameworks) stack.append(el('span', 'chip neutral', item)); for (const item of scan.technologies.packageManagers) stack.append(el('span', 'chip neutral', item)); detailRight.append(panel('Observed technology', stack.childElementCount ? stack : emptyPanel('No stack markers found.')));
  detailLayout.append(detailLeft, detailRight); detailDisclosure.append(detailLayout); overview.append(detailDisclosure); main.append(overview);
}

function renderAgents() {
  const workspace = state.workspace, agents = workspace.agents ?? [], sessions = workspace.sessions ?? [], filters = state.agentFilters;
  const matches = agents.filter(agent => (!filters.query || `${agent.agentId ?? ''} ${agent.provider ?? ''}`.toLowerCase().includes(filters.query.trim().toLowerCase())) && (!filters.provider || agent.provider === filters.provider) && (!filters.origin || agent.origin === filters.origin) && (!filters.availability || agent.availability === filters.availability) && (!filters.activity || agent.activityStatus === filters.activity));
  const selectedAgent = agents.find(agent => (agent.agentId ?? `provider:${agent.provider}`) === state.selectedAgentId) ?? null;
  const selectedSession = sessions.find(session => session.sessionId === state.selectedSessionId) ?? null;
  const controls = el('section', 'card agent-controls'); controls.append(heading('Explore agent activity', el('span', 'small-text muted', `${matches.length}/${agents.length} registered agents · ${sessions.length} sessions`)));
  const form = el('div', 'agent-filter-form'); const search = document.createElement('input'); search.type = 'search'; search.value = filters.query; search.placeholder = 'Search provider or agent identity'; search.setAttribute('aria-label', 'Search agents'); search.addEventListener('input', event => { filters.query = event.target.value; state.selectedAgentId = null; renderProject(); }); form.append(el('label', 'filter-field', 'Search', search));
  const addFilter = (key, label, values) => { const select = document.createElement('select'); select.setAttribute('aria-label', `Filter agents by ${label.toLowerCase()}`); select.append(new Option(`All ${label.toLowerCase()}`, '')); values.forEach(value => select.append(new Option(value, value))); select.value = filters[key]; select.addEventListener('change', event => { filters[key] = event.target.value; state.selectedAgentId = null; renderProject(); }); form.append(el('label', 'filter-field', label, select)); };
  addFilter('provider', 'Provider', [...new Set(agents.map(agent => agent.provider).filter(Boolean))].sort()); addFilter('origin', 'Origin', ['managed', 'external', 'unknown']); addFilter('availability', 'Monitoring', ['available', 'unavailable', 'observed', 'managed', 'unknown']); addFilter('activity', 'Activity', ['running', 'waiting', 'reviewing', 'verifying', 'completed', 'failed', 'cancelled', 'unknown']); form.append(button('Reset filters', 'button small', () => { state.agentFilters = { query: '', provider: '', origin: '', availability: '', activity: '' }; state.selectedAgentId = null; renderProject(); })); controls.append(form, el('p', 'small-text muted', 'Historical snapshot from persisted events. Provider installation is not evidence of a running or monitored agent.'));
  const agentList = el('div', 'data-list'); for (const agent of matches) { const id = agent.agentId ?? `provider:${agent.provider}`; const item = button('', `agent-card agent-select${state.selectedAgentId === id ? ' selected-inspection' : ''}`, () => { state.selectedAgentId = id; state.selectedSessionId = null; renderProject(); }, { 'aria-label': `Inspect agent ${agent.provider || agent.agentId || 'unknown'}` }); item.append(heading(agent.provider || agent.agentId || 'Unknown agent', statusPill(agent.activityStatus)), el('p', 'small-text muted', `${agent.origin} origin · registration observed · monitoring ${agent.monitoringStatus ?? agent.availability ?? 'unknown'}`), el('p', 'small-text muted', `${agent.sessionIds?.length ?? 0} sessions · ${agent.taskIds?.length ?? 0} explicitly associated tasks`), el('p', 'small-text muted', `Last observed: ${agent.lastObservedActivity ? new Date(agent.lastObservedActivity).toLocaleString() : 'Unknown'}`), provenanceLine(agent.provenance)); agentList.append(item); }
  const sessionList = el('div', 'data-list'); for (const session of sessions) { const item = button('', `session-card session-select${state.selectedSessionId === session.sessionId ? ' selected-inspection' : ''}`, () => { state.selectedSessionId = session.sessionId; state.selectedAgentId = null; renderProject(); }, { 'aria-label': `Inspect session ${session.sessionId}` }); item.append(heading(session.sessionId, statusPill(session.lifecycleStatus || session.activityStatus)), el('p', 'small-text muted', `${session.provider || 'Unknown provider'} · ${session.origin} origin · ${session.activityStatus || 'unknown'} activity`), el('p', 'small-text muted', `Task: ${session.taskIds?.join(', ') || 'Not associated'} · ${session.eventCount ?? 0} observed events`), el('p', 'small-text muted', `Monitoring: ${session.monitoringStatus ?? 'unknown'} · last observed ${session.lastObservedActivity ? new Date(session.lastObservedActivity).toLocaleString() : 'Unknown'}`), provenanceLine(session.provenance)); sessionList.append(item); }
  const grid = el('div', 'workspace-grid two-column'); grid.append(panel('Registered agents', agentList.childElementCount ? agentList : emptyPanel(agents.length ? 'No agents match these filters.' : 'No registered agents have been observed.')), panel('Observed sessions', sessionList.childElementCount ? sessionList : emptyPanel(sessions.length ? 'No sessions match the current agent view.' : 'No sessions have been observed.'))); layoutAppendDetails(grid, selectedAgent, selectedSession, sessions); main.append(controls, grid, el('p', 'notice monitoring-note', 'Monitoring is observation-only. External sessions are never presented as owned or controllable; direct VS Code Codex session attachment remains unqualified.'));
}

function layoutAppendDetails(grid, selectedAgent, selectedSession, sessions) {
  if (selectedAgent) grid.append(agentDetailsPanel(selectedAgent, sessions));
  else if (selectedSession) grid.append(sessionDetailsPanel(selectedSession, state.workspace.executionHistory ?? []));
  else grid.append(panel('Selection details', emptyPanel('Select an agent or session to inspect evidence, lifecycle, and associations.')));
}

function agentDetailsPanel(agent, sessions) {
  const content = el('div', 'agent-details'); const agentId = agent.agentId ?? `provider:${agent.provider}`; const related = sessions.filter(session => (agent.sessionIds ?? []).includes(session.sessionId));
  content.append(el('div', 'eyebrow', 'SELECTED AGENT'), el('h3', '', agent.provider || 'Unknown provider'), el('p', 'small-text muted detail-break', `Identity: ${agentId}`), el('p', 'small-text muted', `Origin: ${agent.origin} · availability: ${agent.availability ?? 'unknown'} · monitoring: ${agent.monitoringStatus ?? 'unknown'}`), statusPill(agent.activityStatus), el('p', 'small-text muted', `Capabilities: ${agent.capabilities ? JSON.stringify(agent.capabilities) : 'Unknown'}`), el('p', 'small-text muted', `Tasks: ${agent.taskIds?.join(', ') || 'Not associated'} · sessions: ${related.length}`), el('p', 'small-text muted', `Last observed: ${agent.lastObservedActivity ? new Date(agent.lastObservedActivity).toLocaleString() : 'Unknown'}`), provenanceLine(agent.provenance));
  const sessionRows = el('div', 'inspection-relationships'); sessionRows.append(el('h4', '', 'Associated sessions')); related.forEach(session => sessionRows.append(el('p', 'small-text muted', `${session.sessionId} · ${session.lifecycleStatus} · ${session.taskIds?.join(', ') || 'no task association'}`))); content.append(sessionRows.childElementCount > 1 ? sessionRows : el('p', 'small-text muted', 'No session association is available.')); return panel('Selected agent', content);
}

function sessionDetailsPanel(session, history) {
  const content = el('div', 'agent-details'), events = history.filter(event => event.sessionId === session.sessionId);
  content.append(el('div', 'eyebrow', 'SELECTED SESSION'), el('h3', '', session.sessionId), el('p', 'small-text muted detail-break', `Agent: ${session.agentIdentityDigest || 'Unknown'} · provider: ${session.provider || 'Unknown'}`), el('p', 'small-text muted', `Origin: ${session.origin} · lifecycle: ${session.lifecycleStatus} · activity: ${session.activityStatus}`), el('p', 'small-text muted', `Task: ${session.taskIds?.join(', ') || 'Not associated'} · monitoring: ${session.monitoringStatus ?? 'unknown'}`), el('p', 'small-text muted', `Started: ${session.startTime || 'Unknown'} · last observed: ${session.lastObservedActivity || 'Unknown'}`), el('p', 'small-text muted', `Recovery: ${session.recoveryStatus ?? 'unknown'} · events: ${session.eventCount ?? events.length}`), provenanceLine(session.provenance));
  const eventList = el('div', 'inspection-relationships'); eventList.append(el('h4', '', 'Session event history')); events.slice(-10).forEach(event => eventList.append(el('p', 'small-text muted', `${event.observedAt || 'Unknown'} · ${event.type} · ${event.taskId || 'no task association'}`))); content.append(eventList.childElementCount > 1 ? eventList : el('p', 'small-text muted', 'No session events are available.')); return panel('Selected session', content);
}

function closeInspectionModal() {
  const modal = state.modal;
  if (!modal) return;
  modal.node.remove();
  document.body.classList.remove('modal-open');
  state.modal = null;
  modal.trigger?.focus?.();
}
function openInspectionModal({ title, label, content, trigger }) {
  closeInspectionModal();
  const overlay = el('div', 'inspection-modal-backdrop'); overlay.setAttribute('role', 'presentation');
  const dialog = el('section', 'inspection-modal'); dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', label);
  const headingId = label; const head = el('div', 'inspection-modal-head'); const headingNode = el('h2', '', title); headingNode.id = headingId;
  const close = button('Close', 'button small inspection-modal-close', closeInspectionModal, { 'aria-label': `Close ${title}` }); head.append(headingNode, close); dialog.append(head, content); overlay.append(dialog); document.body.append(overlay); document.body.classList.add('modal-open');
  const focusables = () => [...dialog.querySelectorAll('button, [tabindex]:not([tabindex="-1"])')].filter(node => !node.disabled);
  const onKeyDown = event => { if (event.key === 'Escape') { event.preventDefault(); closeInspectionModal(); return; } if (event.key !== 'Tab') return; const items = focusables(); if (!items.length) return; const first = items[0], last = items[items.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } };
  const onBackdrop = event => { if (event.target === overlay) closeInspectionModal(); };
  dialog.addEventListener('keydown', onKeyDown); overlay.addEventListener('click', onBackdrop); state.modal = { node: overlay, trigger }; close.focus();
}
function architectureModal(component, edges, trigger) {
  const content = el('div', 'inspection-modal-body');
  const incoming = edges.filter(edge => edge.target === component.componentId), outgoing = edges.filter(edge => edge.source === component.componentId);
  content.append(el('p', 'small-text muted', `${component.category} · ${component.repositoryPath}`), el('p', 'small-text muted', component.description || 'No description available.'), provenanceLine(component.provenance));
  const relationships = el('div', 'inspection-relationships'); relationships.append(el('h3', '', `Relationships · ${incoming.length} incoming · ${outgoing.length} outgoing`));
  for (const edge of [...incoming, ...outgoing]) relationships.append(el('p', 'small-text muted', `${edge.label}: ${edge.source} → ${edge.target} · ${edge.provenance}`));
  content.append(relationships.childElementCount > 1 ? relationships : el('p', 'small-text muted', 'No relationships are available.'));
  content.append(button('Inspect impact', 'button small', async () => { try { const result = await api(`/api/projects/${state.selectedId}/workspace/architecture?componentId=${encodeURIComponent(component.componentId)}`); const impact = el('p', 'small-text muted', `Direct dependents: ${result.impact.directDependents.length} · transitive: ${result.impact.transitiveDependents.length}`); content.append(impact); } catch (error) { notify(error.message); } }));
  openInspectionModal({ title: component.name, label: 'architecture-inspection-title', content, trigger });
}
function taskModal(task, graph, edges, trigger) {
  const content = el('div', 'inspection-modal-body'), readiness = graph.readiness?.find(item => item.taskId === task.taskId), dependents = edges.filter(edge => edge.source === task.taskId).map(edge => edge.target);
  content.append(el('p', 'small-text muted', task.taskId), el('p', 'small-text muted', task.description || 'No task description.'), statusPill(task.status), statusPill(readiness?.state ?? 'unknown'), el('p', 'small-text muted', `Prerequisites: ${task.dependencies.join(', ') || 'None'}`), el('p', 'small-text muted', `Dependents: ${dependents.join(', ') || 'None'}`), el('p', 'small-text muted', `Approval: ${task.approval.status} · verification: ${task.verification.status}`), el('p', 'small-text muted', `Affected components: ${task.affectedComponents.join(', ') || 'None'}`), el('p', 'small-text muted', `Unresolved prerequisites: ${readiness?.unresolvedPrerequisites?.join(', ') || 'None'}`));
  openInspectionModal({ title: task.title, label: 'task-inspection-title', content, trigger });
}

function externalReview(projectId, plan, task) {
  const row = el('details', 'data-row detail-break');
  const summary = el('summary', 'data-row-title', `Review external work · ${task.id} · r${plan.planRevision}`);
  const body = el('div', 'small-text detail-break');
  body.setAttribute('role', 'status');
  row.append(summary, body);
  let generation = 0;
  row.addEventListener('toggle', async () => {
    const request = ++generation;
    if (!row.open) return;
    body.textContent = 'Reading saved checks and comparing source…';
    const { planId, planRevision, planDigest } = plan;
    const query = new URLSearchParams({ taskId: task.id, planId, planRevision, planDigest });
    try {
      const { reconciliation: review, feedbackProfileDigest } = await api(`/api/projects/${projectId}/task-reconciliation?${query}`);
      if (!row.isConnected || request !== generation || state.selectedId !== projectId) return;
      if (review.projectId !== projectId || review.taskId !== task.id || review.planDigest !== planDigest ||
          review.planRevision !== planRevision || review.planId !== planId || review.acceptance !== 'BLOCKED') throw Error();
      const lines = [`Plan decision: ${review.decision} · ${planDigest}`,
        `Expected files (plan-wide limit): ${review.scope.files.join(', ')}`,
        `Required checks: ${review.requiredCommands.join(', ') || 'none recorded'}`];
      if (!review.attempts.length) lines.push('Changes and independent checks unavailable.');
      for (const attempt of review.attempts) {
        lines.push(`Operation ${attempt.operationId}`, `Historical outcome: ${attempt.outcome} · Source now: ${attempt.snapshot}`);
        if (attempt.receiptDigest) lines.push('Receipt: ' + attempt.receiptDigest);
        if (attempt.startedAt) lines.push('Verifier start (UTC): ' + attempt.startedAt);
        if (attempt.recordedChanges) lines.push('At verification: ' + (attempt.recordedChanges.join(', ') || 'no changes'));
        if (attempt.changes) {
          const files = attempt.changes;
          lines.push('Changed since baseline: ' + (files.files.join(', ') || 'none'));
          for (const [key, label] of [['added', 'Added'], ['deleted', 'Deleted'], ['unexpected', 'Unexpected'], ['preExisting', 'Already modified at baseline'], ['unchangedPreExisting', 'Unchanged local edits']]) {
            if (files[key].length) lines.push(label + ': ' + files[key].join(', '));
          }
        } else lines.push('Current changes unavailable.');
        for (const item of attempt.commands) lines.push(`${item.requested} · exit ${item.exitCode}`);
      }
      lines.push('External author unknown. Checks are observations only. Acceptance blocked pending: ' +
        review.outstanding.join(', ') + '.', review.nextAction);
      const details = el('details', 'detail-break');
      details.append(el('summary', '', 'Plan, scope and verification details'), ...lines.map(line => el('p', '', line)));
      body.classList.add('delivery-review');
      body.replaceChildren(el('strong', 'review-title', review.taskObjective),
        ...[...new Set([review.discoveryObjective ?? review.objective, ...review.requirements.map(item => item.text)])]
          .map(text => el('p', 'review-copy', text)),
        reviewDetails('Expected behavior and criteria', ...review.acceptanceCriteria.map(item => el('p', '', item))));
      const matched = review.attempts.filter(attempt => attempt.snapshot === 'MATCHED');
      const other = review.attempts.filter(attempt => attempt.snapshot !== 'MATCHED');
      const changes = matched[0]?.changes;
      body.append(el('strong', '', 'Observed changes'), el('p', '', changes
        ? changes.files.join(', ') || 'No changed files observed.' : 'No matching verified snapshot available.'));
      const latest = review.attempts.find(attempt => attempt.startOrder === 'LATEST');
      const checkSummary = attempt => {
        const time = attempt.startedAt ? new Date(attempt.startedAt).toLocaleString() : 'Start time unavailable';
        const source = attempt.snapshot === 'MATCHED' ? 'Current source' :
          attempt.snapshot === 'STALE' ? 'Stale source' : 'Source ' + attempt.snapshot.toLowerCase();
        return el('p', '', [attempt.outcome, source, time + (attempt.startOrder === 'TIED' ? ' (same start time)' : ''),
          ...attempt.commands.map(command => command.requested + ' · exit ' + (command.exitCode ?? 'unknown'))].join(' · '));
      };
      if (latest) {
        body.append(el('strong', '', 'Latest verification by start time'), checkSummary(latest));
        if (latest.outcome === 'FAILED') body.append(el('p', '', 'Review the failed check and verify the correction against the current source.'));
      } else if (review.attempts.length) {
        body.append(el('p', 'muted', 'Latest start unknown. Times are missing, tied or only partially available.'));
      }
      const currentHistory = matched.filter(item => item !== latest);
      if (!matched.length) body.append(el('p', '', 'No matching check recorded.'));
      if (currentHistory.length) {
        if (latest?.snapshot === 'MATCHED') body.append(reviewDetails('Previous checks on current source', ...currentHistory.map(checkSummary)));
        else body.append(el('strong', '', 'Checks on current source'), ...currentHistory.map(checkSummary));
      }
      const history = other.filter(item => item !== latest);
      if (history.length) body.append(reviewDetails('Other snapshots and historical checks', ...history.map(checkSummary)));
      const delivery = review.deliveryReview;
      body.append(el('strong', '', 'Delivery review'),
        el('p', '', delivery.nextAction),
        ...delivery.checks.map(check => el('p', 'small-text', check.command + ' · ' + check.outcome.toLowerCase())),
        reviewDetails('What remains before acceptance', ...delivery.reasons.map(reason => el('p', '', reason)),
          el('p', '', 'Reported tests and observed checks cannot approve delivery.')), details);
      if (review.correctionOf) body.append(reviewDetails('Original change request',
        el('p', '', review.correctionOf.taskId + ' · ' + review.correctionOf.requestId)));
      for (const item of review.userTests) {
        const linked = item.current;
        body.append(reviewDetails('User report · ' + item.outcome.toLowerCase() + (linked ? '' : ' · earlier review'),
          el('p', '', item.observation), el('p', 'small-text', new Date(item.recordedAt).toLocaleString())));
      }
      for (const check of review.criterionChecks) details.append(el('p', '', check.requirementId + ' · ' +
        (check.criterion ?? 'Criterion text unavailable') + ' · Individual outcome unverified. Related task checks: ' +
        (check.taskObservations.join(', ') || 'none recorded')));
      for (const decision of review.architecture) details.append(el('p', '', decision.decisionId + ' · revision ' + decision.revision + ' · ' + decision.recordedStatus));
      for (const entry of review.feedback) {
        const date = new Date(entry.recordedAt);
        body.append(el('strong', '', (entry.reassesses ? 'Reassessed · ' : 'Changes requested · ') + date.toLocaleString()),
          el('p', '', 'Observed · ' + entry.observed), el('p', '', 'Requested · ' + entry.requested),
          reviewDetails('Feedback references', el('p', '', entry.requirementId + ' · ' + entry.requestId + (entry.reassesses ? ' · Earlier request ' + entry.reassesses : ''))),
          ...entry.followUps.map(link => el('p', 'small-text', 'Follow-up · ' + link.status.replaceAll('_', ' ').toLowerCase() +
            (link.requirementsRevision ? ' · requirements revision ' + link.requirementsRevision : '') +
            link.plans.map(plan => ' · plan revision ' + plan.planRevision).join(''))),
          ...entry.changes.map(message => el('p', 'small-text', message)));
        if (entry.replacedBy) body.append(el('p', 'muted', 'Earlier request · reassessed separately.'));
        else if (review.feedbackEligible && !entry.followUps.some(link => link.requirementsRevision)) {
          if (!entry.current) {
            body.append(reviewDetails('Reassess against current source',
              reviewFeedbackForm(review, projectId, query, feedbackProfileDigest, entry)));
          } else if (!entry.followUps.length) body.append(followUpButton(review, entry));
          else body.append(button('Resume follow-up', 'button small', () => { state.view = 'overview'; renderProject(); }));
        }
      }
      body.append(el('p', 'muted', 'Acceptance blocked · ' + review.outstanding.join(', ')));
      if (!review.feedbackEligible || !feedbackProfileDigest) {
        body.append(el('p', '', review.nextAction));
        if (!feedbackProfileDigest && state.workspace?.canRefresh) {
          body.append(button('Refresh repository understanding', 'button small', () => runScan(projectId)));
        }
        return;
      }
      body.append(reviewDetails('Record a manual test', userTestForm(review, projectId, query, feedbackProfileDigest)),
        reviewFeedbackForm(review, projectId, query, feedbackProfileDigest));
    } catch {
      if (request === generation) body.textContent = 'Review unavailable. Check the project and approval records, then reopen this section.';
    }
  });
  return row;
}

function renderTasks() {
  const graph = state.workspace.graph ?? {}, tasks = state.workspace.tasks ?? [], filters = state.taskFilters;
  const workhubModel = buildWorkhubModel({ project: currentProject() ?? {}, workspace: state.workspace });
  if (state.workspace.engineeringPlans?.status !== 'STALE') main.append(renderPlanWorkPackages(workhubModel));
  const readinessById = new Map((graph.readiness ?? []).map(item => [item.taskId, item]));
  const independentIds = new Set((graph.independentGroups ?? []).flatMap(group => group.taskIds ?? []));
  const edges = (graph.relationships ?? graph.edges ?? []).map(edge => ({ id: edge.relationshipId ?? `${edge.from}:${edge.kind}:${edge.to}`, source: edge.from, target: edge.to, label: edge.kind, provenance: edge.provenance?.kind ?? edge.provenance ?? (edge.kind === 'relates-to' ? 'inferred' : 'observed'), raw: edge }));
  const matches = tasks.filter(task => {
    const readiness = readinessById.get(task.taskId)?.state ?? 'unknown';
    const haystack = `${task.taskId} ${task.title} ${task.description ?? ''}`.toLowerCase();
    return (!filters.query || haystack.includes(filters.query.trim().toLowerCase())) && (!filters.readiness || readiness === filters.readiness) && (!filters.status || task.status === filters.status) && (!filters.approval || (task.approval?.status ?? 'pending') === filters.approval) && (!filters.verification || (task.verification?.status ?? 'unknown') === filters.verification) && (!filters.relationshipType || edges.some(edge => (edge.source === task.taskId || edge.target === task.taskId) && edge.label === filters.relationshipType)) && (!filters.blockedOnly || readiness === 'blocked' || readiness === 'waiting-prerequisites' || task.status === 'blocked') && (!filters.independentOnly || independentIds.has(task.taskId));
  });
  const visibleIds = new Set(matches.map(task => task.taskId));
  const visibleEdges = edges.filter(edge => visibleIds.has(edge.source) && visibleIds.has(edge.target)).slice(0, 160);
  const nodes = matches.map(task => { const readiness = readinessById.get(task.taskId)?.state ?? 'unknown'; return { id: task.taskId, label: task.title, meta: `${task.status} · ${readiness}`, category: readiness }; });
  const selected = tasks.find(task => task.taskId === state.selectedTaskId) ?? null;
  const selectedEdge = visibleEdges.find(edge => edge.id === state.selectedTaskEdgeId) ?? null;
  const layout = el('div', 'task-workspace');
  const scheduled = state.workspace.planning?.taskSchedule;
  const approvedSchedule = el('div', 'data-list');
  if (scheduled?.status === 'CURRENT' && scheduled.schedule) {
    const plan = state.workspace.engineeringPlans?.record?.plans?.find(item => `${item.planId}:r${item.planRevision}` === scheduled.schedule.planIdentity && item.planDigest === scheduled.schedule.planDigest);
    approvedSchedule.append(el('p', 'small-text muted', `${state.projects.find(item => item.id === state.selectedId)?.name ?? 'Current project'} · Approved plan ${scheduled.schedule.planIdentity} · ${scheduled.schedule.tasks.length} scheduled tasks`));
    approvedSchedule.append(reviewDetails('Schedule and execution details', el('p', 'small-text muted detail-break', `Plan digest: ${scheduled.schedule.planDigest} · Schedule: CURRENT · Execution authorization: not granted`)));
    if (plan) {
      const scheduledTasks = scheduled.schedule.tasks;
      const scheduledEdges = scheduledTasks.flatMap(task => task.dependencies.map(dependency => ({ source: task.taskId, target: dependency, label: 'depends-on', provenance: 'observed' })));
      const statusOf = task => task.status === 'COMPLETED' ? 'completed' : task.status === 'IN_PROGRESS' ? 'in-progress' : scheduled.readyTaskIds.includes(task.taskId) ? 'ready' : 'waiting-prerequisites';
      if (scheduledTasks.length > 1) approvedSchedule.append(interactiveGraph({ nodes: scheduledTasks.map(task => ({ id: task.taskId, label: task.taskId, meta: statusOf(task), category: statusOf(task) })), edges: scheduledEdges, onSelect: id => document.getElementById(`scheduled-task-${id}`)?.scrollIntoView({ block: 'center' }), onSelectEdge: edge => document.getElementById(`scheduled-task-${edge.source}`)?.scrollIntoView({ block: 'center' }), ariaLabel: 'Approved plan task dependency graph' }));
      for (const task of scheduledTasks) {
        const item = el('div', 'data-row'); item.id = `scheduled-task-${task.taskId}`;
        const lease = (scheduled.schedule.leases ?? []).findLast(candidate => candidate.taskId === task.taskId && candidate.status === 'ACTIVE') ??
          (scheduled.schedule.leases ?? []).findLast(candidate => candidate.taskId === task.taskId) ?? null;
        const leaseStatus = !lease ? 'NONE' : Date.parse(lease.expiresAt) <= Date.now() ? 'EXPIRED' : lease.status;
        item.append(el('strong', 'data-row-title', task.taskId), statusPill(statusOf(task)), el('p', 'small-text', task.objective),
          el('p', 'small-text muted', `Depends on: ${task.dependencies.join(', ') || 'none'} · Lease: ${leaseStatus}${lease?.leaseId ? ` (${lease.leaseId})` : ''} · Execution authorization: not granted`));
        approvedSchedule.append(item);
      }
    } else approvedSchedule.append(el('p', 'notice', 'The approved plan binding is unavailable. Review planning evidence before using this schedule.'));
  } else if (state.workspace.engineeringPlans?.status === 'STALE') {
    approvedSchedule.append(el('p', 'notice', 'The previous plan is out of date. Its schedule cannot identify ready tasks. You can still review historical work below.'),
      el('p', 'small-text detail-break', reviewAdvice(state.workspace)),
      button('Review planning records', 'button small', () => {
        state.view = 'overview';
        renderProject();
        document.getElementById('engineering-journey')?.scrollIntoView({ block: 'start' });
      }));
  } else approvedSchedule.append(el('p', 'small-text muted', scheduled?.status === 'UNAVAILABLE' ? 'The approved task schedule cannot be read. Review planning evidence.' : 'No current approved task schedule. Review and approve an engineering plan before scheduling tasks.'));
  const registry = state.workspace.engineeringPlans?.record;
  for (const plan of registry?.plans ?? []) {
    const decision = registry.approvalProjection?.decisions?.find(item =>
      item.planId === plan.planId && item.planRevision === plan.planRevision && item.planDigest === plan.planDigest);
    if (decision?.history?.some(item => item.decision === 'APPROVED' && item.bindingStatus === 'EXACT')) {
      for (const task of plan.tasks) approvedSchedule.append(externalReview(state.selectedId, plan, task));
    }
  }
  const readiness = state.workspace.developerTaskReadiness;
  approvedSchedule.append(el('p', 'small-text', 'Developer-controlled: use your coding client with separate explicit user permission. External work is unobserved by Workhub; retrieval does not start or complete a task.'));
  approvedSchedule.append(el('p', 'small-text muted', `Next action: ${readiness?.developerControlled?.nextAction?.replaceAll('_', ' ').toLowerCase() ?? 'Review the current repository and approved plan'} · Workhub-controlled execution: BLOCKED · Verification is not established by external reports.`));
  if (readiness?.taskId) approvedSchedule.append(button('Review next task context', 'button small', async () => {
    try {
      const result = await api(`/api/projects/${state.selectedId}/task-context`);
      const context = result.context, review = el('details', 'execution-details'); review.open = true;
      const summary = document.createElement('summary'); summary.textContent = `Task ${context.task.taskId} · ${context.task.state}`; review.append(summary);
      review.append(el('p', 'small-text', context.task.objective), el('p', 'small-text muted', `Plan revision ${context.plan.revision} · ${context.plan.digest}`), el('p', 'small-text muted', `Plan-wide scope ceiling: ${context.scope.files.join(', ')}`));
      for (const criterion of context.task.criteria) review.append(el('p', 'small-text', `${criterion.requirementId} #${criterion.criterionIndex + 1}: ${criterion.text}`));
      review.append(el('p', 'small-text muted', `Verification commands: ${context.verification.commands.join(', ')} · ${context.verification.status}`), el('p', 'notice', 'Context only. Workhub grants no implementation or execution authority. Authorize your own coding client separately and respect all exclusions.'));
      approvedSchedule.append(review);
    } catch (error) { notify(error.message); }
  }));
  layout.append(panel('Approved plan task schedule', approvedSchedule));
  const grantStatus = el('div', 'data-list');
  grantStatus.append(el('p', 'notice', 'Codex task dispatch is disabled pending independent sandbox containment qualification and owner review. ADMITTED means eligibility only, not RUNNING or permission to launch; a prepared or issued grant cannot start a provider task.'));
  const projectedAdmission = state.workspace.authorization?.executionAdmission;
  grantStatus.append(el('p', 'small-text muted', `Admission: ${state.admissionEvaluation?.decision ?? projectedAdmission?.status ?? 'NOT_EVALUATED'} · Sandbox qualification: ${state.workspace.authorization?.sandboxQualification ?? 'NOT_VERIFIED'}`));
  if (projectedAdmission?.status === 'NOT_EVALUATED') grantStatus.append(el('p', 'small-text muted', 'No authenticated admission request has been evaluated. Evaluation checks current server-side authority and preparation records; it never starts a provider.'));
  grantStatus.append(el('p', 'small-text muted', `Execution workspace: ${state.admissionEvaluation?.conditions?.workspace ?? 'NOT_EVALUATED'} · Provider qualification and sandbox evidence are reviewed separately from an approved schedule.`));
  if (state.admissionEvaluation?.reasonCodes?.length) {
    const reasons = el('ul', 'admission-reasons');
    for (const reason of state.admissionEvaluation.explanations ?? []) reasons.append(el('li', 'small-text muted', `${reason.code}: ${reason.message}`));
    grantStatus.append(reasons);
  }
  if (state.admissionEvaluation) {
    const result = state.admissionEvaluation;
    const refs = result.references ?? {};
    const conditions = result.conditions ?? {};
    const target = el('div', 'data-row');
    target.append(el('strong', 'data-row-title', 'Admission evidence'));
    target.append(el('p', 'small-text muted', `Project ${result.request?.projectId ?? 'unavailable'} · Task ${refs.taskId ?? result.request?.taskId ?? 'unavailable'} · Schedule ${refs.scheduleId ?? result.request?.scheduleId ?? 'unavailable'}`));
    target.append(el('p', 'small-text muted', `Approved plan ${refs.planId ?? result.request?.planId ?? 'unavailable'} revision ${refs.planRevision ?? result.request?.planRevision ?? 'unavailable'} · Lease ${refs.leaseId ?? result.request?.leaseId ?? 'none'} (${conditions.lease ?? 'NOT_VERIFIED'})`));
    target.append(el('p', 'small-text muted', `Provider qualification ${refs.providerQualificationId ?? 'not recorded'} (${conditions.provider ?? 'NOT_VERIFIED'}) · Workspace ${refs.workspaceId ?? result.request?.workspaceId ?? 'not prepared'} (${conditions.workspace ?? 'NOT_VERIFIED'}) · Sandbox ${refs.sandboxQualificationId ?? 'not qualified'} (${conditions.sandbox ?? 'NOT_VERIFIED'})`));
    target.append(el('p', 'small-text muted', `Execution authorization: ${result.executionAuthorization ?? 'not-granted'} · Provider dispatch: ${result.providerDispatch ?? 'disabled'}`));
    grantStatus.append(target);
    if (result.nextActions?.length) {
      const actions = el('div', 'data-row');
      actions.append(el('strong', 'data-row-title', 'Required next actions'));
      const list = el('ul', 'admission-reasons');
      for (const action of result.nextActions) list.append(el('li', 'small-text muted', action));
      actions.append(list); grantStatus.append(actions);
    }
  }
  const currentSchedule = state.workspace.planning?.taskSchedule;
  if (currentSchedule?.status === 'CURRENT') {
    for (const scheduledTask of currentSchedule.schedule.tasks) {
      grantStatus.append(button(state.admissionBusyTaskId === scheduledTask.taskId ? 'Evaluating admission…' : `Evaluate admission for ${scheduledTask.taskId}`,
        'button small', async () => {
          state.admissionBusyTaskId = scheduledTask.taskId; renderProject();
          try {
            const result = await api(`/api/projects/${state.selectedId}/execution-admission`, { method: 'POST', body: JSON.stringify({
              planId: currentSchedule.schedule.planIdentity.split(':r')[0],
              planRevision: Number(currentSchedule.schedule.planIdentity.split(':r').at(-1)),
              planDigest: currentSchedule.schedule.planDigest, taskId: scheduledTask.taskId,
              scheduleId: currentSchedule.schedule.scheduleId,
              leaseId: currentSchedule.schedule.leases.findLast(lease => lease.taskId === scheduledTask.taskId && lease.status === 'ACTIVE')?.leaseId ?? null,
              providerId: 'codex',
            }) });
            state.admissionEvaluation = result.admission;
          } catch (error) { notify(error.message); }
          finally { state.admissionBusyTaskId = null; renderProject(); }
        }, { disabled: state.admissionBusyTaskId === scheduledTask.taskId }));
    }
  }
  const qualifications = state.workspace.authorization?.providerQualifications ?? [];
  if (!qualifications.length) grantStatus.append(el('p', 'small-text muted', 'No current provider qualification is recorded for this project.'));
  for (const qualification of qualifications) grantStatus.append(el('p', 'small-text muted',
    `${qualification.providerId}: ${qualification.status} · Native sandbox evidence: ${qualification.nativeSandboxEvidence} · Execution authorization: ${qualification.executionAuthorization}`));
  const grants = state.workspace.authorization?.executionGrants ?? [];
  if (!grants.length) grantStatus.append(el('p', 'small-text muted', 'No execution grants are recorded for this project.'));
  for (const grant of grants) {
    const row = el('div', 'data-row');
    row.append(el('strong', 'data-row-title', `${grant.taskId} · ${grant.status}`),
      el('p', 'small-text muted', `Grant ${grant.grantId} · ${grant.providerId} ${grant.providerVersion} · Workspace ${grant.workspaceId}`),
      el('p', 'small-text muted', `Plan ${grant.planId} revision ${grant.planRevision} · Request ${grant.executionRequestId}`));
    if (grant.recoveryStatus) row.append(el('p', 'notice', grant.recoveryStatus));
    grantStatus.append(row);
  }
  const processRecords = state.workspace.authorization?.executionProcesses ?? [];
  if (!processRecords.length) grantStatus.append(el('p', 'small-text muted', 'No controlled process lifecycle is recorded for this project.'));
  for (const record of processRecords) {
    const row = el('div', 'data-row');
    row.append(el('strong', 'data-row-title', `${record.taskId} · ${record.state}`),
      el('p', 'small-text muted', `Request ${record.executionRequestId} · Workspace ${record.workspaceId} · ${record.qualification}`),
      el('p', 'small-text muted', `PID ${record.processPid ?? 'unconfirmed'} · Parent ${record.parentPid ?? 'unconfirmed'} · Group ${record.processGroupId ?? 'unconfirmed'}`),
      el('p', 'small-text muted', `Started ${record.startedAt ?? 'unconfirmed'} · Runtime ${record.runtimeDurationMs == null ? 'unconfirmed' : `${record.runtimeDurationMs} ms`} · Exit ${record.exitCode ?? 'unconfirmed'}${record.exitSignal ? ` · Signal ${record.exitSignal}` : ''}`),
      el('p', 'small-text muted', `Output captured: ${record.stdoutBytes + record.stderrBytes} bytes${record.outputTruncated ? ' · truncated at policy limit' : ''} · Children tracked: ${record.childProcessIds?.length ?? 0}`));
    if (record.terminationReason) row.append(el('p', 'notice', record.terminationReason));
    grantStatus.append(row);
  }
  const diagnostics = reviewDetails('Bounded execution status', grantStatus);
  diagnostics.open = Boolean(grants.length || processRecords.length);
  layout.append(diagnostics);
  const controls = el('section', 'card task-controls'); controls.append(heading('Explore observed task dependencies', el('span', 'small-text muted', `${matches.length}/${tasks.length} runtime tasks · ${visibleEdges.length}/${edges.length} relationships`)));
  const form = el('div', 'task-filter-form');
  const search = document.createElement('input'); search.type = 'search'; search.value = filters.query; search.placeholder = 'Search task ID or title'; search.setAttribute('aria-label', 'Search task dependencies'); search.addEventListener('input', event => { filters.query = event.target.value; state.selectedTaskId = null; state.selectedTaskEdgeId = null; renderProject(); }); form.append(el('label', 'filter-field', 'Search', search));
  const values = (key, label, all) => { const select = document.createElement('select'); const ariaLabels = { readiness: 'Filter tasks by readiness', status: 'Filter tasks by status', approval: 'Filter tasks by approval', verification: 'Filter tasks by verification', relationshipType: 'Filter tasks by relationship type' }; select.setAttribute('aria-label', ariaLabels[key] ?? `Filter tasks by ${label.toLowerCase()}`); select.append(new Option(`All ${label.toLowerCase()}`, '')); all.forEach(value => select.append(new Option(value, value))); select.value = filters[key]; select.addEventListener('change', event => { filters[key] = event.target.value; state.selectedTaskId = null; state.selectedTaskEdgeId = null; renderProject(); }); form.append(el('label', 'filter-field', label, select)); };
  const readinessValues = ['ready', 'waiting-prerequisites', 'blocked', 'in-progress', 'awaiting-approval', 'awaiting-verification', 'completed', 'failed', 'unknown'];
  values('readiness', 'Readiness', readinessValues); values('status', 'Status', [...new Set(tasks.map(task => task.status).filter(Boolean))].sort()); values('approval', 'Approval', ['approved', 'pending', 'not-required']); values('verification', 'Verification', ['passed', 'failed', 'unknown']); values('relationshipType', 'Relationship', ['parent-child', 'depends-on', 'blocks', 'relates-to']);
  for (const [key, label] of [['blockedOnly', 'Blocked or waiting'], ['independentOnly', 'Independent group']]) { const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = filters[key]; checkbox.setAttribute('aria-label', `Filter ${label.toLowerCase()}`); checkbox.addEventListener('change', event => { filters[key] = event.target.checked; state.selectedTaskId = null; state.selectedTaskEdgeId = null; renderProject(); }); const field = el('label', 'checkbox-field', label); field.prepend(checkbox); form.append(field); }
  form.append(button('Reset filters', 'button small', () => { state.taskFilters = { query: '', readiness: '', status: '', approval: '', verification: '', relationshipType: '', blockedOnly: false, independentOnly: false }; state.selectedTaskId = null; state.selectedTaskEdgeId = null; renderProject(); })); controls.append(form, taskLegend()); layout.append(controls);
  layout.append(panel('Task dependency graph · observed runtime', interactiveGraph({ nodes, edges: visibleEdges, selectedId: state.selectedTaskId, selectedEdgeId: state.selectedTaskEdgeId, onSelect: (id, trigger) => { state.selectedTaskId = id; state.selectedTaskEdgeId = null; state.taskImpact = null; renderProject(); }, onSelectEdge: edge => { state.selectedTaskEdgeId = edge.id; state.selectedTaskId = null; state.taskImpact = null; renderProject(); }, onClearSelection: () => { state.selectedTaskId = null; state.selectedTaskEdgeId = null; state.taskImpact = null; renderProject(); }, ariaLabel: 'Interactive task dependency graph', emptyMessage: tasks.length ? 'No tasks match these filters.' : 'No runtime tasks are registered.' })));
  layout.append(taskDetailsPanel(graph, tasks, edges, selected, selectedEdge)); main.append(layout);
}

function taskLegend() {
  const legend = el('div', 'task-status-legend');
  ['ready', 'waiting-prerequisites', 'blocked', 'in-progress', 'awaiting-approval', 'awaiting-verification', 'completed', 'failed', 'unknown'].forEach(stateName => legend.append(el('span', `task-status-key status-${stateName}`, stateName)));
  legend.append(el('span', 'task-edge-kind', 'Edges: parent-child · depends-on · blocks · relates-to')); return legend;
}

function taskDetailsPanel(graph, tasks, edges, task, selectedEdge) {
  const content = el('div', 'task-details');
  if (selectedEdge) {
    const raw = selectedEdge.raw ?? selectedEdge; content.append(el('div', 'eyebrow', 'RELATIONSHIP EVIDENCE'), el('h3', '', selectedEdge.label), el('p', 'small-text muted detail-break', `${selectedEdge.source} → ${selectedEdge.target}`), el('p', 'small-text muted', `Direction: ${selectedEdge.label === 'depends-on' ? 'source depends on target' : selectedEdge.label === 'blocks' ? 'source blocks target' : 'declared relationship'}`), el('p', 'small-text muted', `Source: ${raw.source ?? 'unknown'} · provenance: ${selectedEdge.provenance}`), el('p', 'small-text muted', `Evidence: ${(raw.evidence ?? raw.provenance?.evidence ?? []).join(', ') || 'No evidence reference supplied.'}`)); return panel('Selected task relationship', content);
  }
  if (!task) return panel('Task details', emptyPanel('Select a task or relationship to inspect readiness, evidence, and advisory sequencing.'));
  const readiness = graph.readiness?.find(item => item.taskId === task.taskId), prereq = edges.filter(edge => edge.source === task.taskId && edge.label === 'depends-on').map(edge => edge.target), dependents = edges.filter(edge => edge.target === task.taskId && edge.label === 'depends-on').map(edge => edge.source), blockers = edges.filter(edge => edge.target === task.taskId && edge.label === 'blocks').map(edge => edge.source), sequence = graph.sequence?.find(item => item.taskId === task.taskId), group = (graph.independentGroups ?? []).find(item => item.taskIds?.includes(task.taskId));
  content.append(el('div', 'eyebrow', 'SELECTED TASK'), el('h3', '', task.title), el('p', 'small-text muted detail-break', task.taskId), el('p', 'small-text muted', task.description || 'No task description.'), statusPill(task.status), statusPill(readiness?.state ?? 'unknown'));
  content.append(el('p', 'small-text muted', `Approval: ${task.approval?.status ?? 'pending'} · verification: ${task.verification?.status ?? 'unknown'}`), el('p', 'small-text muted', `Prerequisites: ${prereq.join(', ') || 'None'} · dependents: ${dependents.join(', ') || 'None'}`), el('p', 'small-text muted', `Blockers: ${blockers.join(', ') || 'None'} · unresolved: ${readiness?.unresolvedPrerequisites?.join(', ') || 'None'}`), el('p', 'small-text muted', `Advisory sequence: ${sequence?.readiness ?? readiness?.state ?? 'unknown'} · independent group: ${group?.groupId ?? 'None'}`), provenanceLine(readiness?.provenance ?? task.provenance));
  content.append(el('p', 'notice', `authorizationGranted: ${readiness?.authorizationGranted === true ? 'true' : 'false'} · This graph is read-only and does not approve or execute tasks.`));
  const actions = el('div', 'form-actions'); actions.append(button('Open detailed inspection', 'button small', event => taskModal(task, graph, edges, event.currentTarget)));
  actions.append(button(state.taskImpactLoading ? 'Loading impact…' : 'Inspect impact', 'button small', async () => { state.taskImpactLoading = true; renderProject(); try { state.taskImpact = await api(`/api/projects/${state.selectedId}/workspace/impact?taskId=${encodeURIComponent(task.taskId)}`); } catch (error) { state.taskImpact = { error: error.message }; } finally { state.taskImpactLoading = false; renderProject(); } })); content.append(actions);
  if (state.taskImpact) { const impact = el('div', 'impact-summary'); if (state.taskImpact.error) impact.append(el('p', 'diagnostic-error', `Impact unavailable: ${state.taskImpact.error}`)); else impact.append(el('h4', '', 'Impact evidence'), el('p', 'small-text muted', `Direct dependents: ${state.taskImpact.directDependents?.length ?? 0} · transitive: ${state.taskImpact.transitiveDependents?.length ?? 0}`), el('p', 'small-text muted', `Affected components: ${state.taskImpact.affectedComponents?.join(', ') || 'None'} · related tasks: ${state.taskImpact.relatedTasks?.join(', ') || 'None'}`), provenanceLine(state.taskImpact.provenance)); content.append(impact); }
  return panel('Selected task', content);
}

function architectureDetailsPanel(architecture, edges, selectedComponent, selectedEdge) {
  const content = el('div', 'architecture-details');
  if (selectedEdge) {
    const raw = selectedEdge.raw ?? selectedEdge;
    content.append(el('div', 'eyebrow', 'RELATIONSHIP EVIDENCE'), el('h3', '', `${selectedEdge.label} relationship`));
    content.append(el('p', 'small-text muted', `${selectedEdge.source} → ${selectedEdge.target}`));
    content.append(el('p', 'small-text muted', `Provenance: ${selectedEdge.provenance} · confidence: ${raw.confidence ?? 'unknown'}`));
    content.append(el('p', 'small-text muted', `Evidence: ${(raw.evidence ?? []).join(', ') || 'No evidence reference supplied.'}`));
    if (raw.provenance?.evidence?.length) content.append(el('p', 'small-text muted', `Evidence references: ${raw.provenance.evidence.join(', ')}`));
    return panel('Selected relationship', content);
  }
  if (!selectedComponent) return panel('Component details', emptyPanel('Select a component or relationship to inspect evidence, provenance, and impact.'));
  const incoming = edges.filter(edge => edge.target === selectedComponent.componentId), outgoing = edges.filter(edge => edge.source === selectedComponent.componentId);
  content.append(el('div', 'eyebrow', selectedComponent.category), el('h3', '', selectedComponent.name));
  content.append(el('p', 'small-text muted detail-break', `Identity: ${selectedComponent.componentId}`));
  content.append(el('p', 'small-text muted detail-break', `Path: ${selectedComponent.repositoryPath}`));
  content.append(el('p', 'small-text muted', `Confidence: ${selectedComponent.confidence ?? 'unknown'} · lifecycle: ${selectedComponent.lifecycleStatus ?? 'unknown'}`), provenanceLine(selectedComponent.provenance));
  content.append(el('p', 'small-text muted detail-break', `Evidence: ${(selectedComponent.sourceEvidence ?? []).join(', ') || 'No evidence reference supplied.'}`));
  const relationships = el('div', 'inspection-relationships'); relationships.append(el('h4', '', `Relationships · ${incoming.length} incoming · ${outgoing.length} outgoing`));
  for (const edge of [...incoming, ...outgoing]) { const row = button('', 'relationship-detail-row', () => { state.selectedArchitectureEdgeId = edge.id; state.selectedComponentId = null; renderProject(); }, { 'aria-label': `Inspect ${edge.label} relationship` }); row.append(el('span', '', `${edge.label}: ${edge.source} → ${edge.target}`), el('span', 'small-text muted', `${edge.provenance} · ${edge.raw?.confidence ?? 'unknown'}`)); relationships.append(row); }
  if (!relationships.childElementCount || relationships.childElementCount === 1) relationships.append(el('p', 'small-text muted', 'No relationships are available.')); content.append(relationships);
  const isolated = architecture.graph?.isolatedComponents?.includes(selectedComponent.componentId);
  if (isolated) content.append(el('p', 'notice', 'This component is isolated in the observed graph.'));
  const diagnostics = (architecture.graph?.issues ?? []).filter(issue => issue.componentId === selectedComponent.componentId || issue.relationshipId && edges.some(edge => edge.id === issue.relationshipId));
  if (diagnostics.length) { const diagnosticList = el('div', 'architecture-diagnostics'); diagnosticList.append(el('h4', '', 'Diagnostics')); diagnostics.forEach(issue => diagnosticList.append(el('p', 'small-text muted', issue.code || 'Architecture diagnostic'))); content.append(diagnosticList); }
  const actions = el('div', 'form-actions'); const inspect = button('Open detailed inspection', 'button small', event => architectureModal(selectedComponent, edges, event.currentTarget)); const impactButton = button(state.architectureImpactLoading ? 'Loading impact…' : 'Inspect impact', 'button small', async () => { state.architectureImpactLoading = true; renderProject(); try { state.architectureImpact = (await api(`/api/projects/${state.selectedId}/workspace/architecture?componentId=${encodeURIComponent(selectedComponent.componentId)}`)).impact; } catch (error) { state.architectureImpact = { error: error.message }; } finally { state.architectureImpactLoading = false; renderProject(); } }); actions.append(inspect, impactButton); content.append(actions);
  if (state.architectureImpact) { const impact = el('div', 'impact-summary'); if (state.architectureImpact.error) impact.append(el('p', 'diagnostic-error', `Impact unavailable: ${state.architectureImpact.error}`)); else { impact.append(el('h4', '', 'Impact evidence'), el('p', 'small-text muted', `Direct dependents: ${state.architectureImpact.directDependents?.length ?? 0} · transitive: ${state.architectureImpact.transitiveDependents?.length ?? 0}`), el('p', 'small-text muted detail-break', `Evidence: ${(state.architectureImpact.evidence ?? []).join(', ') || 'No impact evidence returned.'}`), provenanceLine(state.architectureImpact.provenance)); } content.append(impact); }
  return panel('Component details', content);
}
function architectureLegend() {
  const legend = el('div', 'architecture-legend');
  legend.append(el('span', 'legend-item legend-observed', 'Observed'), el('span', 'legend-item legend-inferred', 'Inferred'), el('span', 'legend-item legend-unresolved', 'Unresolved'), el('span', 'legend-item', 'Solid node = component · dashed node = unresolved endpoint'));
  return legend;
}
function appendAlternatives(planning, workspace) {
  for (const decision of workspace.architectureDecisions?.record?.decisions ?? []) {
    const validity = workspace.architectureDecisions.workspaceValidity?.find(item => item.decisionId === decision.decisionId && item.revision === decision.revision);
    const review = el('details', 'execution-details'); const summary = document.createElement('summary');
    summary.textContent = `Architecture ${decision.decisionId} · revision ${decision.revision} · ${validity?.status ?? 'UNQUALIFIED'}`; review.append(summary);
    review.append(el('p', 'small-text', decision.objective), el('p', 'notice', 'Recommendation only. Rankings and trade-offs are inferred; performance has not been measured. No implementation or execution authority.'));
    const evidenceDetails = reviewDetails('Repository evidence and requirements');
    const selected = decision.alternatives.find(item => item.alternativeId === decision.recommendation?.selectedAlternativeId);
    review.append(el('strong', 'review-title', selected ? 'Recommended · ' + selected.description : 'Approach unresolved'),
      el('p', 'review-copy', decision.rationale));
    evidenceDetails.append(el('p', 'small-text muted', `Requirements: ${decision.requirementIds.join(', ')} · ${decision.planningBinding?.requirementsDigest ?? 'historical unqualified binding'}`));
    for (const alternative of decision.alternatives.toSorted((a, b) => Number(b === selected) - Number(a === selected))) {
      if (alternative !== selected) review.append(el('h4', '', 'Alternative · ' + alternative.description));
      review.append(el('p', 'small-text', alternative.approach));
      for (const [label, values] of [['Advantages', alternative.advantages], ['Disadvantages', alternative.disadvantages], ['Risks', alternative.risks], ['Evidence references', alternative.evidence]]) (values === alternative.evidence ? evidenceDetails : review).append(el('p', 'small-text muted', `${label}: ${values.join('; ') || 'not established'}`));
    }
    review.append(el('p', 'small-text muted', `Trade-offs: ${decision.tradeoffs.join('; ') || 'not established'}`));
    for (const evidence of decision.evidence) evidenceDetails.append(el('p', 'small-text muted', `${evidence.reference} · ${evidence.digest ?? 'no digest'} · ${evidence.provenance ?? 'unqualified'} (historical observation)`));
    review.append(evidenceDetails);
    planning.append(review);
  }
}
function renderArchitecture() {
  if (state.workspace.architectureDecisions?.record?.decisions?.length) {
    const alternatives = el('div', 'data-list');
    appendAlternatives(alternatives, state.workspace);
    main.append(panel('Architecture alternatives and trade-offs', alternatives));
  }
  const architecture = state.architecture, filters = state.architectureFilters, query = filters.query.trim().toLowerCase();
  const categories = [...new Set(architecture.components.map(item => item.category).filter(Boolean))].sort();
  const relationshipTypes = [...new Set(architecture.relationships.map(item => item.type).filter(Boolean))].sort();
  const provenanceKinds = [...new Set(architecture.relationships.map(item => item.provenance?.kind ?? 'unresolved').filter(Boolean))].sort();
  const componentMatches = architecture.components.filter(component => (!query || `${component.name} ${component.componentId} ${component.repositoryPath}`.toLowerCase().includes(query)) && (!filters.category || component.category === filters.category) && (!filters.provenance || component.provenance?.kind === filters.provenance));
  const componentIds = new Set(componentMatches.map(component => component.componentId));
  const rawEdges = architecture.relationships.filter(edge => (!filters.relationshipType || edge.type === filters.relationshipType) && (!filters.provenance || (edge.provenance?.kind ?? 'unresolved') === filters.provenance) && componentIds.has(edge.sourceComponentId) && componentIds.has(edge.targetComponentId)).slice(0, 160);
  const nodes = componentMatches.map(component => ({ id: component.componentId, label: component.name, meta: `${component.category} · ${component.repositoryPath}`, category: component.category }));
  const edges = rawEdges.map(edge => ({ id: edge.relationshipId, source: edge.sourceComponentId, target: edge.targetComponentId, label: edge.type, provenance: edge.provenance?.kind ?? 'unresolved', raw: edge }));
  const selectedComponent = architecture.components.find(item => item.componentId === state.selectedComponentId) ?? null;
  const selectedEdge = edges.find(edge => edge.id === state.selectedArchitectureEdgeId) ?? null;
  const layout = el('div', 'architecture-workspace'), controls = el('section', 'card architecture-controls');
  controls.append(heading('Explore architecture', el('span', 'small-text muted', `${componentMatches.length}/${architecture.components.length} components · ${edges.length}/${architecture.relationships.length} relationships`)));
  const filterForm = el('div', 'architecture-filter-form');
  const search = document.createElement('input'); search.type = 'search'; search.value = filters.query; search.placeholder = 'Search name, identity, or path'; search.setAttribute('aria-label', 'Search architecture components'); search.addEventListener('input', event => { state.architectureFilters.query = event.target.value; state.selectedComponentId = null; state.selectedArchitectureEdgeId = null; renderProject(); }); filterForm.append(el('label', 'filter-field', 'Search', search));
  const selectFilter = (label, key, values, aria) => { const select = document.createElement('select'); select.setAttribute('aria-label', aria); select.append(new Option(`All ${label.toLowerCase()}`, '')); values.forEach(value => select.append(new Option(value, value))); select.value = filters[key]; select.addEventListener('change', event => { state.architectureFilters[key] = event.target.value; state.selectedComponentId = null; state.selectedArchitectureEdgeId = null; renderProject(); }); filterForm.append(el('label', 'filter-field', label, select)); };
  selectFilter('Category', 'category', categories, 'Filter architecture by category'); selectFilter('Relationship', 'relationshipType', relationshipTypes, 'Filter architecture by relationship type'); selectFilter('Evidence', 'provenance', provenanceKinds, 'Filter architecture by evidence classification');
  filterForm.append(button('Reset filters', 'button small', () => { state.architectureFilters = { query: '', category: '', relationshipType: '', provenance: '' }; state.selectedComponentId = null; state.selectedArchitectureEdgeId = null; renderProject(); })); controls.append(filterForm, architectureLegend()); layout.append(controls);
  try {
    layout.append(panel('Architecture diagram', interactiveGraph({ nodes, edges, selectedId: state.selectedComponentId, selectedEdgeId: state.selectedArchitectureEdgeId, onSelect: id => { state.selectedComponentId = id; state.selectedArchitectureEdgeId = null; state.architectureImpact = null; renderProject(); }, onSelectEdge: edge => { state.selectedArchitectureEdgeId = edge.id; state.selectedComponentId = null; state.architectureImpact = null; renderProject(); }, onClearSelection: () => { state.selectedComponentId = null; state.selectedArchitectureEdgeId = null; state.architectureImpact = null; renderProject(); }, ariaLabel: 'Interactive architecture component graph', emptyMessage: query || filters.category || filters.relationshipType || filters.provenance ? 'No architecture items match these filters.' : 'No architecture components were discovered.' })));
  } catch (error) { layout.append(panel('Architecture diagram', el('div', 'error-notice', `Graph rendering failed safely: ${error.message}`))); }
  layout.append(architectureDetailsPanel(architecture, edges, selectedComponent, selectedEdge));
  main.append(layout);
  const freshness = architecture.freshness ?? {}; const graphFreshness = architecture.graph?.freshness ?? {}; const stale = freshness.stale || graphFreshness.stale; const issueCount = architecture.graph?.issues?.length ?? architecture.unresolvedQuestions?.length ?? 0;
  main.append(el('p', 'small-text muted freshness-note', `Architecture evidence: ${stale ? 'stale' : 'current'} · context files ${freshness.contextFiles?.length ?? 0} · diagnostics ${issueCount}`));
}

function renderActivity() {
  const activity = state.workspace.executionHistory ?? state.workspace.activity?.items ?? [], filters = state.activityFilters;
  const matches = activity.filter(event => (!filters.agent || event.agentIdentityDigest === filters.agent || event.provider === filters.agent) && (!filters.session || event.sessionId === filters.session) && (!filters.task || event.taskId === filters.task) && (!filters.category || event.type === filters.category));
  const selected = matches.find(event => event.eventId === state.selectedActivityEventId) ?? null;
  const controls = el('section', 'card activity-controls'); controls.append(heading('Explore observed activity', el('span', 'small-text muted', `${matches.length}/${activity.length} events`))); const form = el('div', 'activity-filter-form');
  const addFilter = (key, label, values) => { const select = document.createElement('select'); select.setAttribute('aria-label', `Filter activity by ${label.toLowerCase()}`); select.append(new Option(`All ${label.toLowerCase()}`, '')); values.forEach(value => select.append(new Option(value, value))); select.value = filters[key]; select.addEventListener('change', event => { filters[key] = event.target.value; state.selectedActivityEventId = null; renderProject(); }); form.append(el('label', 'filter-field', label, select)); };
  addFilter('agent', 'Agent', [...new Set(activity.map(event => event.agentIdentityDigest || event.provider).filter(Boolean))].sort()); addFilter('session', 'Session', [...new Set(activity.map(event => event.sessionId).filter(Boolean))].sort()); addFilter('task', 'Task', [...new Set(activity.map(event => event.taskId).filter(Boolean))].sort()); addFilter('category', 'Event category', [...new Set(activity.map(event => event.type).filter(Boolean))].sort()); form.append(button('Reset filters', 'button small', () => { state.activityFilters = { agent: '', session: '', task: '', category: '' }; state.selectedActivityEventId = null; renderProject(); })); controls.append(form, el('p', 'small-text muted', `Historical observation ordered by timestamp and event ID. ${state.workspace.freshness?.stale ? 'This information is stale.' : 'Freshness is current for the retrieved snapshot.'}`));
  const listNode = el('div', 'data-list'); for (const event of matches) { const row = button('', `timeline-item activity-event${state.selectedActivityEventId === event.eventId ? ' selected-inspection' : ''}`, () => { state.selectedActivityEventId = event.eventId; renderProject(); }, { 'aria-label': `Inspect activity ${event.type} ${event.eventId}` }); row.append(el('time', 'timeline-time', event.observedAt ? new Date(event.observedAt).toLocaleString() : 'Unknown time'), el('strong', '', event.type || 'unknown'), el('span', 'small-text muted', `${event.provider || 'Unknown provider'} · ${event.origin || 'unknown'} · ${event.activityState || 'unknown'}`), event.taskId ? el('span', 'small-text muted', `Task ${event.taskId}`) : el('span', 'small-text muted', 'No task association'), provenanceLine(event.provenance)); listNode.append(row); }
  const timeline = panel('Observed activity timeline', listNode.childElementCount ? listNode : emptyPanel(activity.length ? 'No activity matches these filters.' : 'No activity has been recorded.')); timeline.append(el('p', 'small-text muted', `Showing ${matches.length} of ${activity.length} deduplicated events · ordering timestamp,eventId`)); main.append(controls, timeline); if (selected) main.append(activityDetailsPanel(selected));
}

function activityDetailsPanel(event) {
  const content = el('div', 'activity-details'); content.append(el('div', 'eyebrow', 'SELECTED ACTIVITY'), el('h3', '', event.type || 'unknown'), el('p', 'small-text muted detail-break', `Event: ${event.eventId}`), el('p', 'small-text muted', `Observed: ${event.observedAt || 'Unknown'} · provider: ${event.provider || 'Unknown'} · origin: ${event.origin || 'unknown'}`), el('p', 'small-text muted', `Agent: ${event.agentIdentityDigest || 'Unknown'} · session: ${event.sessionId || 'Unknown'} · task: ${event.taskId || 'Not associated'}`), el('p', 'small-text muted', `Ordering: ${event.ordering || 'uncertain'} · original type: ${event.originalType || event.type || 'unknown'}`), provenanceLine(event.provenance)); const payload = el('pre', 'activity-payload'); payload.textContent = JSON.stringify(event.payload ?? {}, null, 2); content.append(el('h4', '', 'Observed event payload'), payload); return panel('Selected activity', content);
}

function renderChanges() {
  const listNode = el('div', 'data-list'); for (const change of state.workspace.changes) { const row = el('article', 'data-row'); row.append(el('span', 'data-row-title', change.path || 'Unknown path'), statusPill(change.changeType), el('span', 'small-text muted', `${change.sourceType} · authorization ${change.authorizationStatus} · review ${change.reviewStatus}`), provenanceLine(change.provenance)); listNode.append(row); } main.append(panel('Observed file changes', listNode.childElementCount ? listNode : emptyPanel('No file changes have been observed.'))); }

function renderVerification() {
  const listNode = el('div', 'data-list'); for (const result of state.workspace.verification) { const row = el('article', 'data-row'); row.append(el('code', 'data-row-title verification-command', result.description || 'Verification command'), statusPill(result.result), el('span', 'small-text muted', `exit ${result.exitCode ?? 'unknown'} · task ${result.taskId || 'unassigned'}`), provenanceLine(result.provenance)); if (result.failure) row.append(el('span', 'diagnostic-error', result.failure)); listNode.append(row); } main.append(panel('Verification evidence', listNode.childElementCount ? listNode : emptyPanel('No verification evidence has been recorded. Open Tasks and review external work for available checks. Tests run outside Workhub are not automatically verified.'))); }

function renderIntelligence() {
  const intelligence = el('div', 'workspace-grid two-column'); const risks = el('div', 'data-list'); for (const risk of state.workspace.risks) { const row = el('article', 'data-row'); row.append(el('span', 'data-row-title', risk.description), statusPill(risk.severity), provenanceLine(risk.provenance)); risks.append(row); } intelligence.append(panel('Risks and unresolved questions', risks.childElementCount ? risks : emptyPanel('No risks or unresolved questions are recorded.'))); const graphIssues = el('div', 'data-list'); for (const issue of state.workspace.graph.issues ?? []) { const row = el('article', 'data-row'); row.append(el('span', 'data-row-title', issue.code), el('span', 'small-text muted', issue.message || issue.reference || 'Review required'), provenanceLine(issue.provenance)); graphIssues.append(row); } intelligence.append(panel('Dependency diagnostics', graphIssues.childElementCount ? graphIssues : emptyPanel('No dependency diagnostics.'))); main.append(intelligence); }
function renderDocuments() {
  const card = el('section', 'card'); card.append(heading('Project documentation', el('span', 'small-text muted', 'READ ONLY')));
  card.append(el('p', 'muted small-text', 'Open a discovered README or Markdown document. Displayed text is redacted and remains untrusted project content.'));
  const columns = el('div', 'docs-layout'), list = el('div', 'doc-list');
  for (const doc of state.scan.documents) {
    const item = button('', 'doc-button', () => openDocument(doc.path), { 'aria-current': String(state.documentPath === doc.path) });
    item.append(el('span', '', doc.path), el('code', '', doc.truncated ? 'preview limited' : '')); list.append(item);
  }
  if (!state.scan.documents.length) list.append(el('div', 'empty-state', 'No README or documentation files were found in this scan.'));
  columns.append(list);
  if (state.documentPath && state.document) {
    const viewer = el('article', 'doc-viewer'); viewer.append(heading(state.document.path));
    const pre = document.createElement('pre'); pre.textContent = state.document.content; viewer.append(pre); columns.append(viewer);
  } else if (state.documentPath) columns.append(el('div', 'loading-state', 'Loading document…'));
  else columns.append(el('div', 'empty-state', 'Select a document to read it.'));
  card.append(columns); main.append(card);
}
async function openDocument(documentPath) {
  state.documentPath = documentPath; state.document = null; renderProject();
  try { state.document = await api(`/api/projects/${state.selectedId}/document?path=${encodeURIComponent(documentPath)}`); }
  catch (error) { state.document = { path: documentPath, content: error.message }; }
  renderProject();
}
function renderAssistant(project) {
  const card = el('section', 'card assistant-panel');
  const assistantHead = heading('Project assistant', el('span', 'chip neutral', state.provider?.provider || 'Provider unavailable'));
  card.append(assistantHead);
  card.append(el('p', 'assistant-intro', 'Choose a mode to ask, inspect, or plan against the bounded project context. Responses are evidence-led and do not change files.'));
  const providerStatus = el('section', state.provider?.configured ? 'provider-strip' : 'provider-strip provider-strip-error');
  providerStatus.setAttribute('role', 'status'); providerStatus.setAttribute('aria-live', 'polite');
  const providerCopy = el('div', 'provider-copy');
  providerCopy.append(el('strong', '', state.provider?.configured ? 'Provider ready' : 'Provider unavailable'), el('span', 'small-text muted', state.provider?.notice || 'Configure or authenticate a provider to ask questions.'));
  providerStatus.append(el('span', 'provider-dot', ''), providerCopy);
  const providerDetails = document.createElement('details'); providerDetails.className = 'provider-details';
  const providerSummary = document.createElement('summary'); providerSummary.textContent = 'Diagnostics'; providerDetails.append(providerSummary);
  if (state.provider?.executablePath) providerDetails.append(el('span', 'diagnostic-line', `Executable: ${state.provider.executablePath}`));
  if (state.provider?.authenticationStatus) providerDetails.append(el('span', 'diagnostic-line', `Authentication: ${state.provider.authenticationStatus}`));
  providerStatus.append(providerDetails); card.append(providerStatus);
  const settings = el('details', 'assistant-settings'); const settingsSummary = document.createElement('summary'); settingsSummary.textContent = `Provider and model · ${state.provider?.model || 'provider default'}`; settings.append(settingsSummary);
  const settingsForm = el('div', 'assistant-settings-form');
  const providerControl = el('div', 'assistant-setting-control'); const providerLabel = el('label', '', 'AI provider'); providerLabel.htmlFor = 'assistant-provider'; const providerSelect = document.createElement('select'); providerSelect.id = 'assistant-provider'; providerSelect.className = 'assistant-mode';
  const providers = state.provider?.providers?.length ? state.provider.providers : [state.provider];
  for (const item of providers) { const option = document.createElement('option'); option.value = item.id || ''; option.textContent = item.provider || item.label || 'Unavailable'; option.disabled = !item.available; providerSelect.append(option); }
  providerSelect.value = state.provider?.id || ''; providerControl.append(providerLabel, providerSelect); settingsForm.append(providerControl);
  const modelControl = el('div', 'assistant-setting-control'); const modelLabel = el('label', '', 'AI model'); modelLabel.htmlFor = 'assistant-model'; const modelSelect = document.createElement('select'); modelSelect.id = 'assistant-model'; modelSelect.className = 'assistant-mode';
  const customOption = document.createElement('option'); customOption.value = '__custom__'; customOption.textContent = 'Custom model ID…';
  const populateModels = provider => { modelSelect.replaceChildren(); const defaultOption = document.createElement('option'); defaultOption.value = ''; defaultOption.textContent = 'Provider default'; modelSelect.append(defaultOption); for (const item of provider?.modelCatalog || (provider?.supportedModels || []).map(id => ({ id, name: id, description: '' }))) { const option = document.createElement('option'); option.value = item.id; option.textContent = item.description ? `${item.name} · ${item.id} — ${item.description}` : item.id; modelSelect.append(option); } modelSelect.append(customOption); const current = provider?.model || ''; modelSelect.value = (provider?.supportedModels || []).includes(current) ? current : current ? '__custom__' : ''; };
  populateModels(providers.find(item => item.id === providerSelect.value) || state.provider); modelControl.append(modelLabel, modelSelect); settingsForm.append(modelControl);
  const customModel = document.createElement('input'); customModel.className = 'assistant-custom-model'; customModel.placeholder = 'Custom model ID (provider-specific)'; customModel.setAttribute('aria-label', 'Custom model identifier'); customModel.hidden = modelSelect.value !== '__custom__'; if (modelSelect.value === '__custom__') customModel.value = state.provider?.model || ''; settingsForm.append(customModel);
  const lengthControl = el('div', 'assistant-setting-control'); const lengthLabel = el('label', '', 'Response length'); lengthLabel.htmlFor = 'assistant-response-length'; const lengthSelect = document.createElement('select'); lengthSelect.id = 'assistant-response-length'; lengthSelect.className = 'assistant-mode'; for (const [value, label] of [['concise', 'Concise · focused answer'], ['standard', 'Standard · balanced detail'], ['detailed', 'Detailed · comprehensive analysis']]) { const option = document.createElement('option'); option.value = value; option.textContent = label; lengthSelect.append(option); } lengthSelect.value = state.provider?.responseLength || 'standard'; lengthControl.append(lengthLabel, lengthSelect); settingsForm.append(lengthControl);
  providerSelect.addEventListener('change', () => { const provider = providers.find(item => item.id === providerSelect.value); populateModels(provider); customModel.hidden = modelSelect.value !== '__custom__'; });
  modelSelect.addEventListener('change', () => { customModel.hidden = modelSelect.value !== '__custom__'; if (modelSelect.value !== '__custom__') customModel.value = ''; });
  const settingsActions = el('div', 'assistant-settings-actions'); const saveSettings = button('Save settings', 'button primary', async () => { const model = modelSelect.value === '__custom__' ? customModel.value.trim() : modelSelect.value; if (model && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) return notify('Enter a valid model identifier.'); saveSettings.disabled = true; try { state.provider = await api('/api/assistant/settings', { method: 'POST', body: JSON.stringify({ providerId: providerSelect.value || null, model: model || null, responseLength: lengthSelect.value }) }); settings.open = false; notify('Assistant settings saved.'); renderProject(); } catch (error) { notify(error.message); saveSettings.disabled = false; } }); const resetSettings = button('Use provider defaults', 'button', async () => { try { state.provider = await api('/api/assistant/settings', { method: 'POST', body: JSON.stringify({ providerId: null, model: null, responseLength: 'standard' }) }); settings.open = false; notify('Provider defaults restored.'); renderProject(); } catch (error) { notify(error.message); } }); settingsActions.append(saveSettings, resetSettings); settingsForm.append(settingsActions); settings.append(settingsForm); card.append(settings);
  const chat = el('div', 'assistant-conversation');
  if (state.exchange) {
    chat.append(el('div', 'chat-message user', state.exchange.question));
    const response = el('div', state.exchange.error ? 'chat-message error' : 'chat-message assistant');
    if (state.exchange.error) response.append(document.createTextNode(state.exchange.answer));
    else { const responseActions = el('div', 'response-actions'); responseActions.append(el('span', 'response-label', state.exchange.generating ? 'Generating response…' : state.exchange.incomplete ? 'Incomplete response' : 'Assistant response')); if (state.exchange.generating) responseActions.append(button('Stop generating', 'button small danger-button', () => state.streamController?.abort())); else { responseActions.append(button('Copy response', 'button small', () => copyText(state.exchange.answer))); if (state.exchange.incomplete) responseActions.append(button('Retry', 'button small', () => { state.draftQuestion = state.exchange.question; state.exchange = null; renderProject(); })); } response.append(responseActions); const markdown = el('div', 'markdown-response'); renderMarkdown(markdown, state.exchange.answer); response.append(markdown); }
    chat.append(response);
    if (state.exchange.resultKind === 'plan-response' || state.exchange.mode === 'PLAN') chat.append(el('div', 'notice proposal-notice', 'PLAN RESPONSE · Proposed only; no project files were changed.'));
    if (state.exchange.mode === 'ANALYZE') chat.append(el('div', 'notice', 'READ-ONLY ANALYSIS · No project files were changed.'));
    if (state.exchange.diagnostics) {
      const details = el('details', 'execution-details'), summary = document.createElement('summary'); summary.textContent = 'Provider execution details'; details.append(summary);
      const rows = [
        ['Model', state.exchange.model],
        ['Process launched', state.exchange.diagnostics.processLaunched],
        ['Working directory', state.exchange.diagnostics.workingDirectory],
        ['Directory valid', state.exchange.diagnostics.workingDirectoryValid],
        ['Exit code', state.exchange.diagnostics.exitCode],
        ['Timed out', state.exchange.diagnostics.timedOut],
        ['Duration', state.exchange.diagnostics.durationMs == null ? null : `${state.exchange.diagnostics.durationMs} ms`],
      ];
      for (const [label, value] of rows) if (value !== null && value !== undefined) details.append(el('span', 'diagnostic-line', `${label}: ${value}`));
      if (state.exchange.diagnostics.sanitizedError) details.append(el('pre', 'diagnostic-error', state.exchange.diagnostics.sanitizedError));
      chat.append(details);
    }
    if (state.exchange.suggestPlan) {
      chat.append(button('Switch to PLAN', 'button primary', () => { state.assistantMode = 'PLAN'; state.draftQuestion = state.exchange.question; renderProject(); }));
    }
  }
  if (state.task) {
    const taskCard = el('section', 'agent-task-card');
    taskCard.append(el('div', 'eyebrow', 'CONTROLLED IMPLEMENTATION'), el('h3', '', `Task ${state.task.id}`), el('p', 'small-text muted', `Bound project: ${state.task.projectName} · ${state.task.repositoryPath}`));
    const taskStatus = el('span', `task-status task-status-${state.task.status}`, state.task.status.replaceAll('-', ' '));
    taskCard.append(el('div', 'task-card-meta', taskStatus), el('p', 'small-text', `Plan digest: ${state.task.planDigest}`));
    taskCard.append(el('p', 'small-text', state.task.plan.request));
    const scope = el('ul', 'tree-list'); for (const file of state.task.plan.expectedFiles) scope.append(el('li', 'tree-file', file)); taskCard.append(el('div', 'field-help', 'Authorized files'), scope);
    if (state.task.plan.verificationCommands?.length) taskCard.append(el('div', 'field-help', `Verification: ${state.task.plan.verificationCommands.join(' · ')}`));
    if (state.task.status === 'awaiting-approval' || state.task.status === 'approved') taskCard.append(el('p', 'small-text muted', 'This legacy task draft cannot authorize execution. Use the registered engineering plan workflow; provider execution requires separate authorization.'));
    if (state.task.execution) {
      taskCard.append(el('p', 'small-text', `Execution status: ${state.task.status}`));
      for (const file of state.task.execution.changedPaths ?? []) taskCard.append(el('div', 'diagnostic-line', `Changed: ${file}`));
      for (const file of state.task.execution.unauthorizedPaths ?? []) taskCard.append(el('div', 'diagnostic-error', `Unauthorized change: ${file}`));
      for (const verification of state.task.execution.verification ?? []) taskCard.append(el('div', 'diagnostic-line', `${verification.command}: exit ${verification.exitCode}`));
    }
    card.append(taskCard);
  }
  card.append(chat);
  const form = el('form', 'assistant-form'), modeGroup = el('div', 'assistant-mode-group');
  const label = el('label', '', 'Assistant mode'); label.htmlFor = 'assistant-mode';
  const mode = document.createElement('select'); mode.id = 'assistant-mode'; mode.className = 'assistant-mode';
  for (const [value, description] of [['ASK', 'Ask · answer a project question'], ['ANALYZE', 'Analyze · inspect source read-only'], ['PLAN', 'Plan · propose changes and checks'], ['IMPLEMENT', 'Implement · approved task workflow']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = description; mode.append(option);
  }
  mode.value = state.assistantMode || 'ASK';
  mode.addEventListener('change', () => { state.assistantMode = mode.value; modeHelp.textContent = modeDescription(mode.value); });
  modeGroup.append(label, mode);
  const modeHelp = el('span', 'field-help', modeDescription(mode.value)); modeGroup.append(modeHelp);
  const input = document.createElement('textarea'); input.className = 'assistant-input'; input.name = 'question'; input.required = true; input.maxLength = 4000; input.value = state.draftQuestion; input.placeholder = 'Ask about the architecture, dependencies, or an implementation plan…'; input.setAttribute('aria-label', 'Question about this project');
  const scopeGroup = el('div', 'agent-scope-fields');
  const scopeLabel = el('label', '', 'IMPLEMENT authorized files (one relative path per line)'); scopeLabel.htmlFor = 'agent-files';
  const scopeInput = document.createElement('textarea'); scopeInput.id = 'agent-files'; scopeInput.className = 'assistant-input'; scopeInput.value = state.taskFiles; scopeInput.placeholder = 'src/server/services/authService.ts\nsrc/app/dashboard/page.tsx'; scopeInput.setAttribute('aria-label', 'Authorized implementation files');
  const commandLabel = el('label', '', 'Approved verification commands (one per line)'); commandLabel.htmlFor = 'agent-commands';
  const commandInput = document.createElement('textarea'); commandInput.id = 'agent-commands'; commandInput.className = 'assistant-input'; commandInput.value = state.taskCommands; commandInput.placeholder = 'npm run test:auth'; commandInput.setAttribute('aria-label', 'Approved verification commands');
  scopeGroup.append(scopeLabel, scopeInput, commandLabel, commandInput); scopeGroup.hidden = mode.value !== 'IMPLEMENT'; form.append(scopeGroup);
  mode.addEventListener('change', () => { scopeGroup.hidden = mode.value !== 'IMPLEMENT'; });
  const send = el('button', 'button primary', mode.value === 'IMPLEMENT' ? 'Check authorization' : 'Send'); send.type = 'submit';
  send.disabled = state.pending || (mode.value !== 'IMPLEMENT' && !state.provider?.configured);
  mode.addEventListener('change', () => { send.textContent = mode.value === 'IMPLEMENT' ? 'Check authorization' : mode.value === 'PLAN' ? 'Create proposed plan' : 'Send'; send.disabled = state.pending || (mode.value !== 'IMPLEMENT' && !state.provider?.configured); });
  form.append(modeGroup, input, send); card.append(form);
  card.append(el('p', 'assistant-note', 'ASK, ANALYZE, and PLAN use bounded source/document excerpts. IMPLEMENT records an exact-file plan and requires separate approval; it never changes files from this form alone.'));
  function modeDescription(value) {
    return ({ ASK: 'Answers use actual bounded source excerpts, scan metadata, and documentation.', ANALYZE: 'Inspects relevant source excerpts read-only and returns findings; it does not run project commands.', PLAN: 'Returns a proposed sequence of file changes and verification steps; it does not apply the plan.', IMPLEMENT: 'Unavailable: no separate authorization is recorded for changing this registered project.' })[value];
  }
  form.addEventListener('submit', async event => {
    event.preventDefault(); const question = input.value.trim(), selectedMode = mode.value; if (!question) return;
    if (selectedMode === 'IMPLEMENT') {
      state.taskFiles = scopeInput.value; state.taskCommands = commandInput.value;
      try {
        const result = await api(`/api/projects/${project.id}/agent/tasks`, { method: 'POST', body: JSON.stringify({ objective: question, request: question, evidence: ['User-authorized MVP-05 task'], expectedFiles: scopeInput.value.split(/\n/).map(value => value.trim()).filter(Boolean), verificationCommands: commandInput.value.split(/\n/).map(value => value.trim()).filter(Boolean), acceptanceCriteria: ['Only the authorized files change', 'Approved verification commands pass'] }) });
        state.task = result.task; state.exchange = { question, mode: selectedMode, answer: 'Plan recorded. Review the exact file scope and approve it before execution.' };
      } catch (error) { state.exchange = { question, mode: selectedMode, answer: error.message, error: true }; }
      renderProject(); return;
    }
    state.pending = true; state.draftQuestion = question; send.disabled = true; send.textContent = 'Working…'; state.exchange = { question, mode: selectedMode, answer: '', generating: true, incomplete: true }; renderProject();
    try { await streamAssistant(project, { mode: selectedMode, question }); }
    catch (error) { if (error.name === 'AbortError') state.exchange = { ...state.exchange, generating: false, incomplete: true, cancelled: true }; else state.exchange = { question, mode: selectedMode, answer: error.message, error: true, incomplete: true, diagnostics: error.details?.diagnostics, suggestPlan: error.details?.code === 'IMPLEMENTATION_AUTHORIZATION_REQUIRED' }; }
    state.pending = false; state.draftQuestion = ''; state.streamController = null;
    renderProject();
  });
  main.append(card);
}
async function runScan(projectId) {
  const scanButton = [...main.querySelectorAll('button')].find(item => /scan repository|rescan repository/i.test(item.textContent));
  if (scanButton) { scanButton.disabled = true; scanButton.textContent = 'Scanning…'; }
  try {
    const unified = state.workspace?.canRefresh;
    const result = await api(`/api/projects/${projectId}/${unified ? 'understanding' : 'scan'}`, { method: 'POST', body: '{}' });
    if (state.selectedId !== projectId) return;
    await refresh(projectId);
    if (unified && (!result.scanCurrent || result.understanding?.status !== 'CURRENT')) {
      notify('Refresh incomplete. Check Git history, supported files and scan warnings, then retry Rescan repository.');
      return;
    }
    notify(unified ? 'Repository and discovery scan refreshed. Review affected decisions.' : 'Repository scan complete.');
  } catch (error) { notify(error.message); if (scanButton) { scanButton.disabled = false; scanButton.textContent = 'Rescan repository'; } }
}
document.querySelector('#add-project').addEventListener('click', renderRegistration);
try { state.provider = await api('/api/assistant/status'); await refresh(); }
catch (error) { main.replaceChildren(topbar(), el('div', 'notice error-notice', `Workspace could not load: ${error.message}`)); }

function reviewFeedbackForm(review, projectId, query, feedbackProfileDigest, earlier) {
  const form = el('form', 'feedback-form detail-break');
  form.append(el('strong', '', earlier ? 'Check the issue again on the current version. Describe what you see now.' : 'Request a correction'));
  const requirement = el('select'), observed = el('textarea'), expected = el('textarea');
  for (const [index, id] of review.requirementIds.entries()) {
    if (!earlier || earlier.requirementId === id)
      requirement.append(new Option('Requirement ' + (index + 1), id));
  }
  const classification = el('select');
  for (const [name, value] of [['Defect', 'DEFECT'], ['Clarification', 'CLARIFICATION'], ['Scope change', 'SCOPE_CHANGE']])
    classification.append(new Option(name, value));
  if (earlier) {
    expected.value = earlier.requested;
    classification.value = earlier.classification;
  }
  const reference = el('p', 'small-text muted');
  function showSelection() {
    const selected = review.requirements.find(item => item.requirementId === requirement.value);
    reference.textContent = selected?.text ?? '';
    reference.hidden = !reference.textContent;
  }
  requirement.addEventListener('change', showSelection);
  showSelection();
  for (const [field, label] of [[requirement, 'Requirement'], [classification, 'Change type'], [observed, 'What needs correction?'], [expected, 'Expected behavior']]) {
    const wrapper = el('label', '', label);
    field.required = true;
    field.setAttribute('aria-label', label);
    if (field.tagName === 'TEXTAREA') field.maxLength = 1200;
    wrapper.append(field); form.append(wrapper);
    if (field === requirement) form.append(reference);
  }
  const label = earlier ? 'Record reassessment' : 'Request changes';
  const submit = el('button', 'button primary', label);
  submit.type = 'submit';
  const status = el('p', 'small-text', 'Feedback records a request for changes. Acceptance requires qualified evidence.');
  status.setAttribute('role', 'status');
  form.append(status, submit);
  let requestId = crypto.randomUUID();
  form.addEventListener('input', () => { requestId = crypto.randomUUID(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const fields = [requirement, classification, observed, expected];
    for (const field of fields) field.disabled = true;
    submit.disabled = true;
    submit.textContent = 'Submitting…';
    status.textContent = 'Saving your correction…';
    try {
      await api('/api/projects/' + projectId + '/task-reconciliation/feedback?' + query, { method: 'POST',
        body: JSON.stringify({ requestId, ...(earlier ? { reassesses: earlier.requestId } : {}), profileDigest: feedbackProfileDigest, reviewDigest: review.reviewDigest, requirementId: requirement.value, classification: classification.value,
          observedBehavior: observed.value, expectedBehavior: expected.value }) });
      form.replaceChildren(el('p', '', earlier ? 'Reassessment saved.' : 'Correction requested.'), followUpButton(review, {
        requestId, requirementId: requirement.value, observed: observed.value, requested: expected.value
      }));
    } catch (error) {
      status.textContent = error.message === 'FEEDBACK_REVIEW_STALE'
        ? 'This review changed. Reopen it before submitting feedback.' : error.message;
      if (error.message === 'FEEDBACK_REVIEW_STALE') offerReviewRefresh(status, projectId, query, updated => {
        feedbackProfileDigest = updated.profileDigest;
        review = updated;
        requestId = crypto.randomUUID();
      });
      for (const field of fields) field.disabled = false;
      submit.textContent = label;
      submit.disabled = false;
    }
  });
  return form;
}

function followUpButton(review, entry) {
  return button('Prepare follow-up objective', 'button small', () => {
    if (state.selectedId !== review.projectId) return;
    state.correction = { projectId: review.projectId, requestId: entry.requestId, taskId: review.taskId, requirementId: entry.requirementId };
    state.discoveryIntent = 'improve';
    state.objectiveDraft = entry.requested;
    state.view = 'overview'; renderProject();
    document.getElementById('guided-discovery-panel')?.scrollIntoView();
  });
}

function offerReviewRefresh(status, projectId, query, onReview) {
  status.append(button('Recheck current source', 'button small', async () => {
    try {
      await api('/api/projects/' + projectId + '/understanding', { method: 'POST', body: '{}' });
      const { reconciliation } = await api('/api/projects/' + projectId + '/task-reconciliation?' + query);
      if (state.selectedId !== projectId || !status.isConnected) return;
      if (!reconciliation.feedbackEligible) { status.textContent = reconciliation.nextAction; return; }
      status.textContent = 'Your draft is preserved. Check it against the refreshed source before saving.';
      status.append(button('Use this review for my draft', 'button small', () => {
        onReview(reconciliation);
        status.textContent = 'Current review selected. Confirm your observations before saving.';
      }));
    } catch (error) { status.textContent = error.message; }
  }));
}

function userTestForm(review, projectId, query, profileDigest) {
  const form = el('form', 'feedback-form');
  const outcome = el('select'), observed = el('textarea');
  for (const value of ['INCONCLUSIVE', 'FAILED', 'PASSED']) outcome.append(new Option(value.toLowerCase(), value));
  observed.maxLength = 1200;
  observed.required = true;
  for (const [label, field] of [['Manual outcome', outcome], ['What did you try and observe?', observed]]) {
    const wrapper = el('label', '', label);
    wrapper.append(field);
    form.append(wrapper);
  }
  const submit = el('button', 'button primary', 'Save test report');
  const status = el('p', 'small-text', 'Do not include secrets. Your report is separate from independent verification.');
  status.setAttribute('role', 'status');
  form.append(status, submit);
  let requestId = crypto.randomUUID();
  form.addEventListener('input', () => { requestId = crypto.randomUUID(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled || state.selectedId !== projectId) return;
    submit.disabled = outcome.disabled = observed.disabled = true;
    status.textContent = 'Saving report…';
    try {
      await api('/api/projects/' + projectId + '/task-reconciliation/user-test?' + query, { method: 'POST',
        body: JSON.stringify({ requestId, profileDigest, reviewDigest: review.reviewDigest,
          outcome: outcome.value, observedBehavior: observed.value }) });
      status.textContent = 'Manual result saved. No acceptance or verification has been granted.';
      form.replaceChildren(status);
    } catch (error) {
      status.textContent = error.message === 'FEEDBACK_REVIEW_STALE'
        ? 'The source or review changed. Reopen the review before saving.' : error.message;
      if (error.message === 'FEEDBACK_REVIEW_STALE') offerReviewRefresh(status, projectId, query, updated => {
        review = updated;
        profileDigest = updated.profileDigest;
        requestId = crypto.randomUUID();
      });
      submit.disabled = outcome.disabled = observed.disabled = false;
    }
  });
  return form;
}
