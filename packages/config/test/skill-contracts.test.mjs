import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { createFoundationValidator } from "../dist/index.js";

const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, "../../..");
const schemaRoot = path.join(repositoryRoot, "schemas");
const skillsRoot = path.join(repositoryRoot, "skills");
const casesFile = path.join(repositoryRoot, "fixtures/skills/invalid/cases.yaml");

function walk(directory, predicate = () => true) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(fullPath, predicate) : predicate(fullPath) ? [fullPath] : [];
  });
}

const schemas = walk(schemaRoot, (file) => file.endsWith(".schema.json")).map((file) =>
  JSON.parse(readFileSync(file, "utf8")),
);
const registry = createFoundationValidator(schemas);
assert.deepEqual(registry.diagnostics, []);
assert.ok(registry.validator);
const validator = registry.validator;

function validatePath(relativePath) {
  const file = path.join(repositoryRoot, relativePath);
  return validator.validate({
    source: relativePath,
    format: file.endsWith(".md") ? "markdown" : "yaml",
    text: readFileSync(file, "utf8"),
  });
}

function mustValidate(relativePath) {
  const result = validatePath(relativePath);
  assert.equal(result.valid, true, `${relativePath}: ${JSON.stringify(result.diagnostics)}`);
  return result.data;
}

const catalog = mustValidate("skills/catalog.yaml");
const manifests = new Map();
const documents = new Map();
const indexes = new Map();
for (const entry of catalog.skills) {
  const manifest = mustValidate(entry.manifest);
  const document = mustValidate(entry.document);
  const index = mustValidate(manifest.referenceIndex);
  manifests.set(manifest.id, { path: entry.manifest, data: manifest });
  documents.set(manifest.id, { path: entry.document, data: document });
  indexes.set(manifest.id, { path: manifest.referenceIndex, data: index });
}

function clone(value) {
  return structuredClone(value);
}

function setAtPath(target, dottedPath, value) {
  const segments = dottedPath.split(".");
  let current = target;
  for (const segment of segments.slice(0, -1)) current = current[Number.isNaN(Number(segment)) ? segment : Number(segment)];
  const final = segments.at(-1);
  current[Number.isNaN(Number(final)) ? final : Number(final)] = value;
}

function integrity(manifestRecords = manifests, documentRecords = documents, indexRecords = indexes) {
  const diagnostics = [];
  const graph = new Map([...manifestRecords.keys()].map((id) => [id, []]));
  for (const [id, { data: manifest }] of manifestRecords) {
    const document = documentRecords.get(id)?.data;
    const index = indexRecords.get(id)?.data;
    if (!document || document.skill.id !== id || document.skill.revision !== manifest.revision) diagnostics.push(`DOCUMENT_SKILL_MISMATCH:${id}`);
    if (!index || index.skill.id !== id || index.skill.revision !== manifest.revision) diagnostics.push(`REFERENCE_INDEX_SKILL_MISMATCH:${id}`);
    if (manifest.id === "implementation" && (!manifest.preconditions.validApprovalRequired || !manifest.preconditions.activeExecutionRequired)) diagnostics.push("IMPLEMENTATION_APPROVAL_REQUIRED");
    if (manifest.id === "browser-verification" && !manifest.inputs.some((input) => input.name === "verification-plan")) diagnostics.push("BROWSER_PLAN_REQUIRED");
    if (manifest.id === "quality-review" && manifest.outputs.some((output) => output.artifactKind === "completion-decision")) diagnostics.push("QUALITY_REVIEW_COMPLETION_AUTHORITY");

    for (const group of ["mandatory", "optional", "conditional"]) {
      for (const dependency of manifest.composition[group]) {
        if (!manifestRecords.has(dependency.skill.id)) diagnostics.push(`SKILL_DEPENDENCY_NOT_FOUND:${id}:${dependency.skill.id}`);
        if (["requires", "may-follow"].includes(dependency.relationship)) graph.get(id).push(dependency.skill.id);
      }
    }

    if (index) {
      const referenceIds = new Set(index.references.map((reference) => reference.id));
      for (const reference of index.references) {
        if (!existsSync(path.join(repositoryRoot, reference.path))) diagnostics.push(`REFERENCE_PATH_NOT_FOUND:${reference.path}`);
        if (reference.tier === "conditional" && reference.selectionConditions.some((condition) => /^always load/i.test(condition))) diagnostics.push(`CONDITIONAL_REFERENCE_UNBOUNDED:${reference.id}`);
        for (const dependency of reference.dependsOn) if (!referenceIds.has(dependency)) diagnostics.push(`REFERENCE_DEPENDENCY_NOT_FOUND:${reference.id}:${dependency}`);
      }
    }
  }

  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) return true;
    if (visited.has(id) || !graph.has(id)) return false;
    visiting.add(id);
    for (const dependency of graph.get(id)) if (visit(dependency)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  }
  if ([...graph.keys()].some(visit)) diagnostics.push("COMPOSITION_CYCLE");
  return [...new Set(diagnostics)].sort();
}

