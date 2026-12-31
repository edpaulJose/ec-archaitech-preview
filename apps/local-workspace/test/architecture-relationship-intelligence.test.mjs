import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyzeArchitecture, analyzeArchitectureImpact, buildArchitectureGraph, trackArchitectureChanges } from '../src/architecture-relationship-intelligence.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-architecture-'));
  const repositoryRoot = path.join(root, 'repo'); await fs.mkdir(repositoryRoot, { recursive: true });
  const project = { id: 'project-architecture', name: 'Architecture Fixture', repositoryPath: repositoryRoot };
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { project, repositoryRoot };
}

test('discovers stable project-bound components and evidence-backed relationships', async t => {
  const f = await fixture(t);
  const scan = { repositoryRoot: f.repositoryRoot, scannedAt: '2026-01-01T00:00:00Z', configFiles: ['package.json'], technologies: { languages: [{ name: 'JavaScript' }] } };
  const context = { files: [
    { path: 'src/api.js', content: "import { service } from './service.js'; export function route() { return fetch('https://example.invalid'); }" },
    { path: 'src/service.js', content: "import db from './db.js'; export const service = () => db.read();" },
    { path: 'src/db.js', content: "export const db = { read() {} };" },
    { path: 'test/api.test.js', content: "import { route } from '../src/api.js'; test('route', () => route());" },
  ], relationships: [
    { from: 'src/api.js', to: 'src/service.js', evidence: 'observed' },
    { from: 'src/service.js', to: 'src/db.js', evidence: 'observed' },
    { from: 'test/api.test.js', to: 'src/api.js', evidence: 'observed' },
  ], selection: { filesSelected: 4 } };
  const architecture = await analyzeArchitecture({ project: f.project, scan, context });
  assert.equal(architecture.schema, 'EC-ARCHAITECT-ARCHITECTURE-INTELLIGENCE-V1');
  assert(architecture.components.every(component => component.projectId === f.project.id && component.projectIdentityDigest));
  assert(architecture.components.some(component => component.category === 'api' && component.repositoryPath === 'src/api.js'));
  assert(architecture.relationships.some(edge => edge.type === 'imports'));
  assert(architecture.relationships.some(edge => edge.type === 'calls' && edge.provenance.kind === 'inferred'));
  assert(architecture.freshness.sourceDigest);
});

test('reports missing references, cycles, isolated components and preserves provenance', () => {
  const identity = { projectId: 'p', identityDigest: 'pd' };
  const components = [
    { componentId: 'a', projectId: 'p', name: 'A', category: 'module', repositoryPath: 'a.js', sourceEvidence: ['a.js'], provenance: { kind: 'observed', evidence: ['a.js'] } },
    { componentId: 'b', projectId: 'p', name: 'B', category: 'module', repositoryPath: 'b.js', sourceEvidence: ['b.js'], provenance: { kind: 'observed', evidence: ['b.js'] } },
    { componentId: 'isolated', projectId: 'p', name: 'I', category: 'module', repositoryPath: 'i.js', sourceEvidence: ['i.js'], provenance: { kind: 'inferred', evidence: ['i.js'] } },
  ];
  const relationships = [{ relationshipId: 'r1', sourceComponentId: 'a', targetComponentId: 'b', type: 'imports', projectId: 'p', provenance: { kind: 'observed', evidence: ['a.js'] } }, { relationshipId: 'r2', sourceComponentId: 'b', targetComponentId: 'a', type: 'depends-on', projectId: 'p', provenance: { kind: 'inferred', evidence: ['b.js'] } }, { relationshipId: 'r3', sourceComponentId: 'a', targetComponentId: 'missing', type: 'calls', projectId: 'p', provenance: { kind: 'unverified', evidence: ['a.js'] } }];
  const graph = buildArchitectureGraph({ projectIdentity: identity, components, relationships });
  assert(graph.issues.some(issue => issue.code === 'ARCHITECTURE_RELATIONSHIP_COMPONENT_MISSING'));
  assert(graph.issues.some(issue => issue.code === 'ARCHITECTURE_DEPENDENCY_CYCLE'));
  assert.deepEqual(graph.isolatedComponents, ['isolated']);
  assert.equal(graph.valid, false);
});

test('computes direct/transitive architecture impact and tracks file changes', async t => {
  const f = await fixture(t);
  const architecture = await analyzeArchitecture({ project: f.project, scan: { repositoryRoot: f.repositoryRoot, technologies: {}, configFiles: [] }, context: { files: [{ path: 'src/a.js', content: '' }, { path: 'src/b.js', content: '' }], relationships: [{ from: 'src/a.js', to: 'src/b.js', evidence: 'observed' }] } });
  const root = architecture.components.find(component => component.repositoryPath === 'src/b.js');
  const impact = analyzeArchitectureImpact({ architecture, componentId: root.componentId });
  assert(impact.roots.includes(root.componentId));
  assert(impact.directDependents.length >= 1);
  const changes = trackArchitectureChanges(architecture, ['src/b.js', 'unrelated.txt']);
  assert(changes.affectedComponents.includes(root.componentId));
  assert.equal(changes.architectureMayChange, true);
});
