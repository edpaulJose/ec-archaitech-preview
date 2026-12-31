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
const casesPath = path.join(repositoryRoot, "fixtures/prompts/invalid/cases.yaml");

function walk(directory, predicate = () => true) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(file, predicate) : predicate(file) ? [file] : [];
  });
}

const schemas = walk(schemaRoot, (file) => file.endsWith(".schema.json")).map((file) => JSON.parse(readFileSync(file, "utf8")));
const registry = createFoundationValidator(schemas);
assert.deepEqual(registry.diagnostics, []);
assert.ok(registry.validator);
const validator = registry.validator;

function validatePath(relativePath, text) {
  const file = path.join(repositoryRoot, relativePath);
  return validator.validate({
    source: relativePath,
    format: relativePath.endsWith(".md") ? "markdown" : "yaml",
    text: text ?? readFileSync(file, "utf8"),
  });
}

function valid(relativePath) {
  const result = validatePath(relativePath);
  assert.equal(result.valid, true, `${relativePath}: ${JSON.stringify(result.diagnostics)}`);
  return result;
}

const catalog = valid("prompts/catalog.yaml").data;
const profile = valid("prompts/composition/default-profile.yaml").data;
const skillCatalog = valid("skills/catalog.yaml").data;
const skillIds = new Set(skillCatalog.skills.map((entry) => `${entry.skill.id}@${entry.skill.revision}`));
const manifests = new Map();
const documents = new Map();
for (const entry of catalog.prompts) {
  const revision = entry.revisions.find((candidate) => candidate.revision === entry.currentRevision);
  assert.ok(revision, entry.id);
  const manifest = valid(revision.manifest).data;
  const document = valid(revision.document);
  manifests.set(entry.id, { path: revision.manifest, data: manifest });
  documents.set(entry.id, { path: revision.document, data: document.data, body: document.body });
}

function clone(value) { return structuredClone(value); }
function setAtPath(target, dotted, value) {
  const parts = dotted.split(".");
  let current = target;
  for (const part of parts.slice(0, -1)) current = current[Number.isNaN(Number(part)) ? part : Number(part)];
  const last = parts.at(-1);
  current[Number.isNaN(Number(last)) ? last : Number(last)] = value;
}

function placeholders(body) {
  return [...body.matchAll(/\{\{\s*aidf\.([a-z][a-z0-9-]*)\s*\}\}/g)].map((match) => match[1]);
}

function integrity(manifestRecords = manifests, documentRecords = documents, selectedCatalog = catalog) {
  const diagnostics = [];
  const promptIds = new Set([...manifestRecords.keys()]);
  const graph = new Map([...promptIds].map((id) => [id, []]));
  for (const entry of selectedCatalog.prompts) {
    if (!entry.revisions.some((revision) => revision.revision === entry.currentRevision)) diagnostics.push(`CATALOG_CURRENT_REVISION_MISSING:${entry.id}@${entry.currentRevision}`);
    for (const revision of entry.revisions) {
      if (!existsSync(path.join(repositoryRoot, revision.manifest))) diagnostics.push(`PROMPT_MANIFEST_NOT_FOUND:${revision.manifest}`);
      if (!existsSync(path.join(repositoryRoot, revision.document))) diagnostics.push(`PROMPT_DOCUMENT_NOT_FOUND:${revision.document}`);
    }
  }
  for (const [id, { data: manifest }] of manifestRecords) {
    const document = documentRecords.get(id);
    if (!document || document.data.prompt.id !== id || document.data.prompt.revision !== manifest.revision) diagnostics.push(`DOCUMENT_PROMPT_MISMATCH:${id}`);
    if (document) {
      const used = new Set(placeholders(document.body));
      const declared = new Set(manifest.variables.map((variable) => variable.name));
      for (const name of used) if (!declared.has(name)) diagnostics.push(`UNKNOWN_PLACEHOLDER:${id}:${name}`);
      for (const variable of manifest.variables) if (variable.required && !used.has(variable.name)) diagnostics.push(`REQUIRED_VARIABLE_UNUSED:${id}:${variable.name}`);
    }
    for (const group of ["required", "optional", "conditional"]) {
      for (const skill of manifest.skills[group]) if (!skillIds.has(`${skill.id}@${skill.revision}`)) diagnostics.push(`SKILL_NOT_FOUND:${id}:${skill.id}@${skill.revision}`);
    }
    for (const dependency of manifest.composition.dependencies) {
      if (!promptIds.has(dependency.id)) diagnostics.push(`PROMPT_DEPENDENCY_NOT_FOUND:${id}:${dependency.id}`);
      else graph.get(id).push(dependency.id);
    }
    if (manifest.mode === "execution-authorized") {
      const names = new Set(manifest.variables.map((variable) => variable.name));
      for (const name of ["approved-task", "approval", "authorization-boundary", "context-manifest", "verification-plan"]) if (!names.has(name)) diagnostics.push(`EXECUTION_VARIABLE_REQUIRED:${id}:${name}`);
      if (!manifest.security.executionAuthorizationRequired || !manifest.security.failClosedExecution) diagnostics.push(`EXECUTION_FAIL_CLOSED_REQUIRED:${id}`);
    }
    if (id === "continuation-handoff" && !manifest.variables.some((variable) => variable.name === "approval-state")) diagnostics.push("CONTINUATION_APPROVAL_STATE_REQUIRED");
  }
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const next of graph.get(id) ?? []) if (visit(next)) return true;
    visiting.delete(id); visited.add(id); return false;
  }
  if ([...graph.keys()].some(visit)) diagnostics.push("PROMPT_COMPOSITION_CYCLE");
  return [...new Set(diagnostics)].sort();
}

