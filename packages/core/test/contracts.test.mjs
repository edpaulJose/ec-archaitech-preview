import assert from "node:assert/strict";
import test from "node:test";

import {
  compareRepositorySecurityCapabilitiesV1,
  compareRuntimeDiagnosticsV1,
  negotiateRepositoryCapabilityV1,
  repositoryCapabilitySatisfiesV1,
  sortRuntimeDiagnosticsV1,
} from "../dist/index.js";

const mandatoryIdentityMetadata = Object.freeze([
  "canonical-real-path",
  "device-or-volume",
  "directory-file-identity",
  "file-identity",
  "link-count",
]);

function makeDeclaration({
  capability = "portable",
  verificationStatus = "tested",
  supportedOperations = ["inspect-path", "list-directory", "read-regular-file"],
  identityMetadata = mandatoryIdentityMetadata,
  enumerationMode = capability === "hardened" ? "opened-directory-relative" : "path-based",
  unsupportedReasons = [],
  attestedBy = "adapter",
} = {}) {
  return Object.freeze({
    version: 1,
    attestedBy,
    adapterId: "contract-test-adapter",
    adapterVersion: "1.0.0",
    maximumSecurityCapability: capability,
    supportedOperations: Object.freeze([...supportedOperations]),
    identityMetadata: Object.freeze([...identityMetadata]),
    evidence: Object.freeze({
      version: 1,
      id: "contract-test-evidence",
      platform: "contract-test-platform",
      architecture: "contract-test-architecture",
      runtime: Object.freeze({ name: "node", version: "26.13.0" }),
      filesystem: "contract-test-filesystem",
      verificationStatus,
      enumerationMode,
      trustBoundary: "contract fixture only; provenance is not authenticated",
    }),
    unsupportedReasons: Object.freeze([...unsupportedReasons]),
  });
}

function requirement(minimumSecurityCapability) {
  return Object.freeze({ version: 1, minimumSecurityCapability });
}

function assertFailure(result, code) {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code);
  assert.equal("value" in result, false);
  assert.equal("bytes" in result.error, false);
  assert.equal("entries" in result.error, false);
  assert.deepEqual(
    result.error.diagnostics.map((diagnostic) => diagnostic.code),
    [code],
  );
}

test("orders portable below hardened and treats hardened as monotonic", () => {
  assert.equal(compareRepositorySecurityCapabilitiesV1("portable", "hardened"), -1);
  assert.equal(compareRepositorySecurityCapabilitiesV1("hardened", "portable"), 1);
  assert.equal(repositoryCapabilitySatisfiesV1("portable", "portable"), true);
  assert.equal(repositoryCapabilitySatisfiesV1("hardened", "portable"), true);
  assert.equal(repositoryCapabilitySatisfiesV1("portable", "hardened"), false);
});

test("negotiates the full verified capability matrix without downgrade", () => {
  const cases = [
    ["portable", "portable", true, "portable"],
    ["portable", "hardened", false, "REPOSITORY_CAPABILITY_UNMET"],
    ["hardened", "portable", true, "portable"],
    ["hardened", "hardened", true, "hardened"],
  ];

  for (const [available, required, succeeds, expected] of cases) {
    const result = negotiateRepositoryCapabilityV1(
      makeDeclaration({ capability: available }),
      requirement(required),
      "read-regular-file",
    );
    assert.equal(result.ok, succeeds, `${available} must be evaluated against ${required}`);
    if (result.ok) {
      assert.equal(result.value.selectedCapability, expected);
      assert.equal(result.value.requirement.minimumSecurityCapability, required);
    } else {
      assert.equal(result.error.code, expected);
    }
  }
});

test("fails closed for untested and unsupported evidence", () => {
  const untested = negotiateRepositoryCapabilityV1(
    makeDeclaration({ capability: "hardened", verificationStatus: "untested" }),
    requirement("hardened"),
    "read-regular-file",
  );
  assertFailure(untested, "REPOSITORY_CAPABILITY_UNVERIFIED");

  const unsupported = negotiateRepositoryCapabilityV1(
    makeDeclaration({ verificationStatus: "unsupported" }),
    requirement("portable"),
    "read-regular-file",
  );
  assertFailure(unsupported, "PLATFORM_CAPABILITY_UNSUPPORTED");
});

test("fails closed for contradictory declarations and caller-controlled attestation", () => {
  const contradictory = negotiateRepositoryCapabilityV1(
    makeDeclaration({ capability: "hardened", enumerationMode: "path-based" }),
    requirement("hardened"),
    "read-regular-file",
  );
  assertFailure(contradictory, "REPOSITORY_DECLARATION_CONTRADICTORY");

  const callerClaim = negotiateRepositoryCapabilityV1(
    makeDeclaration({ capability: "hardened", attestedBy: "caller" }),
    requirement("hardened"),
    "read-regular-file",
  );
  assertFailure(callerClaim, "REPOSITORY_DECLARATION_CONTRADICTORY");
});

test("fails closed for missing identity metadata and unsupported operations", () => {
  const missingIdentity = negotiateRepositoryCapabilityV1(
    makeDeclaration({ identityMetadata: mandatoryIdentityMetadata.slice(0, -1) }),
    requirement("portable"),
    "read-regular-file",
  );
  assertFailure(missingIdentity, "REPOSITORY_IDENTITY_METADATA_UNAVAILABLE");

  const unsupportedOperation = negotiateRepositoryCapabilityV1(
    makeDeclaration({ supportedOperations: ["inspect-path"] }),
    requirement("portable"),
    "read-regular-file",
  );
  assertFailure(unsupportedOperation, "REPOSITORY_OPERATION_UNSUPPORTED");
});

