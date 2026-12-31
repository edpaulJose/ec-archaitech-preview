import { sortRuntimeDiagnosticsV1 } from "./diagnostic.js";

import type { RuntimeDiagnosticV1 } from "./diagnostic.js";
import type { IdentityV1 } from "./identity.js";
import type { ResultV1 } from "./result.js";

export type RepositorySecurityCapabilityV1 = "portable" | "hardened";

export type RepositoryReaderOperationV1 =
  | "inspect-path"
  | "list-directory"
  | "read-regular-file";

export type RepositoryIdentityMetadataV1 =
  | "canonical-real-path"
  | "device-or-volume"
  | "directory-file-identity"
  | "file-identity"
  | "link-count";

export type RepositoryEnumerationModeV1 =
  | "path-based"
  | "opened-directory-relative"
  | "immutable-snapshot";

export type RepositoryPlatformVerificationStatusV1 =
  | "supported"
  | "tested"
  | "untested"
  | "unsupported";

export type RepositoryAdapterIdV1 = IdentityV1<"repository-adapter">;
export type RepositoryCapabilityEvidenceIdV1 = IdentityV1<"repository-capability-evidence">;

export interface RepositoryCapabilityEvidenceV1 {
  readonly version: 1;
  readonly id: RepositoryCapabilityEvidenceIdV1;
  readonly platform: string;
  readonly architecture: string;
  readonly runtime: Readonly<{
    readonly name: "node";
    readonly version: string;
  }>;
  readonly filesystem: string;
  readonly verificationStatus: RepositoryPlatformVerificationStatusV1;
  readonly enumerationMode: RepositoryEnumerationModeV1;
  readonly trustBoundary: string;
}

export interface RepositoryUnsupportedCapabilityReasonV1 {
  readonly code:
    | "HARDENED_CAPABILITY_UNAVAILABLE"
    | "IDENTITY_METADATA_UNAVAILABLE"
    | "PLATFORM_CAPABILITY_UNSUPPORTED";
  readonly operation?: RepositoryReaderOperationV1;
  readonly message: string;
}

/** Immutable adapter-owned declaration. Callers cannot declare capabilities here. */
export interface RepositoryReaderCapabilityDeclarationV1 {
  readonly version: 1;
  readonly attestedBy: "adapter";
  readonly adapterId: RepositoryAdapterIdV1;
  readonly adapterVersion: string;
  readonly maximumSecurityCapability: RepositorySecurityCapabilityV1;
  readonly supportedOperations: readonly RepositoryReaderOperationV1[];
  readonly identityMetadata: readonly RepositoryIdentityMetadataV1[];
  readonly evidence: RepositoryCapabilityEvidenceV1;
  readonly unsupportedReasons: readonly RepositoryUnsupportedCapabilityReasonV1[];
}

/** Caller-owned minimum; it contains no field that can elevate an adapter. */
export interface RepositoryAccessRequirementV1 {
  readonly version: 1;
  readonly minimumSecurityCapability: RepositorySecurityCapabilityV1;
}

export interface RepositoryCapabilitySelectionV1 {
  readonly version: 1;
  readonly selectedCapability: RepositorySecurityCapabilityV1;
  readonly declaration: RepositoryReaderCapabilityDeclarationV1;
  readonly requirement: RepositoryAccessRequirementV1;
}

export interface RepositoryCapabilityFailureV1 {
  readonly version: 1;
  readonly code:
    | "HARDENED_CAPABILITY_UNAVAILABLE"
    | "PLATFORM_CAPABILITY_UNSUPPORTED"
    | "REPOSITORY_CAPABILITY_UNMET"
    | "REPOSITORY_CAPABILITY_UNVERIFIED"
    | "REPOSITORY_DECLARATION_CONTRADICTORY"
    | "REPOSITORY_IDENTITY_METADATA_UNAVAILABLE"
    | "REPOSITORY_OPERATION_UNSUPPORTED";
  readonly requiredCapability: RepositorySecurityCapabilityV1;
  readonly availableCapability: RepositorySecurityCapabilityV1;
  readonly operation: RepositoryReaderOperationV1;
  readonly diagnostics: readonly RuntimeDiagnosticV1[];
}

export type RepositoryCapabilityNegotiationResultV1 = ResultV1<
  RepositoryCapabilitySelectionV1,
  RepositoryCapabilityFailureV1
>;

const capabilityRank: Readonly<Record<RepositorySecurityCapabilityV1, number>> =
  Object.freeze({ portable: 0, hardened: 1 });

const requiredIdentityMetadata: readonly RepositoryIdentityMetadataV1[] = Object.freeze([
  "canonical-real-path",
  "device-or-volume",
  "directory-file-identity",
  "file-identity",
  "link-count",
]);

const capabilityFailureMessage: Readonly<Record<RepositoryCapabilityFailureV1["code"], string>> =
  Object.freeze({
    HARDENED_CAPABILITY_UNAVAILABLE:
      "The repository adapter cannot provide the required hardened capability.",
    PLATFORM_CAPABILITY_UNSUPPORTED:
      "The repository adapter capability is unsupported on the evidenced platform.",
    REPOSITORY_CAPABILITY_UNMET:
      "The repository adapter does not meet the required security capability.",
    REPOSITORY_CAPABILITY_UNVERIFIED:
      "The repository adapter capability has no accepted verification evidence.",
    REPOSITORY_DECLARATION_CONTRADICTORY:
      "The repository adapter capability declaration contains contradictory evidence.",
    REPOSITORY_IDENTITY_METADATA_UNAVAILABLE:
      "The repository adapter lacks mandatory identity metadata.",
    REPOSITORY_OPERATION_UNSUPPORTED:
      "The repository adapter does not support the requested operation.",
  });