test("validates the catalog and all seven canonical skill packages", () => {
  assert.deepEqual([...manifests.keys()].sort(), [
    "architecture-decision", "browser-verification", "context-discovery", "implementation",
    "quality-review", "task-planning", "ui-ux-product-design",
  ]);
  assert.deepEqual(integrity(), []);
  assert.equal(mustValidate("fixtures/skills/valid/catalog.yaml").skills.length, 1);
});

test("enforces proportional depth, bounded context, and unverified outputs", () => {
  for (const { data: manifest } of manifests.values()) {
    assert.ok(manifest.workflowDepths.lightweight);
    assert.ok(manifest.workflowDepths.comprehensive);
    assert.equal(manifest.context.dependencyExpansion, "declared-only");
    assert.equal(manifest.context.unrestrictedLoading, false);
    assert.ok(manifest.outputs.every((output) => output.authorityCeiling === "unverified"));
  }
});

test("keeps UI and browser work conditional and risk based", () => {
  const planning = manifests.get("task-planning").data;
  assert.ok(planning.composition.conditional.some((entry) => entry.skill.id === "ui-ux-product-design"));
  assert.equal(planning.composition.mandatory.length, 0);
  const uiReferences = new Set(indexes.get("ui-ux-product-design").data.references.map((entry) => entry.id));
  for (const required of ["product-understanding", "design-quality", "existing-design-system", "new-design-foundations", "responsive-accessible-design", "interaction-states", "browser-evidence"]) assert.ok(uiReferences.has(required));
  const browser = manifests.get("browser-verification").data;
  assert.ok(browser.inputs.some((input) => input.name === "verification-plan"));
  assert.match(readFileSync(path.join(skillsRoot, "browser-verification/SKILL.md"), "utf8"), /skipped check/i);
  assert.match(readFileSync(path.join(skillsRoot, "ui-ux-product-design/SKILL.md"), "utf8"), /refine under the same valid authorization/i);
});

test("uses only the M01-004 permission vocabulary", () => {
  const operations = new Set(schemas.find((schema) => schema.$id === "urn:ec:aidf:schema:execution:authorization-boundary:1").$defs.operation.enum);
  for (const { data: manifest } of manifests.values()) {
    for (const operation of [...manifest.permissions.requiredOperations, ...manifest.permissions.prohibitedOperations]) assert.ok(operations.has(operation), `${manifest.id}:${operation}`);
  }
});

test("rejects invalid schema fixtures deterministically", () => {
  const cases = parseYaml(readFileSync(casesFile, "utf8")).cases.filter((entry) => entry.expected);
  for (const fixture of cases) {
    const data = clone(validatePath(fixture.base).data);
    setAtPath(data, fixture.path, fixture.value);
    const first = validator.validate({ source: fixture.id, format: "yaml", text: stringifyYaml(data) });
    const second = validator.validate({ source: fixture.id, format: "yaml", text: stringifyYaml(data) });
    assert.equal(first.valid, false, fixture.id);
    assert.ok(first.diagnostics.some((entry) => entry.code === fixture.expected), fixture.id);
    assert.deepEqual(first.diagnostics, second.diagnostics);
  }
});

test("reports cross-document, reference, and composition fixture failures", () => {
  const cases = parseYaml(readFileSync(casesFile, "utf8")).cases.filter((entry) => entry.integrity);
  for (const fixture of cases) {
    const base = validatePath(fixture.base);
    assert.equal(base.valid, true, fixture.id);
    const data = clone(base.data);
    setAtPath(data, fixture.path, fixture.value);
    const nextManifests = new Map(manifests);
    const nextDocuments = new Map(documents);
    const nextIndexes = new Map(indexes);
    if (fixture.base.endsWith("manifest.yaml")) nextManifests.set(data.id, { path: fixture.base, data });
    else if (fixture.base.endsWith("SKILL.md")) nextDocuments.set(data.skill.id, { path: fixture.base, data });
    else nextIndexes.set(data.skill.id, { path: fixture.base, data });
    assert.ok(integrity(nextManifests, nextDocuments, nextIndexes).some((entry) => entry.startsWith(fixture.integrity)), fixture.id);
  }
});

test("skill validation is offline and provider-neutral", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network forbidden"); };
  try {
    assert.equal(validatePath("skills/catalog.yaml").valid, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const contracts = readFileSync(path.join(repositoryRoot, "docs/reference/skill-contracts.md"), "utf8");
  assert.match(contracts, /Derived representations/);
  assert.equal(existsSync(path.join(repositoryRoot, ".codex/skills")), false);
});
