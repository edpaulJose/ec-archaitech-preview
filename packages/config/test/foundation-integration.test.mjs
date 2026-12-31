import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseDocument } from "yaml";

import { createFoundationValidator } from "../dist/index.js";

const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, "../../..");

function walk(directory, predicate = () => true) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(fullPath, predicate) : predicate(fullPath) ? [fullPath] : [];
  });
}

function frontmatter(file) {
  const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  assert.equal(text.startsWith("---\n"), true, file);
  const closing = text.indexOf("\n---\n", 4);
  assert.ok(closing > 4, file);
  const document = parseDocument(text.slice(4, closing), { strict: true, uniqueKeys: true });
  assert.deepEqual(document.errors, [], file);
  return document.toJS();
}

function yaml(file) {
  const document = parseDocument(readFileSync(file, "utf8"), {
    strict: true,
    uniqueKeys: true,
  });
  assert.deepEqual(document.errors, [], file);
  return document.toJS();
}

const schemas = walk(path.join(repositoryRoot, "schemas"), (file) =>
  file.endsWith(".schema.json"),
).map((file) => JSON.parse(readFileSync(file, "utf8")));
const registry = createFoundationValidator(schemas);
assert.deepEqual(registry.diagnostics, []);
assert.ok(registry.validator);
const validator = registry.validator;

function validateArtifact(file) {
  const result = validator.validate({
    source: path.relative(repositoryRoot, file),
    format: file.endsWith(".md") ? "markdown" : "yaml",
    text: readFileSync(file, "utf8"),
  });
  assert.equal(result.valid, true, `${file}: ${JSON.stringify(result.diagnostics)}`);
  return result.data;
}

function collectExample(project) {
  const root = path.join(repositoryRoot, "examples", project, ".aidf");
  return walk(root, (file) => /\.(?:md|ya?ml)$/.test(file)).map((file) => ({
    file,
    data: validateArtifact(file),
  }));
}

function key(value) {
  return `${value.id ?? value.eventId}@${value.revision ?? 1}`;
}

test("connects the M01 greenfield contract chain through durable continuation", () => {
  const records = collectExample("greenfield-service-hub");
  const byKey = new Map(records.map((record) => [key(record.data), record.data]));
  const get = (artifactKey) => {
    const value = byKey.get(artifactKey);
    assert.ok(value, artifactKey);
    return value;
  };

  const project = get("service-hub-project@1");
  const domain = get("support-domain@1");
  const feature = get("request-intake-feature@1");
  const context = get("request-intake-context@1");
  const task = get("request-intake-task@1");
  const approval = get("illustrative-request-approval@1");
  const run = get("request-intake-verification-run@1");
  const completion = get("illustrative-request-completion@1");
  const audit = get("illustrative-service-hub-audit@1");
  const state = get("request-intake-completed-state@1");

  assert.equal(domain.owner.id, project.id);
  assert.equal(feature.owner.id, domain.id);
  assert.deepEqual(context.scope.project, { id: project.id, revision: project.revision });
  assert.deepEqual(context.scope.domains, [{ id: domain.id, revision: domain.revision }]);
  assert.deepEqual(context.scope.features, [{ id: feature.id, revision: feature.revision }]);
  assert.deepEqual(context.task, { id: task.id, revision: task.revision });
  assert.equal(task.contextManifest.id, context.id);
  assert.equal(task.contextManifest.revision, context.revision);
  assert.deepEqual(approval.task, context.task);
  assert.equal(approval.authorization.task.id, task.id);
  assert.equal(approval.authorization.task.revision, task.revision);
  assert.equal(approval.authorization.contextManifest.id, context.id);
  assert.equal(approval.authorization.contextManifest.revision, context.revision);
  assert.deepEqual(run.task, approval.task);
  assert.deepEqual(run.approval, { id: approval.eventId, revision: 1 });
  assert.deepEqual(completion.verificationRuns, [{ id: run.id, revision: run.revision }]);
  assert.deepEqual(audit.events.map((entry) => entry.event.id), [
    approval.eventId,
    completion.eventId,
  ]);
  assert.deepEqual(audit.events.map((entry) => entry.sequence), [1, 2]);
  assert.equal(state.lifecycleState, "completed");
  assert.equal(state.approvalValidity, "closed");
  assert.deepEqual(state.throughEvent, { id: completion.eventId, revision: 1 });

  const continuation = readFileSync(
    path.join(
      repositoryRoot,
      "examples/greenfield-service-hub/walkthroughs/03-interrupted-continuation.md",
    ),
    "utf8",
  );
  assert.match(continuation, /newer durable records/i);
  assert.match(continuation, /not resume execution/i);
});

