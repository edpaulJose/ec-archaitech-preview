declare const identityBrand: unique symbol;
declare const digestBrand: unique symbol;
declare const revisionBrand: unique symbol;

/** A nominal string identity. Values are validated by their owning boundary. */
export type IdentityV1<Kind extends string> = string & {
  readonly [identityBrand]: Kind;
};

/** A lowercase SHA-256 digest whose evidence kind cannot be substituted. */
export type DigestV1<Kind extends string> = string & {
  readonly [digestBrand]: Kind;
};

/** A positive revision number whose subject kind cannot be substituted. */
export type RevisionV1<Kind extends string> = number & {
  readonly [revisionBrand]: Kind;
};

export type ArchitectureIdV1 = IdentityV1<"architecture">;
export type GovernanceManifestIdV1 = IdentityV1<"governance-manifest">;
export type SelectionPolicyIdV1 = IdentityV1<"selection-policy">;
export type ContextManifestIdV1 = IdentityV1<"context-manifest">;

export type ArchitectureRevisionV1 = RevisionV1<"architecture">;
export type GovernanceManifestRevisionV1 = RevisionV1<"governance-manifest">;
export type SelectionPolicyRevisionV1 = RevisionV1<"selection-policy">;
export type ContextManifestRevisionV1 = RevisionV1<"context-manifest">;

export type ArchitectureDocumentDigestV1 = DigestV1<"architecture-document">;
export type GovernanceManifestDigestV1 = DigestV1<"governance-manifest">;
export type SelectionPolicyDocumentDigestV1 = DigestV1<"selection-policy-document">;
export type ContextManifestDocumentDigestV1 = DigestV1<"context-manifest-document">;

export interface ArchitectureIdentityV1 {
  readonly id: ArchitectureIdV1;
  readonly revision: ArchitectureRevisionV1;
  readonly digest: ArchitectureDocumentDigestV1;
}

export interface GovernanceManifestIdentityV1 {
  readonly id: GovernanceManifestIdV1;
  readonly revision: GovernanceManifestRevisionV1;
  readonly digest: GovernanceManifestDigestV1;
}

export interface SelectionPolicyIdentityV1 {
  readonly id: SelectionPolicyIdV1;
  readonly revision: SelectionPolicyRevisionV1;
  readonly digest: SelectionPolicyDocumentDigestV1;
}

export interface ContextManifestIdentityV1 {
  readonly id: ContextManifestIdV1;
  readonly revision: ContextManifestRevisionV1;
  readonly digest: ContextManifestDocumentDigestV1;
}
