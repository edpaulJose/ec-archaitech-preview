import crypto from 'node:crypto';
import path from 'node:path';
import { createProjectIdentity } from './platform-contracts.mjs';

export const ARCHITECTURE_COMPONENT_CATEGORIES = Object.freeze(['application', 'frontend', 'backend', 'api', 'service', 'module', 'package', 'database', 'data-store', 'queue', 'external-integration', 'infrastructure', 'configuration', 'test-suite']);
export const ARCHITECTURE_RELATIONSHIP_TYPES = Object.freeze(['imports', 'depends-on', 'calls', 'exposes-api', 'consumes-api', 'reads-data-from', 'writes-data-to', 'publishes-events-to', 'subscribes-to', 'configures', 'tests', 'deploys']);
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.swift', '.rb', '.php', '.cs', '.vue', '.svelte']);
const list = value => Array.isArray(value) ? value : [];
const text = value => value == null ? null : String(value);
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}` : JSON.stringify(value);
const digest = value => crypto.createHash('sha256').update(stable(value)).digest('hex');
const provenance = (kind, evidence = []) => ({ kind, evidence: [...new Set(evidence.map(String).filter(Boolean))].sort() });

function componentId(projectIdentity, category, repositoryPath) { return `CMP-${digest({ projectIdentityDigest: projectIdentity.identityDigest, category, repositoryPath }).slice(0, 20)}`; }

function categoryFor(relative, content = '') {
  const lower = relative.toLowerCase();
  const base = path.basename(lower);
  if (/(^|\/)test(?:s)?\/|\.test\.|\.spec\.|fixtures?\//.test(lower)) return 'test-suite';
  if (/(^|\/)(package\.json|tsconfig[^/]*|vite\.config|next\.config|pyproject\.toml|dockerfile|compose\.ya?ml|\.env\.)/.test(lower)) return 'configuration';
  if (/database|db|prisma|migration|schema|supabase/.test(lower) || /supabase|prisma|mongoose|sequelize|knex/.test(content)) return 'data-store';
  if (/route|endpoint|controller|api/.test(lower) || /app\.(get|post|put|delete)|router\.|fetch\(|axios\./.test(content)) return 'api';
  if (/service|worker|handler|controller/.test(lower)) return 'service';
  if (/component|page|view|frontend|ui/.test(lower) || /react|vue|svelte/.test(content)) return 'frontend';
  if (/infra|terraform|docker|k8s|deploy/.test(lower)) return 'infrastructure';
  if (SOURCE_EXTENSIONS.has(path.extname(lower))) return 'module';
  return 'application';
}
function componentFor(components, relative) { return components.find(component => component.repositoryPath === relative) ?? components.find(component => relative.startsWith(`${component.repositoryPath}/`)); }

function addComponent(components, projectIdentity, { category, repositoryPath, name, description, technology = null, sourceEvidence = [], provenanceKind = 'observed', confidence = 'medium', lifecycleStatus = 'observed' }) {
  const existing = components.find(component => component.repositoryPath === repositoryPath && component.category === category);
  if (existing) return existing;
  const component = { schema: 'EC-ARCHAITECT-COMPONENT-V1', componentId: componentId(projectIdentity, category, repositoryPath), projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, name: String(name), category, repositoryPath, description: description ?? null, technology: technology ?? null, sourceEvidence: sourceEvidence.map(String).sort(), provenance: provenance(provenanceKind, sourceEvidence), lastObservedAt: new Date().toISOString(), confidence, lifecycleStatus };
  components.push(component); return component;
}

function relationship(projectIdentity, from, to, type, evidence, provenanceKind = 'observed', confidence = 'medium', observedAt = new Date().toISOString()) {
  return { schema: 'EC-ARCHAITECT-ARCHITECTURE-RELATIONSHIP-V1', relationshipId: `REL-${digest({ from: from.componentId, to: to.componentId, type, evidence }).slice(0, 20)}`, projectId: projectIdentity.projectId, projectIdentityDigest: projectIdentity.identityDigest, sourceComponentId: from.componentId, targetComponentId: to.componentId, type, evidence: evidence.map(String).sort(), provenance: provenance(provenanceKind, evidence), confidence, observedAt };
}

export async function analyzeArchitecture({ project, scan = {}, context = {} } = {}) {
  if (!project?.id || !project?.repositoryPath) throw new Error('ARCHITECTURE_PROJECT_REQUIRED');
  if (!context || !Array.isArray(context.files)) throw new Error('ARCHITECTURE_CONTEXT_REQUIRED');
  const projectIdentity = await createProjectIdentity({ ...project, repositoryPath: scan.repositoryRoot ?? project.repositoryPath });
  const components = [];
  addComponent(components, projectIdentity, { category: 'application', repositoryPath: '.', name: project.name ?? project.id, description: 'Registered project boundary.', sourceEvidence: ['registry:project'], confidence: 'high' });
  for (const relative of list(scan.directories).filter(directory => /^(src|app|apps|packages|lib|services|server|client|infra|config|tests?)(\/|$)/i.test(directory)).sort()) {
    const category = /packages?(\/|$)/i.test(relative) ? 'package' : categoryFor(relative);
    addComponent(components, projectIdentity, { category, repositoryPath: relative, name: path.basename(relative), description: `Repository directory ${relative}.`, sourceEvidence: [relative], confidence: 'low' });
  }
  for (const relative of [...new Set([...(scan.configFiles ?? []), ...context.files.map(file => file.path)])].sort()) {
    const file = context.files.find(item => item.path === relative); const category = categoryFor(relative, file?.content ?? '');
    addComponent(components, projectIdentity, { category, repositoryPath: relative, name: path.basename(relative), description: `${category} evidence at ${relative}.`, technology: scan.technologies?.languages?.find(item => path.extname(relative).slice(1).toLowerCase() === item.name.toLowerCase())?.name ?? null, sourceEvidence: [relative], confidence: file ? 'medium' : 'low' });
  }
  const relationships = []; const diagnostics = []; const byPath = new Map(components.map(component => [component.repositoryPath, component]));
  for (const edge of list(context.relationships)) {
    const from = componentFor(components, edge.from), to = componentFor(components, edge.to);
    if (!from || !to) { diagnostics.push({ code: 'ARCHITECTURE_RELATIONSHIP_COMPONENT_MISSING', source: edge.from, target: edge.to, provenance: provenance('unverified', [edge.from, edge.to]) }); continue; }
    relationships.push(relationship(projectIdentity, from, to, 'imports', [edge.from, edge.to], edge.evidence === 'inferred' ? 'inferred' : 'observed', edge.evidence === 'observed' ? 'high' : 'medium'));
  }
  for (const file of context.files) {
    const source = byPath.get(file.path); if (!source) continue;
    const content = String(file.content ?? '');
    if (/fetch\s*\(|axios\.|https?:\/\//i.test(content)) {
      const target = addComponent(components, projectIdentity, { category: 'external-integration', repositoryPath: `external:${file.path}`, name: `External integration from ${file.path}`, description: 'Static source evidence indicates an external request or URL.', sourceEvidence: [file.path], provenanceKind: 'inferred', confidence: 'low' });
      relationships.push(relationship(projectIdentity, source, target, 'calls', [file.path], 'inferred', 'low'));
    }
    if (/process\.env\.|import\.meta\.env|config\./i.test(content)) {
      const config = components.find(component => component.category === 'configuration' && component.repositoryPath !== file.path) ?? addComponent(components, projectIdentity, { category: 'configuration', repositoryPath: 'configuration:environment', name: 'Environment configuration', description: 'Configuration access observed in source.', sourceEvidence: [file.path], provenanceKind: 'inferred', confidence: 'low' });
      relationships.push(relationship(projectIdentity, source, config, 'configures', [file.path], 'inferred', 'low'));
    }
    if (/describe\s*\(|it\s*\(|test\s*\(/.test(content) && source.category !== 'test-suite') {
      const tests = components.find(component => component.category === 'test-suite' && component.repositoryPath === file.path);
      if (tests) relationships.push(relationship(projectIdentity, tests, source, 'tests', [file.path], 'observed', 'medium'));
    }
  }
  const unique = [...new Map(relationships.map(item => [`${item.sourceComponentId}:${item.targetComponentId}:${item.type}`, item])).values()].sort((a, b) => `${a.sourceComponentId}:${a.targetComponentId}:${a.type}`.localeCompare(`${b.sourceComponentId}:${b.targetComponentId}:${b.type}`));
  const graph = buildArchitectureGraph({ projectIdentity, components, relationships: unique, diagnostics });
  const sourceDigest = digest({ components, relationships: unique, scanAt: scan.scannedAt ?? null, contextSelection: context.selection ?? null });
  return { schema: 'EC-ARCHAITECT-ARCHITECTURE-INTELLIGENCE-V1', version: 1, projectIdentity, components: components.sort((a, b) => a.componentId.localeCompare(b.componentId)), relationships: unique, graph, unresolvedQuestions: diagnostics, freshness: { stale: false, builtAt: new Date().toISOString(), sourceDigest, sourceScanAt: scan.scannedAt ?? null, contextFiles: context.files.map(file => file.path).sort() } };
}

export function buildArchitectureGraph({ projectIdentity, components, relationships, diagnostics = [] }) {
  const nodes = components.map(component => ({ componentId: component.componentId, name: component.name, category: component.category, repositoryPath: component.repositoryPath, projectId: component.projectId, provenance: component.provenance }));
  const ids = new Set(nodes.map(node => node.componentId));
  const issues = [...diagnostics];
  for (const edge of relationships) if (!ids.has(edge.sourceComponentId) || !ids.has(edge.targetComponentId)) issues.push({ code: 'ARCHITECTURE_RELATIONSHIP_COMPONENT_MISSING', relationshipId: edge.relationshipId, provenance: provenance('unverified', [edge.relationshipId]) });
  const adjacency = new Map(nodes.map(node => [node.componentId, []]));
  for (const edge of relationships.filter(edge => ['imports', 'depends-on'].includes(edge.type))) if (adjacency.has(edge.sourceComponentId) && adjacency.has(edge.targetComponentId)) adjacency.get(edge.sourceComponentId).push(edge.targetComponentId);
  const visiting = new Set(), visited = new Set(), cycles = [];
  const visit = id => { if (visiting.has(id)) { cycles.push({ code: 'ARCHITECTURE_DEPENDENCY_CYCLE', componentId: id, severity: 'informational', provenance: provenance('observed', [id]) }); return; } if (visited.has(id)) return; visiting.add(id); for (const target of adjacency.get(id) ?? []) visit(target); visiting.delete(id); visited.add(id); };
  nodes.forEach(node => visit(node.componentId));
  issues.push(...cycles);
  const incoming = new Set(relationships.flatMap(edge => [edge.targetComponentId]));
  return { schema: 'EC-ARCHAITECT-ARCHITECTURE-GRAPH-V1', projectId: projectIdentity.projectId, nodes, edges: relationships, issues, isolatedComponents: nodes.filter(node => !incoming.has(node.componentId) && !relationships.some(edge => edge.sourceComponentId === node.componentId)).map(node => node.componentId).sort(), valid: issues.filter(issue => issue.severity !== 'informational').length === 0, provenance: provenance('observed', components.flatMap(component => component.sourceEvidence)), freshness: { sourceDigest: digest({ nodes, relationships }), stale: false } };
}

export function analyzeArchitectureImpact({ architecture, componentId, repositoryPath, relationshipType = null } = {}) {
  if (!architecture?.graph) throw new Error('ARCHITECTURE_GRAPH_REQUIRED');
  const roots = architecture.components.filter(component => (componentId && component.componentId === String(componentId)) || (repositoryPath && (component.repositoryPath === repositoryPath || repositoryPath.startsWith(`${component.repositoryPath}/`)))).map(component => component.componentId);
  const edges = architecture.relationships.filter(edge => !relationshipType || edge.type === relationshipType);
  const reverse = new Map(architecture.components.map(component => [component.componentId, []]));
  for (const edge of edges) reverse.get(edge.targetComponentId)?.push(edge.sourceComponentId);
  const direct = [...new Set(roots.flatMap(id => reverse.get(id) ?? []))]; const transitive = new Set(); const queue = [...direct];
  while (queue.length) { const current = queue.shift(); if (transitive.has(current)) continue; transitive.add(current); queue.push(...(reverse.get(current) ?? [])); }
  return { schema: 'EC-ARCHAITECT-ARCHITECTURE-IMPACT-V1', projectId: architecture.projectIdentity.projectId, roots: roots.sort(), directDependents: direct.sort(), transitiveDependents: [...transitive].sort(), relationshipType, evidence: edges.filter(edge => roots.includes(edge.targetComponentId) || transitive.has(edge.targetComponentId)).map(edge => edge.relationshipId).sort(), provenance: provenance(roots.length ? 'observed' : 'unverified', roots), regressionVerificationRequired: roots.length > 0 };
}

export function trackArchitectureChanges(architecture, changedFiles = []) {
  const paths = [...new Set(changedFiles.map(String))].sort();
  const affected = architecture.components.filter(component => paths.some(file => component.repositoryPath === file || (component.repositoryPath !== '.' && file.startsWith(`${component.repositoryPath}/`))));
  return { schema: 'EC-ARCHAITECT-ARCHITECTURE-CHANGE-INTELLIGENCE-V1', projectId: architecture.projectIdentity.projectId, changedFiles: paths, affectedComponents: affected.map(component => component.componentId).sort(), affectedRelationships: architecture.relationships.filter(edge => affected.some(component => [edge.sourceComponentId, edge.targetComponentId].includes(component.componentId))).map(edge => edge.relationshipId).sort(), provenance: provenance('observed', paths), architectureMayChange: affected.length > 0 };
}
