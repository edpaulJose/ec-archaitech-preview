import assert from "node:assert/strict";
import test from "node:test";

import { parseConfigurationV1, parseSourceV1 } from "../dist/index.js";

const digest = "project-digest";
const bytes = (source) => new TextEncoder().encode(source);

test("extracts JavaScript structure, imports, nesting and source locations", async () => {
  const result = await parseSourceV1({ projectIdentityDigest: digest, path: "src/example.js", bytes: bytes("import { value } from './value.js';\nexport function run(x) { const inner = () => x; return inner(); }\nexport class Service { method() { return value; } }\n") });
  assert.equal(result.status, "PARSED");
  assert.equal(result.sourceType, "javascript");
  assert.equal(result.diagnostics.length, 0);
  assert.ok(result.nodes.some((node) => node.kind === "function_declaration" && node.name === "run"));
  assert.ok(result.nodes.some((node) => node.kind === "arrow_function"));
  assert.ok(result.nodes.some((node) => node.kind === "class_declaration" && node.name === "Service"));
  assert.ok(result.nodes.some((node) => node.kind === "method_definition"));
  assert.ok(result.relationships.some((relationship) => relationship.kind === "imports" && relationship.target.includes("value.js")));
  assert.equal(result.nodes.every((node) => node.sourceDigest === result.inputDigest), true);
});

test("extracts TypeScript, JSX and TSX constructs", async () => {
  const ts = await parseSourceV1({ projectIdentityDigest: digest, path: "src/model.ts", bytes: bytes("export interface User { id: string }\nexport type Id = string | number;\nexport enum Status { Ready, Done }\nexport function identity<T>(x: T): T { return x; }\nexport function format(x: string): string;\nexport function format(x: number): string;\nexport function format(x: string | number) { return String(x); }\nnamespace Nested { export const value = 1; }\n") });
  assert.equal(ts.status, "PARSED");
  for (const kind of ["interface_declaration", "type_alias_declaration", "enum_declaration", "function_declaration", "internal_module"]) assert.ok(ts.nodes.some((node) => node.kind === kind), kind);
  assert.ok(ts.nodes.filter((node) => node.kind === "function_declaration").length >= 2);
  const jsx = await parseSourceV1({ projectIdentityDigest: digest, path: "src/Card.jsx", bytes: bytes("export const Card = ({ title }) => <section><h1>{title}</h1></section>;\n") });
  assert.equal(jsx.status, "PARSED");
  assert.ok(jsx.nodes.some((node) => node.kind === "jsx_element"));
  const tsx = await parseSourceV1({ projectIdentityDigest: digest, path: "src/Card.tsx", bytes: bytes("interface Props { title: string }\nexport const Card = ({ title }: Props) => <section>{title}</section>;\n") });
  assert.equal(tsx.status, "PARSED");
  assert.ok(tsx.nodes.some((node) => node.kind === "interface_declaration"));
  assert.ok(tsx.nodes.some((node) => node.kind === "jsx_element"));
});

test("reports malformed input as partial instead of empty success", async () => {
  const result = await parseSourceV1({ projectIdentityDigest: digest, path: "broken.ts", bytes: bytes("export function broken( { return 1;\n") });
  assert.equal(result.status, "PARTIAL");
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === "PARSER_ERROR"));
});

test("rejects unsupported extensions and invalid UTF-8", async () => {
  const unsupported = await parseSourceV1({ projectIdentityDigest: digest, path: "README.md", bytes: bytes("# readme") });
  assert.equal(unsupported.status, "UNSUPPORTED_LANGUAGE");
  assert.equal(unsupported.nodes.length, 0);
  const invalid = await parseSourceV1({ projectIdentityDigest: digest, path: "bad.js", bytes: new Uint8Array([0xff, 0xfe]) });
  assert.equal(invalid.status, "PARSER_FAILURE");
  assert.equal(invalid.diagnostics[0].code, "PARSER_ERROR");
});

test("fails closed for missing project identity and non-relative paths", async () => {
  const missingIdentity = await parseSourceV1({ projectIdentityDigest: "", path: "src/file.js", bytes: bytes("export const value = 1;") });
  assert.equal(missingIdentity.status, "PARSER_FAILURE");
  assert.equal(missingIdentity.diagnostics[0].code, "PROJECT_IDENTITY_INVALID");
  const absolute = await parseSourceV1({ projectIdentityDigest: digest, path: "/tmp/file.js", bytes: bytes("export const value = 1;") });
  assert.equal(absolute.status, "PARSER_FAILURE");
  assert.equal(absolute.diagnostics[0].code, "INVALID_RELATIVE_PATH");
  const traversal = await parseSourceV1({ projectIdentityDigest: digest, path: "src/../file.js", bytes: bytes("export const value = 1;") });
  assert.equal(traversal.status, "PARSER_FAILURE");
  assert.equal(traversal.diagnostics[0].code, "INVALID_RELATIVE_PATH");
});

test("is deterministic and signature changes preserve logical identity", async () => {
  const first = await parseSourceV1({ projectIdentityDigest: digest, path: "src/a.ts", bytes: bytes("export function run(value: string): string { return value; }\n") });
  const repeat = await parseSourceV1({ projectIdentityDigest: digest, path: "src/a.ts", bytes: bytes("export function run(value: string): string { return value; }\n") });
  assert.deepEqual(repeat, first);
  const changed = await parseSourceV1({ projectIdentityDigest: digest, path: "src/a.ts", bytes: bytes("export function run(value: number): number { return value; }\n") });
  const original = first.nodes.find((node) => node.kind === "function_declaration");
  const updated = changed.nodes.find((node) => node.kind === "function_declaration");
  assert.equal(updated.id, original.id);
  assert.notEqual(updated.sourceDigest, original.sourceDigest);
  assert.notEqual(updated.attributes, original.attributes);
  const otherFile = await parseSourceV1({ projectIdentityDigest: digest, path: "src/b.ts", bytes: bytes("export function run(value: string): string { return value; }\n") });
  assert.notEqual(otherFile.nodes.find((node) => node.kind === "function_declaration").id, original.id);
});

test("parses static JSON configuration without executing code", async () => {
  const packageConfig = await parseConfigurationV1({ path: "package.json", bytes: bytes('{"name":"fixture","scripts":{"build":"echo no-exec"}}') });
  assert.equal(packageConfig.status, "PARSED");
  assert.equal(packageConfig.kind, "package-json");
  assert.equal(packageConfig.value.name, "fixture");
  const tsConfig = await parseConfigurationV1({ path: "tsconfig.json", bytes: bytes('{"compilerOptions":{"strict":true}}') });
  assert.equal(tsConfig.status, "PARSED");
  assert.equal(tsConfig.kind, "typescript-config");
  const nextConfig = await parseConfigurationV1({ path: "next.config.js", bytes: bytes("export default { experimental: {} }") });
  assert.equal(nextConfig.status, "UNSUPPORTED");
  const malformed = await parseConfigurationV1({ path: "package.json", bytes: bytes("{ malformed") });
  assert.equal(malformed.status, "MALFORMED");
});
