import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createFoundationValidator } from "../dist/index.js";

const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, "../../..");
const schemaRoot = path.join(repositoryRoot, "schemas");
const fixtureRoot = path.join(repositoryRoot, "fixtures/schemas");

const schemaFiles = [
  "common/reference.schema.json",
  "common/provenance.schema.json",
  "common/revision.schema.json",
  "common/artifact-envelope.schema.json",
  "common/diagnostic.schema.json",
  "security/credential-reference.schema.json",
  "security/agent-environment-contract.schema.json",
  "security/mcp-server-config.schema.json",
  "project/project-config.schema.json",
  "knowledge/owner.schema.json",
  "knowledge/source-reference.schema.json",
  "knowledge/relationship.schema.json",
  "knowledge/maintenance.schema.json",
  "knowledge/freshness.schema.json",
  "knowledge/revision-link.schema.json",
  "knowledge/knowledge-record.schema.json",
  "knowledge/domain.schema.json",
  "knowledge/feature.schema.json",
  "knowledge/task-context.schema.json",
  "knowledge/business-requirement.schema.json",
  "knowledge/business-rule.schema.json",
  "knowledge/architecture-record.schema.json",
  "knowledge/data-model.schema.json",
  "knowledge/api-contract.schema.json",
  "knowledge/technical-constraint.schema.json",
  "knowledge/dependency-record.schema.json",
  "knowledge/knowledge-decision.schema.json",
  "knowledge/safe-summary.schema.json",
  "knowledge/knowledge-index.schema.json",
  "context/context-manifest.schema.json",
  "context/context-report.schema.json",
  "onboarding/onboarding-manifest.schema.json",
  "onboarding/evidence-record.schema.json",
  "onboarding/inference-candidate.schema.json",
  "onboarding/knowledge-gap.schema.json",
  "onboarding/contradiction.schema.json",
  "execution/actor-reference.schema.json",
  "execution/authorization-boundary.schema.json",
  "execution/lifecycle.schema.json",
  "execution/milestone.schema.json",
  "execution/phase.schema.json",
  "execution/task.schema.json",
  "execution/audit-event.schema.json",
  "execution/task-state.schema.json",
  "execution/transition-event.schema.json",
  "execution/approval-event.schema.json",
  "execution/approval-invalidation-event.schema.json",
  "execution/verification-plan.schema.json",
  "execution/verification-run.schema.json",
  "execution/execution-finding.schema.json",
  "execution/completion-decision.schema.json",
  "execution/execution-index.schema.json",
  "execution/audit-index.schema.json",
  "skill/manifest.schema.json",
  "skill/document.schema.json",
  "skill/reference-index.schema.json",
  "skill/catalog.schema.json",
  "prompt/manifest.schema.json",
  "prompt/document.schema.json",
  "prompt/catalog.schema.json",
  "prompt/composition-profile.schema.json",
];

const schemas = schemaFiles.map((file) =>
  JSON.parse(readFileSync(path.join(schemaRoot, file), "utf8")),
);

const registry = createFoundationValidator(schemas);
assert.deepEqual(registry.diagnostics, []);
assert.ok(registry.validator);
const validator = registry.validator;

function fixture(group, name, format = "yaml", schemaId) {
  return validator.validate({
    source: `${group}/${name}`,
    format,
    text: readFileSync(path.join(fixtureRoot, group, name), "utf8"),
    ...(schemaId === undefined ? {} : { schemaId }),
  });
}

function codes(result) {
  return result.diagnostics.map((entry) => entry.code);
}

test("compiles every foundation schema with local references", () => {
  assert.ok(validator);
});

test("accepts valid project, environment, MCP, and credential fixtures", () => {
  assert.equal(fixture("valid", "project-config.yaml").valid, true);
  assert.equal(fixture("valid", "agent-environment-contract.yaml").valid, true);
  assert.equal(fixture("valid", "mcp-server-config.yaml").valid, true);
  assert.equal(
    fixture(
      "valid",
      "credential-reference.yaml",
      "yaml",
      "urn:ec:aidf:schema:security:credential-reference:1",
    ).valid,
    true,
  );
});

test("reports invalid JSON and YAML with stable parse codes", () => {
  assert.deepEqual(codes(fixture("invalid", "invalid-json.json", "json")), [
    "JSON_PARSE_ERROR",
  ]);
  assert.ok(codes(fixture("invalid", "invalid-yaml.yaml")).every((code) => code === "YAML_PARSE_ERROR"));
});

test("reports missing, unsupported, and unknown schema metadata", () => {
  assert.deepEqual(codes(fixture("invalid", "missing-schema-version.yaml")), [
    "MISSING_SCHEMA_VERSION",
  ]);
  assert.deepEqual(codes(fixture("invalid", "incorrect-schema-version.yaml")), [
    "UNSUPPORTED_SCHEMA_VERSION",
  ]);
  assert.deepEqual(codes(fixture("invalid", "unknown-schema-id.yaml")), [
    "UNKNOWN_SCHEMA_ID",
  ]);
});

test("rejects invalid provenance and supersession", () => {
  assert.ok(codes(fixture("invalid", "invalid-provenance.yaml")).includes("VALIDATION_MIN_ITEMS"));
  assert.ok(codes(fixture("invalid", "invalid-supersession.yaml")).includes("VALIDATION_REQUIRED"));
});

test("rejects raw credential fields and unscoped MCP declarations", () => {
  assert.ok(
    codes(
      fixture(
        "invalid",
        "invalid-credential-reference.yaml",
        "yaml",
        "urn:ec:aidf:schema:security:credential-reference:1",
      ),
    ).includes("VALIDATION_ADDITIONAL_PROPERTY"),
  );
  assert.ok(codes(fixture("invalid", "unscoped-mcp-permissions.yaml")).includes("VALIDATION_MIN_ITEMS"));
});

test("rejects absolute paths and lexical parent traversal", () => {
  assert.ok(codes(fixture("invalid", "absolute-project-path.yaml")).includes("VALIDATION_PATTERN"));
  assert.ok(codes(fixture("invalid", "traversing-project-path.yaml")).includes("VALIDATION_PATTERN"));
});

test("requires confirmation references for confirmed or approved artifacts", () => {
  assert.ok(codes(fixture("invalid", "unconfirmed-authority.yaml")).includes("VALIDATION_REQUIRED"));
});

test("reports unresolved schema references without network loading", () => {
  const brokenSchema = JSON.parse(
    readFileSync(
      path.join(fixtureRoot, "invalid-schemas/unresolved-reference.schema.json"),
      "utf8",
    ),
  );
  const brokenRegistry = createFoundationValidator([brokenSchema]);
  assert.deepEqual(codes({ diagnostics: brokenRegistry.diagnostics }), [
    "UNRESOLVED_SCHEMA_REFERENCE",
  ]);
});

test("produces deterministic, sorted diagnostics", () => {
  const first = fixture("invalid", "invalid-provenance.yaml");
  const second = fixture("invalid", "invalid-provenance.yaml");
  assert.deepEqual(first.diagnostics, second.diagnostics);
  assert.deepEqual(
    [...first.diagnostics].map((entry) => entry.code),
    [...first.diagnostics].map((entry) => entry.code).sort(),
  );
});

test("validates successfully when network access is unavailable", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("network access is forbidden during validation");
  };
  try {
    assert.equal(fixture("valid", "project-config.yaml").valid, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
