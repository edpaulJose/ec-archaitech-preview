import crypto from 'node:crypto';

export const TASK_RELATIONSHIP_KINDS = Object.freeze(['parent-child', 'depends-on', 'blocks', 'relates-to']);
export const TASK_READINESS = Object.freeze(['ready', 'waiting-prerequisites', 'blocked', 'in-progress', 'awaiting-approval', 'awaiting-verification', 'completed', 'failed', 'unknown']);

const list = value => Array.isArray(value) ? value : [];
const asId = value => typeof value === 'object' && value ? value.taskId ?? value.id : value;
const ids = value => list(value).map(asId).filter(Boolean).map(String).sort();
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}` : JSON.stringify(value);
const digest = value => crypto.createHash('sha256').update(stable(value)).digest('hex');
const evidence = (kind, values = []) => ({ kind, evidence: [...new Set(values.map(String).filter(Boolean))].sort() });

function diagnostic(code, message, taskId, details = {}, provenance = evidence('observed', [taskId])) {
  return { code, message, taskId: taskId ?? null, details, provenance };
}
function taskRecord(task, projectId) {
  const taskId = String(task.id ?? task.taskId);
  const project = task.projectId ?? projectId;
  return {
    taskId,
    projectId: project == null ? null : String(project),
    status: String(task.status ?? 'unknown'),
    parentTaskId: asId(task.parentTaskId ?? task.parentId) ? String(asId(task.parentTaskId ?? task.parentId)) : null,
    dependencies: ids(task.dependencies ?? task.plan?.dependencies),
    blockingRelationships: ids(task.blockingRelationships ?? task.blocks),
    relatedTasks: ids(task.relatedTasks ?? task.related),
    affectedComponents: [...new Set(list(task.affectedComponents ?? task.plan?.affectedComponents).map(String).filter(Boolean))].sort(),
    planDigest: task.planDigest ?? task.approval?.planDigest ?? null,
    approvalStatus: task.approval ? 'approved' : (task.status === 'awaiting-approval' ? 'pending' : 'not-required'),
    verificationStatus: list(task.execution?.verification).length ? (list(task.execution.verification).every(item => item.exitCode === 0) ? 'passed' : 'failed') : 'unknown',
    provenance: task.provenance ?? evidence('observed', [taskId]),
  };
}

function addRelationship(edges, from, to, kind, source, projectId, provenance = evidence('observed', [source])) {
  if (!to) return;
  edges.push({ relationshipId: `REL-${digest({ projectId, from, to, kind, source }) .slice(0, 16)}`, from, to, kind, projectId, source, provenance });
}

function cycleDiagnostics(nodes, edges) {
  // Parent/child structure is descriptive hierarchy, not an execution prerequisite.
  const dependencies = edges.filter(edge => edge.kind === 'depends-on');
  const adjacency = new Map(nodes.map(node => [node.taskId, []]));
  for (const edge of dependencies) if (adjacency.has(edge.from) && adjacency.has(edge.to)) adjacency.get(edge.from).push(edge.to);
  const visiting = new Set(), visited = new Set(), issues = [];
  const visit = id => {
    if (visiting.has(id)) { issues.push(diagnostic('TASK_DEPENDENCY_CYCLE', `Task dependency cycle includes ${id}.`, id, { cycleNode: id })); return; }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const next of adjacency.get(id) ?? []) visit(next);
    visiting.delete(id); visited.add(id);
  };
  for (const id of adjacency.keys()) visit(id);
  return issues;
}

export function analyzeTaskDependencies({ projectId, tasks = [] } = {}) {
  if (!projectId) throw new Error('TASK_GRAPH_PROJECT_REQUIRED');
  const allRecords = tasks.map(task => taskRecord(task, projectId));
  const crossProject = allRecords.filter(node => node.projectId !== String(projectId));
  const nodes = allRecords.filter(node => node.projectId === String(projectId));
  const nodeIds = new Set(nodes.map(node => node.taskId));
  const diagnostics = crossProject.map(node => diagnostic('CROSS_PROJECT_TASK', `Task ${node.taskId} belongs to another project.`, node.taskId, { projectId: node.projectId }));
  const edges = [];
  for (const node of nodes) {
    for (const dependency of node.dependencies) {
      addRelationship(edges, node.taskId, dependency, 'depends-on', 'task.dependencies', projectId);
      if (!nodeIds.has(dependency)) diagnostics.push(diagnostic('MISSING_TASK_REFERENCE', `Task ${node.taskId} references missing dependency ${dependency}.`, node.taskId, { reference: dependency }));
    }
    for (const blocker of node.blockingRelationships) {
      addRelationship(edges, blocker, node.taskId, 'blocks', 'task.blockingRelationships', projectId);
      if (!nodeIds.has(blocker)) diagnostics.push(diagnostic('MISSING_BLOCKING_REFERENCE', `Task ${node.taskId} references missing blocker ${blocker}.`, node.taskId, { reference: blocker }));
    }
    for (const related of node.relatedTasks) {
      addRelationship(edges, node.taskId, related, 'relates-to', 'task.relatedTasks', projectId, evidence('inferred', [node.taskId, related]));
      if (!nodeIds.has(related)) diagnostics.push(diagnostic('MISSING_RELATED_REFERENCE', `Task ${node.taskId} references missing related task ${related}.`, node.taskId, { reference: related }, evidence('observed', [node.taskId])));
    }
    if (node.parentTaskId) {
      addRelationship(edges, node.parentTaskId, node.taskId, 'parent-child', 'task.parentTaskId', projectId);
      if (!nodeIds.has(node.parentTaskId)) diagnostics.push(diagnostic('MISSING_PARENT_REFERENCE', `Task ${node.taskId} references missing parent ${node.parentTaskId}.`, node.taskId, { reference: node.parentTaskId }));
    }
  }
  diagnostics.push(...cycleDiagnostics(nodes, edges));
  const uniqueDiagnostics = [...new Map(diagnostics.map(item => [`${item.code}:${item.taskId}:${JSON.stringify(item.details)}`, item])).values()].sort((a, b) => `${a.code}:${a.taskId}`.localeCompare(`${b.code}:${b.taskId}`));
  const invalid = new Set(uniqueDiagnostics.map(item => item.taskId));
  const byId = new Map(nodes.map(node => [node.taskId, node]));
  const dependencyEdges = edges.filter(edge => edge.kind === 'depends-on');
  const prerequisiteEdges = [...dependencyEdges, ...edges.filter(edge => edge.kind === 'blocks').map(edge => ({ ...edge, from: edge.to, to: edge.from }))];
  const dependents = new Map(nodes.map(node => [node.taskId, []]));
  for (const edge of dependencyEdges) if (dependents.has(edge.to)) dependents.get(edge.to).push(edge.from);
  const readiness = nodes.map(node => {
    const dependencies = prerequisiteEdges.filter(edge => edge.from === node.taskId).map(edge => byId.get(edge.to));
    const unresolved = dependencies.filter(dep => !dep || dep.status !== 'completed').map(dep => dep?.taskId ?? 'missing');
    let state = 'unknown';
    if (node.status === 'completed') state = 'completed';
    else if (node.status === 'failed' || node.verificationStatus === 'failed') state = 'failed';
    else if (node.status === 'blocked' || invalid.has(node.taskId)) state = 'blocked';
    else if (['implementing', 'reviewing-changes'].includes(node.status)) state = 'in-progress';
    else if (node.status === 'verifying' || node.verificationStatus === 'unknown' && node.status === 'verifying') state = 'awaiting-verification';
    else if (['proposed', 'awaiting-approval'].includes(node.status) || node.approvalStatus === 'pending') state = 'awaiting-approval';
    else if (unresolved.length) state = 'waiting-prerequisites';
    else if (['ready', 'approved', 'planning'].includes(node.status)) state = 'ready';
    return { taskId: node.taskId, state, unresolvedPrerequisites: unresolved, dependencyDepth: dependencyDepth(node.taskId, prerequisiteEdges), authorizationGranted: false, provenance: evidence('observed', [node.taskId, ...unresolved]) };
  });
  const sequence = proposeSequence(nodes, prerequisiteEdges, readiness);
  const groups = independentGroups(nodes, prerequisiteEdges, readiness);
  return { schema: 'EC-ARCHAITECT-TASK-DEPENDENCY-INTELLIGENCE-V1', version: 1, projectId: String(projectId), nodes, edges: edges.sort((a, b) => a.from.localeCompare(b.from) || a.kind.localeCompare(b.kind) || a.to.localeCompare(b.to)), diagnostics: uniqueDiagnostics, valid: uniqueDiagnostics.length === 0, readiness, sequence, independentGroups: groups, digest: digest({ projectId, nodes, edges, diagnostics: uniqueDiagnostics }) };
}

function dependencyDepth(taskId, edges, seen = new Set()) {
  if (seen.has(taskId)) return 0;
  seen.add(taskId);
  const upstream = edges.filter(edge => edge.from === taskId).map(edge => edge.to);
  return upstream.length ? 1 + Math.max(...upstream.map(id => dependencyDepth(id, edges, new Set(seen)))) : 0;
}

function proposeSequence(nodes, edges, readiness) {
  const remaining = new Set(nodes.filter(node => ['ready', 'approved', 'planning'].includes(node.status)).map(node => node.taskId));
  const sequence = [];
  while (remaining.size) {
    const ready = [...remaining].filter(id => edges.filter(edge => edge.from === id).every(edge => !remaining.has(edge.to))).sort();
    if (!ready.length) break;
    sequence.push(...ready.map(taskId => ({ taskId, authorizationGranted: false, readiness: readiness.find(item => item.taskId === taskId)?.state ?? 'unknown', provenance: evidence('inferred', [taskId]) })));
    ready.forEach(id => remaining.delete(id));
  }
  return sequence;
}

function independentGroups(nodes, edges, readiness) {
  const eligible = new Set(readiness.filter(item => item.state === 'ready').map(item => item.taskId));
  const groups = [];
  for (const id of [...eligible].sort()) {
    const related = edges.some(edge => (edge.from === id || edge.to === id) && ['depends-on', 'blocks', 'parent-child'].includes(edge.kind));
    if (!related) groups.push({ groupId: `parallel-${id}`, taskIds: [id], authorizationGranted: false, provenance: evidence('observed', [id]) });
  }
  if (eligible.size > 1) {
    const connected = [...eligible].filter(id => !edges.some(edge => eligible.has(edge.from) && eligible.has(edge.to) && (edge.from === id || edge.to === id))).sort();
    if (connected.length > 1) groups.push({ groupId: `parallel-${digest(connected).slice(0, 12)}`, taskIds: connected, authorizationGranted: false, provenance: evidence('inferred', connected) });
  }
  return groups;
}

export function analyzeTaskImpact({ graph, taskId, component } = {}) {
  if (!graph?.projectId) throw new Error('TASK_GRAPH_REQUIRED');
  const matches = graph.nodes.filter(node => (taskId && node.taskId === String(taskId)) || (component && node.affectedComponents.includes(String(component))));
  const roots = new Set(matches.map(node => node.taskId));
  const reverse = new Map(graph.nodes.map(node => [node.taskId, []]));
  for (const edge of graph.edges) if (edge.kind === 'depends-on' || edge.kind === 'blocks') reverse.get(edge.to)?.push(edge.from);
  const impacted = new Set(); const queue = [...roots];
  while (queue.length) { const current = queue.shift(); for (const next of reverse.get(current) ?? []) if (!impacted.has(next)) { impacted.add(next); queue.push(next); } }
  return { schema: 'EC-ARCHAITECT-TASK-IMPACT-V1', projectId: graph.projectId, roots: [...roots].sort(), directDependents: [...new Set([...roots].flatMap(id => reverse.get(id) ?? []))].sort(), transitiveDependents: [...impacted].sort(), affectedComponents: [...new Set(matches.flatMap(node => node.affectedComponents))].sort(), relatedTasks: graph.edges.filter(edge => roots.has(edge.from) && edge.kind === 'relates-to').map(edge => edge.to).sort(), regressionVerificationRequired: true, provenance: evidence(matches.length ? 'observed' : 'unverified', matches.map(node => node.taskId)) };
}
