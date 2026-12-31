import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createScanner,
  LanguageVariant,
  SyntaxKind,
} from "typescript/unstable/ast";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(packageRoot, "src");
const allowedProductionModules = new Set([
  "tree-sitter",
  "tree-sitter-javascript",
  "tree-sitter-typescript",
]);

async function listTypeScriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listTypeScriptFiles(entryPath)));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(entryPath);
  }
  return files;
}

function moduleSpecifiers(sourceText) {
  const scanner = createScanner(true, LanguageVariant.Standard, sourceText);
  const tokens = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    tokens.push({ kind, value: scanner.getTokenValue() });
  }
  const specifiers = [];

  function rejectComputedModuleTarget(loader) {
    specifiers.push(`<computed ${loader}()>`);
  }

  function addStringAt(index) {
    if (tokens[index]?.kind === SyntaxKind.StringLiteral) {
      specifiers.push(tokens[index].value);
      return true;
    }
    return false;
  }

  function addModuleCallAt(argumentIndex, loader) {
    if (
      tokens[argumentIndex]?.kind === SyntaxKind.StringLiteral &&
      tokens[argumentIndex + 1]?.kind === SyntaxKind.CloseParenToken
    ) {
      specifiers.push(tokens[argumentIndex].value);
      return;
    }
    rejectComputedModuleTarget(loader);
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind === SyntaxKind.ImportKeyword) {
      if (addStringAt(index + 1)) continue;
      if (tokens[index + 1]?.kind === SyntaxKind.OpenParenToken) {
        addModuleCallAt(index + 2, "import");
        continue;
      }
      for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
        if (tokens[cursor].kind === SyntaxKind.SemicolonToken) break;
        if (tokens[cursor].kind === SyntaxKind.FromKeyword) {
          addStringAt(cursor + 1);
          break;
        }
      }
    } else if (token.kind === SyntaxKind.ExportKeyword) {
      for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
        if (tokens[cursor].kind === SyntaxKind.SemicolonToken) break;
        if (tokens[cursor].kind === SyntaxKind.FromKeyword) {
          addStringAt(cursor + 1);
          break;
        }
      }
    } else if (
      (token.kind === SyntaxKind.RequireKeyword ||
        (token.kind === SyntaxKind.Identifier && token.value === "require")) &&
      tokens[index + 1]?.kind === SyntaxKind.OpenParenToken
    ) {
      addModuleCallAt(index + 2, "require");
    }
  }

  return specifiers;
}

function boundaryViolations(sourceText, fileName, root = sourceRoot) {
  return moduleSpecifiers(sourceText).filter((specifier) => {
    if (!specifier.startsWith(".")) return !allowedProductionModules.has(specifier);
    const resolved = path.resolve(path.dirname(fileName), specifier);
    return resolved !== root && !resolved.startsWith(`${root}${path.sep}`);
  });
}

function dependencyCycles(graph) {
  const cycles = [];
  const visiting = new Set();
  const visited = new Set();

  function visit(packageName, trail) {
    if (visiting.has(packageName)) {
      const cycleStart = trail.indexOf(packageName);
      cycles.push([...trail.slice(cycleStart), packageName]);
      return;
    }
    if (visited.has(packageName)) return;
    visiting.add(packageName);
    for (const dependency of graph.get(packageName) ?? []) visit(dependency, [...trail, packageName]);
    visiting.delete(packageName);
    visited.add(packageName);
  }

  for (const packageName of [...graph.keys()].sort()) visit(packageName, []);
  return cycles;
}

test("recursively keeps all core production sources inside the dependency boundary", async () => {
  const sourceFiles = await listTypeScriptFiles(sourceRoot);
  assert.ok(sourceFiles.length > 0);

  for (const file of sourceFiles) {
    const content = await readFile(file, "utf8");
    assert.deepEqual(boundaryViolations(content, file), [], file);
    assert.doesNotMatch(content, /\bprocess\s*\./u);
    assert.doesNotMatch(content, /\bfetch\s*\(/u);
  }

  const packageJson = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(packageJson.dependencies ?? {}).sort(), [...allowedProductionModules].sort());
  assert.equal(packageJson.devDependencies, undefined);
});

test("detects prohibited import forms through the TypeScript parser", () => {
  const fixtures = [
    ["named config import", 'import { validator } from "@ec/aidf-config";'],
    ["default knowledge import", 'import knowledge from "@ec/aidf-knowledge";'],
    ["test-support type import", 'import type { Fixture } from "@ec/aidf-test-support";'],
    ["provider namespace import", 'import * as provider from "@ec/aidf-provider-sdk";'],
    ["workflow re-export", 'export { execute } from "@ec/aidf-workflow";'],
    ["filesystem side-effect import", 'import "node:fs";'],
    ["network dynamic import", 'const modulePromise = import("node:https");'],
    ["CommonJS require", 'const net = require("node:net");'],
    ["import type expression", 'type Config = import("@ec/aidf-config").Config;'],
  ];

  for (const [name, sourceText] of fixtures) {
    const fileName = path.join(sourceRoot, "negative-fixtures", `${name}.ts`);
    assert.notDeepEqual(boundaryViolations(sourceText, fileName), [], name);
  }
});