test("keeps incremental onboarding evidence separate from durable authority", () => {
  const records = collectExample("existing-inventory-app");
  const byKey = new Map(records.map((record) => [key(record.data), record.data]));
  const get = (artifactKey) => {
    const value = byKey.get(artifactKey);
    assert.ok(value, artifactKey);
    return value;
  };

  const project = get("inventory-project@1");
  const domain = get("inventory-domain@1");
  const feature = get("stock-adjustment-feature@1");
  const taskContext = get("inventory-onboarding-task-context@1");
  const manifest = get("inventory-incremental-onboarding@1");
  const observation = get("observed-stock-adjustment@1");
  const imported = get("imported-adjustment-audit-claim@1");
  const inference = get("inferred-negative-adjustment-rule@1");
  const contradiction = get("adjustment-audit-contradiction@1");
  const requirement = get("stock-adjustment-requirement@1");

  assert.equal(domain.owner.id, project.id);
  assert.equal(feature.owner.id, domain.id);
  assert.equal(taskContext.owner.level, "task");
  assert.equal(manifest.coverage, "partial");
  assert.equal(observation.evidenceKind, "observed-implementation");
  assert.equal(observation.authorityStatus, "unverified");
  assert.equal(imported.evidenceKind, "imported-documentation");
  assert.equal(imported.authorityStatus, "unverified");
  assert.equal(inference.provenance.origin, "generated-inference");
  assert.equal(inference.authorityStatus, "unverified");
  assert.equal(contradiction.authorityStatus, "disputed");
  assert.equal(contradiction.resolutionStatus, "unresolved");
  assert.equal(requirement.authorityStatus, "human-confirmed");
  assert.ok(requirement.confirmation);
});

test("resolves and validates illustrative environment-contract targets", () => {
  for (const project of ["greenfield-service-hub", "existing-inventory-app"]) {
    const root = path.join(repositoryRoot, "examples", project);
    const projectConfig = validateArtifact(path.join(root, ".aidf/project.yaml"));
    const contractPath = path.join(root, projectConfig.security.agentEnvironmentContract);
    assert.equal(existsSync(contractPath), true, contractPath);
    const contract = validateArtifact(contractPath);
    assert.equal(contract.environmentFile, ".aidf/agent.env");
    assert.ok(contract.variables.every((entry) => !("value" in entry)));
    assert.doesNotMatch(
      readFileSync(contractPath, "utf8"),
      /^\s*(?:value|token|password|privateKey):\s*\S+/im,
    );
  }
});

