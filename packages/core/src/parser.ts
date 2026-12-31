import Parser from "tree-sitter";
import javascript from "tree-sitter-javascript";
import grammars from "tree-sitter-typescript";

declare const crypto: {
  readonly subtle: {
    digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer>;
  };
};

declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean });
  decode(input?: Uint8Array): string;
}

export type ParserSourceTypeV1 = "javascript" | "jsx" | "typescript" | "tsx";
export type ParserStatusV1 = "PARSED" | "PARTIAL" | "UNSUPPORTED_LANGUAGE" | "PARSER_FAILURE";
export type ParserDiagnosticCodeV1 =
  | "EMPTY_INPUT"
  | "PARSER_ERROR"
  | "PARSER_INITIALIZATION_FAILED"
  | "PROJECT_IDENTITY_INVALID"
  | "INVALID_RELATIVE_PATH"
  | "UNSUPPORTED_LANGUAGE"
  | "MISSING_NODE";

export interface ParserDiagnosticV1 {
  readonly code: ParserDiagnosticCodeV1;
  readonly message: string;
  readonly path: string;
  readonly start?: ParserPointV1;
  readonly end?: ParserPointV1;
}

export interface ParserPointV1 {
  readonly row: number;
  readonly column: number;
}

export interface ParserLocationV1 {
  readonly start: ParserPointV1;
  readonly end: ParserPointV1;
  readonly startIndex: number;
  readonly endIndex: number;
}

export interface StructuralNodeV1 {
  readonly id: string;
  readonly kind: string;
  readonly name: string | null;
  readonly qualifiedName: string;
  readonly path: string;
  readonly location: ParserLocationV1;
  readonly sourceDigest: string;
  readonly adapterId: "tree-sitter";
  readonly adapterVersion: "0.21.1";
  readonly origin: "syntax";
  readonly attributes: Readonly<Record<string, string | boolean | number | null>>;
}

export interface StructuralRelationshipV1 {
  readonly id: string;
  readonly kind: "imports" | "contains" | "jsx-nests";
  readonly sourceNodeId: string;
  readonly target: string;
  readonly path: string;
  readonly location: ParserLocationV1;
  readonly sourceDigest: string;
  readonly resolution: "unresolved" | "structural";
  readonly origin: "syntax";
}

export interface ParserResultV1 {
  readonly version: 1;
  readonly adapterId: "tree-sitter";
  readonly adapterVersion: "0.21.1";
  readonly projectIdentityDigest: string;
  readonly path: string;
  readonly sourceType: ParserSourceTypeV1 | null;
  readonly inputDigest: string;
  readonly status: ParserStatusV1;
  readonly nodes: readonly StructuralNodeV1[];
  readonly relationships: readonly StructuralRelationshipV1[];
  readonly diagnostics: readonly ParserDiagnosticV1[];
}

export interface ConfigurationResultV1 {
  readonly version: 1;
  readonly path: string;
  readonly kind: "package-json" | "typescript-config" | "unsupported";
  readonly status: "PARSED" | "UNSUPPORTED" | "MALFORMED";
  readonly inputDigest: string;
  readonly value: Readonly<Record<string, unknown>> | null;
  readonly diagnostics: readonly ParserDiagnosticV1[];
}

const extensionTypes: Readonly<Record<string, ParserSourceTypeV1>> = Object.freeze({
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "jsx",
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx",
});
const declarationKinds = new Set([
  "function_declaration", "arrow_function", "function", "class_declaration", "method_definition",
  "method_signature", "interface_declaration", "type_alias_declaration", "enum_declaration",
  "internal_module", "lexical_declaration", "variable_declarator", "import_statement",
  "export_statement", "jsx_element", "jsx_self_closing_element",
]);

function digest(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", bytes).then((value: ArrayBuffer) =>
    Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, "0")).join(""),
  );
}

function sourceType(path: string): ParserSourceTypeV1 | null {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? null : extensionTypes[path.slice(dot).toLowerCase()] ?? null;
}