test("distinguishes relevant unsupported reasons from ordinary insufficiency", () => {
  const hardenedUnavailable = negotiateRepositoryCapabilityV1(
    makeDeclaration({
      unsupportedReasons: [
        {
          code: "HARDENED_CAPABILITY_UNAVAILABLE",
          message: "Hardened primitives are unavailable.",
        },
      ],
    }),
    requirement("hardened"),
    "read-regular-file",
  );
  assertFailure(hardenedUnavailable, "HARDENED_CAPABILITY_UNAVAILABLE");

  const unsupportedPlatformReason = negotiateRepositoryCapabilityV1(
    makeDeclaration({
      unsupportedReasons: [
        {
          code: "PLATFORM_CAPABILITY_UNSUPPORTED",
          operation: "read-regular-file",
          message: "This operation is unsupported on the evidenced platform.",
        },
      ],
    }),
    requirement("portable"),
    "read-regular-file",
  );
  assertFailure(unsupportedPlatformReason, "PLATFORM_CAPABILITY_UNSUPPORTED");
});

test("produces deterministic capability failures without partial payloads", () => {
  const declaration = makeDeclaration({ verificationStatus: "untested" });
  const first = negotiateRepositoryCapabilityV1(
    declaration,
    requirement("portable"),
    "inspect-path",
  );
  const second = negotiateRepositoryCapabilityV1(
    declaration,
    requirement("portable"),
    "inspect-path",
  );
  assertFailure(first, "REPOSITORY_CAPABILITY_UNVERIFIED");
  assert.deepEqual(second, first);
});

test("sorts runtime diagnostics by accepted primary keys", () => {
  const diagnostics = Object.freeze([
    Object.freeze({
      version: 1,
      code: "SOURCE_MISSING",
      severity: "error",
      operation: "inspect-path",
      source: "knowledge/z.md",
      location: Object.freeze({ line: 2, column: 1 }),
      message: "Source is unavailable.",
    }),
    Object.freeze({
      version: 1,
      code: "DIGEST_MISMATCH",
      severity: "error",
      operation: "validate-source",
      source: "knowledge/a.md",
      location: Object.freeze({ line: 3, column: 1 }),
      message: "Source digest differs.",
    }),
    Object.freeze({
      version: 1,
      code: "SOURCE_MALFORMED",
      severity: "error",
      operation: "validate-source",
      source: "knowledge/a.md",
      location: Object.freeze({ line: 1, column: 1 }),
      message: "Source is malformed.",
    }),
  ]);

  const sorted = sortRuntimeDiagnosticsV1(diagnostics);
  assert.deepEqual(
    sorted.map(({ code }) => code),
    ["SOURCE_MALFORMED", "DIGEST_MISMATCH", "SOURCE_MISSING"],
  );
  assert.equal(Object.isFrozen(sorted), true);
  assert.equal(diagnostics[0].code, "SOURCE_MISSING");
  assert.deepEqual(sortRuntimeDiagnosticsV1(diagnostics), sorted);
});

test("canonically orders severity and operation ties independent of input order", () => {
  const common = Object.freeze({
    version: 1,
    code: "SOURCE_MISSING",
    source: "knowledge/same.md",
    location: Object.freeze({ line: 1, column: 1 }),
    message: "Source is unavailable.",
  });
  const error = Object.freeze({ ...common, severity: "error", operation: "inspect-path" });
  const warning = Object.freeze({ ...common, severity: "warning", operation: "inspect-path" });
  const read = Object.freeze({ ...common, severity: "error", operation: "read-regular-file" });

  const severityForward = sortRuntimeDiagnosticsV1([warning, error]);
  const severityReverse = sortRuntimeDiagnosticsV1([error, warning]);
  assert.deepEqual(severityForward, severityReverse);
  assert.deepEqual(severityForward.map(({ severity }) => severity), ["error", "warning"]);

  const operationForward = sortRuntimeDiagnosticsV1([read, error]);
  const operationReverse = sortRuntimeDiagnosticsV1([error, read]);
  assert.deepEqual(operationForward, operationReverse);
  assert.deepEqual(operationForward.map(({ operation }) => operation), [
    "inspect-path",
    "read-regular-file",
  ]);
});

test("defines missing optional-field order and equality for equivalent diagnostics", () => {
  const base = Object.freeze({
    version: 1,
    code: "SOURCE_MISSING",
    severity: "error",
    operation: "inspect-path",
    message: "Source is unavailable.",
  });
  const withSource = Object.freeze({ ...base, source: "knowledge/a.md" });
  const withLocation = Object.freeze({ ...base, location: Object.freeze({ line: 1 }) });
  const identical = Object.freeze({ ...base });

  assert.equal(compareRuntimeDiagnosticsV1(base, withSource), -1);
  assert.equal(compareRuntimeDiagnosticsV1(base, withLocation), -1);
  assert.equal(compareRuntimeDiagnosticsV1(base, identical), 0);
  assert.deepEqual(sortRuntimeDiagnosticsV1([withSource, base]), [base, withSource]);
  assert.deepEqual(sortRuntimeDiagnosticsV1([withLocation, base]), [base, withLocation]);
});

test("uses safe redacted diagnostic fixture values", () => {
  const failure = negotiateRepositoryCapabilityV1(
    makeDeclaration({ capability: "portable" }),
    requirement("hardened"),
    "read-regular-file",
  );
  assert.equal(failure.ok, false);

  for (const diagnostic of failure.error.diagnostics) {
    assert.equal(Object.hasOwn(diagnostic, "nativeError"), false);
    assert.equal(Object.hasOwn(diagnostic, "credential"), false);
    assert.doesNotMatch(diagnostic.message, /(?:^|\s)(?:\/|[A-Za-z]:\\)/u);
  }
});