test("keeps exact M01 catalogs and prompt-to-skill revisions connected", () => {
  // These are an M01 release snapshot, not permanent upper bounds for later milestones.
  const skillCatalog = yaml(path.join(repositoryRoot, "skills/catalog.yaml"));
  const promptCatalog = yaml(path.join(repositoryRoot, "prompts/catalog.yaml"));
  const profile = yaml(path.join(repositoryRoot, "prompts/composition/default-profile.yaml"));
  assert.equal(skillCatalog.skills.length, 7);
  assert.equal(promptCatalog.prompts.length, 10);
  assert.equal(
    walk(path.join(repositoryRoot, "templates"), (file) => file.includes(".template.")).length,
    18,
  );

  const skills = new Set(skillCatalog.skills.map((entry) => key(entry.skill)));
  for (const prompt of promptCatalog.prompts) {
    const current = prompt.revisions.find((entry) => entry.revision === prompt.currentRevision);
    assert.ok(current, prompt.id);
    const manifest = validateArtifact(path.join(repositoryRoot, current.manifest));
    for (const group of ["required", "optional", "conditional"]) {
      for (const reference of manifest.skills[group]) {
        assert.ok(skills.has(key(reference)), `${prompt.id}: ${key(reference)}`);
      }
    }
  }
  assert.equal(profile.governanceExactlyOnce, true);
  assert.equal(profile.conflictPolicy, "fail-closed");
  assert.equal(profile.executionFailClosed, true);
  assert.deepEqual(profile.airchitectOrder.slice(0, 3), ["governance", "authorization", "task"]);
});

test("keeps the M01 task, approval, phase, and milestone ledger exact", () => {
  const taskRoot = path.join(repositoryRoot, "fixtures/foundation/M01/tasks");
  const approvalRoot = path.join(repositoryRoot, "fixtures/foundation/M01/approvals");
  const tasks = new Map();
  for (const file of readdirSync(taskRoot).filter((name) => /^M01-\d{3}\.md$/.test(name))) {
    const fullPath = path.join(taskRoot, file);
    const taskRecord = frontmatter(fullPath);
    assert.equal(taskRecord.fictionalFixture, true);
    assert.equal(taskRecord.revision, taskRecord.id === "M01-001" ? 1 : 2);
    tasks.set(taskRecord.id, taskRecord);
    assert.ok(taskRecord.approval, `${taskRecord.id} approval`);
    const approvalPath = path.resolve(path.dirname(fullPath), taskRecord.approval);
    assert.equal(existsSync(approvalPath), true, approvalPath);
    const approval = frontmatter(approvalPath);
    assert.equal(approval.fictionalFixture, true);
    assert.equal(approval.task, taskRecord.id);
    assert.equal(approval.taskRevision, taskRecord.revision);
    assert.equal(approval.actorType, "human");
    if (taskRecord.status === "completed") assert.ok(taskRecord.completedAt, taskRecord.id);
  }
  assert.equal(tasks.size, 8);
  assert.equal(readdirSync(approvalRoot).filter((name) => name.endsWith(".md")).length, 8);
  assert.equal(tasks.get("M01-008").revision, 2);
  assert.equal(tasks.get("M01-008").status, "completed");
  assert.equal(tasks.get("M01-008").completedAt, "2026-11-03");
  assert.equal(
    existsSync(path.join(taskRoot, "revisions/M01-008/0001.md")),
    true,
  );

  const archived = frontmatter(path.join(taskRoot, "revisions/M01-008/0001.md"));
  assert.equal(archived.fictionalFixture, true);
  assert.equal(archived.id, "M01-008");
  assert.equal(archived.revision, 1);
  const phaseTasks = new Map();
  for (const file of walk(path.join(repositoryRoot, "fixtures/foundation/M01/phases"), (entry) =>
    entry.endsWith(".md"),
  )) {
    const phase = frontmatter(file);
    assert.equal(phase.fictionalFixture, true);
    phaseTasks.set(phase.id, phase.tasks);
    for (const taskId of phase.tasks) {
      assert.equal(tasks.get(taskId)?.phase, phase.id, `${phase.id}: ${taskId}`);
    }
  }
  assert.deepEqual(phaseTasks, new Map([
    ["M01-P01", ["M01-001"]],
    ["M01-P02", ["M01-002", "M01-003", "M01-004"]],
    ["M01-P03", ["M01-005", "M01-006"]],
    ["M01-P04", ["M01-007", "M01-008"]],
  ]));
  const milestone = readFileSync(
    path.join(repositoryRoot, "fixtures/foundation/M01/milestone.md"),
    "utf8",
  );
  for (const taskId of tasks.keys()) assert.match(milestone, new RegExp(`\\[${taskId}\\]`));
});