function location(node: Parser.SyntaxNode): ParserLocationV1 {
  return { start: node.startPosition, end: node.endPosition, startIndex: node.startIndex, endIndex: node.endIndex };
}

function qualifiedName(node: Parser.SyntaxNode, path: string): string {
  const names: string[] = [];
  let current: Parser.SyntaxNode | null = node;
  while (current) {
    const name = current.childForFieldName("name") ?? current.childForFieldName("property");
    if (name?.text) names.unshift(name.text);
    current = current.parent;
  }
  return `${path}::${names.join(".") || node.type}`;
}

function nodeName(node: Parser.SyntaxNode): string | null {
  return node.childForFieldName("name")?.text ?? null;
}

function makeId(projectDigest: string, kind: string, path: string, qualified: string): string {
  return `${projectDigest}:${kind}:${path}:${qualified}`;
}

function grammarFor(type: ParserSourceTypeV1): unknown {
  return type === "typescript" ? grammars.typescript : type === "tsx" ? grammars.tsx : javascript;
}

export async function parseSourceV1(input: {
  readonly projectIdentityDigest: string;
  readonly path: string;
  readonly bytes: Uint8Array;
}): Promise<ParserResultV1> {
  const invalidIdentity = typeof input.projectIdentityDigest !== "string" || input.projectIdentityDigest.length === 0;
  const pathParts = input.path.split("/");
  const invalidPath = !input.path || input.path.startsWith("/") || pathParts.includes("..") || input.path.includes("\\");
  const type = sourceType(input.path);
  const inputDigest = await digest(input.bytes);
  if (invalidIdentity || invalidPath) return { version: 1, adapterId: "tree-sitter", adapterVersion: "0.21.1", projectIdentityDigest: input.projectIdentityDigest, path: input.path, sourceType: null, inputDigest, status: "PARSER_FAILURE", nodes: [], relationships: [], diagnostics: [{ code: invalidIdentity ? "PROJECT_IDENTITY_INVALID" : "INVALID_RELATIVE_PATH", message: invalidIdentity ? "A non-empty project identity digest is required." : "Path must be a non-absolute repository-relative path.", path: input.path }] };
  if (!type) {
    return { version: 1, adapterId: "tree-sitter", adapterVersion: "0.21.1", projectIdentityDigest: input.projectIdentityDigest, path: input.path, sourceType: null, inputDigest, status: "UNSUPPORTED_LANGUAGE", nodes: [], relationships: [], diagnostics: [{ code: "UNSUPPORTED_LANGUAGE", message: "File extension is not supported by this adapter.", path: input.path }] };
  }
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
  } catch {
    return { version: 1, adapterId: "tree-sitter", adapterVersion: "0.21.1", projectIdentityDigest: input.projectIdentityDigest, path: input.path, sourceType: type, inputDigest, status: "PARSER_FAILURE", nodes: [], relationships: [], diagnostics: [{ code: "PARSER_ERROR", message: "Input is not valid UTF-8.", path: input.path }] };
  }
  if (source.length === 0) {
    return { version: 1, adapterId: "tree-sitter", adapterVersion: "0.21.1", projectIdentityDigest: input.projectIdentityDigest, path: input.path, sourceType: type, inputDigest, status: "PARTIAL", nodes: [], relationships: [], diagnostics: [{ code: "EMPTY_INPUT", message: "Empty source has no structural declarations.", path: input.path }] };
  }
  const parser = new Parser();
  try {
    parser.setLanguage(grammarFor(type));
    const tree = parser.parse(source);
    const nodes: StructuralNodeV1[] = [];
    const relationships: StructuralRelationshipV1[] = [];
    const diagnostics: ParserDiagnosticV1[] = [];
    const walk = (node: Parser.SyntaxNode, parentId: string | null = null): void => {
      const qualified = qualifiedName(node, input.path);
      const id = makeId(input.projectIdentityDigest, node.type, input.path, qualified);
      if (declarationKinds.has(node.type)) {
        nodes.push({ id, kind: node.type, name: nodeName(node), qualifiedName: qualified, path: input.path, location: location(node), sourceDigest: inputDigest, adapterId: "tree-sitter", adapterVersion: "0.21.1", origin: "syntax", attributes: Object.freeze({ exported: node.parent?.type === "export_statement", anonymous: nodeName(node) === null, signature: node.text }) });
        if (parentId) relationships.push({ id: `${parentId}:contains:${id}`, kind: "contains", sourceNodeId: parentId, target: id, path: input.path, location: location(node), sourceDigest: inputDigest, resolution: "structural", origin: "syntax" });
      }
      if (node.type === "import_statement") {
        const target = node.childForFieldName("source")?.text ?? node.text;
        relationships.push({ id: `${id}:imports:${target}`, kind: "imports", sourceNodeId: id, target, path: input.path, location: location(node), sourceDigest: inputDigest, resolution: "unresolved", origin: "syntax" });
      }
      if (node.type === "ERROR") diagnostics.push({ code: "PARSER_ERROR", message: "Tree-sitter reported a syntax error node.", path: input.path, start: node.startPosition, end: node.endPosition });
      if (node.isMissing) diagnostics.push({ code: "MISSING_NODE", message: "Tree-sitter reported a missing syntax node.", path: input.path, start: node.startPosition, end: node.endPosition });
      for (const child of node.namedChildren) walk(child, declarationKinds.has(node.type) ? id : parentId);
    };
    walk(tree.rootNode);
    nodes.sort((a, b) => a.id.localeCompare(b.id));
    relationships.sort((a, b) => a.id.localeCompare(b.id));
    const status: ParserStatusV1 = tree.rootNode.hasError ? "PARTIAL" : "PARSED";
    if (tree.rootNode.hasError && diagnostics.length === 0) diagnostics.push({ code: "PARSER_ERROR", message: "Tree-sitter reported an incomplete parse.", path: input.path });
    return { version: 1, adapterId: "tree-sitter", adapterVersion: "0.21.1", projectIdentityDigest: input.projectIdentityDigest, path: input.path, sourceType: type, inputDigest, status, nodes, relationships, diagnostics };
  } catch (error) {
    return { version: 1, adapterId: "tree-sitter", adapterVersion: "0.21.1", projectIdentityDigest: input.projectIdentityDigest, path: input.path, sourceType: type, inputDigest, status: "PARSER_FAILURE", nodes: [], relationships: [], diagnostics: [{ code: "PARSER_INITIALIZATION_FAILED", message: error instanceof Error ? error.message : "Parser initialization failed.", path: input.path }] };
  }
}

export async function parseConfigurationV1(input: {
  readonly path: string;
  readonly bytes: Uint8Array;
}): Promise<ConfigurationResultV1> {
  const inputDigest = await digest(input.bytes);
  const base = { version: 1 as const, path: input.path, inputDigest };
  const kind = input.path === "package.json" ? "package-json" : input.path === "tsconfig.json" || input.path === "jsconfig.json" ? "typescript-config" : "unsupported";
  if (kind === "unsupported") return { ...base, kind, status: "UNSUPPORTED", value: null, diagnostics: [{ code: "UNSUPPORTED_LANGUAGE", message: "Configuration format is not a supported static JSON configuration.", path: input.path }] };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.bytes)) as unknown;
  } catch {
    return { ...base, kind, status: "MALFORMED", value: null, diagnostics: [{ code: "PARSER_ERROR", message: "Configuration is not valid UTF-8 JSON.", path: input.path }] };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ...base, kind, status: "MALFORMED", value: null, diagnostics: [{ code: "PARSER_ERROR", message: "Configuration root must be a JSON object.", path: input.path }] };
  return { ...base, kind, status: "PARSED", value: value as Readonly<Record<string, unknown>>, diagnostics: [] };
}
