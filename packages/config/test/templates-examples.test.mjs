import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createFoundationValidator } from "../dist/index.js";

const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, "../../..");
const schemaRoot = path.join(repositoryRoot, "schemas");
const templateRoot = path.join(repositoryRoot, "templates");
const exampleRoot = path.join(repositoryRoot, "examples");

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

function formatFor(file) {
  return file.endsWith(".md") ? "markdown" : "yaml";
}

function validateText(file, text) {
  return validator.validate({
    source: path.relative(repositoryRoot, file),
    format: formatFor(file),
    text,
  });
}

function placeholderValue(name) {
  if (name.endsWith("timestamp") || name.endsWith("-at")) return "2030-01-15T09:00:00Z";
  if (name.endsWith("path") || name.endsWith("root")) return "docs/example.md";
  if (name === "repository-revision") return "f1c710a";
  if (name === "approval-validity") return "valid";
  if (name === "task-state") return "approved";
  return `sample-${name}`;
}

function materialize(text) {
  return text.replaceAll(/\{\{ template\.([a-z0-9-]+) \}\}/g, (_, name) => placeholderValue(name));
}

function collectExampleRecords(projectName) {
  const projectRoot = path.join(exampleRoot, projectName);
  return walk(path.join(projectRoot, ".aidf"), (file) => /\.(md|ya?ml)$/.test(file)).map((file) => {
    const result = validateText(file, readFileSync(file, "utf8"));
    assert.equal(result.valid, true, `${file}: ${JSON.stringify(result.diagnostics)}`);
    return { file, projectRoot, data: result.data };
  });
}

function artifactKey(value) {
  return `${value.id ?? value.eventId}@${value.revision ?? 1}`;
}

function indexRecords(records) {
  return new Map(records.map((record) => [artifactKey(record.data), record]));
}

