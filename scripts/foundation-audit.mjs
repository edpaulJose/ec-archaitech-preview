import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const diagnostics = [];

function git(args) {
  return execFileSync("git", args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function nulList(args) {
  return git([...args, "-z"]).split("\0").filter(Boolean).sort();
}

function add(code, source, message) {
  diagnostics.push({ code, source, message });
}

function isTextCandidate(file) {
  const basename = path.basename(file);
  return (
    [".editorconfig", ".gitignore", ".node-version", "AGENTS.md"].includes(basename) ||
    /\.(?:[cm]?js|json|md|ts|txt|ya?ml)$/.test(file)
  );
}

function hasGeneratedPath(file) {
  return (
    file.split("/").some((segment) => ["coverage", "dist", "node_modules"].includes(segment)) ||
    file.endsWith(".tsbuildinfo") ||
    path.basename(file) === ".DS_Store"
  );
}

function localMarkdownLinks(file, text) {
  return [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
    .map((match) => match[1]?.trim() ?? "")
    .filter((target) => target && !target.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(target));
}

function packageSnapshotAudit() {
  const rootPackage = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8"));
  const configPackage = JSON.parse(
    readFileSync(path.join(repositoryRoot, "packages/config/package.json"), "utf8"),
  );
  const expectedPackages = ["@ec/aidf-config", "@ec/aidf-root"];
  const actualPackages = [rootPackage.name, configPackage.name].sort();
  if (JSON.stringify(actualPackages) !== JSON.stringify(expectedPackages)) {
    add(
      "FOUNDATION_M01_PACKAGE_SNAPSHOT_MISMATCH",
      "package.json",
      `expected ${expectedPackages.join(", ")}; found ${actualPackages.join(", ")}`,
    );
  }

  const rootDependencies = Object.keys(rootPackage.devDependencies ?? {}).sort();
  if (JSON.stringify(rootDependencies) !== JSON.stringify(["typescript"])) {
    add(
      "FOUNDATION_UNEXPECTED_DEPENDENCY",
      "package.json",
      `unexpected M01 root dependency snapshot: ${rootDependencies.join(", ")}`,
    );
  }
  const configDependencies = Object.keys(configPackage.dependencies ?? {}).sort();
  const expectedConfigDependencies = ["ajv", "ajv-formats", "yaml"];
  if (JSON.stringify(configDependencies) !== JSON.stringify(expectedConfigDependencies)) {
    add(
      "FOUNDATION_UNEXPECTED_DEPENDENCY",
      "packages/config/package.json",
      `expected ${expectedConfigDependencies.join(", ")}; found ${configDependencies.join(", ")}`,
    );
  }

  const providerPattern = /(?:openai|anthropic|claude|gemini|mistral|cohere)/i;
  for (const dependency of [...rootDependencies, ...configDependencies]) {
    if (providerPattern.test(dependency)) {
      add(
        "FOUNDATION_PROVIDER_SPECIFIC_DEPENDENCY",
        "package manifests",
        dependency,
      );
    }
  }

  if (rootPackage.packageManager !== "pnpm@12.16.1") {
    add(
      "FOUNDATION_PNPM_VERSION_MISMATCH",
      "package.json",
      `expected pnpm@12.16.1; found ${String(rootPackage.packageManager)}`,
    );
  }
  if (process.version !== "v26.13.0") {
    add(
      "FOUNDATION_NODE_VERSION_MISMATCH",
      "runtime",
      `expected v26.13.0; found ${process.version}`,
    );
  }
  const pnpmVersion = execFileSync("pnpm", ["--version"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  }).trim();
  if (pnpmVersion !== "12.16.1") {
    add(
      "FOUNDATION_PNPM_VERSION_MISMATCH",
      "runtime",
      `expected 12.16.1; found ${pnpmVersion}`,
    );
  }
}

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(fullPath) : [fullPath];
  });
}

const tracked = nulList(["ls-files"]);
const untracked = nulList(["ls-files", "--others", "--exclude-standard"]);
const ignoredRoots = git(["status", "--ignored", "--short"])
  .split("\n")
  .filter((line) => line.startsWith("!! "))
  .map((line) => line.slice(3))
  .sort();
const porcelain = git(["status", "--short", "--untracked-files=all"])
  .split("\n")
  .filter(Boolean);