test("validates ten canonical prompt packages and immutable catalog revisions", () => {
  assert.equal(catalog.prompts.length, 10);
  assert.equal(manifests.size, 10);
  assert.deepEqual(integrity(), []);
  assert.equal(valid("fixtures/prompts/valid/catalog.yaml").data.prompts.length, 1);
});

test("enforces external hierarchy and Airchitect precedence", () => {
  assert.equal(profile.externalProviderHierarchy, "provider-system-developer-safety-platform-precedes-airchitect");
  assert.deepEqual(profile.airchitectOrder, ["governance", "authorization", "task", "approved-decisions", "skill", "prompt-instruction", "context-knowledge-data", "tool-output", "output-requirements"]);
  assert.equal(profile.governanceExactlyOnce, true);
  assert.equal(profile.conflictPolicy, "fail-closed");
});

test("separates knowledge, instruction, and execution authority", () => {
  for (const { data: manifest } of manifests.values()) {
    assert.equal(manifest.security.knowledgeAuthorityIsInstructionAuthority, false);
    assert.equal(manifest.security.instructionAuthorityIsExecutionAuthorization, false);
    assert.equal(manifest.output.authorityCeiling, "unverified");
  }
});

test("distinguishes fail-closed execution from planning-safe recovery", () => {
  const implementation = manifests.get("approved-implementation").data;
  assert.equal(implementation.security.executionAuthorizationRequired, true);
  assert.equal(implementation.security.failClosedExecution, true);
  assert.equal(implementation.security.planningSafeRecovery, false);
  for (const id of ["task-planning", "continuation-handoff", "escalation-reporting"]) {
    assert.equal(manifests.get(id).data.security.planningSafeRecovery, true);
    assert.equal(manifests.get(id).data.security.executionAuthorizationRequired, false);
  }
});

test("enforces exact logic-free placeholders and trust boundaries", () => {
  for (const { data: manifest } of manifests.values()) {
    assert.equal(manifest.rendering.exactVariableMatching, true);
    assert.equal(manifest.rendering.nestedInterpolation, false);
    assert.equal(manifest.rendering.executableExpressions, false);
    assert.equal(manifest.rendering.evaluateSubstitutedPlaceholders, false);
    for (const variable of manifest.variables.filter((candidate) => candidate.treatment === "instruction")) assert.ok(["governance", "task", "approval", "skill"].includes(variable.source));
  }
});

test("prioritizes durable continuation records over handoff summaries", () => {
  const continuation = manifests.get("continuation-handoff").data;
  const handoff = continuation.variables.find((variable) => variable.name === "prior-handoff");
  assert.equal(handoff.trust, "derived");
  assert.equal(handoff.required, false);
  assert.match(documents.get("continuation-handoff").body, /Prioritize current repository execution records/);
  assert.match(documents.get("continuation-handoff").body, /navigation aids only/);
});

test("rejects invalid schema fixtures deterministically", () => {
  const cases = parseYaml(readFileSync(casesPath, "utf8")).cases.filter((entry) => entry.expected);
  for (const fixture of cases) {
    const base = validatePath(fixture.base);
    assert.equal(base.valid, true, fixture.id);
    const data = clone(base.data);
    setAtPath(data, fixture.path, fixture.value);
    const first = validator.validate({ source: fixture.id, format: "yaml", text: stringifyYaml(data) });
    const second = validator.validate({ source: fixture.id, format: "yaml", text: stringifyYaml(data) });
    assert.equal(first.valid, false, fixture.id);
    assert.ok(first.diagnostics.some((diagnostic) => diagnostic.code === fixture.expected), fixture.id);
    assert.deepEqual(first.diagnostics, second.diagnostics);
  }
});

test("reports placeholder and cross-document fixture failures", () => {
  const cases = parseYaml(readFileSync(casesPath, "utf8")).cases.filter((entry) => entry.integrity);
  for (const fixture of cases) {
    const base = validatePath(fixture.base);
    assert.equal(base.valid, true, fixture.id);
    const nextManifests = new Map(manifests);
    const nextDocuments = new Map(documents);
    let nextCatalog = clone(catalog);
    if (fixture.format === "markdown") {
      const data = clone(base.data);
      if (fixture.path) setAtPath(data, fixture.path, fixture.value);
      let body = base.body;
      if (fixture.append) body += `\n${fixture.append}\n`;
      if (fixture.remove) body = body.replace(fixture.remove, "");
      nextDocuments.set(data.prompt.id, { path: fixture.base, data, body });
    } else {
      const data = clone(base.data);
      setAtPath(data, fixture.path, fixture.value);
      if (fixture.base === "prompts/catalog.yaml") nextCatalog = data;
      else nextManifests.set(data.id, { path: fixture.base, data });
    }
    assert.ok(integrity(nextManifests, nextDocuments, nextCatalog).some((entry) => entry.startsWith(fixture.integrity)), fixture.id);
  }
});

test("prompt validation remains offline and provider neutral", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network forbidden"); };
  try { assert.equal(validatePath("prompts/catalog.yaml").valid, true); }
  finally { globalThis.fetch = originalFetch; }
  for (const { body } of documents.values()) assert.doesNotMatch(body, /\b(?:OpenAI|Anthropic|Claude|Gemini)\b/);
});
