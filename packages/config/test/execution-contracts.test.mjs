import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createFoundationValidator } from "../dist/index.js";

const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, "../../..");
const schemaRoot = path.join(repositoryRoot, "schemas");
const validRoot = path.join(repositoryRoot, "fixtures/execution/valid/app");
const invalidRoot = path.join(repositoryRoot, "fixtures/execution/invalid");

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

function validateFile(file) {
  return validator.validate({
    source: path.relative(repositoryRoot, file),
    format: file.endsWith(".md") ? "markdown" : "yaml",
    text: readFileSync(file, "utf8"),
  });
}

function codes(result) {
  return result.diagnostics.map((entry) => entry.code);
}

function collectValid() {
  return walk(validRoot, (file) => /\.(md|ya?ml)$/.test(file)).map((file) => {
    const result = validateFile(file);
    assert.equal(result.valid, true, `${file}: ${JSON.stringify(result.diagnostics)}`);
    return { file, data: result.data };
  });
}

function key(reference) {
  return `${reference.id}@${reference.revision}`;
}

function integrity(records) {
  const diagnostics = [];
  const artifacts = new Map();
  for (const record of records) {
    const id = record.data?.id ?? record.data?.eventId;
    const revision = record.data?.revision ?? 1;
    if (id) {
      const artifactKey = `${id}@${revision}`;
      if (artifacts.has(artifactKey)) diagnostics.push(`DUPLICATE_ARTIFACT:${artifactKey}`);
      artifacts.set(artifactKey, record);
    }
  }

  const tasks = new Map(
    records
      .filter(({ data }) => data?.schemaId === "urn:ec:aidf:schema:execution:task:1")
      .map((record) => [`${record.data.id}@${record.data.revision}`, record.data]),
  );
  const approvals = records.filter(
    ({ data }) => data?.schemaId === "urn:ec:aidf:schema:execution:approval-event:1",
  );
  for (const { data } of approvals) {
    if (!tasks.has(key(data.task))) diagnostics.push(`APPROVAL_TASK_NOT_FOUND:${key(data.task)}`);
    if (key(data.task) !== `${data.authorization.task.id}@${data.authorization.task.revision}`) {
      diagnostics.push(`APPROVAL_TASK_MISMATCH:${data.eventId}`);
    }
    const task = tasks.get(key(data.task));
    if (task && key(task.contextManifest) !== `${data.authorization.contextManifest.id}@${data.authorization.contextManifest.revision}`) {
      diagnostics.push(`APPROVAL_CONTEXT_MISMATCH:${data.eventId}`);
    }
  }

  for (const { data } of records.filter(({ data }) => data?.schemaId === "urn:ec:aidf:schema:execution:audit-index:1")) {
    const sequences = data.events.map((entry) => entry.sequence);
    if (new Set(sequences).size !== sequences.length) diagnostics.push("AUDIT_SEQUENCE_DUPLICATE");
    if (!sequences.every((value, index) => index === 0 || value > sequences[index - 1])) diagnostics.push("AUDIT_SEQUENCE_OUT_OF_ORDER");
    if (sequences.at(-1) !== data.lastSequence) diagnostics.push("AUDIT_LAST_SEQUENCE_MISMATCH");
    for (const entry of data.events) {
      if (!artifacts.has(key(entry.event))) diagnostics.push(`AUDIT_EVENT_NOT_FOUND:${key(entry.event)}`);
      try { readFileSync(path.join(validRoot, entry.path)); } catch { diagnostics.push(`AUDIT_PATH_NOT_FOUND:${entry.path}`); }
    }
  }

  const revisedTasks = [...tasks.values()].filter((task) => task.revision > 1);
  const invalidations = records.filter(
    ({ data }) => data?.schemaId === "urn:ec:aidf:schema:execution:approval-invalidation-event:1",
  );
  for (const task of revisedTasks) {
    if (!invalidations.some(({ data }) => data.replacementTask && key(data.replacementTask) === `${task.id}@${task.revision}` && data.failClosed === true)) {
      diagnostics.push(`MATERIAL_REVISION_NOT_INVALIDATED:${task.id}@${task.revision}`);
    }
  }
  return diagnostics.sort();
}

test("validates the connected execution, approval, verification, and audit corpus", () => {
  const records = collectValid();
  assert.equal(records.length, 21);
  assert.deepEqual(integrity(records), []);
});

test("keeps lifecycle, approval validity, and active execution independent", () => {
  const records = collectValid();
  const blocked = records.find(({ data }) => data?.id === "retry-state-blocked").data;
  assert.equal(blocked.lifecycleState, "blocked");
  assert.equal(blocked.approvalValidity, "valid");
  assert.equal(blocked.activeExecution, undefined);
  const active = records.find(({ data }) => data?.id === "retry-state-active").data;
  assert.equal(active.approvalValidity, "valid");
  assert.equal(active.activeExecution.approval.id, active.approval.id);
});

test("records unchanged-scope retry and fail-closed material invalidation", () => {
  const records = collectValid();
  const retry = records.find(({ data }) => data?.eventId === "retry-resumed").data;
  assert.equal(retry.retry.scopeUnchanged, true);
  assert.equal(retry.retry.authorizationStillValid, true);
  const invalidation = records.find(({ data }) => data?.eventId === "change-approval-invalidated").data;
  assert.equal(invalidation.failClosed, true);
  assert.deepEqual(invalidation.replacementTask, { id: "changed-task", revision: 2 });
});

test("requires human approval and human completion acceptance", () => {
  for (const name of ["agent-self-approval.yaml", "missing-identity-approval.yaml", "agent-completion.yaml"]) {
    const result = validateFile(path.join(invalidRoot, name));
    assert.equal(result.valid, false, name);
    assert.ok(codes(result).some((code) => code === "VALIDATION_CONST" || code === "VALIDATION_REQUIRED"), name);
  }
});

test("rejects unbounded operations, fail-open invalidation, and invalid active authorization", () => {
  assert.ok(codes(validateFile(path.join(invalidRoot, "unauthorized-operation.yaml"))).includes("VALIDATION_ENUM"));
  assert.ok(codes(validateFile(path.join(invalidRoot, "fail-open-invalidation.yaml"))).includes("VALIDATION_CONST"));
  assert.ok(codes(validateFile(path.join(invalidRoot, "active-with-invalid-approval.yaml"))).includes("VALIDATION_CONST"));
});

test("reports task/context reference mismatch and audit ordering deterministically", () => {
  const mismatch = validateFile(path.join(invalidRoot, "reference-mismatch-approval.yaml"));
  assert.equal(mismatch.valid, true);
  assert.deepEqual(integrity([{ file: "mismatch", data: mismatch.data }]), [
    "APPROVAL_TASK_MISMATCH:mismatched-approval",
    "APPROVAL_TASK_NOT_FOUND:retry-task@99",
  ]);
  const audit = validateFile(path.join(invalidRoot, "duplicate-out-of-order-audit.yaml"));
  assert.equal(audit.valid, true);
  const first = integrity([{ file: "audit", data: audit.data }]);
  const second = integrity([{ file: "audit", data: audit.data }]);
  assert.deepEqual(first, second);
  assert.ok(first.includes("AUDIT_SEQUENCE_DUPLICATE"));
  assert.ok(first.includes("AUDIT_SEQUENCE_OUT_OF_ORDER"));
});

test("execution validation remains offline", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network forbidden"); };
  try {
    assert.equal(validateFile(path.join(validRoot, ".aidf/execution/index.yaml")).valid, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