test("materializes exactly eighteen templates against existing contracts", () => {
  const templates = walk(templateRoot, (file) => file.includes(".template."));
  assert.equal(templates.length, 18);
  for (const file of templates) {
    const source = readFileSync(file, "utf8");
    const placeholders = [...source.matchAll(/\{\{ template\.([a-z0-9-]+) \}\}/g)];
    assert.ok(placeholders.length > 0, file);
    const materialized = materialize(source);
    assert.doesNotMatch(materialized, /\{\{ template\./, file);
    if (file.endsWith("handoff.template.md")) {
      assert.match(materialized, /Current repository records override this summary\./);
      continue;
    }
    const result = validateText(file, materialized);
    assert.equal(result.valid, true, `${file}: ${JSON.stringify(result.diagnostics)}`);
  }
});

test("validates every schema-bearing example offline", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network access is forbidden"); };
  try {
    const greenfield = collectExampleRecords("greenfield-service-hub");
    const existing = collectExampleRecords("existing-inventory-app");
    assert.equal(greenfield.length, 18);
    assert.equal(existing.length, 12);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("keeps the greenfield hierarchy, authorization, evidence, and audit exact", () => {
  const records = collectExampleRecords("greenfield-service-hub");
  const byKey = indexRecords(records);
  const get = (key) => byKey.get(key)?.data;

  const milestone = get("service-hub-milestone@1");
  const phase = get("request-intake-phase@1");
  const task = get("request-intake-task@1");
  const context = get("request-intake-context@1");
  const approval = get("illustrative-request-approval@1");
  const plan = get("request-intake-verification-plan@1");
  const run = get("request-intake-verification-run@1");
  const finding = get("request-intake-knowledge-finding@1");
  const completion = get("illustrative-request-completion@1");
  const state = get("request-intake-completed-state@1");
  const audit = get("illustrative-service-hub-audit@1");

  assert.deepEqual(milestone.phases, [{ id: phase.id, revision: phase.revision }]);
  assert.deepEqual(phase.milestone, { id: milestone.id, revision: milestone.revision });
  assert.deepEqual(phase.tasks, [{ id: task.id, revision: task.revision }]);
  assert.deepEqual(task.contextManifest.id, context.id);
  assert.equal(task.contextManifest.revision, context.revision);
  assert.deepEqual(context.task, { id: task.id, revision: task.revision });

  assert.deepEqual(approval.task, { id: task.id, revision: task.revision });
  assert.equal(approval.authorization.task.id, task.id);
  assert.equal(approval.authorization.task.revision, task.revision);
  assert.equal(approval.authorization.contextManifest.id, context.id);
  assert.equal(approval.authorization.contextManifest.revision, context.revision);
  assert.ok(!approval.authorization.operations.some((operation) => ["git-commit", "git-push", "publish", "deploy"].includes(operation)));

  assert.deepEqual(plan.task, approval.task);
  assert.deepEqual(run.task, approval.task);
  assert.deepEqual(run.approval, { id: approval.eventId, revision: 1 });
  assert.deepEqual(run.contextManifest, { id: context.id, revision: context.revision });
  assert.equal(run.checks[0].outcome, "passed");
  assert.equal(finding.disposition, "no-change-required");
  assert.deepEqual(completion.verificationRuns, [{ id: run.id, revision: run.revision }]);
  assert.equal(completion.documentationUpdates[0].disposition, finding.disposition);
  assert.equal(completion.decision, "accepted");
  assert.equal(completion.resultingState, "completed");
  assert.equal(state.lifecycleState, "completed");
  assert.equal(state.approvalValidity, "closed");
  assert.deepEqual(state.throughEvent, { id: completion.eventId, revision: 1 });

  assert.deepEqual(audit.events.map((event) => event.sequence), [1, 2]);
  assert.equal(audit.lastSequence, 2);
  for (const event of audit.events) {
    assert.ok(byKey.has(`${event.event.id}@${event.event.revision}`));
    assert.ok(existsSync(path.join(path.dirname(records[0].projectRoot), "greenfield-service-hub", event.path)));
  }
});

test("preserves onboarding evidence, uncertainty, authority, and partial coverage", () => {
  const records = collectExampleRecords("existing-inventory-app");
  const byKey = indexRecords(records);
  const get = (key) => byKey.get(key)?.data;
  const manifest = get("inventory-incremental-onboarding@1");
  const observed = get("observed-stock-adjustment@1");
  const imported = get("imported-adjustment-audit-claim@1");
  const inference = get("inferred-negative-adjustment-rule@1");
  const gap = get("adjustment-role-gap@1");
  const contradiction = get("adjustment-audit-contradiction@1");
  const requirement = get("stock-adjustment-requirement@1");

  assert.equal(manifest.coverage, "partial");
  assert.deepEqual(manifest.includedRoots, ["src/inventory"]);
  assert.deepEqual(manifest.unexploredScope, ["src/suppliers"]);
  assert.equal(observed.evidenceKind, "observed-implementation");
  assert.equal(observed.authorityStatus, "unverified");
  assert.equal(imported.evidenceKind, "imported-documentation");
  assert.equal(imported.observationStatus, "unverified-claim");
  assert.equal(inference.provenance.origin, "generated-inference");
  assert.equal(inference.authorityStatus, "unverified");
  assert.ok(inference.confirmationQuestions.length > 0);
  assert.ok(gap.question.length > 0);
  assert.equal(contradiction.authorityStatus, "disputed");
  assert.equal(contradiction.resolutionStatus, "unresolved");
  assert.ok(contradiction.conflictingRecords.every((reference) => byKey.has(`${reference.id}@${reference.revision}`)));
  assert.equal(requirement.authorityStatus, "human-confirmed");
  assert.ok(requirement.confirmation);
});

test("marks examples non-authoritative and resolves stale continuation safely", () => {
  for (const project of ["greenfield-service-hub", "existing-inventory-app"]) {
    const readme = readFileSync(path.join(exampleRoot, project, "README.md"), "utf8");
    assert.match(readme, /non-authoritative/i);
    assert.match(readme, /illustrative|fictional/i);
  }
  const greenfieldRoot = path.join(exampleRoot, "greenfield-service-hub");
  assert.match(readFileSync(path.join(greenfieldRoot, ".aidf/execution/approvals/request-intake/0001-approval.yaml"), "utf8"), /does not authenticate a human/i);
  assert.match(readFileSync(path.join(greenfieldRoot, ".aidf/execution/completion/request-intake/0002-completion.yaml"), "utf8"), /not evidence of real work/i);

  const handoff = readFileSync(path.join(greenfieldRoot, "handoffs/stale-request-intake.md"), "utf8");
  const continuation = readFileSync(path.join(greenfieldRoot, "walkthroughs/03-interrupted-continuation.md"), "utf8");
  assert.match(handoff, /still in progress/i);
  assert.match(continuation, /stale/i);
  assert.match(continuation, /newer durable records/i);
  assert.match(continuation, /not resume execution/i);
  assert.match(continuation, /approval validity[\s\S]*closed/i);
});

test("keeps execution events in the sole example event-store root", () => {
  assert.equal(walk(exampleRoot, (file) => file.includes(`${path.sep}.aidf${path.sep}history${path.sep}`)).length, 0);
  for (const record of collectExampleRecords("greenfield-service-hub")) {
    if (record.data?.eventId) {
      assert.ok(record.file.includes(`${path.sep}.aidf${path.sep}execution${path.sep}`), record.file);
    }
  }
});

test("keeps local links in the new guides, templates, and examples resolvable", () => {
  const roots = [
    path.join(repositoryRoot, "docs/guides"),
    templateRoot,
    exampleRoot,
  ];
  const markdownFiles = roots.flatMap((root) => walk(root, (file) => file.endsWith(".md")));
  const failures = [];
  for (const file of markdownFiles) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (!target || target.startsWith("#") || /^[a-z]+:/i.test(target)) continue;
      const withoutAnchor = target.split("#", 1)[0];
      if (!existsSync(path.resolve(path.dirname(file), withoutAnchor))) {
        failures.push(`${path.relative(repositoryRoot, file)} -> ${target}`);
      }
    }
  }
  assert.deepEqual(failures.sort(), []);
});
