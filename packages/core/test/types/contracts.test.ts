import type {
  ArchitectureIdentityV1,
  ArchitectureDocumentDigestV1,
  ArchitectureIdV1,
  ArchitectureRevisionV1,
  ContextManifestIdentityV1,
  GovernanceManifestIdentityV1,
  ProjectOperationContext,
  RepositoryAccessRequirementV1,
  RepositoryReaderCapabilityDeclarationV1,
  RepositoryOperationFailureV1,
  RepositoryOperationResultV1,
  RepositoryReader,
  RepositoryRelativePathV1,
  RepositorySecurityCapabilityV1,
  ResultV1,
  RuntimeDiagnosticV1,
  SelectionPolicyIdentityV1,
} from "../../src/index.js";

declare const context: ProjectOperationContext;
declare const path: RepositoryRelativePathV1;
declare const requirement: RepositoryAccessRequirementV1;
declare const reader: RepositoryReader;
declare const capabilityDeclaration: RepositoryReaderCapabilityDeclarationV1;
declare const failure: RepositoryOperationFailureV1;
declare const architecture: ArchitectureIdentityV1;
declare const governance: GovernanceManifestIdentityV1;
declare const selectionPolicy: SelectionPolicyIdentityV1;
declare const contextManifest: ContextManifestIdentityV1;
declare const diagnostic: RuntimeDiagnosticV1;

reader.inspectPath(context, path, requirement);
reader.listDirectory(context, path, requirement);
reader.readRegularFile(context, path, requirement);

// @ts-expect-error Context-bound operations cannot omit the project context.
reader.readRegularFile(path, requirement);
// @ts-expect-error Project contexts are immutable.
context.knowledgeRoot = path;
// @ts-expect-error Reader ports are readonly.
reader.readRegularFile = reader.readRegularFile;

const capability: RepositorySecurityCapabilityV1 = "portable";
void capability;
const elevatedRequirement: RepositoryAccessRequirementV1 = {
  version: 1,
  minimumSecurityCapability: "hardened",
  // @ts-expect-error Callers cannot self-attest or declare adapter capability.
  maximumSecurityCapability: "hardened",
};
void elevatedRequirement;

const callerAttestation: RepositoryReaderCapabilityDeclarationV1 = {
  ...capabilityDeclaration,
  // @ts-expect-error A caller literal cannot identify itself as the adapter attestor.
  attestedBy: "caller",
};
void callerAttestation;

const success: ResultV1<string, RepositoryOperationFailureV1> = {
  ok: true,
  value: "complete",
};
const failed: ResultV1<string, RepositoryOperationFailureV1> = {
  ok: false,
  error: failure,
};
void success;
void failed;

// @ts-expect-error Failure cannot contain a partial success payload.
const hybrid: RepositoryOperationResultV1<string> = {
  ok: false,
  error: failure,
  value: "partial",
};
void hybrid;

function narrow(result: ResultV1<string, RepositoryOperationFailureV1>): string {
  if (result.ok) return result.value;
  return result.error.code;
}
void narrow;

// @ts-expect-error Governance identity is not an architecture identity.
const badArchitecture: ArchitectureIdentityV1 = governance;
// @ts-expect-error Selection-policy identity is not a context-manifest identity.
const badManifest: ContextManifestIdentityV1 = selectionPolicy;
// @ts-expect-error Context-manifest identity is not a governance identity.
const badGovernance: GovernanceManifestIdentityV1 = contextManifest;
void badArchitecture;
void badManifest;
void badGovernance;

const correctArchitecture: ArchitectureIdentityV1 = {
  id: "M02-ARCH" as ArchitectureIdV1,
  revision: 4 as ArchitectureRevisionV1,
  digest: "accepted-digest" as ArchitectureDocumentDigestV1,
};
void correctArchitecture;

// @ts-expect-error Runtime diagnostics are not M01 validation diagnostics.
const validationDiagnostic: {
  readonly code: string;
  readonly message: string;
  readonly source: string;
  readonly instancePath: string;
  readonly schemaPath: string;
} = diagnostic;
void validationDiagnostic;

// @ts-expect-error A source snapshot requires the mandatory root identity through its context.
const contextWithoutRoot: ProjectOperationContext = {
  version: 1,
  project: context.project,
  knowledgeRoot: context.knowledgeRoot,
  contextRoot: context.contextRoot,
  sourceSnapshot: context.sourceSnapshot,
  authorizationSetDigest: context.authorizationSetDigest,
};
void contextWithoutRoot;