export function compareRepositorySecurityCapabilitiesV1(
  left: RepositorySecurityCapabilityV1,
  right: RepositorySecurityCapabilityV1,
): number {
  return capabilityRank[left] - capabilityRank[right];
}

export function repositoryCapabilitySatisfiesV1(
  available: RepositorySecurityCapabilityV1,
  required: RepositorySecurityCapabilityV1,
): boolean {
  return compareRepositorySecurityCapabilitiesV1(available, required) >= 0;
}

function capabilityFailure(
  code: RepositoryCapabilityFailureV1["code"],
  declaration: RepositoryReaderCapabilityDeclarationV1,
  requirement: RepositoryAccessRequirementV1,
  operation: RepositoryReaderOperationV1,
): RepositoryCapabilityNegotiationResultV1 {
  return {
    ok: false,
    error: {
      version: 1,
      code,
      requiredCapability: requirement.minimumSecurityCapability,
      availableCapability: declaration.maximumSecurityCapability,
      operation,
      diagnostics: sortRuntimeDiagnosticsV1([
        {
          version: 1,
          code,
          severity: "error",
          operation: "negotiate-capability",
          message: capabilityFailureMessage[code],
        },
      ]),
    },
  };
}

function appliesToOperation(
  reason: RepositoryUnsupportedCapabilityReasonV1,
  operation: RepositoryReaderOperationV1,
): boolean {
  return reason.operation === undefined || reason.operation === operation;
}

function hasReason(
  declaration: RepositoryReaderCapabilityDeclarationV1,
  operation: RepositoryReaderOperationV1,
  code: RepositoryUnsupportedCapabilityReasonV1["code"],
): boolean {
  return declaration.unsupportedReasons.some(
    (reason) => reason.code === code && appliesToOperation(reason, operation),
  );
}

function hasNonEmptyEvidence(declaration: RepositoryReaderCapabilityDeclarationV1): boolean {
  const { evidence } = declaration;
  return (
    declaration.attestedBy === "adapter" &&
    declaration.adapterId.length > 0 &&
    declaration.adapterVersion.length > 0 &&
    evidence.id.length > 0 &&
    evidence.platform.length > 0 &&
    evidence.architecture.length > 0 &&
    evidence.runtime.version.length > 0 &&
    evidence.filesystem.length > 0 &&
    evidence.trustBoundary.length > 0
  );
}

/**
 * Pure contract negotiation over an adapter declaration. This validates
 * internal evidence consistency but cannot authenticate who produced the
 * declaration and performs no platform or filesystem probing.
 */
export function negotiateRepositoryCapabilityV1(
  declaration: RepositoryReaderCapabilityDeclarationV1,
  requirement: RepositoryAccessRequirementV1,
  operation: RepositoryReaderOperationV1,
): RepositoryCapabilityNegotiationResultV1 {
  if (!hasNonEmptyEvidence(declaration)) {
    return capabilityFailure(
      "REPOSITORY_DECLARATION_CONTRADICTORY",
      declaration,
      requirement,
      operation,
    );
  }

  if (declaration.evidence.verificationStatus === "untested") {
    return capabilityFailure(
      "REPOSITORY_CAPABILITY_UNVERIFIED",
      declaration,
      requirement,
      operation,
    );
  }

  if (
    declaration.evidence.verificationStatus === "unsupported" ||
    hasReason(declaration, operation, "PLATFORM_CAPABILITY_UNSUPPORTED")
  ) {
    return capabilityFailure(
      "PLATFORM_CAPABILITY_UNSUPPORTED",
      declaration,
      requirement,
      operation,
    );
  }

  if (!declaration.supportedOperations.includes(operation)) {
    return capabilityFailure(
      "REPOSITORY_OPERATION_UNSUPPORTED",
      declaration,
      requirement,
      operation,
    );
  }

  if (
    requiredIdentityMetadata.some(
      (metadata) => !declaration.identityMetadata.includes(metadata),
    ) ||
    hasReason(declaration, operation, "IDENTITY_METADATA_UNAVAILABLE")
  ) {
    return capabilityFailure(
      "REPOSITORY_IDENTITY_METADATA_UNAVAILABLE",
      declaration,
      requirement,
      operation,
    );
  }

  if (
    (declaration.maximumSecurityCapability === "hardened" &&
      declaration.evidence.enumerationMode === "path-based") ||
    (declaration.maximumSecurityCapability === "hardened" &&
      hasReason(declaration, operation, "HARDENED_CAPABILITY_UNAVAILABLE"))
  ) {
    return capabilityFailure(
      "REPOSITORY_DECLARATION_CONTRADICTORY",
      declaration,
      requirement,
      operation,
    );
  }

  if (
    requirement.minimumSecurityCapability === "hardened" &&
    hasReason(declaration, operation, "HARDENED_CAPABILITY_UNAVAILABLE")
  ) {
    return capabilityFailure(
      "HARDENED_CAPABILITY_UNAVAILABLE",
      declaration,
      requirement,
      operation,
    );
  }

  if (
    repositoryCapabilitySatisfiesV1(
      declaration.maximumSecurityCapability,
      requirement.minimumSecurityCapability,
    )
  ) {
    return {
      ok: true,
      value: {
        version: 1,
        selectedCapability: requirement.minimumSecurityCapability,
        declaration,
        requirement,
      },
    };
  }

  return capabilityFailure("REPOSITORY_CAPABILITY_UNMET", declaration, requirement, operation);
}