const modified = porcelain
  .filter((line) => !line.startsWith("?? "))
  .map((line) => line.slice(3))
  .sort();
const candidateFiles = [...new Set([...tracked, ...untracked])].sort();

for (const file of candidateFiles) {
  if (hasGeneratedPath(file)) {
    add("FOUNDATION_GENERATED_FILE_CANDIDATE", file, "generated artifact is not allowed");
  }
  const basename = path.basename(file);
  const secretFilename =
    basename === ".env" ||
    basename === "agent.env" ||
    /^(?:id_rsa|id_ed25519)$/.test(basename) ||
    /\.(?:key|p12|pfx|pem)$/.test(basename);
  if (secretFilename) {
    add("FOUNDATION_POTENTIAL_SECRET_FILE", file, "secret-bearing filename is not allowed");
  }
  if (!isTextCandidate(file)) continue;

  const absolute = path.join(repositoryRoot, file);
  const text = readFileSync(absolute, "utf8").replaceAll("\r\n", "\n");
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const trailing = line.match(/[ \t]+$/)?.[0];
    const permittedMarkdownBreak = file.endsWith(".md") && trailing === "  ";
    if (trailing && !permittedMarkdownBreak) {
      add(
        "FOUNDATION_TRAILING_WHITESPACE",
        `${file}:${index + 1}`,
        "trailing whitespace",
      );
    }
  });
  const privateKeyMarker = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  if (text.includes(privateKeyMarker)) {
    add("FOUNDATION_PRIVATE_KEY_MATERIAL", file, "private-key material detected");
  }
  if (file.endsWith(".env.example")) {
    lines.forEach((line, index) => {
      if (!line || line.startsWith("#")) return;
      const separator = line.indexOf("=");
      const value = separator < 0 ? "" : line.slice(separator + 1).trim();
      if (!/^<(?:set-locally|placeholder)>$/.test(value)) {
        add(
          "FOUNDATION_UNSAFE_ENVIRONMENT_EXAMPLE",
          `${file}:${index + 1}`,
          "environment examples must contain obvious placeholders only",
        );
      }
    });
  }

  if (file.endsWith(".md")) {
    for (const rawTarget of localMarkdownLinks(file, text)) {
      const target = rawTarget.replace(/^<|>$/g, "").split("#", 1)[0];
      const resolved = path.resolve(repositoryRoot, path.dirname(file), target);
      try {
        statSync(resolved);
      } catch {
        add("FOUNDATION_DOCUMENTATION_LINK_MISSING", file, rawTarget);
      }
    }
  }
}

for (const example of ["greenfield-service-hub", "existing-inventory-app"]) {
  const environmentContract = `examples/${example}/.aidf/agent-environment.yaml`;
  if (!candidateFiles.includes(environmentContract)) {
    add(
      "FOUNDATION_EXAMPLE_CONFIG_TARGET_MISSING",
      `examples/${example}/.aidf/project.yaml`,
      environmentContract,
    );
  }
}

packageSnapshotAudit();

diagnostics.sort(
  (left, right) =>
    left.code.localeCompare(right.code) ||
    left.source.localeCompare(right.source) ||
    left.message.localeCompare(right.message),
);

console.log("Foundation candidate inventory");
console.log(`tracked (${tracked.length})`);
for (const file of tracked) console.log(`  T ${file}`);
console.log(`modified (${modified.length})`);
for (const file of modified) console.log(`  M ${file}`);
console.log(`untracked candidate (${untracked.length})`);
for (const file of untracked) console.log(`  U ${file}`);
console.log(`ignored roots (${ignoredRoots.length})`);
for (const file of ignoredRoots) console.log(`  I ${file}`);

if (diagnostics.length > 0) {
  for (const entry of diagnostics) {
    console.error(`${entry.code} ${entry.source}: ${entry.message}`);
  }
  console.error("Candidate worktree validation: FAIL");
  console.error("Release-baseline readiness: BLOCKED");
  process.exitCode = 1;
} else {
  console.log("Candidate worktree validation: PASS");
  if (modified.length > 0 || untracked.length > 0) {
    console.log("Release-baseline readiness: BLOCKED");
    console.log(
      "Required next action: human review and explicit authorization for a baseline commit.",
    );
  } else {
    console.log("Release-baseline readiness: PENDING CLEAN REPRODUCTION AND HUMAN ACCEPTANCE");
  }
}