test("fails closed for computed dynamic import and require targets", () => {
  const fixtures = [
    ["dynamic import variable", 'const target = "@ec/aidf-config"; import(target);', "import"],
    ["require variable", 'const target = "node:fs"; require(target);', "require"],
    ["dynamic import no-substitution template", "import(`@ec/aidf-config`);", "import"],
    ["require no-substitution template", "require(`node:fs`);", "require"],
    ["dynamic import interpolated template", "import(`@ec/${packageName}`);", "import"],
    ["require interpolated template", "require(`node:${moduleName}`);", "require"],
    ["dynamic import concatenation", 'import("@ec/" + packageName);', "import"],
    ["require concatenation", 'require("node:" + builtinName);', "require"],
    [
      "dynamic import conditional",
      'import(useConfig ? "@ec/aidf-config" : "./identity.js");',
      "import",
    ],
    ["require conditional", 'require(useFs ? "node:fs" : "./identity.js");', "require"],
    ["dynamic import function call", "import(resolveModule());", "import"],
    ["require function call", "require(resolveModule());", "require"],
    ["dynamic import missing argument", "import();", "import"],
    ["require missing argument", "require();", "require"],
    ["dynamic import malformed extra argument", 'import("./identity.js", options);', "import"],
    ["require malformed extra argument", 'require("./identity.js", options);', "require"],
  ];

  for (const [name, sourceText, loader] of fixtures) {
    const fileName = path.join(sourceRoot, "negative-fixtures", `${name}.ts`);
    assert.deepEqual(boundaryViolations(sourceText, fileName), [`<computed ${loader}()>`], name);
  }
});

test("rejects computed targets in nested modules regardless of intended dependency", () => {
  const nestedFile = path.join(sourceRoot, "nested", "deeper", "computed.ts");
  const fixtures = [
    'const target = "@ec/aidf-config"; import(target);',
    'const target = "@ec/aidf-knowledge"; import(target);',
    'const target = "@ec/aidf-test-support"; import(target);',
    'const target = "@ec/aidf-provider-sdk"; import(target);',
    'const target = "@ec/aidf-workflow"; import(target);',
    'const target = "node:fs"; import(target);',
    'const target = "node:https"; require(target);',
  ];

  for (const sourceText of fixtures) {
    const loader = sourceText.includes("require(") ? "require" : "import";
    assert.deepEqual(
      boundaryViolations(sourceText, nestedFile),
      [`<computed ${loader}()>`],
      sourceText,
    );
  }
});

test("preserves direct ordinary string-literal relative module loading", () => {
  const fileName = path.join(sourceRoot, "nested", "allowed.ts");
  const sourceText = `
    import "../identity.js";
    export { type IdentityV1 } from "../identity.js";
    type Identity = import("../identity.js").IdentityV1<"allowed">;
    const loaded = import("../identity.js");
    const required = require("../identity.js");
  `;

  assert.deepEqual(boundaryViolations(sourceText, fileName), []);
});

test("detects forbidden imports in nested sources and relative boundary escapes", () => {
  const nestedFile = path.join(sourceRoot, "nested", "deeper", "fixture.ts");
  assert.deepEqual(boundaryViolations('import "@ec/aidf-config";', nestedFile), [
    "@ec/aidf-config",
  ]);
  assert.deepEqual(boundaryViolations('export * from "../../../../config/src/index.js";', nestedFile), [
    "../../../../config/src/index.js",
  ]);
});

test("does not treat comments or ordinary string literals as imports", () => {
  const sourceText = `
    // import "@ec/aidf-config";
    const example = 'import "@ec/aidf-knowledge";';
    const dynamicExample = 'import("node:fs")';
  `;
  assert.deepEqual(boundaryViolations(sourceText, path.join(sourceRoot, "safe.ts")), []);
});

test("detects dependency cycles and prohibited core inversion", () => {
  const acceptedGraph = new Map([
    ["@ec/aidf-core", []],
    ["@ec/aidf-config", ["@ec/aidf-core"]],
    ["@ec/aidf-knowledge", ["@ec/aidf-core", "@ec/aidf-config"]],
  ]);
  assert.deepEqual(dependencyCycles(acceptedGraph), []);

  const invertedGraph = new Map([
    ["@ec/aidf-core", ["@ec/aidf-config"]],
    ["@ec/aidf-config", ["@ec/aidf-core"]],
  ]);
  assert.deepEqual(dependencyCycles(invertedGraph), [
    ["@ec/aidf-config", "@ec/aidf-core", "@ec/aidf-config"],
  ]);
});

test("exports only the deliberate public barrel", async () => {
  const packageJson = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(packageJson.exports), ["."]);
  assert.equal(packageJson.exports["."].types, "./dist/index.d.ts");
  assert.equal(packageJson.exports["."].import, "./dist/index.js");
});
