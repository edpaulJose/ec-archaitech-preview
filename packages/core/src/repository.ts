import type {
  RepositoryAccessRequirementV1,
  RepositoryCapabilityEvidenceV1,
  RepositoryReaderCapabilityDeclarationV1,
} from "./capability.js";
import type { RepositoryRelativePathV1, RuntimeDiagnosticV1 } from "./diagnostic.js";
import type { DigestV1, IdentityV1, RevisionV1 } from "./identity.js";
import type { ResultV1 } from "./result.js";

export type CanonicalRepositoryRootPathV1 = IdentityV1<"canonical-repository-root-path">;
export type StableDeviceOrVolumeIdentityV1 = IdentityV1<"device-or-volume">;
export type StableFilesystemObjectIdentityV1 = IdentityV1<"filesystem-object">;
export type RepositoryAdapterCapabilityTagV1 = IdentityV1<"repository-adapter-capability-tag">;
export type ProjectConfigArtifactIdV1 = IdentityV1<"project-config-artifact">;
export type ProjectConfigRevisionV1 = RevisionV1<"project-config-artifact">;
export type ProjectConfigDigestV1 = DigestV1<"project-config-exact-bytes">;
export type AuthorizationSetDigestV1 = DigestV1<"authorized-root-set">;
export type SourceSnapshotIdV1 = IdentityV1<"source-snapshot">;
export type RepositoryRevisionV1 = IdentityV1<"repository-revision">;
export type SourceContentDigestV1 = DigestV1<"source-exact-bytes">;

export interface RepositoryRootIdentityV1 {
  readonly version: 1;
  readonly canonicalPath: CanonicalRepositoryRootPathV1;
  readonly kind: "directory";
  readonly deviceOrVolume: StableDeviceOrVolumeIdentityV1;
  readonly directoryIdentity: StableFilesystemObjectIdentityV1;
  readonly adapterCapabilityTag: RepositoryAdapterCapabilityTagV1;
}

export interface ProjectConfigIdentityV1 {
  readonly id: ProjectConfigArtifactIdV1;
  readonly revision: ProjectConfigRevisionV1;
  readonly digest: ProjectConfigDigestV1;
}

type SourceSnapshotVersionIdentityV1 =
  | Readonly<{
      readonly repositoryRevision: RepositoryRevisionV1;
      readonly exactByteDigest?: SourceContentDigestV1;
    }>
  | Readonly<{
      readonly repositoryRevision?: RepositoryRevisionV1;
      readonly exactByteDigest: SourceContentDigestV1;
    }>;

export type SourceSnapshotEntryV1 = Readonly<{
  readonly source: RepositoryRelativePathV1;
}> &
  SourceSnapshotVersionIdentityV1;

/** Entries are a deterministic source-path-sorted mapping, not an ambient Git lookup. */
export interface SourceSnapshotV1 {
  readonly version: 1;
  readonly id: SourceSnapshotIdV1;
  readonly entries: readonly SourceSnapshotEntryV1[];
  readonly repositoryCapabilityEvidence: RepositoryCapabilityEvidenceV1;
}

export interface ProjectOperationContext {
  readonly version: 1;
  readonly project: ProjectConfigIdentityV1;
  readonly repositoryRoot: RepositoryRootIdentityV1;
  readonly knowledgeRoot: RepositoryRelativePathV1;
  readonly contextRoot: RepositoryRelativePathV1;
  readonly sourceSnapshot: SourceSnapshotV1;
  readonly authorizationSetDigest: AuthorizationSetDigestV1;
}

export interface RepositoryObjectIdentityV1 {
  readonly version: 1;
  readonly deviceOrVolume: StableDeviceOrVolumeIdentityV1;
  readonly objectIdentity: StableFilesystemObjectIdentityV1;
  readonly linkCount: number;
}

export type RepositoryPathKindV1 = "regular-file" | "directory" | "missing" | "special";

export interface RepositoryPathInspectionV1 {
  readonly version: 1;
  readonly path: RepositoryRelativePathV1;
  readonly kind: RepositoryPathKindV1;
  readonly identity?: RepositoryObjectIdentityV1;
}

export interface RepositoryRegularFileV1 {
  readonly version: 1;
  readonly path: RepositoryRelativePathV1;
  readonly identity: RepositoryObjectIdentityV1;
  readonly bytes: readonly number[];
  readonly digest: SourceContentDigestV1;
}

export interface RepositoryDirectoryEntryV1 {
  readonly name: string;
  readonly path: RepositoryRelativePathV1;
  readonly kind: Exclude<RepositoryPathKindV1, "missing">;
  readonly identity: RepositoryObjectIdentityV1;
}

export interface RepositoryDirectoryListingV1 {
  readonly version: 1;
  readonly path: RepositoryRelativePathV1;
  readonly identity: RepositoryObjectIdentityV1;
  /** Ordered lexically by validated entry name. */
  readonly entries: readonly RepositoryDirectoryEntryV1[];
}

export interface RepositoryOperationFailureV1 {
  readonly version: 1;
  readonly code:
    | "HARDENED_CAPABILITY_UNAVAILABLE"
    | "INVALID_UTF8"
    | "PATH_ESCAPE"
    | "PERMISSION_DENIED"
    | "PLATFORM_CAPABILITY_UNSUPPORTED"
    | "REPOSITORY_CAPABILITY_UNMET"
    | "REPOSITORY_CAPABILITY_UNVERIFIED"
    | "REPOSITORY_DECLARATION_CONTRADICTORY"
    | "REPOSITORY_IDENTITY_METADATA_UNAVAILABLE"
    | "REPOSITORY_OPERATION_UNSUPPORTED"
    | "ROOT_IDENTITY_CHANGED"
    | "ROOT_IDENTITY_UNAVAILABLE"
    | "SOURCE_MISSING"
    | "SPECIAL_FILE"
    | "UNAUTHORIZED_ROOT"
    | "UNSUPPORTED_SOURCE_TYPE";
  readonly diagnostics: readonly RuntimeDiagnosticV1[];
}

export type RepositoryOperationResultV1<Value> = ResultV1<Value, RepositoryOperationFailureV1>;

export interface RepositoryReader {
  readonly capabilityDeclaration: RepositoryReaderCapabilityDeclarationV1;
  readonly inspectPath: (
    context: ProjectOperationContext,
    path: RepositoryRelativePathV1,
    requirement: RepositoryAccessRequirementV1,
  ) => Promise<RepositoryOperationResultV1<RepositoryPathInspectionV1>>;
  readonly listDirectory: (
    context: ProjectOperationContext,
    path: RepositoryRelativePathV1,
    requirement: RepositoryAccessRequirementV1,
  ) => Promise<RepositoryOperationResultV1<RepositoryDirectoryListingV1>>;
  readonly readRegularFile: (
    context: ProjectOperationContext,
    path: RepositoryRelativePathV1,
    requirement: RepositoryAccessRequirementV1,
  ) => Promise<RepositoryOperationResultV1<RepositoryRegularFileV1>>;
}
