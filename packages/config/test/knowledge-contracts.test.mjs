import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createFoundationValidator } from "../dist/index.js";

const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, "../../..");
const schemaRoot = path.join(repositoryRoot, "schemas");
const validRoot = path.join(repositoryRoot, "fixtures/knowledge/valid/app");
const invalidRoot = path.join(repositoryRoot, "fixtures/knowledge/invalid");

function walk(directory, predicate = () => true) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory()
      ? walk(fullPath, predicate)
      : predicate(fullPath)
        ? [fullPath]
        : [];
  });
}

const schemas = walk(schemaRoot, (file) => file.endsWith(".schema.json")).map(
  (file) => JSON.parse(readFileSync(file, "utf8")),
);
const registry = createFoundationValidator(schemas);
assert.deepEqual(registry.diagnostics, []);
assert.ok(registry.validator);
const validator = registry.validator;

function formatFor(file) {
  return file.endsWith(".md") ? "markdown" : file.endsWith(".json") ? "json" : "yaml";
}

function validateFile(file) {
  return validator.validate({
    source: path.relative(repositoryRoot, file),
    format: formatFor(file),
    text: readFileSync(file, "utf8"),
  });
}

function codes(result) {
  return result.diagnostics.map((entry) => entry.code);
}

function collectValidRecords() {
  return walk(validRoot, (file) => /\.(md|ya?ml|json)$/.test(file)).map((file) => {
    const result = validateFile(file);
    assert.equal(result.valid, true, `${file}: ${JSON.stringify(result.diagnostics)}`);
    return { file, data: result.data };
  });
}

function fixtureIntegrity(records) {
  const diagnostics = [];
  const byRevision = new Map();
  const ids = new Set();
  for (const record of records) {
    if (record.data && typeof record.data === "object") {
      const { id, revision } = record.data;
      if (typeof id === "string" && Number.isInteger(revision)) {
        const key = `${id}@${revision}`;
        if (byRevision.has(key)) diagnostics.push(`DUPLICATE_REVISION:${key}`);
        byRevision.set(key, record);
        ids.add(id);
      }
    }
  }

  const externalIds = new Set([
    "confirmation-refund-window",
    "dispute-record",
    "example-project",
    "marketing-campaigns",
    "refund-task",
  ]);

  for (const { file, data } of records) {
    if (!data || typeof data !== "object") continue;
    if (data.owner && !ids.has(data.owner.id) && !externalIds.has(data.owner.id)) {
      diagnostics.push(`OWNER_NOT_FOUND:${path.basename(file)}:${data.owner.id}`);
    }
    for (const relationship of data.relationships ?? []) {
      const targetKey = `${relationship.target.id}@${relationship.target.revision}`;
      if (!byRevision.has(targetKey) && !externalIds.has(relationship.target.id)) {
        diagnostics.push(`RELATIONSHIP_TARGET_NOT_FOUND:${targetKey}`);
      }
    }
    for (const entry of data.entries ?? []) {
      if (!entry.revisions.some((candidate) => candidate.revision === entry.currentRevision)) {
        diagnostics.push(`INDEX_CURRENT_REVISION_MISSING:${entry.id}@${entry.currentRevision}`);
      }
      for (const candidate of entry.revisions) {
        const target = path.join(validRoot, candidate.path);
        try {
          readFileSync(target);
        } catch {
          diagnostics.push(`INDEX_PATH_NOT_FOUND:${candidate.path}`);
        }
      }
    }
  }
  return diagnostics.sort();
}

test("validates all application-owned knowledge, context, and onboarding fixtures", () => {
  const records = collectValidRecords();
  assert.equal(records.length, 12);
  assert.deepEqual(fixtureIntegrity(records), []);
});

test("keeps immutable revisions addressable and points the index at revision two", () => {
  const records = collectValidRecords();
  const index = records.find(({ data }) => data.id === "project-knowledge-index")?.data;
  const entry = index.entries.find((candidate) => candidate.id === "maximum-refund-window");
  assert.equal(entry.currentRevision, 2);
  assert.deepEqual(entry.revisions.map((candidate) => candidate.revision), [1, 2]);
  const revisionTwo = records.find(
    ({ data }) => data.id === "maximum-refund-window" && data.revision === 2,
  )?.data;
  assert.deepEqual(revisionTwo.revisionLink.previous, {
    id: "maximum-refund-window",
    revision: 1,
  });
});

test("reports deterministic Markdown frontmatter boundary diagnostics", () => {
  assert.deepEqual(codes(validateFile(path.join(invalidRoot, "missing-frontmatter.md"))), [
    "MARKDOWN_FRONTMATTER_MISSING",
  ]);
  assert.deepEqual(codes(validateFile(path.join(invalidRoot, "unterminated-frontmatter.md"))), [
    "MARKDOWN_FRONTMATTER_UNTERMINATED",
  ]);
  assert.ok(
    codes(validateFile(path.join(invalidRoot, "malformed-frontmatter.md"))).every(
      (code) => code === "MARKDOWN_FRONTMATTER_PARSE_ERROR",
    ),
  );
  assert.deepEqual(codes(validateFile(path.join(invalidRoot, "missing-required-section.md"))), [
    "MARKDOWN_SECTION_MISSING",
  ]);
});

test("rejects invalid revision, maintenance, inference, context, and onboarding metadata", () => {
  const expectations = new Map([
    ["revision-without-link.md", "VALIDATION_REQUIRED"],
    ["human-record-agent-overwrite.md", "VALIDATION_ENUM"],
    ["inference-claims-authority.md", "VALIDATION_CONST"],
    ["context-without-reason.yaml", "VALIDATION_REQUIRED"],
    ["recursive-context.yaml", "VALIDATION_CONST"],
    ["onboarding-claims-full-coverage.yaml", "VALIDATION_ENUM"],
  ]);
  for (const [name, expectedCode] of expectations) {
    assert.ok(codes(validateFile(path.join(invalidRoot, name))).includes(expectedCode), name);
  }
});

test("fixture-only integrity reports broken indexes and relationship targets", () => {
  const indexResult = validateFile(path.join(invalidRoot, "index-current-revision-missing.yaml"));
  assert.equal(indexResult.valid, true);
  assert.deepEqual(
    fixtureIntegrity([{ file: "broken-index", data: indexResult.data }]),
    [
      "INDEX_CURRENT_REVISION_MISSING:missing-current-revision@2",
      "INDEX_PATH_NOT_FOUND:.aidf/knowledge/rules/missing/revisions/0001.md",
    ],
  );

  const relationshipResult = validateFile(path.join(invalidRoot, "relationship-target-missing.md"));
  assert.equal(relationshipResult.valid, true);
  assert.deepEqual(
    fixtureIntegrity([{ file: "broken-relationship", data: relationshipResult.data }]),
    ["RELATIONSHIP_TARGET_NOT_FOUND:absent-record@1"],
  );
});

test("knowledge validation remains offline and deterministic", () => {
  const file = path.join(
    validRoot,
    ".aidf/knowledge/project/records/rules/maximum-refund-window/revisions/0002.md",
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("network access is forbidden during knowledge validation");
  };
  try {
    const first = validateFile(file);
    const second = validateFile(file);
    assert.equal(first.valid, true);
    assert.deepEqual(first.diagnostics, second.diagnostics);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
