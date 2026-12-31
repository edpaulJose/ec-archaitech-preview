import { Ajv2020 } from "ajv/dist/2020.js";
import formatsModule from "ajv-formats";
import { parseDocument } from "yaml";

import type { AnySchemaObject, ErrorObject, ValidateFunction } from "ajv";
import type { FormatsPlugin } from "ajv-formats";

const addFormats = formatsModule as unknown as FormatsPlugin;

export type DocumentFormat = "json" | "markdown" | "yaml";

export interface Diagnostic {
  readonly code: string;
  readonly message: string;
  readonly source: string;
  readonly instancePath: string;
  readonly schemaPath: string;
  readonly schemaId?: string;
}

export interface ValidationInput {
  readonly source: string;
  readonly format: DocumentFormat;
  readonly text: string;
  readonly schemaId?: string;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly data?: unknown;
  readonly body?: string;
}

export interface RegistryResult {
  readonly validator?: FoundationValidator;
  readonly diagnostics: readonly Diagnostic[];
}

const validationCodeByKeyword: Readonly<Record<string, string>> = {
  additionalProperties: "VALIDATION_ADDITIONAL_PROPERTY",
  const: "VALIDATION_CONST",
  enum: "VALIDATION_ENUM",
  format: "VALIDATION_FORMAT",
  minItems: "VALIDATION_MIN_ITEMS",
  minLength: "VALIDATION_MIN_LENGTH",
  pattern: "VALIDATION_PATTERN",
  required: "VALIDATION_REQUIRED",
  type: "VALIDATION_TYPE",
  uniqueItems: "VALIDATION_UNIQUE_ITEMS",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareDiagnostics(left: Diagnostic, right: Diagnostic): number {
  return (
    left.source.localeCompare(right.source) ||
    left.code.localeCompare(right.code) ||
    left.instancePath.localeCompare(right.instancePath) ||
    left.schemaPath.localeCompare(right.schemaPath) ||
    left.message.localeCompare(right.message)
  );
}

function sorted(diagnostics: readonly Diagnostic[]): readonly Diagnostic[] {
  return [...diagnostics].sort(compareDiagnostics);
}

function diagnostic(
  code: string,
  message: string,
  source: string,
  schemaId?: string,
  instancePath = "",
  schemaPath = "",
): Diagnostic {
  return {
    code,
    message,
    source,
    instancePath,
    schemaPath,
    ...(schemaId === undefined ? {} : { schemaId }),
  };
}

function schemaCompilationCode(message: string): string {
  return message.includes("can't resolve reference") ||
    message.includes("no schema with key or ref")
    ? "UNRESOLVED_SCHEMA_REFERENCE"
    : "SCHEMA_COMPILATION_ERROR";
}

function errorToDiagnostic(
  error: ErrorObject,
  source: string,
  schemaId: string,
): Diagnostic {
  const code =
    validationCodeByKeyword[error.keyword] ??
    `VALIDATION_${error.keyword.replaceAll(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;

  return diagnostic(
    code,
    error.message ?? "Schema validation failed",
    source,
    schemaId,
    error.instancePath,
    error.schemaPath,
  );
}

function yamlParseResult(
  input: ValidationInput,
  text: string,
  errorCode: "MARKDOWN_FRONTMATTER_PARSE_ERROR" | "YAML_PARSE_ERROR",
): ValidationResult {
  const document = parseDocument(text, {
    prettyErrors: false,
    strict: true,
    uniqueKeys: true,
  });

  if (document.errors.length > 0) {
    return {
      valid: false,
      diagnostics: sorted(
        document.errors.map((error) =>
          diagnostic(errorCode, error.message, input.source),
        ),
      ),
    };
  }

  return { valid: true, diagnostics: [], data: document.toJS() };
}

function parse(input: ValidationInput): ValidationResult {
  if (input.format === "json") {
    try {
      return { valid: true, diagnostics: [], data: JSON.parse(input.text) };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid JSON";
      return {
        valid: false,
        diagnostics: [diagnostic("JSON_PARSE_ERROR", message, input.source)],
      };
    }
  }

  if (input.format === "markdown") {
    const normalized = input.text.replaceAll("\r\n", "\n");
    const lines = normalized.split("\n");
    if (lines[0]?.trim() !== "---") {
      return {
        valid: false,
        diagnostics: [
          diagnostic(
            "MARKDOWN_FRONTMATTER_MISSING",
            "Markdown document must begin with YAML frontmatter",
            input.source,
          ),
        ],
      };
    }

    const closingIndex = lines.findIndex(
      (line, index) => index > 0 && line.trim() === "---",
    );
    if (closingIndex < 0) {
      return {
        valid: false,
        diagnostics: [
          diagnostic(
            "MARKDOWN_FRONTMATTER_UNTERMINATED",
            "Markdown YAML frontmatter has no closing delimiter",
            input.source,
          ),
        ],
      };
    }

    const frontmatter = yamlParseResult(
      input,
      lines.slice(1, closingIndex).join("\n"),
      "MARKDOWN_FRONTMATTER_PARSE_ERROR",
    );
    return frontmatter.valid
      ? {
          ...frontmatter,
          body: lines.slice(closingIndex + 1).join("\n"),
        }
      : frontmatter;
  }

  return yamlParseResult(input, input.text, "YAML_PARSE_ERROR");
}

function markdownSectionDiagnostics(
  input: ValidationInput,
  validate: ValidateFunction,
  body: string | undefined,
  schemaId: string,
): readonly Diagnostic[] {
  if (input.format !== "markdown") {
    return [];
  }

  const schema = isRecord(validate.schema) ? validate.schema : {};
  const configuredSections = schema["x-aidf-required-sections"];
  if (!Array.isArray(configuredSections)) {
    return [];
  }

  const headings = new Set(
    [...(body ?? "").matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)].map(
      (match) => match[1]?.trim().toLocaleLowerCase() ?? "",
    ),
  );

  return sorted(
    configuredSections
      .filter((section): section is string => typeof section === "string")
      .filter((section) => !headings.has(section.toLocaleLowerCase()))
      .map((section) =>
        diagnostic(
          "MARKDOWN_SECTION_MISSING",
          `Markdown document must include a ${section} heading`,
          input.source,
          schemaId,
          "",
          "/x-aidf-required-sections",
        ),
      ),
  );
}

function withBody(
  result: Omit<ValidationResult, "body">,
  body: string | undefined,
): ValidationResult {
  return body === undefined ? result : { ...result, body };
}

function invalidWithBody(
  data: unknown,
  diagnostics: readonly Diagnostic[],
  body: string | undefined,
): ValidationResult {
  return withBody({ valid: false, data, diagnostics }, body);
}

function validWithBody(data: unknown, body: string | undefined): ValidationResult {
  return withBody({ valid: true, diagnostics: [], data }, body);
}

export function createFoundationValidator(
  schemas: readonly AnySchemaObject[],
): RegistryResult {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    validateFormats: true,
  });
  addFormats(ajv, { mode: "full" });
  ajv.addKeyword("x-aidf-required-sections");

  try {
    for (const schema of schemas) {
      ajv.addSchema(schema);
    }

    for (const schema of schemas) {
      const schemaId = typeof schema.$id === "string" ? schema.$id : undefined;
      if (schemaId === undefined) {
        return {
          diagnostics: [
            diagnostic(
              "SCHEMA_ID_MISSING",
              "Every registered schema must declare $id",
              "schema-registry",
            ),
          ],
        };
      }
      ajv.getSchema(schemaId);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Schema compilation failed";
    return {
      diagnostics: [
        diagnostic(
          schemaCompilationCode(message),
          message,
          "schema-registry",
        ),
      ],
    };
  }

  return { validator: new FoundationValidator(ajv), diagnostics: [] };
}

export class FoundationValidator {
  readonly #ajv: Ajv2020;

  constructor(ajv: Ajv2020) {
    this.#ajv = ajv;
  }

  validate(input: ValidationInput): ValidationResult {
    const parsed = parse(input);
    if (!parsed.valid) {
      return parsed;
    }

    const data = parsed.data;
    const declaredSchemaId = isRecord(data) ? data.schemaId : undefined;
    const schemaId = input.schemaId ?? declaredSchemaId;

    if (typeof schemaId !== "string" || schemaId.length === 0) {
      return invalidWithBody(
        data,
        [
          diagnostic(
            "MISSING_SCHEMA_ID",
            "Document must declare schemaId or validation must provide one",
            input.source,
          ),
        ],
        parsed.body,
      );
    }

    if (
      input.schemaId !== undefined &&
      declaredSchemaId !== undefined &&
      declaredSchemaId !== input.schemaId
    ) {
      return invalidWithBody(
        data,
        [
          diagnostic(
            "SCHEMA_ID_MISMATCH",
            "Declared schemaId does not match the requested schema",
            input.source,
            input.schemaId,
          ),
        ],
        parsed.body,
      );
    }

    if (typeof declaredSchemaId === "string" && isRecord(data)) {
      if (!("schemaVersion" in data)) {
        return invalidWithBody(
          data,
          [
            diagnostic(
              "MISSING_SCHEMA_VERSION",
              "Artifact must declare schemaVersion",
              input.source,
              schemaId,
            ),
          ],
          parsed.body,
        );
      }
      if (data.schemaVersion !== 1) {
        return invalidWithBody(
          data,
          [
            diagnostic(
              "UNSUPPORTED_SCHEMA_VERSION",
              "Only schemaVersion 1 is supported",
              input.source,
              schemaId,
            ),
          ],
          parsed.body,
        );
      }
    }

    let validate: ValidateFunction | undefined;
    try {
      validate = this.#ajv.getSchema(schemaId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Schema compilation failed";
      return invalidWithBody(
        data,
        [
          diagnostic(
            schemaCompilationCode(message),
            message,
            input.source,
            schemaId,
          ),
        ],
        parsed.body,
      );
    }

    if (validate === undefined) {
      return invalidWithBody(
        data,
        [
          diagnostic(
            "UNKNOWN_SCHEMA_ID",
            `No local schema is registered for ${schemaId}`,
            input.source,
            schemaId,
          ),
        ],
        parsed.body,
      );
    }

    if (validate(data)) {
      const sectionDiagnostics = markdownSectionDiagnostics(
        input,
        validate,
        parsed.body,
        schemaId,
      );
      return sectionDiagnostics.length === 0
        ? validWithBody(data, parsed.body)
        : invalidWithBody(data, sectionDiagnostics, parsed.body);
    }

    return invalidWithBody(
      data,
      sorted(
        (validate.errors ?? []).map((error) =>
          errorToDiagnostic(error, input.source, schemaId),
        ),
      ),
      parsed.body,
    );
  }
}
