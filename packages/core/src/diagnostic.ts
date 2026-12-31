import type { IdentityV1 } from "./identity.js";

export type RepositoryRelativePathV1 = IdentityV1<"repository-relative-path">;

export type RuntimeDiagnosticSeverityV1 = "error" | "warning" | "info";

export type RuntimeDiagnosticOperationV1 =
  | "create-project-context"
  | "inspect-path"
  | "list-directory"
  | "negotiate-capability"
  | "read-regular-file"
  | "validate-source";

export type RuntimeDiagnosticCodeV1 =
  | "BUDGET_EXCLUDED"
  | "CONTEXT_CONFLICT"
  | "DIGEST_MISMATCH"
  | "HARDENED_CAPABILITY_UNAVAILABLE"
  | "INVALID_UTF8"
  | "KNOWLEDGE_DISPUTED"
  | "KNOWLEDGE_STALE"
  | "PATH_ESCAPE"
  | "PERMISSION_DENIED"
  | "PLATFORM_CAPABILITY_UNSUPPORTED"
  | "REFERENCE_UNRESOLVED"
  | "REPOSITORY_CAPABILITY_UNVERIFIED"
  | "REPOSITORY_CAPABILITY_UNMET"
  | "REPOSITORY_DECLARATION_CONTRADICTORY"
  | "REPOSITORY_IDENTITY_METADATA_UNAVAILABLE"
  | "REPOSITORY_OPERATION_UNSUPPORTED"
  | "ROOT_IDENTITY_CHANGED"
  | "ROOT_IDENTITY_UNAVAILABLE"
  | "SCHEMA_INVALID"
  | "SOURCE_MALFORMED"
  | "SOURCE_MISSING"
  | "SPECIAL_FILE"
  | "UNAUTHORIZED_ROOT"
  | "UNSUPPORTED_SOURCE_TYPE";

export interface RuntimeDiagnosticLocationV1 {
  readonly line?: number;
  readonly column?: number;
  readonly byteOffset?: number;
}

/**
 * A redacted runtime diagnostic. `source`, when present, is repository-relative;
 * messages must not contain content, credentials, external absolute paths, or
 * raw platform error objects.
 */
export interface RuntimeDiagnosticV1 {
  readonly version: 1;
  readonly code: RuntimeDiagnosticCodeV1;
  readonly severity: RuntimeDiagnosticSeverityV1;
  readonly operation: RuntimeDiagnosticOperationV1;
  readonly source?: RepositoryRelativePathV1;
  readonly location?: RuntimeDiagnosticLocationV1;
  readonly message: string;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareOptionalNumber(left: number | undefined, right: number | undefined): number {
  if (left === right) return 0;
  if (left === undefined) return -1;
  if (right === undefined) return 1;
  return left - right;
}

function compareOptionalText(left: string | undefined, right: string | undefined): number {
  if (left === right) return 0;
  if (left === undefined) return -1;
  if (right === undefined) return 1;
  return compareText(left, right);
}

function compareLocations(
  left: RuntimeDiagnosticLocationV1 | undefined,
  right: RuntimeDiagnosticLocationV1 | undefined,
): number {
  if (left === right) return 0;
  if (left === undefined) return -1;
  if (right === undefined) return 1;
  return (
    compareOptionalNumber(left?.line, right?.line) ||
    compareOptionalNumber(left?.column, right?.column) ||
    compareOptionalNumber(left?.byteOffset, right?.byteOffset)
  );
}

/**
 * Total order preserving the accepted primary keys: source, structured
 * location, code, and message. Severity and operation resolve otherwise equal
 * diagnostics without relying on input order.
 */
export function compareRuntimeDiagnosticsV1(
  left: RuntimeDiagnosticV1,
  right: RuntimeDiagnosticV1,
): number {
  return (
    compareOptionalText(left.source, right.source) ||
    compareLocations(left.location, right.location) ||
    compareText(left.code, right.code) ||
    compareText(left.message, right.message) ||
    compareText(left.severity, right.severity) ||
    compareText(left.operation, right.operation)
  );
}

/** Returns a new frozen array and never mutates the caller's diagnostics. */
export function sortRuntimeDiagnosticsV1(
  diagnostics: readonly RuntimeDiagnosticV1[],
): readonly RuntimeDiagnosticV1[] {
  return Object.freeze([...diagnostics].sort(compareRuntimeDiagnosticsV1));
}
